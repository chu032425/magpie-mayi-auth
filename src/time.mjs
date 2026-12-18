import {
  DAY_MS,
  DEFAULT_USAGE_WINDOW_DAYS,
  FIVE_MINUTES_MS,
  MAX_USAGE_WINDOW_DAYS,
  SHANGHAI_OFFSET_MS,
} from "./constants.mjs";

export function normalizeUsageWindowDays(value) {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_USAGE_WINDOW_DAYS;
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_USAGE_WINDOW_DAYS;
  return Math.min(
    MAX_USAGE_WINDOW_DAYS,
    Math.max(1, Math.trunc(numeric)),
  );
}

export function floorToFiveMinutes(timestampMs) {
  return Math.floor(timestampMs / FIVE_MINUTES_MS) * FIVE_MINUTES_MS;
}

function ceilToFiveMinutes(timestampMs) {
  return Math.ceil(timestampMs / FIVE_MINUTES_MS) * FIVE_MINUTES_MS;
}

function getShanghaiParts(timestampMs) {
  const shifted = new Date(timestampMs + SHANGHAI_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    millisecond: shifted.getUTCMilliseconds(),
  };
}

function daysInMonth(year, monthIndex) {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

export function subtractShanghaiCalendarMonths(timestampMs, months) {
  const parts = getShanghaiParts(timestampMs);
  const totalMonths = parts.year * 12 + parts.month - months;
  const year = Math.floor(totalMonths / 12);
  const month = ((totalMonths % 12) + 12) % 12;
  const day = Math.min(parts.day, daysInMonth(year, month));
  const shiftedAsUtc =
    Date.UTC(year, month, day, parts.hour, parts.minute, parts.second, parts.millisecond);
  return shiftedAsUtc - SHANGHAI_OFFSET_MS;
}

export function formatShanghaiIso(timestampMs) {
  const shifted = new Date(timestampMs + SHANGHAI_OFFSET_MS);
  return `${shifted.toISOString().slice(0, 19)}+08:00`;
}

export function formatShanghaiShort(timestampMs) {
  const shifted = new Date(timestampMs + SHANGHAI_OFFSET_MS);
  const iso = shifted.toISOString();
  return `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;
}

export function computeUsageWindow(nowMs, requestedDays) {
  const days = normalizeUsageWindowDays(requestedDays);
  const endMs = floorToFiveMinutes(nowMs - FIVE_MINUTES_MS);
  let startMs = endMs - days * DAY_MS;
  const minStartMs = subtractShanghaiCalendarMonths(nowMs, 3);
  let clamped = false;

  if (startMs < minStartMs) {
    startMs = ceilToFiveMinutes(minStartMs);
    clamped = true;
  }

  if (startMs >= endMs) {
    throw new RangeError("没有可查询的完整 5 分钟用量区间");
  }

  const effectiveDays = Math.max(
    1,
    Math.ceil((endMs - startMs) / DAY_MS),
  );

  return {
    requestedDays: days,
    effectiveDays,
    clamped,
    startMs,
    endMs,
    startTime: formatShanghaiIso(startMs),
    endTime: formatShanghaiIso(endMs),
    endDisplay: formatShanghaiShort(endMs),
  };
}

export function computeValidationWindow(nowMs) {
  const endMs = floorToFiveMinutes(nowMs - FIVE_MINUTES_MS);
  const startMs = endMs - FIVE_MINUTES_MS;
  return {
    startMs,
    endMs,
    startTime: formatShanghaiIso(startMs),
    endTime: formatShanghaiIso(endMs),
  };
}
