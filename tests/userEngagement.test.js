import test from 'node:test';
import assert from 'node:assert/strict';

import { canSendInactiveReminder, getLastActivityMs, isInactiveForDays } from '../utils/userEngagement.js';

const now = Date.parse('2026-12-05T12:00:00.000Z');
const daysAgo = (days) => new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
const authUser = (overrides = {}) => ({
  disabled: false,
  metadata: { creationTime: daysAgo(180), lastSignInTime: daysAgo(45) },
  ...overrides,
});

test('last activity uses the newest auth sign-in or app activity', () => {
  assert.equal(getLastActivityMs(authUser(), { lastActiveAt: daysAgo(2) }), Date.parse(daysAgo(2)));
});

test('inactive means no sign-in or app activity in the last 30 days', () => {
  assert.equal(isInactiveForDays(authUser(), {}, now), true);
  assert.equal(isInactiveForDays(authUser({ metadata: { creationTime: daysAgo(100), lastSignInTime: daysAgo(4) } }), {}, now), false);
  assert.equal(isInactiveForDays(authUser({ metadata: { creationTime: daysAgo(4), lastSignInTime: null } }), {}, now), false);
  assert.equal(isInactiveForDays(authUser({ disabled: true }), {}, now), false);
  assert.equal(isInactiveForDays(authUser(), { blocked: true }, now), false);
});

test('inactive reminder cooldown suppresses repeats for 30 days', () => {
  assert.equal(canSendInactiveReminder(authUser(), {}, now), true);
  assert.equal(canSendInactiveReminder(authUser(), { admin: true }, now), false);
  assert.equal(canSendInactiveReminder(authUser(), { inactiveReminderSentAt: daysAgo(10) }, now), false);
  assert.equal(canSendInactiveReminder(authUser(), { inactiveReminderSentAt: daysAgo(31) }, now), true);
});
