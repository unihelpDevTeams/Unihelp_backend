import test from 'node:test';
import assert from 'node:assert/strict';

import { canSendGroupHubUpdate } from '../utils/groupHubNotificationAuth.js';

const baseInput = {
  uid: 'manager',
  recipientIds: ['member'],
  group: { ownerId: 'owner', adminIds: ['admin'] },
  memberIds: ['owner', 'admin', 'manager', 'member'],
  permissions: ['attendance'],
  tool: 'attendance',
};

test('group owner and admin can notify members about Hub updates', () => {
  assert.equal(canSendGroupHubUpdate({ ...baseInput, uid: 'owner', permissions: [] }), true);
  assert.equal(canSendGroupHubUpdate({ ...baseInput, uid: 'admin', permissions: [] }), true);
});

test('delegated attendance manager can notify group members', () => {
  assert.equal(canSendGroupHubUpdate(baseInput), true);
});

test('members without the matching permission cannot send Hub notifications', () => {
  assert.equal(canSendGroupHubUpdate({ ...baseInput, permissions: ['assignments'] }), false);
  assert.equal(canSendGroupHubUpdate({ ...baseInput, tool: 'unknown' }), false);
});

test('sender and recipients must belong to the group', () => {
  assert.equal(canSendGroupHubUpdate({ ...baseInput, uid: 'outsider' }), false);
  assert.equal(canSendGroupHubUpdate({ ...baseInput, recipientIds: ['outsider'] }), false);
  assert.equal(canSendGroupHubUpdate({ ...baseInput, recipientIds: ['manager', 'member'] }), false);
});