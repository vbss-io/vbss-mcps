const LAG_DAYS = 3;
const DAY_MS = 86400000;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})/;

export function resolveTimezone(raw, envName = "MONGO_TIMEZONE") {
  const timezone = raw === undefined || raw.trim() === "" ? "UTC" : raw.trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new Error(`${envName} "${timezone}" is not a valid IANA time zone`);
  }
  return timezone;
}

function zonedParts(instant, timezone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  return Object.fromEntries(
    parts.filter((part) => part.type !== "literal").map((part) => [part.type, Number(part.value)])
  );
}

function offsetMs(instantMs, timezone) {
  const p = zonedParts(new Date(instantMs), timezone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(instantMs / 1000) * 1000;
}

function pad(value) {
  return String(value).padStart(2, "0");
}

export function todayIn(now, timezone) {
  const p = zonedParts(now, timezone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function parseDay(value, label) {
  const match = typeof value === "string" ? DATE_PATTERN.exec(value) : null;
  if (!match) throw new Error(`${label} must be an ISO date (YYYY-MM-DD), got "${value}"`);
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  const text = `${year}-${month}-${day}`;
  if (date.toISOString().slice(0, 10) !== text) {
    throw new Error(`${label} is not a valid calendar date: "${value}"`);
  }
  return text;
}

export function addDays(day, amount) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

export function monthStart(day) {
  return `${day.slice(0, 7)}-01`;
}

export function monthEnd(day) {
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

function localDay(instantMs, timezone) {
  return todayIn(new Date(instantMs), timezone);
}

export function startOfDay(day, timezone) {
  const guess = new Date(`${day}T00:00:00Z`).getTime();
  const offsets = new Set([
    offsetMs(guess - DAY_MS, timezone),
    offsetMs(guess, timezone),
    offsetMs(guess + DAY_MS, timezone),
  ]);
  const candidates = [...offsets]
    .map((offset) => guess - offset)
    .filter((instant) => localDay(instant, timezone) === day && localDay(instant - 1000, timezone) < day)
    .sort((a, b) => a - b);
  return new Date(candidates.length > 0 ? candidates[0] : guess - offsetMs(guess, timezone));
}

export function parseRange(from, to) {
  const fromDay = parseDay(from, "from");
  const toDay = parseDay(to, "to");
  if (toDay < fromDay) throw new Error(`to (${toDay}) must not be before from (${fromDay})`);
  return { fromDay, toDay };
}

export function buildWindows(fromDay, toDay, granularity) {
  const windows = [];
  if (granularity === "day") {
    for (let day = fromDay; day <= toDay; day = addDays(day, 1)) {
      windows.push({ key: day, from: day, to: day, calendarEnd: day });
    }
    return windows;
  }
  let year = Number(fromDay.slice(0, 4));
  let month = Number(fromDay.slice(5, 7));
  for (;;) {
    const monthStart = `${year}-${pad(month)}-01`;
    if (monthStart > toDay) break;
    const calendarEnd = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    windows.push({
      key: `${year}-${pad(month)}`,
      from: monthStart < fromDay ? fromDay : monthStart,
      to: calendarEnd > toDay ? toDay : calendarEnd,
      calendarEnd,
    });
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return windows;
}

export function isPartial(window, today) {
  if (window.calendarEnd >= today) return true;
  return window.to >= addDays(today, -LAG_DAYS);
}
