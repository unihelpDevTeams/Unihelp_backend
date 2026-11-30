import { db } from '../firebase/firebaseAdmin.js';

const clean = (value, limit = 240) => String(value || '').trim().slice(0, limit);
const TYPE_CONFIG = {
  schedule: { collection: 'schedules', label: 'Class update', title: (data) => data.title, description: (data) => `${data.courseCode ? `${data.courseCode} · ` : ''}${data.venue || 'Class schedule'}` },
  announcement: { collection: 'hubAnnouncements', label: 'Group update', title: (data) => data.title, description: (data) => data.description },
  assignment: { collection: 'assignments', label: 'Assignment', title: (data) => data.title, description: (data) => data.description },
  attendance: { collection: 'attendanceSessions', label: 'Attendance', title: (data) => data.title, description: () => 'Attendance session' },
  table: { collection: 'sharedTables', label: 'Shared table', title: (data) => data.title, description: (data) => (data.columns || []).slice(0, 3).join(' · ') },
};

export async function getShareableGroupHubItem({ groupId, itemId, itemType, userId } = {}) {
  const config = TYPE_CONFIG[itemType];
  if (!db || !config || !groupId || !itemId || !userId) throw Object.assign(new Error('Invalid shared group item'), { status: 400 });
  const groupRef = db.collection('groups').doc(String(groupId));
  const [group, member, item] = await Promise.all([
    groupRef.get(), groupRef.collection('members').doc(userId).get(), groupRef.collection(config.collection).doc(String(itemId)).get(),
  ]);
  if (!group.exists || !item.exists) throw Object.assign(new Error('This group item is no longer available'), { status: 404 });
  if (!member.exists) throw Object.assign(new Error('Join the group before sharing its updates'), { status: 403 });
  const data = item.data() || {};
  if (itemType === 'schedule' && data.status === 'cancelled') throw Object.assign(new Error('Cancelled classes cannot be shared'), { status: 400 });
  return {
    groupId: String(groupId), itemId: String(itemId), itemType,
    groupName: clean(group.data()?.name, 100) || 'UniHelp group',
    label: config.label, title: clean(config.title(data), 160) || config.label,
    description: clean(config.description(data), 240),
  };
}
