import express from "express";
import multer from "multer";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import ffmpegPath from "ffmpeg-static";
import { db } from "../firebase/firebaseAdmin.js";
import { authenticateFirebaseUser } from "../middleware/auth.js";
import { deleteFileFromR2, uploadFileToR2 } from "../services/storage/r2.js";
import { getOneToOneRecipientId } from "../utils/chatPrivacy.js";

const uploadsRoutes = express.Router();
const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS || "onakomayaokiki@gmail.com,iadejuwon77@gmail.com")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean)
);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 },
});

const ALLOWED_FOLDERS = new Set(["hostels", "marketplace", "stories", "feed", "groups", "messages", "resources", "profile", "marketing"]);
const ALLOWED_TYPES = new Set(["image", "video", "raw", "auto"]);
const MESSAGE_MIME_TYPES = new Set([
  "application/pdf", "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "text/plain",
]);
const ASSIGNMENT_MIME_TYPES = new Set(['application/pdf']);
const FEED_VIDEO_MAX_BYTES = 100 * 1024 * 1024;

const toDate = (value) => value ? new Date(typeof value.toDate === 'function' ? value.toDate() : value) : null;
const isPremiumProfileActive = (profile = {}) => {
  if (!profile?.premium || String(profile.subscriptionStatus || '').toLowerCase() === 'expired') return false;
  const expiry = toDate(profile.subscriptionExpiresAt || profile.premiumExpiresAt || profile.expiresAt);
  return !expiry || Number.isNaN(expiry.getTime()) || expiry.getTime() > Date.now();
};

const escapeFilterText = (value = '') => String(value).slice(0, 120).replace(/[\\:'\[\],]/g, '\\$&').replace(/\n/g, ' ');

const compressFeedVideo = async (buffer, originalName, edit = {}) => {
  if (!ffmpegPath) return { buffer, mimetype: 'video/mp4', originalName };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'unihelp-feed-video-'));
  const input = path.join(dir, 'input');
  const output = path.join(dir, 'output.mp4');
  try {
    await fs.writeFile(input, buffer);
    await new Promise((resolve, reject) => {
      const filters = [];
      const trimStart = Math.max(0, Number(edit.trimStart) || 0);
      const trimEnd = Math.max(0, Number(edit.trimEnd) || 0);
      const duration = trimEnd > trimStart ? trimEnd - trimStart : 0;
      if (edit.crop === 'square') filters.push('crop=min(iw\\,ih):min(iw\\,ih)');
      if (edit.crop === 'portrait') filters.push('crop=ih*9/16:ih');
      if (edit.crop === 'landscape') filters.push('crop=iw:iw*9/16');
      filters.push('scale=min(1280\\,iw):-2');
      const overlay = [edit.videoEmoji, edit.videoText].filter(Boolean).map(escapeFilterText).join('  ');
      if (overlay) filters.push(`drawtext=text='${overlay}':fontcolor=white:fontsize=48:borderw=3:bordercolor=black:x=(w-text_w)/2:y=h*0.78`);
      const ffmpegArgs = ['-y'];
      if (trimStart > 0) ffmpegArgs.push('-ss', String(trimStart));
      ffmpegArgs.push('-i', input);
      if (duration > 0) ffmpegArgs.push('-t', String(duration));
      ffmpegArgs.push('-vf', filters.join(','), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', output);
      const process = spawn(ffmpegPath, ffmpegArgs);
      let stderr = '';
      process.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      process.on('error', reject);
      process.on('close', (code) => code === 0 ? resolve() : reject(new Error(stderr.slice(-500) || 'Video compression failed')));
    });
    const compressed = await fs.readFile(output);
    return compressed.length < buffer.length ? { buffer: compressed, mimetype: 'video/mp4', originalName: `${path.parse(originalName || 'feed-video').name}.mp4` } : { buffer, mimetype: 'video/mp4', originalName };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
};

const isHtmlLikeFile = (mimetype = "", filename = "") => {
  const extension = String(filename || "").toLowerCase();
  return (
    /^(text\/html|application\/xhtml\+xml)$/i.test(String(mimetype)) ||
    /\.(html?|xhtml)$/i.test(extension)
  );
};

const validateFileTypeForResource = (mimetype = "", resourceType = "auto") => {
  if (resourceType === "image") return /^image\//.test(mimetype);
  if (resourceType === "video") return /^video\//.test(mimetype);
  if (resourceType === "raw") return !isHtmlLikeFile(mimetype);
  if (resourceType === "auto") {
    return (
      /^image\//.test(mimetype) ||
      /^video\//.test(mimetype) ||
      (!isHtmlLikeFile(mimetype) && !!mimetype)
    );
  }
  return false;
};

const isAdmin = async (user) => {
  if (user?.admin || ADMIN_EMAILS.has(String(user?.email || "").trim().toLowerCase())) return true;
  if (!db || !user?.uid) return false;
  const profile = await db.collection("users").doc(user.uid).get();
  return profile.exists && profile.data()?.admin === true;
};

const safeUploadName = (name = "attachment") => {
  const value = String(name).split(/[\\/]/).pop().replace(/[^a-zA-Z0-9._-]/g, "_");
  return value.replace(/^\.+/, "") || "attachment";
};

const validateMessageFile = (file) => {
  const mime = String(file.mimetype || "").toLowerCase();
  const sizeLimit = mime.startsWith("image/") ? 10 * 1024 * 1024 : mime.startsWith("video/") ? 100 * 1024 * 1024 : 25 * 1024 * 1024;
  if (file.size > sizeLimit) return `File exceeds the ${Math.round(sizeLimit / 1024 / 1024)} MB chat limit`;
  if (!mime.startsWith("image/") && !mime.startsWith("video/") && !MESSAGE_MIME_TYPES.has(mime)) return "Unsupported chat attachment type";
  if (isHtmlLikeFile(mime, file.originalname)) return "HTML files are not allowed";
  return null;
};

const canManageAssignments = async (groupId, uid) => {
  if (!db || !groupId || !uid) return false;
  const [group, member, permissions] = await Promise.all([
    db.collection('groups').doc(groupId).get(),
    db.collection('groups').doc(groupId).collection('members').doc(uid).get(),
    db.collection('groups').doc(groupId).collection('hubPermissions').doc(uid).get(),
  ]);
  if (!group.exists || !member.exists) return false;
  const data = group.data() || {};
  return data.ownerId === uid || (data.adminIds || []).includes(uid) || (permissions.data()?.permissions || []).includes('assignments');
};

const validateAssignmentFile = (file) => {
  const mime = String(file?.mimetype || '').toLowerCase();
  const limit = mime.startsWith('image/') ? 10 * 1024 * 1024 : 20 * 1024 * 1024;
  if (file.size > limit) return `Attachment exceeds the ${Math.round(limit / 1024 / 1024)} MB limit`;
  if (!mime.startsWith('image/') && !ASSIGNMENT_MIME_TYPES.has(mime)) return 'Choose a PDF or image attachment';
  if (isHtmlLikeFile(mime, file.originalname)) return 'HTML files are not allowed';
  return null;
};

uploadsRoutes.post("/message", authenticateFirebaseUser, upload.single("file"), async (req, res) => {
  try {
    const { targetType, targetId } = req.body || {};
    const viewOnce = req.body?.viewOnce === "true";
    if (!req.file || !targetId || !["conversation", "group"].includes(targetType)) return res.status(400).json({ error: "A valid chat target and file are required" });
    const invalid = validateMessageFile(req.file);
    if (invalid) return res.status(400).json({ error: invalid });
    if (viewOnce && (targetType !== "conversation" || !String(req.file.mimetype || "").toLowerCase().startsWith("image/"))) {
      return res.status(400).json({ error: "View-once attachments must be a single image in a direct conversation" });
    }
    if (targetType === "conversation") {
      const conversation = await db.collection("conversations").doc(targetId).get();
      const memberIds = conversation.data()?.memberIds;
      if (!conversation.exists || !memberIds?.includes(req.user.uid)) return res.status(403).json({ error: "You cannot post in this conversation" });
      if (viewOnce && !getOneToOneRecipientId(memberIds, req.user.uid)) return res.status(400).json({ error: "View-once images are only available in one-to-one chats" });
    } else {
      const member = await db.collection("groups").doc(targetId).collection("members").doc(req.user.uid).get();
      if (!member.exists) return res.status(403).json({ error: "You must join this group before sharing files" });
    }
    const result = await uploadFileToR2(
      req.file.buffer,
      viewOnce ? `unihelp/view-once/${targetId}` : `unihelp/messages/${targetType}/${targetId}/${req.user.uid}`,
      safeUploadName(req.file.originalname),
      req.file.mimetype
    );
    if (viewOnce) {
      const token = randomUUID();
      await db.collection("viewOnceUploads").doc(token).set({
        token,
        key: result.key,
        conversationId: targetId,
        senderId: req.user.uid,
        fileName: safeUploadName(req.file.originalname),
        mimeType: req.file.mimetype,
        size: req.file.size,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        createdAt: new Date(),
      });
      return res.status(201).json({ token, fileName: safeUploadName(req.file.originalname), mimeType: req.file.mimetype, uploadedSize: req.file.size });
    }
    return res.status(201).json({ url: result.url, secure_url: result.url, key: result.key, publicId: result.publicId, storageProvider: "r2", uploadedSize: req.file.size });
  } catch (error) {
    console.error("Chat attachment upload failed:", error);
    return res.status(500).json({ error: error.message || "Chat attachment upload failed" });
  }
});

uploadsRoutes.post('/assignment', authenticateFirebaseUser, upload.single('file'), async (req, res) => {
  try {
    const groupId = String(req.body?.groupId || '');
    if (!req.file || !groupId) return res.status(400).json({ error: 'A group and attachment are required' });
    if (!(await canManageAssignments(groupId, req.user.uid))) return res.status(403).json({ error: 'You cannot attach files to assignments in this group' });
    const invalid = validateAssignmentFile(req.file);
    if (invalid) return res.status(400).json({ error: invalid });
    const result = await uploadFileToR2(req.file.buffer, `unihelp/assignments/${groupId}/${req.user.uid}`, safeUploadName(req.file.originalname), req.file.mimetype);
    return res.status(201).json({ url: result.url, secure_url: result.url, key: result.key, publicId: result.publicId, storageProvider: 'r2', uploadedSize: req.file.size });
  } catch (error) {
    console.error('Assignment attachment upload failed:', error);
    return res.status(500).json({ error: error.message || 'Assignment attachment upload failed' });
  }
});

uploadsRoutes.post("/", authenticateFirebaseUser, upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No file provided" });

    const resourceType = ALLOWED_TYPES.has(req.body.resourceType) ? req.body.resourceType : "auto";
    const feature = ALLOWED_FOLDERS.has(req.body.feature) ? req.body.feature : "stories";
    if (feature === 'feed' && resourceType === 'video') {
      if (req.file.size > FEED_VIDEO_MAX_BYTES) return res.status(413).json({ error: 'Feed videos must be 100 MB or smaller' });
      const profileSnap = db ? await db.collection('users').doc(req.user.uid).get() : null;
      if (!isPremiumProfileActive(profileSnap?.exists ? profileSnap.data() : {})) return res.status(403).json({ error: 'Video posts require active Premium access' });
    }
    if (feature === "marketing" && !(await isAdmin(req.user))) {
      return res.status(403).json({ error: "Admin access required to upload marketing media" });
    }

    if (isHtmlLikeFile(req.file.mimetype, req.file.originalname) || !validateFileTypeForResource(req.file.mimetype, resourceType)) {
      return res.status(400).json({ error: "Invalid file type: html is not allowed" });
    }

    const prepared = feature === 'feed' && resourceType === 'video'
      ? await compressFeedVideo(req.file.buffer, req.file.originalname, req.body)
      : { buffer: req.file.buffer, mimetype: req.file.mimetype, originalName: req.file.originalname };
    const result = await uploadFileToR2(
      prepared.buffer,
      `unihelp/${feature}/${req.user.uid}`,
      prepared.originalName,
      prepared.mimetype
    );

    // Return the response structured like the Cloudinary response for backward compatibility
    res.status(201).json({
      url: result.url,
      secure_url: result.url,
      key: result.key,
      publicId: result.publicId,
      storageProvider: "r2",
      cloudinaryPublicId: result.publicId, // Allow frontend to fall back to this
      resourceType: result.resourceType,
      cloudinaryResourceType: result.resourceType
    });
  } catch (error) {
    console.error("R2 upload failed:", error);
    res.status(500).json({ error: error.message || "Upload failed" });
  }
});

uploadsRoutes.delete("/", authenticateFirebaseUser, async (req, res) => {
  const key = req.body?.key;
  const profilePrefix = `unihelp/profile/${req.user.uid}/`;
  const isProfileKey = typeof key === "string" && key.startsWith(profilePrefix);
  const isMarketingKey = typeof key === "string" && key.startsWith("unihelp/marketing/");

  if (typeof key !== "string" || key.includes("..") || key.includes("\\")) {
    return res.status(400).json({ error: "Invalid media key" });
  }
  if (!isProfileKey && !isMarketingKey) {
    return res.status(400).json({ error: "Unsupported media key" });
  }
  if (isMarketingKey && !(await isAdmin(req.user))) {
    return res.status(403).json({ error: "Admin access required to delete marketing media" });
  }

  try {
    const deleted = await deleteFileFromR2(key);
    if (!deleted) return res.status(500).json({ error: "Failed to delete media from R2" });
    return res.status(200).json({ success: true });
  } catch (error) {
    console.error("R2 media deletion failed:", error);
    return res.status(500).json({ error: error.message || "Failed to delete media from R2" });
  }
});

uploadsRoutes.delete('/assignment', authenticateFirebaseUser, async (req, res) => {
  const key = String(req.body?.key || '');
  const prefix = 'unihelp/assignments/';
  if (!key.startsWith(prefix) || key.includes('..') || key.includes('\\')) return res.status(400).json({ error: 'Invalid assignment attachment key' });
  const [, , groupId] = key.split('/');
  if (!(await canManageAssignments(groupId, req.user.uid))) return res.status(403).json({ error: 'You cannot delete this assignment attachment' });
  try {
    const deleted = await deleteFileFromR2(key);
    if (!deleted) return res.status(500).json({ error: 'Failed to delete assignment attachment' });
    return res.status(200).json({ success: true });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to delete assignment attachment' });
  }
});

export default uploadsRoutes;
