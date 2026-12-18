import test from "node:test";
import assert from "node:assert/strict";
import {
  computeUsageWindow,
  computeValidationWindow,
  floorToFiveMinutes,
  formatShanghaiIso,
  normalizeUsageWindowDays,
  subtractShanghaiCalendarMonths,
} from "../src/time.mjs";

test("normalizeUsageWindowDays clamps to 1–90 and defaults invalid values to 7", () => {
  assert.equal(normalizeUsageWindowDays(undefined), 7);
  assert.equal(normalizeUsageWindowDays(null), 7);
  assert.equal(normalizeUsageWindowDays(""), 7);
  assert.equal(normalizeUsageWindowDays("not-a-number"), 7);
  assert.equal(normalizeUsageWindowDays("14"), 14);
  assert.equal(normalizeUsageWindowDays(3.9), 3);
  assert.equal(normalizeUsageWindowDays(0), 1);
  assert.equal(normalizeUsageWindowDays(-5), 1);
  assert.equal(normalizeUsageWindowDays(90), 90);
  assert.equal(normalizeUsageWindowDays(120), 90);
});

test("floorToFiveMinutes rounds down to the previous 5-minute boundary", () => {
  assert.equal(
    floorToFiveMinutes(Date.parse("2026-12-18T10:12:34+08:00")),
    Date.parse("2026-12-18T10:10:00+08:00"),
  );
  assert.equal(
    floorToFiveMinutes(Date.parse("2026-12-18T10:15:00+08:00")),
    Date.parse("2026-12-18T10:15:00+08:00"),
  );
});

test("computeUsageWindow uses completed 5-minute boundaries and a 7-day default", () => {
  const window = computeUsageWindow(
    Date.parse("2026-12-18T10:12:34+08:00"),
  );

  assert.equal(window.requestedDays, 7);
  assert.equal(window.effectiveDays, 7);
  assert.equal(window.clamped, false);
  assert.equal(window.startTime, "2026-12-11T10:05:00+08:00");
  assert.equal(window.endTime, "2026-12-18T10:05:00+08:00");
  assert.equal(window.endDisplay, "12-18 10:05");
});

test("computeUsageWindow aligns exact boundaries conservatively", () => {
  const window = computeUsageWindow(
    Date.parse("2026-12-18T10:05:00+08:00"),
    1,
  );

  assert.equal(window.startTime, "2026-12-17T10:00:00+08:00");
  assert.equal(window.endTime, "2026-12-18T10:00:00+08:00");
});

test("computeUsageWindow shortens requests that exceed the recent 3 calendar months", () => {
  const window = computeUsageWindow(
    Date.parse("2026-05-10T10:00:00+08:00"),
    90,
  );

  assert.equal(window.requestedDays, 90);
  assert.equal(window.effectiveDays, 89);
  assert.equal(window.clamped, true);
  assert.equal(window.startTime, "2026-02-10T10:00:00+08:00");
  assert.equal(window.endTime, "2026-05-10T09:55:00+08:00");
});

test("subtractShanghaiCalendarMonths clamps month-end dates in Beijing time", () => {
  assert.equal(
    formatShanghaiIso(
      subtractShanghaiCalendarMonths(
        Date.parse("2026-05-31T12:00:00+08:00"),
        3,
      ),
    ),
    "2026-02-28T12:00:00+08:00",
  );
  assert.equal(
    formatShanghaiIso(
      subtractShanghaiCalendarMonths(
        Date.parse("2024-05-31T12:00:00+08:00"),
        3,
      ),
    ),
    "2024-02-29T12:00:00+08:00",
  );
  assert.equal(
    formatShanghaiIso(
      subtractShanghaiCalendarMonths(
        Date.parse("2026-01-31T08:30:00+08:00"),
        1,
      ),
    ),
    "2025-12-31T08:30:00+08:00",
  );
});

test("formatShanghaiIso handles UTC date rollover", () => {
  assert.equal(
    formatShanghaiIso(Date.parse("2026-12-17T16:05:00Z")),
    "2026-12-18T00:05:00+08:00",
  );
});

test("computeValidationWindow returns the latest completed 5-minute interval", () => {
  const window = computeValidationWindow(
    Date.parse("2026-12-18T10:12:34+08:00"),
  );

  assert.equal(window.startTime, "2026-12-18T10:00:00+08:00");
  assert.equal(window.endTime, "2026-12-18T10:05:00+08:00");
  assert.equal(window.endMs - window.startMs, 5 * 60 * 1000);
});

