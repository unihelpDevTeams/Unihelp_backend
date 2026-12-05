const timestampMs = (value) => {
  if (!value) return null;
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (typeof value.toDate === 'function') return value.toDate().getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
};

export const getLastActivityMs = (authUser = {}, profile = {}) => {
  const values = [
    authUser.metadata?.lastSignInTime,
    profile.lastActiveAt,
    authUser.metadata?.creationTime,
  ].map(timestampMs).filter((value) => value !== null);
  return values.length ? Math.max(...values) : null;
};

export const isInactiveForDays = (authUser, profile = {}, now = Date.now(), days = 30) => {
  if (!authUser || authUser.disabled || profile.blocked) return false;
  const lastActivity = getLastActivityMs(authUser, profile);
  return lastActivity !== null && lastActivity <= now - days * 24 * 60 * 60 * 1000;
};

export const canSendInactiveReminder = (authUser, profile = {}, now = Date.now(), cooldownDays = 30) => {
  if (profile.admin || !isInactiveForDays(authUser, profile, now)) return false;
  const lastReminder = timestampMs(profile.inactiveReminderSentAt);
  return lastReminder === null || lastReminder <= now - cooldownDays * 24 * 60 * 60 * 1000;
};
