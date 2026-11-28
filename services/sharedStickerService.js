import { createHash } from 'node:crypto';
import { admin, db } from '../firebase/firebaseAdmin.js';
import { deleteFileFromR2, getR2PublicUrl, putFileToR2 } from './storage/r2.js';

export const SHARED_STICKER_LIMITS = { maxBytes: Number(process.env.SHARED_STICKER_MAX_BYTES || 300 * 1024), maxDimension: Number(process.env.SHARED_STICKER_MAX_DIMENSION || 512), graceMs: Number(process.env.STICKER_DELETE_GRACE_DAYS || 7) * 86400000 };
const objects = () => db.collection('stickerObjects');
const audit = () => db.collection('stickerStorageAudit');
const isHash = (value) => /^[a-f0-9]{64}$/.test(String(value || ''));

// The app creates WebP. Checking the RIFF container here prevents MIME spoofing
// and gets its canvas size without a native image-processing dependency.
const webpDimensions = (buffer) => {
  if (buffer.length < 30 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') throw new Error('Sticker content must be a valid WebP image.');
  const type = buffer.toString('ascii', 12, 16);
  if (type === 'VP8X') return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
  if (type === 'VP8 ') { if (buffer.length < 30 || buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) throw new Error('Invalid WebP image.'); return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff }; }
  if (type === 'VP8L') { if (buffer.length < 25 || buffer[20] !== 0x2f) throw new Error('Invalid WebP image.'); const bits = buffer.readUInt32LE(21); return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }; }
  throw new Error('Unsupported WebP image.');
};

const publicSticker = (item) => ({ id: item.contentHash, contentHash: item.contentHash, storageKey: item.storageKey, assetUrl: item.assetUrl, thumbnailUrl: item.assetUrl, mimeType: item.mimeType, fileSize: Number(item.fileSize), width: Number(item.width), height: Number(item.height), type: 'image', isAnimated: false, name: item.name || 'Sticker', editor: null });

export async function shareStickerObject(uid, file, name = '') {
  if (!file?.buffer) throw new Error('Sticker image is required.');
  if (file.size > SHARED_STICKER_LIMITS.maxBytes) throw new Error('Sticker exceeds the 300 KB sharing limit.');
  if (file.mimetype !== 'image/webp') throw new Error('Only optimized WebP stickers can be shared.');
  const { width, height } = webpDimensions(file.buffer);
  if (!width || !height || width > SHARED_STICKER_LIMITS.maxDimension || height > SHARED_STICKER_LIMITS.maxDimension) throw new Error('Sticker dimensions must not exceed 512 × 512.');
  const contentHash = createHash('sha256').update(file.buffer).digest('hex');
  const ref = objects().doc(contentHash); const storageKey = `stickers/${contentHash.slice(0, 2)}/${contentHash}.webp`;
  const existing = await ref.get();
  if (existing.exists && existing.data().deletionStatus === 'active') return { ...publicSticker(existing.data()), duplicate: true };
  await db.runTransaction(async (tx) => {
    const current = await tx.get(ref);
    if (current.exists && current.data().deletionStatus === 'active') return;
    tx.set(ref, { contentHash, storageKey, mimeType: 'image/webp', fileSize: file.size, width, height, ownerId: uid, name: String(name || 'Sticker').slice(0, 80), referenceCount: 0, deletionStatus: 'uploading', uploadLeaseExpiresAt: admin.firestore.Timestamp.fromMillis(Date.now() + 60 * 60 * 1000), createdAt: admin.firestore.FieldValue.serverTimestamp(), lastReferencedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
  });
  await putFileToR2(file.buffer, storageKey, 'image/webp');
  await ref.set({ assetUrl: getR2PublicUrl(storageKey), deletionStatus: 'active', uploadLeaseExpiresAt: admin.firestore.FieldValue.delete(), uploadedAt: admin.firestore.FieldValue.serverTimestamp(), lastReferencedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
  const saved = (await ref.get()).data();
  await audit().add({ action: 'uploaded', contentHash, uid, createdAt: admin.firestore.FieldValue.serverTimestamp() });
  return { ...publicSticker(saved), duplicate: false };
}

export async function getSharedSticker(contentHash) { if (!isHash(contentHash)) return null; const doc = await objects().doc(contentHash).get(); return doc.exists && doc.data().deletionStatus === 'active' ? publicSticker(doc.data()) : null; }
export async function addStickerMessageReference(contentHash) { if (!isHash(contentHash)) return; await objects().doc(contentHash).set({ referenceCount: admin.firestore.FieldValue.increment(1), lastReferencedAt: admin.firestore.FieldValue.serverTimestamp(), deletionStatus: 'active', pendingDeletionAt: admin.firestore.FieldValue.delete() }, { merge: true }); }
export async function removeStickerMessageReference(contentHash) {
  if (!isHash(contentHash)) return;
  await db.runTransaction(async (tx) => { const ref = objects().doc(contentHash); const doc = await tx.get(ref); if (!doc.exists) return; const next = Math.max(0, Number(doc.data().referenceCount || 0) - 1); tx.update(ref, next ? { referenceCount: next, lastReferencedAt: admin.firestore.FieldValue.serverTimestamp() } : { referenceCount: 0, deletionStatus: 'pending_deletion', pendingDeletionAt: admin.firestore.Timestamp.fromMillis(Date.now() + SHARED_STICKER_LIMITS.graceMs) }); });
}
export async function collectExpiredStickers(now = Date.now()) {
  const expired = await objects().where('deletionStatus', '==', 'pending_deletion').where('pendingDeletionAt', '<=', admin.firestore.Timestamp.fromMillis(now)).limit(100).get(); let deleted = 0;
  for (const doc of expired.docs) { const item = doc.data(); if (Number(item.referenceCount || 0) > 0) { await doc.ref.update({ deletionStatus: 'active', pendingDeletionAt: admin.firestore.FieldValue.delete() }); continue; } const removed = await deleteFileFromR2(item.storageKey); if (removed) { await doc.ref.update({ deletionStatus: 'deleted', deletedAt: admin.firestore.FieldValue.serverTimestamp() }); await audit().add({ action: 'deleted', contentHash: item.contentHash, createdAt: admin.firestore.FieldValue.serverTimestamp() }); deleted += 1; } else await audit().add({ action: 'delete_failed', contentHash: item.contentHash, createdAt: admin.firestore.FieldValue.serverTimestamp() }); }
  // If R2 succeeded but the process died before activating metadata, reclaim
  // only an expired upload lease; active uploads are never touched.
  const abandoned = await objects().where('deletionStatus', '==', 'uploading').where('uploadLeaseExpiresAt', '<=', admin.firestore.Timestamp.fromMillis(now)).limit(100).get();
  for (const doc of abandoned.docs) { const item = doc.data(); const removed = await deleteFileFromR2(item.storageKey); if (removed) { await doc.ref.update({ deletionStatus: 'deleted', deletedAt: admin.firestore.FieldValue.serverTimestamp() }); await audit().add({ action: 'abandoned_upload_deleted', contentHash: item.contentHash, createdAt: admin.firestore.FieldValue.serverTimestamp() }); deleted += 1; } }
  return { deleted, inspected: expired.size + abandoned.size };
}
