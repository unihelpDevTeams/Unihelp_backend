const toDate = (value) => {
  if (value?.toDate instanceof Function) return value.toDate();
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (value == null) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

export function getGroupScheduleExpiryDate(schedule = {}) {
  if (schedule.status === 'cancelled') {
    return toDate(schedule.cancelledAt) || toDate(schedule.updatedAt);
  }
  return toDate(schedule.endAt) || toDate(schedule.startAt);
}

export function isGroupScheduleExpired(schedule, cutoff) {
  const expiresAt = getGroupScheduleExpiryDate(schedule);
  const cutoffDate = toDate(cutoff);
  return Boolean(expiresAt && cutoffDate && expiresAt <= cutoffDate);
}