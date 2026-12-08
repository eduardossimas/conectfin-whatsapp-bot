import assert from "node:assert/strict";
import test from "node:test";
import { addDaysToDateKey, getCalendarDateKey } from "../services/reminder-date-utils.js";

test("keeps database date-only values in their calendar date", () => {
  assert.equal(getCalendarDateKey("2026-12-10", "America/Sao_Paulo"), "2026-12-10");
  assert.equal(getCalendarDateKey("2026-12-10T00:00:00.000Z", "America/Sao_Paulo"), "2026-12-10");
});

test("converts timestamps using the configured timezone", () => {
  assert.equal(getCalendarDateKey(new Date("2026-12-10T02:00:00.000Z"), "America/Sao_Paulo"), "2026-12-09");
});

test("adds calendar days without timezone drift", () => {
  assert.equal(addDaysToDateKey("2026-12-07", 3), "2026-12-10");
  assert.equal(addDaysToDateKey("2026-12-31", 1), "2027-01-01");
});

test("rejects invalid date-only values", () => {
  assert.equal(getCalendarDateKey("2026-02-30", "America/Sao_Paulo"), null);
});
