const MESSAGE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TRACKED_MESSAGES = 10000;
const processedMessages = new Map();

export function isDuplicateIncomingMessage(sender, messageId, now = Date.now()) {
  if (!sender || !messageId) return false;

  for (const [key, receivedAt] of processedMessages) {
    if (now - receivedAt <= MESSAGE_TTL_MS) break;
    processedMessages.delete(key);
  }

  const key = JSON.stringify([String(sender), String(messageId)]);
  if (processedMessages.has(key)) return true;

  processedMessages.set(key, now);
  while (processedMessages.size > MAX_TRACKED_MESSAGES) {
    processedMessages.delete(processedMessages.keys().next().value);
  }

  return false;
}
