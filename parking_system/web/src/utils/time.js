import { DISPLAY_TZ } from "../config.js";

const partsFormatterCache = new Map();

function getPartsFormatter(tz) {
  if (!partsFormatterCache.has(tz)) {
    partsFormatterCache.set(
      tz,
      new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
    );
  }
  return partsFormatterCache.get(tz);
}

function getZonedParts(date, tz) {
  const parts = getPartsFormatter(tz).formatToParts(date);
  const map = {};
  for (const p of parts) {
    if (p.type !== "literal") {
      map[p.type] = Number(p.value);
    }
  }
  return map;
}

function getTimeZoneOffsetMs(epochMs, tz) {
  const roundedSecMs = Math.floor(epochMs / 1000) * 1000;
  const p = getZonedParts(new Date(roundedSecMs), tz);
  const asUtcMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtcMs - roundedSecMs;
}

function parseUtcDate(isoStr) {
  if (typeof isoStr !== "string" || !isoStr.trim()) return null;
  const d = new Date(isoStr);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatLocalDateTime(isoStr, tz = DISPLAY_TZ, includeSeconds = false) {
  const d = parseUtcDate(isoStr);
  if (!d) return "—";
  const p = getZonedParts(d, tz);
  const pad = (n) => String(n).padStart(2, "0");
  const datePart = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  const timePart = includeSeconds
    ? `${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`
    : `${pad(p.hour)}:${pad(p.minute)}`;
  const tzLabel = tz === "Asia/Kolkata" ? "IST" : tz;
  return `${datePart} ${timePart} ${tzLabel}`;
}

export function formatLocalTimeOnly(isoStr, tz = DISPLAY_TZ) {
  const d = parseUtcDate(isoStr);
  if (!d) return "—";
  const p = getZonedParts(d, tz);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

export function formatTimeWindow(startIso, endIso, tz = DISPLAY_TZ) {
  const s = parseUtcDate(startIso);
  const e = parseUtcDate(endIso);
  if (!s || !e) return "—";
  const sp = getZonedParts(s, tz);
  const ep = getZonedParts(e, tz);
  const pad = (n) => String(n).padStart(2, "0");
  const sameDay = sp.year === ep.year && sp.month === ep.month && sp.day === ep.day;
  if (sameDay) {
    return `${pad(sp.hour)}:${pad(sp.minute)}–${pad(ep.hour)}:${pad(ep.minute)}`;
  }
  return `${pad(sp.month)}-${pad(sp.day)} ${pad(sp.hour)}:${pad(sp.minute)}–${pad(ep.month)}-${pad(ep.day)} ${pad(ep.hour)}:${pad(ep.minute)}`;
}

export function zonedInputToUtcIso(dateStr, timeStr, tz = DISPLAY_TZ) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ""))) {
    throw new Error(`Invalid date string: ${dateStr}`);
  }
  if (!/^\d{2}:\d{2}(:\d{2})?$/.test(String(timeStr || ""))) {
    throw new Error(`Invalid time string: ${timeStr}`);
  }
  const [year, month, day] = dateStr.split("-").map(Number);
  const [hour, minute, second = 0] = timeStr.split(":").map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new Error("Date or time component out of range.");
  }
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  const offset1 = getTimeZoneOffsetMs(utcGuess, tz);
  const candidate = utcGuess - offset1;
  const offset2 = getTimeZoneOffsetMs(candidate, tz);
  return new Date(utcGuess - offset2).toISOString();
}

export function utcIsoToZonedInputs(isoStr, tz = DISPLAY_TZ) {
  const d = parseUtcDate(isoStr);
  if (!d) return { date: "", time: "" };
  const p = getZonedParts(d, tz);
  const pad = (n) => String(n).padStart(2, "0");
  return {
    date: `${p.year}-${pad(p.month)}-${pad(p.day)}`,
    time: `${pad(p.hour)}:${pad(p.minute)}`,
  };
}

export function addDaysToDateString(dateStr, days) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ""))) {
    throw new Error(`Invalid date string: ${dateStr}`);
  }
  const [y, m, d] = dateStr.split("-").map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + Number(days || 0)));
  const pad = (n) => String(n).padStart(2, "0");
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
}

export function localDateHhmmToUtcIso(dateStr, timeStr, tz = DISPLAY_TZ) {
  const clean = String(timeStr || "").trim();
  if (clean === "24:00") {
    return zonedInputToUtcIso(addDaysToDateString(dateStr, 1), "00:00", tz);
  }
  return zonedInputToUtcIso(dateStr, clean, tz);
}

export function getZonedTodayString(tz = DISPLAY_TZ, nowMs = Date.now()) {
  const p = getZonedParts(new Date(nowMs), tz);
  const pad = (n) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function formatUtcIsoToZonedDate(isoStr, tz = DISPLAY_TZ) {
  const d = parseUtcDate(isoStr);
  if (!d) return "";
  const p = getZonedParts(d, tz);
  const pad = (n) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

function clipSpansToWindow(spans = [], dayStartMs, dayEndMs, spanMs) {
  const segments = [];
  let totalMs = 0;
  for (const raw of spans) {
    const s = Date.parse(raw.start);
    const e = Date.parse(raw.end);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) continue;
    const cs = Math.max(dayStartMs, s);
    const ce = Math.min(dayEndMs, e);
    if (ce > cs) {
      totalMs += ce - cs;
      segments.push({
        leftPct: ((cs - dayStartMs) / spanMs) * 100,
        widthPct: ((ce - cs) / spanMs) * 100,
      });
    }
  }
  return { segments, totalMs };
}

export function build14DayScheduleStrip(
  availableIntervals = [],
  busyPeriods = [],
  tz = DISPLAY_TZ
) {
  const startDay = getZonedTodayString(tz);
  const days = [];
  for (let i = 0; i < 14; i += 1) {
    const dateStr = addDaysToDateString(startDay, i);
    const dayStartMs = Date.parse(localDateHhmmToUtcIso(dateStr, "00:00", tz));
    const dayEndMs = Date.parse(localDateHhmmToUtcIso(dateStr, "24:00", tz));
    const spanMs = Math.max(1, dayEndMs - dayStartMs);

    const avail = clipSpansToWindow(availableIntervals, dayStartMs, dayEndMs, spanMs);
    const busy = clipSpansToWindow(busyPeriods, dayStartMs, dayEndMs, spanMs);
    const hours = (avail.totalMs / 3600000).toFixed(1).replace(/\.0$/, "");
    days.push({
      dateStr,
      shortDate: dateStr.slice(5),
      hoursLabel: `${hours}h`,
      segments: avail.segments,
      busySegments: busy.segments,
    });
  }
  return days;
}
