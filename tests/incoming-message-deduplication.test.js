import assert from "node:assert/strict";
import test from "node:test";
import { isDuplicateIncomingMessage } from "../services/incoming-message-deduplication.js";

test("ignores a repeated provider message ID from the same sender", () => {
  const sender = "dedupe-sender-1";
  const messageId = "provider-message-1";

  assert.equal(isDuplicateIncomingMessage(sender, messageId, 1000), false);
  assert.equal(isDuplicateIncomingMessage(sender, messageId, 1001), true);
});

test("does not suppress another sender or a new message after expiry", () => {
  const messageId = "provider-message-2";

  assert.equal(isDuplicateIncomingMessage("dedupe-sender-2", messageId, 2000), false);
  assert.equal(isDuplicateIncomingMessage("dedupe-sender-3", messageId, 2001), false);
  assert.equal(isDuplicateIncomingMessage("dedupe-sender-2", messageId, 2000 + 86400001), false);
});

test("does not suppress messages without a provider ID", () => {
  assert.equal(isDuplicateIncomingMessage("dedupe-sender-4", null, 3000), false);
  assert.equal(isDuplicateIncomingMessage("dedupe-sender-4", null, 3001), false);
});
