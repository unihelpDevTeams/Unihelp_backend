const PERMISSION_BY_TOOL = Object.freeze({
  schedule: "schedules",
  assignment: "assignments",
  announcement: "announcements",
  attendance: "attendance",
});

export function canSendGroupHubUpdate({ uid, recipientIds, group, memberIds, permissions, tool }) {
  const requiredPermission = PERMISSION_BY_TOOL[tool];
  if (!uid || !requiredPermission || !group || !Array.isArray(recipientIds) || !Array.isArray(memberIds)) {
    return false;
  }

  if (!memberIds.includes(uid) || recipientIds.includes(uid) || !recipientIds.every((id) => memberIds.includes(id))) {
    return false;
  }

  return group.ownerId === uid ||
    (Array.isArray(group.adminIds) && group.adminIds.includes(uid)) ||
    (Array.isArray(permissions) && permissions.includes(requiredPermission));
}