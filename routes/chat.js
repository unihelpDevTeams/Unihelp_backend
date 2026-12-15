import express from "express";
import { authenticateFirebaseUser } from "../middleware/auth.js";
import { db } from "../firebase/firebaseAdmin.js";
import { FieldValue } from "firebase-admin/firestore";
import { sendAppNotification } from "../utils/notifications.js";
import { isStickerAccessible } from "../services/stickerService.js";
import { addStickerMessageReference, getSharedSticker, removeStickerMessageReference } from "../services/sharedStickerService.js";
import { getMediaRetentionConfig } from "../services/mediaRetention.js";
import { getShareableGroup } from "../utils/groupSharing.js";
import { getShareableGroupHubItem } from '../utils/groupHubSharing.js';
import { deleteFileFromR2, getFileFromR2 } from "../services/storage/r2.js";
import { getOneToOneRecipientId } from "../utils/chatPrivacy.js";

const router = express.Router();
const DEFAULT_MESSAGE_PAGE_SIZE = 20;
const MESSAGE_EDIT_WINDOW_MS = 60 * 60 * 1000;
const MAX_MESSAGE_TEXT_LENGTH = 4000;
const MAX_PINNED_MESSAGES = 3;

const parsePositiveInt = (value, fallback) => {
  const next = Number(value ?? fallback);
  if (!Number.isFinite(next) || next <= 0) return fallback;
  return next;
};

const getMessageRetentionConfig = () => getMediaRetentionConfig({
  retentionDays: process.env.MEDIA_RETENTION_DAYS,
  maxUndeliveredDays: process.env.MEDIA_MAX_UNDELIVERED_DAYS,
});

const normalizeMessageAttachment = (attachment = {}, index = 0, conversationId = "") => {
  if (!attachment || typeof attachment !== "object") return null;

  const url = attachment.url || attachment.fileUrl || attachment.secure_url || attachment.downloadUrl || attachment.previewUrl || "";
  const publicId = attachment.publicId || attachment.cloudinaryPublicId || attachment.key || attachment.public_id || "";
  const fileName = attachment.fileName || attachment.name || `attachment-${index + 1}`;
  const mimeType = attachment.mimeType || attachment.type || attachment.fileType || "";
  const size = Number(attachment.size || attachment.fileSize || 0) || 0;
  const originalSize = Number(attachment.originalSize || attachment.originalFileSize || size) || 0;
  const uploadedSize = Number(attachment.uploadedSize || size) || 0;
  const config = getMessageRetentionConfig();

  return {
    id: attachment.id || `media-${conversationId}-${index}-${Date.now()}`,
    url,
    fileName,
    mimeType,
    size,
    originalSize,
    uploadedSize,
    compressionStatus: attachment.compressionStatus || (uploadedSize < originalSize ? "optimized" : "original"),
    key: attachment.key || attachment.storageKey || publicId,
    duration: Number(attachment.duration || 0) || 0,
    publicId,
    storageProvider: attachment.storageProvider || attachment.storage_provider || (url || publicId ? "r2" : "unknown"),
    mediaStatus: url ? "uploaded" : "failed",
    deliveryStatus: "pending_delivery",
    downloadedBy: [],
    retentionDays: config.retentionDays,
    maxUndeliveredDays: config.maxUndeliveredDays,
    retentionExpiresAt: new Date(Date.now() + config.retentionDays * 24 * 60 * 60 * 1000).toISOString(),
    createdAt: new Date().toISOString(),
  };
};

const normalizeMessageAttachments = (attachments = [], conversationId = "") => {
  if (!Array.isArray(attachments)) return [];
  const normalized = attachments.map((attachment, index) => normalizeMessageAttachment(attachment, index, conversationId)).filter(Boolean);
  return normalized;
};

const messageCreatedAtMillis = (value) => {
  if (!value) return 0;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.toDate === "function") return value.toDate().getTime();
  if (value.seconds) return value.seconds * 1000;
  return new Date(value).getTime() || 0;
};

export const isValidViewOnceAttachment = (attachments) => (
  Array.isArray(attachments)
  && attachments.length === 1
  && String(attachments[0]?.mimeType || attachments[0]?.type || "").toLowerCase().startsWith("image/")
  && typeof attachments[0]?.viewOnceToken === "string"
  && attachments[0].viewOnceToken.length > 0
  && attachments[0].viewOnceToken.length <= 128
);

export const canRedeemViewOnceImage = (message, media, uid, now = Date.now()) => (
  Boolean(message && media && uid)
  && message.viewOnce === true
  && !message.deleted
  && !message.viewOnceExpired
  && message.senderId !== uid
  && !message.viewOnceOpenedBy?.[uid]
  && Boolean(media.key)
  && Array.isArray(media.recipientIds)
  && media.recipientIds.includes(uid)
  && messageCreatedAtMillis(media.expiresAt) > now
);

const getOwnedEditableMessage = async (conversationId, messageId, uid) => {
  const conversation = await db.collection("conversations").doc(conversationId).get();
  if (!conversation.exists || !conversation.data()?.memberIds?.includes(uid)) {
    const error = new Error("You are not a member of this conversation.");
    error.status = 403;
    throw error;
  }

  const messageRef = db.collection("conversations").doc(conversationId).collection("messages").doc(messageId);
  const snapshot = await messageRef.get();
  if (!snapshot.exists) {
    const error = new Error("This message no longer exists.");
    error.status = 404;
    throw error;
  }

  const message = snapshot.data();
  if (message.senderId !== uid) {
    const error = new Error("You can only change your own messages.");
    error.status = 403;
    throw error;
  }
  if (message.deleted) {
    const error = new Error("This message has already been deleted.");
    error.status = 409;
    throw error;
  }
  if (Date.now() - messageCreatedAtMillis(message.createdAt) > MESSAGE_EDIT_WINDOW_MS) {
    const error = new Error("Messages can only be edited or deleted within one hour.");
    error.status = 400;
    throw error;
  }
  return { messageRef, message };
};

router.post("/:conversationId/messages", authenticateFirebaseUser, async (req, res) => {
  try {
    const { conversationId } = req.params;
    const user = req.user;
    const payload = req.body;
    const convRef = db.collection("conversations").doc(conversationId);
    const convDoc = await convRef.get();
    if (!convDoc.exists) return res.status(404).json({ success: false, error: "Conversation not found" });
    const convData = convDoc.data();
    if (!Array.isArray(convData.memberIds) || !convData.memberIds.includes(user.uid)) {
      return res.status(403).json({ success: false, error: "You are not a member of this conversation" });
    }
    const messageType = payload.type || "text";
    if (!["text", "voice", "image", "video", "sticker", "profile", "group", "group_hub"].includes(messageType)) {
      return res.status(400).json({ success: false, error: "Unsupported message type" });
    }
    const rawAttachments = Array.isArray(payload.attachments) ? payload.attachments : [];
    const viewOnce = payload.viewOnce === true;
    const viewOnceRecipientId = viewOnce ? getOneToOneRecipientId(convData.memberIds, user.uid) : null;
    if (viewOnce && !isValidViewOnceAttachment(rawAttachments)) {
      return res.status(400).json({ success: false, error: "View-once messages require exactly one uploaded image" });
    }
    if (viewOnce && !viewOnceRecipientId) {
      return res.status(400).json({ success: false, error: "View-once images are only available in one-to-one chats" });
    }
    const attachments = viewOnce
      ? rawAttachments.map((attachment) => ({
          id: String(attachment.id || "view-once-image").slice(0, 128),
          type: "image",
          fileName: String(attachment.fileName || "Photo").slice(0, 180),
          mimeType: String(attachment.mimeType || attachment.type || "image/jpeg").slice(0, 120),
          size: Number(attachment.size || 0) || 0,
          viewOnce: true,
          mediaStatus: "uploaded",
        }))
      : normalizeMessageAttachments(rawAttachments, conversationId);
    const clientTempId = String(payload.clientTempId || "").slice(0, 128);
    if (viewOnce && clientTempId) {
      const existingSnapshot = await convRef.collection("messages")
        .where("clientTempId", "==", clientTempId)
        .limit(1)
        .get();
      const existingMessage = existingSnapshot.docs.find((entry) => entry.data()?.senderId === user.uid && entry.data()?.viewOnce === true);
      if (existingMessage) {
        const uploadRef = db.collection("viewOnceUploads").doc(rawAttachments[0].viewOnceToken);
        const uploadSnapshot = await uploadRef.get();
        if (uploadSnapshot.exists && uploadSnapshot.data()?.senderId === user.uid) {
          const removed = await deleteFileFromR2(uploadSnapshot.data()?.key);
          if (removed) await uploadRef.delete();
          else await uploadRef.update({ expiresAt: new Date() });
        }
        return res.status(200).json({
          success: true,
          message: { ...existingMessage.data(), id: existingMessage.id },
        });
      }
    }
    let sticker = null;
    let sharedProfile = null;
    let sharedGroup = null;
    let sharedHubItem = null;
    if (messageType === "sticker") {
      sticker = await getSharedSticker(payload.stickerId) || await isStickerAccessible(user.uid, payload.stickerId);
      if (!sticker) return res.status(403).json({ success: false, error: "This sticker is unavailable" });
    }
    if (messageType === "profile") {
      const profile = payload.sharedProfile || {};
      if (!profile.uid || !profile.name) return res.status(400).json({ success: false, error: "A profile is required to share a profile message" });
      sharedProfile = {
        uid: String(profile.uid).slice(0, 128),
        name: String(profile.name).slice(0, 100),
        username: String(profile.username || "").slice(0, 80),
        avatar: String(profile.avatar || "").slice(0, 2048),
        university: String(profile.university || "").slice(0, 120),
        department: String(profile.department || "").slice(0, 120),
        level: String(profile.level || "").slice(0, 40),
      };
    }
    if (messageType === "group") {
      sharedGroup = await getShareableGroup({
        groupId: payload.sharedGroup?.id,
        userId: user.uid,
        shareTheme: payload.sharedGroup?.shareTheme,
      });
    }
    if (messageType === 'group_hub') {
      sharedHubItem = await getShareableGroupHubItem({ ...payload.sharedHubItem, userId: user.uid });
    }
    const messageRef = db.collection("conversations").doc(conversationId).collection("messages").doc();
    const now = FieldValue.serverTimestamp();
    
    const retentionConfig = getMessageRetentionConfig();
    const messageData = {
      ...payload,
      ...(sharedProfile ? { sharedProfile } : {}),
      ...(sharedGroup ? { sharedGroup } : {}),
      ...(sharedHubItem ? { sharedHubItem } : {}),
      attachments: attachments.map((attachment) => ({
        ...attachment,
        retentionDays: retentionConfig.retentionDays,
        maxUndeliveredDays: retentionConfig.maxUndeliveredDays,
        deliveryStatus: 'pending_delivery',
        mediaStatus: attachment.viewOnce || attachment.url ? 'uploaded' : 'failed',
        retentionExpiresAt: new Date(Date.now() + retentionConfig.retentionDays * 24 * 60 * 60 * 1000).toISOString(),
      })),
      id: messageRef.id,
      type: messageType,
      senderId: user.uid,
      ...(sticker ? { stickerId: sticker.id, sticker: { id: sticker.id, contentHash: sticker.contentHash || null, mimeType: sticker.mimeType || null, type: sticker.type, assetUrl: sticker.assetUrl, thumbnailUrl: sticker.thumbnailUrl, name: sticker.name, editor: sticker.editor || null } } : {}),
      deliveredTo: [user.uid],
      readBy: [user.uid],
      reactions: {},
      mediaState: attachments.length ? {
        status: "pending_delivery",
        retentionDays: retentionConfig.retentionDays,
        maxUndeliveredDays: retentionConfig.maxUndeliveredDays,
        retentionExpiresAt: new Date(Date.now() + retentionConfig.retentionDays * 24 * 60 * 60 * 1000).toISOString(),
        finalRecipients: convData.memberIds.filter((memberId) => memberId !== user.uid),
        downloadedBy: [],
      } : null,
      ...(viewOnce ? { viewOnce: true, viewOnceOpenedBy: {} } : {}),
      createdAt: now,
    };

    if (viewOnce) {
      const token = rawAttachments[0].viewOnceToken;
      const uploadRef = db.collection("viewOnceUploads").doc(token);
      const privateMediaRef = convRef.collection("viewOnceMedia").doc(messageRef.id);
      await db.runTransaction(async (transaction) => {
        const uploadSnapshot = await transaction.get(uploadRef);
        const stagedUpload = uploadSnapshot.data();
        if (!uploadSnapshot.exists
          || stagedUpload?.senderId !== user.uid
          || stagedUpload?.conversationId !== conversationId
          || !stagedUpload?.key
          || new Date(stagedUpload.expiresAt?.toDate?.() || stagedUpload.expiresAt).getTime() <= Date.now()) {
          const error = new Error("That view-once image has expired. Please attach it again.");
          error.status = 410;
          throw error;
        }
        transaction.set(messageRef, messageData);
        transaction.set(privateMediaRef, {
          key: stagedUpload.key,
          mimeType: stagedUpload.mimeType,
          senderId: user.uid,
          recipientIds: [viewOnceRecipientId],
          createdAt: now,
          expiresAt: stagedUpload.expiresAt,
        });
        transaction.delete(uploadRef);
      });
    } else {
      await messageRef.set(messageData);
    }
    if (messageType === 'sticker' && sticker.contentHash) await addStickerMessageReference(sticker.contentHash);
    
    // Update conversation metadata
      const receiverId = convData.memberIds?.find(id => id !== user.uid);
      const lastMessageText = messageType === 'voice' ? '🎤 Voice message' : messageType === 'sticker' ? '🎟️ Sticker' : messageType === 'profile' ? 'Shared a profile' : messageType === 'group' ? 'Shared a group invitation' : (payload.text || 'Attachment');
      
      const updateData = {
        lastMessage: lastMessageText,
        lastSenderId: user.uid,
        messageCount: FieldValue.increment(1),
        updatedAt: now,
      };
      
      if (receiverId) {
        updateData[`unread.${receiverId}`] = FieldValue.increment(1);
      }
      
      await convRef.update(updateData);

      if (receiverId) {
        const unreadRef = db.collection("unreadCounts").doc(`${conversationId}_${receiverId}`);
        await unreadRef.set({
          conversationId,
          userId: receiverId,
          count: FieldValue.increment(1),
          updatedAt: now,
        }, { merge: true });
      }
      
      // Emit via socket
      const io = req.app.get("io");
      if (io) {
        // Send to conversation room
        messageData.createdAt = new Date().toISOString(); // convert timestamp for json
        io.to(`conv_${conversationId}`).emit("receive_message", messageData);
      }
      
      if (receiverId) {
        // Save notification
        const notifBody = messageType === 'voice' ? '🎤 Sent a voice message' : messageType === 'sticker' ? '🎟️ Sent a sticker' : (payload.text || 'Sent an attachment');
        // sendAppNotification persists the linked notification and sends the push.
        // Do not insert a second row here: it creates duplicate direct-message alerts.
        try {
          await sendAppNotification({
            userIds: [receiverId],
            title: payload.senderName || "New Message",
            body: notifBody,
            type: 'direct_message',
            category: 'Message',
            url: `/messages?conversationId=${conversationId}`,
            data: { conversationId },
          });
        } catch (e) {
          console.error("Failed to send push:", e);
        }
      }
    res.status(200).json({ success: true, message: messageData });
  } catch (error) {
    console.error("Chat post error:", error);
    res.status(error.status || 500).json({ success: false, error: error.message });
  }
});

router.post("/:conversationId/messages/:messageId/pin", authenticateFirebaseUser, async (req, res) => {
  try {
    const { conversationId, messageId } = req.params;
    const uid = req.user.uid;
    const conversationRef = db.collection("conversations").doc(conversationId);
    const messageRef = conversationRef.collection("messages").doc(messageId);
    await db.runTransaction(async (transaction) => {
      const [conversationSnapshot, messageSnapshot] = await Promise.all([transaction.get(conversationRef), transaction.get(messageRef)]);
      const conversation = conversationSnapshot.data();
      if (!conversationSnapshot.exists || !conversation?.memberIds?.includes(uid)) { const e = new Error("You are not a member of this conversation."); e.status = 403; throw e; }
      if (!messageSnapshot.exists || messageSnapshot.data()?.deleted) { const e = new Error("This message no longer exists."); e.status = 404; throw e; }
      const pinned = Array.isArray(conversation.pinnedMessageIds) ? conversation.pinnedMessageIds : [];
      if (pinned.includes(messageId)) return;
      if (pinned.length >= MAX_PINNED_MESSAGES) { const e = new Error("You can pin a maximum of 3 messages per chat."); e.status = 409; throw e; }
      transaction.update(conversationRef, { pinnedMessageIds: [...pinned, messageId], pinnedUpdatedAt: FieldValue.serverTimestamp() });
      transaction.update(messageRef, { pinned: true, pinnedAt: FieldValue.serverTimestamp(), pinnedBy: uid });
    });
    return res.json({ success: true, pinned: true, messageId });
  } catch (error) { return res.status(error.status || 500).json({ success: false, error: error.message || "Unable to pin message." }); }
});

router.delete("/:conversationId/messages/:messageId/pin", authenticateFirebaseUser, async (req, res) => {
  try {
    const { conversationId, messageId } = req.params; const uid = req.user.uid;
    const conversationRef = db.collection("conversations").doc(conversationId); const messageRef = conversationRef.collection("messages").doc(messageId);
    const conversationSnapshot = await conversationRef.get(); const conversation = conversationSnapshot.data();
    if (!conversationSnapshot.exists || !conversation?.memberIds?.includes(uid)) return res.status(403).json({ success: false, error: "You are not a member of this conversation." });
    const pinned = Array.isArray(conversation.pinnedMessageIds) ? conversation.pinnedMessageIds : [];
    await Promise.all([conversationRef.update({ pinnedMessageIds: pinned.filter((id) => id !== messageId), pinnedUpdatedAt: FieldValue.serverTimestamp() }), messageRef.update({ pinned: false, pinnedAt: FieldValue.delete(), pinnedBy: FieldValue.delete() })]);
    return res.json({ success: true, pinned: false, messageId });
  } catch (error) { return res.status(error.status || 500).json({ success: false, error: error.message || "Unable to unpin message." }); }
});

router.patch("/:conversationId/messages/:messageId", authenticateFirebaseUser, async (req, res) => {
  try {
    const text = String(req.body?.text || "").trim();
    if (!text) return res.status(400).json({ success: false, error: "Message text is required." });
    if (text.length > MAX_MESSAGE_TEXT_LENGTH) {
      return res.status(400).json({ success: false, error: `Messages cannot exceed ${MAX_MESSAGE_TEXT_LENGTH} characters.` });
    }

    const { messageRef, message } = await getOwnedEditableMessage(req.params.conversationId, req.params.messageId, req.user.uid);
    if ((message.type || "text") !== "text") {
      return res.status(400).json({ success: false, error: "Only text messages can be edited." });
    }

    await messageRef.update({ text, edited: true, editedAt: FieldValue.serverTimestamp() });
    return res.json({ success: true, message: { id: req.params.messageId, text, edited: true } });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, error: error.message || "Unable to edit message." });
  }
});

router.post("/:conversationId/messages/:messageId/delete-for-me", authenticateFirebaseUser, async (req, res) => {
  try {
    const { conversationId, messageId } = req.params;
    const uid = req.user.uid;
    const conversationRef = db.collection("conversations").doc(conversationId);
    const conversation = await conversationRef.get();
    if (!conversation.exists || !conversation.data()?.memberIds?.includes(uid)) {
      return res.status(403).json({ success: false, error: "You are not a member of this conversation" });
    }

    const messageRef = conversationRef.collection("messages").doc(messageId);
    const message = await messageRef.get();
    if (!message.exists) return res.status(404).json({ success: false, error: "Message not found" });

    await messageRef.update({ deletedFor: FieldValue.arrayUnion(uid) });
    return res.json({ success: true });
  } catch (error) {
    console.error("Delete message for me failed:", error);
    return res.status(500).json({ success: false, error: "Unable to delete message for you" });
  }
});

router.delete("/:conversationId/messages/:messageId", authenticateFirebaseUser, async (req, res) => {
  try {
    const { messageRef, message } = await getOwnedEditableMessage(req.params.conversationId, req.params.messageId, req.user.uid);
    await messageRef.update({
      deleted: true,
      text: "",
      attachments: [],
      deletedAt: FieldValue.serverTimestamp(),
    });
    if (message.viewOnce) {
      const mediaRef = db.collection("conversations").doc(req.params.conversationId).collection("viewOnceMedia").doc(req.params.messageId);
      const mediaSnapshot = await mediaRef.get();
      if (mediaSnapshot.exists) {
        const key = mediaSnapshot.data()?.key;
        const removed = !key || await deleteFileFromR2(key);
        if (removed) await mediaRef.delete();
        else await mediaRef.update({ expiresAt: new Date() });
      }
    }
    if (message.type === 'sticker' && message.sticker?.contentHash) await removeStickerMessageReference(message.sticker.contentHash);
    return res.json({ success: true });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, error: error.message || "Unable to delete message." });
  }
});

router.post("/:conversationId/messages/:messageId/view-once", authenticateFirebaseUser, async (req, res) => {
  try {
    const { conversationId, messageId } = req.params;
    const uid = req.user.uid;
    const conversationRef = db.collection("conversations").doc(conversationId);
    const conversationSnapshot = await conversationRef.get();
    const conversation = conversationSnapshot.data();
    if (!conversationSnapshot.exists || !conversation?.memberIds?.includes(uid)) {
      return res.status(403).json({ success: false, error: "You are not a member of this conversation" });
    }

    const messageRef = conversationRef.collection("messages").doc(messageId);
    const mediaRef = conversationRef.collection("viewOnceMedia").doc(messageId);
    const [messageSnapshot, mediaSnapshot] = await Promise.all([messageRef.get(), mediaRef.get()]);
    const message = messageSnapshot.data();
    const media = mediaSnapshot.data();
    if (!messageSnapshot.exists || message?.viewOnce !== true || message.deleted || message.viewOnceExpired || message.senderId === uid) {
      return res.status(404).json({ success: false, error: "View-once image not found" });
    }
    if (message.viewOnceOpenedBy?.[uid]) {
      return res.status(410).json({ success: false, error: "You have already viewed this image" });
    }
    if (!mediaSnapshot.exists || !canRedeemViewOnceImage(message, media, uid)) {
      return res.status(410).json({ success: false, error: "This image is no longer available" });
    }

    const image = await getFileFromR2(media.key);
    let consumedForAll = false;
    await db.runTransaction(async (transaction) => {
      const [latestMessageSnapshot, latestMediaSnapshot] = await Promise.all([
        transaction.get(messageRef),
        transaction.get(mediaRef),
      ]);
      const latestMessage = latestMessageSnapshot.data();
      const latestMedia = latestMediaSnapshot.data();
      if (!latestMessageSnapshot.exists || !latestMediaSnapshot.exists || !canRedeemViewOnceImage(latestMessage, latestMedia, uid)) {
        const error = new Error("You have already viewed this image or it has expired");
        error.status = 410;
        throw error;
      }

      const openedBy = { ...(latestMessage.viewOnceOpenedBy || {}), [uid]: FieldValue.serverTimestamp() };
      consumedForAll = latestMedia.recipientIds.every((recipientId) => recipientId === uid || Boolean(latestMessage.viewOnceOpenedBy?.[recipientId]));
      transaction.update(messageRef, { viewOnceOpenedBy: openedBy, viewOnceConsumed: consumedForAll });
      if (consumedForAll) transaction.update(mediaRef, { cleanupPending: true, expiresAt: new Date() });
    });

    if (consumedForAll) {
      const removed = await deleteFileFromR2(media.key);
      if (removed) await mediaRef.delete();
    }

    res
      .status(200)
      .set("Content-Type", image.contentType)
      .set("Cache-Control", "private, no-store, max-age=0")
      .set("Pragma", "no-cache")
      .set("X-Content-Type-Options", "nosniff")
      .send(image.buffer);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, error: error.message });
    console.error("View-once image redemption failed:", error);
    return res.status(500).json({ success: false, error: "Could not open this image" });
  }
});

export default router;

router.get("/:conversationId/messages", authenticateFirebaseUser, async (req, res) => {
  try {
    const { conversationId } = req.params;
    const { limit: limitParam, cursor } = req.query;
    const conversation = await db.collection("conversations").doc(conversationId).get();
    if (!conversation.exists || !conversation.data().memberIds?.includes(req.user.uid)) {
      return res.status(403).json({ success: false, error: "You are not a member of this conversation" });
    }

    const requestedLimit = Number(limitParam) || DEFAULT_MESSAGE_PAGE_SIZE;
    const pageSize = Math.min(Math.max(requestedLimit, 1), 50);
    const messagesRef = db.collection("conversations").doc(conversationId).collection("messages");

    let queryRef = messagesRef.orderBy("createdAt", "desc");
    if (cursor) {
      const cursorDoc = await messagesRef.doc(String(cursor)).get();
      if (cursorDoc.exists) {
        queryRef = queryRef.startAfter(cursorDoc);
      }
    }
    const snapshot = await queryRef.limit(pageSize).get();

    const messages = snapshot.docs.map((doc) => {
      const data = doc.data();
      return {
        ...data,
        id: doc.id,
        createdAt: data.createdAt ? data.createdAt.toDate().toISOString() : new Date().toISOString(),
      };
    });

    const lastVisibleDoc = snapshot.docs[snapshot.docs.length - 1];
    const nextSnapshot = lastVisibleDoc
      ? await messagesRef.orderBy("createdAt", "desc").startAfter(lastVisibleDoc).limit(1).get()
      : { docs: [] };

    const hasMore = snapshot.docs.length === pageSize && nextSnapshot.docs.length > 0;

    res.status(200).json({
      success: true,
      messages: messages.reverse(),
      cursor: snapshot.docs[snapshot.docs.length - 1]?.id || null,
      hasMore,
    });
  } catch (error) {
    console.error("Chat get error:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});
