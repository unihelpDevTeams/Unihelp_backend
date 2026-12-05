import test from 'node:test';
import assert from 'node:assert/strict';

import { canRedeemViewOnceImage, isValidViewOnceAttachment } from '../routes/chat.js';
import { getOneToOneRecipientId } from '../utils/chatPrivacy.js';

const validAttachment = { mimeType: 'image/jpeg', viewOnceToken: 'staged-token' };

const makeMessage = (overrides = {}) => ({
  viewOnce: true,
  senderId: 'sender',
  viewOnceOpenedBy: {},
  ...overrides,
});

const makeMedia = (overrides = {}) => ({
  key: 'unihelp/view-once/private-object.jpg',
  recipientIds: ['recipient'],
  expiresAt: new Date('2026-12-05T12:00:00.000Z'),
  ...overrides,
});

test('view-once uploads require exactly one staged image', () => {
  assert.equal(isValidViewOnceAttachment([validAttachment]), true);
  assert.equal(isValidViewOnceAttachment([]), false);
  assert.equal(isValidViewOnceAttachment([validAttachment, validAttachment]), false);
  assert.equal(isValidViewOnceAttachment([{ ...validAttachment, mimeType: 'video/mp4' }]), false);
  assert.equal(isValidViewOnceAttachment([{ mimeType: 'image/png' }]), false);
});

test('view-once messages have exactly one recipient in a one-to-one chat', () => {
  assert.equal(getOneToOneRecipientId(['sender', 'recipient'], 'sender'), 'recipient');
  assert.equal(getOneToOneRecipientId(['sender', 'recipient'], 'recipient'), 'sender');
  assert.equal(getOneToOneRecipientId(['sender', 'recipient', 'other'], 'sender'), null);
  assert.equal(getOneToOneRecipientId(['sender', 'sender'], 'sender'), null);
  assert.equal(getOneToOneRecipientId(['recipient'], 'sender'), null);
});

test('only an unopened recipient can redeem before expiry', () => {
  const now = new Date('2026-12-05T11:00:00.000Z').getTime();
  assert.equal(canRedeemViewOnceImage(makeMessage(), makeMedia(), 'recipient', now), true);
  assert.equal(canRedeemViewOnceImage(makeMessage(), makeMedia(), 'sender', now), false);
  assert.equal(canRedeemViewOnceImage(makeMessage({ viewOnceOpenedBy: { recipient: true } }), makeMedia(), 'recipient', now), false);
  assert.equal(canRedeemViewOnceImage(makeMessage({ deleted: true }), makeMedia(), 'recipient', now), false);
  assert.equal(canRedeemViewOnceImage(makeMessage({ viewOnceExpired: true }), makeMedia(), 'recipient', now), false);
  assert.equal(canRedeemViewOnceImage(makeMessage(), makeMedia({ recipientIds: ['someone-else'] }), 'recipient', now), false);
  assert.equal(canRedeemViewOnceImage(makeMessage(), makeMedia(), 'recipient', new Date('2026-12-05T13:00:00.000Z').getTime()), false);
});
