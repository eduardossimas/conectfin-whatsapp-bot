import assert from "node:assert/strict";
import test from "node:test";
import { createOneTimeNotificationGuard } from "../services/one-time-notification-guard.js";

test("sends a notice only once per contact until cleared", async () => {
  const guard = createOneTimeNotificationGuard();
  let sendCount = 0;
  const send = async () => {
    sendCount += 1;
  };

  assert.equal(await guard.sendOnce("+15559990001", send), true);
  assert.equal(await guard.sendOnce("+1 (555) 999-0001", send), false);
  assert.equal(sendCount, 1);

  guard.clear("+15559990001");
  assert.equal(await guard.sendOnce("+15559990001", send), true);
  assert.equal(sendCount, 2);
});

test("suppresses concurrent sends and permits retry after a failed send", async () => {
  const guard = createOneTimeNotificationGuard();
  let sendCount = 0;
  let finishSend;
  const pendingSend = new Promise((resolve) => {
    finishSend = resolve;
  });
  const firstSend = guard.sendOnce("+15559990001", async () => {
    sendCount += 1;
    await pendingSend;
  });

  assert.equal(await guard.sendOnce("+15559990001", async () => {
    sendCount += 1;
  }), false);
  finishSend();
  assert.equal(await firstSend, true);
  assert.equal(sendCount, 1);

  const failingGuard = createOneTimeNotificationGuard();
  await assert.rejects(
    failingGuard.sendOnce("+15559990001", async () => {
      throw new Error("Falha no envio");
    }),
    /Falha no envio/
  );
  assert.equal(await failingGuard.sendOnce("+15559990001", async () => {}), true);
});
