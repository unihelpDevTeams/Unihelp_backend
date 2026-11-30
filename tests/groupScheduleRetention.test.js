import test from 'node:test';
import assert from 'node:assert/strict';

import { getGroupScheduleExpiryDate, isGroupScheduleExpired } from '../utils/groupScheduleRetention.js';

const cutoff = new Date('2026-11-29T12:00:00.000Z');

test('cancelled schedules expire 24 hours after cancellation', () => {
  assert.equal(isGroupScheduleExpired({ status: 'cancelled', cancelledAt: new Date('2026-11-29T11:59:59.000Z') }, cutoff), true);
  assert.equal(isGroupScheduleExpired({ status: 'cancelled', cancelledAt: new Date('2026-11-29T12:00:01.000Z') }, cutoff), false);
});

test('legacy cancelled schedules use their last update time', () => {
  assert.equal(isGroupScheduleExpired({ status: 'cancelled', updatedAt: new Date('2026-11-29T11:00:00.000Z') }, cutoff), true);
  assert.equal(getGroupScheduleExpiryDate({ status: 'cancelled' }), null);
});

test('finished schedules expire 24 hours after their end time', () => {
  assert.equal(isGroupScheduleExpired({ status: 'scheduled', endAt: new Date('2026-11-29T11:59:59.000Z') }, cutoff), true);
  assert.equal(isGroupScheduleExpired({ status: 'scheduled', endAt: new Date('2026-11-29T12:00:01.000Z') }, cutoff), false);
});

test('schedules without an end time expire 24 hours after their start time', () => {
  assert.equal(isGroupScheduleExpired({ status: 'scheduled', startAt: new Date('2026-11-29T11:00:00.000Z') }, cutoff), true);
  assert.equal(isGroupScheduleExpired({ status: 'scheduled', startAt: new Date('2026-11-29T13:00:00.000Z') }, cutoff), false);
});

test('cancelled schedules use cancellation time instead of an older end time', () => {
  assert.equal(isGroupScheduleExpired({
    status: 'cancelled',
    cancelledAt: new Date('2026-11-30T11:30:00.000Z'),
    endAt: new Date('2026-11-20T11:30:00.000Z'),
  }, cutoff), false);
});

test('schedules without a valid end or cancellation time are retained', () => {
  assert.equal(isGroupScheduleExpired({ status: 'scheduled' }, cutoff), false);
  assert.equal(isGroupScheduleExpired({ status: 'cancelled', cancelledAt: 'invalid' }, cutoff), false);
});