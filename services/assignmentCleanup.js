import { Timestamp } from 'firebase-admin/firestore';

import { db } from '../firebase/firebaseAdmin.js';
import { deleteFileFromR2 } from './storage/r2.js';

// Keep a small post-deadline window so members can still re-open an assignment,
// then remove both the document and its R2 object. This is deliberately server
// side; client-side timers cannot guarantee storage cleanup.
const RETENTION_MS = 6 * 60 * 60 * 1000;
const PAGE_SIZE = 200;

export async function cleanupExpiredAssignments(now = new Date()) {
  if (!db) return { scanned: 0, removed: 0, attachmentsDeleted: 0, skipped: 'firebase-unavailable' };

  const cutoff = Timestamp.fromDate(new Date(now.getTime() - RETENTION_MS));
  const snapshot = await db.collectionGroup('assignments').where('dueAt', '<=', cutoff).limit(PAGE_SIZE).get();
  let removed = 0;
  let attachmentsDeleted = 0;

  for (const assignment of snapshot.docs) {
    const groupRef = assignment.ref.parent.parent;
    if (groupRef?.parent?.id !== 'groups') continue;
    const attachment = assignment.data()?.attachment;
    const key = typeof attachment?.key === 'string' ? attachment.key : '';
    // Do not delete the Firestore record until its attachment is gone; a later
    // scheduler run can retry transient R2 failures without leaking the object.
    if (key) {
      const deleted = await deleteFileFromR2(key);
      if (!deleted) continue;
      attachmentsDeleted += 1;
    }
    await assignment.ref.delete();
    removed += 1;
  }

  return { scanned: snapshot.size, removed, attachmentsDeleted };
}
