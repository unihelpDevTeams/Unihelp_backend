import { Timestamp } from 'firebase-admin/firestore';

import { db } from '../firebase/firebaseAdmin.js';
import { isGroupScheduleExpired } from '../utils/groupScheduleRetention.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 250;
const DELETE_BATCH_SIZE = 400;

const deleteExpiredSchedules = async (baseQuery, cutoff) => {
  let cursor = null;
  let scanned = 0;
  let removed = 0;

  while (true) {
    let pageQuery = baseQuery.limit(PAGE_SIZE);
    if (cursor) pageQuery = pageQuery.startAfter(cursor);
    const snapshot = await pageQuery.get();
    if (snapshot.empty) break;

    scanned += snapshot.size;
    const expiredDocs = snapshot.docs.filter((scheduleDoc) => {
      const groupRef = scheduleDoc.ref.parent.parent;
      return groupRef?.parent?.id === 'groups' && isGroupScheduleExpired(scheduleDoc.data(), cutoff);
    });

    for (let index = 0; index < expiredDocs.length; index += DELETE_BATCH_SIZE) {
      const batch = db.batch();
      expiredDocs.slice(index, index + DELETE_BATCH_SIZE).forEach((scheduleDoc) => batch.delete(scheduleDoc.ref));
      await batch.commit();
      removed += Math.min(DELETE_BATCH_SIZE, expiredDocs.length - index);
    }

    cursor = snapshot.docs[snapshot.docs.length - 1];
    if (snapshot.size < PAGE_SIZE) break;
  }

  return { scanned, removed };
};

export async function cleanupExpiredGroupSchedules(now = new Date()) {
  if (!db) return { removed: 0, scanned: 0, skipped: 'firebase-unavailable' };

  const cutoff = new Date(now.getTime() - DAY_MS);
  const cutoffTimestamp = Timestamp.fromDate(cutoff);
  const cancelled = await deleteExpiredSchedules(
    db.collectionGroup('schedules').where('status', '==', 'cancelled'),
    cutoff
  );
  const finished = await deleteExpiredSchedules(
    db.collectionGroup('schedules').where('endAt', '<=', cutoffTimestamp),
    cutoff
  );
  const missingEndTime = await deleteExpiredSchedules(
    db.collectionGroup('schedules').where('endAt', '==', null),
    cutoff
  );

  return {
    removed: cancelled.removed + finished.removed + missingEndTime.removed,
    scanned: cancelled.scanned + finished.scanned + missingEndTime.scanned,
  };
}