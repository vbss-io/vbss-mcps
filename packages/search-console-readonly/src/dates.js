const DAY_MS = 86400000;
const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:T[\d:.]+Z?)?$/;

export function formatDay(date) {
  return date.toISOString().slice(0, 10);
}

export function addDays(date, days) {
  return new Date(date.getTime() + days * DAY_MS);
}

export function parseDay(value, label) {
  const text = String(value ?? "").trim();
  const match = DAY_PATTERN.exec(text);
  if (!match) {
    throw new Error(`${label} must be an ISO date (YYYY-MM-DD), got "${text}"`);
  }
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (formatDay(date) !== text.slice(0, 10)) {
    throw new Error(`${label} is not a valid calendar date: "${text}"`);
  }
  return date;
}

export function parseRange(from, to, { maxDays = null } = {}) {
  const fromDate = parseDay(from, "from");
  const toDate = parseDay(to, "to");
  if (toDate < fromDate) {
    throw new Error(`Invalid date range: to (${formatDay(toDate)}) is before from (${formatDay(fromDate)})`);
  }
  const spanDays = Math.round((toDate.getTime() - fromDate.getTime()) / DAY_MS) + 1;
  if (maxDays !== null && spanDays > maxDays) {
    throw new Error(`Date range spans ${spanDays} days, the maximum is ${maxDays}`);
  }
  return { fromDate, toDate };
}

export function monthWindows(fromDate, toDate) {
  const windows = [];
  let year = fromDate.getUTCFullYear();
  let month = fromDate.getUTCMonth();
  for (;;) {
    const monthStart = new Date(Date.UTC(year, month, 1));
    if (monthStart > toDate) break;
    const monthEnd = new Date(Date.UTC(year, month + 1, 0));
    const start = monthStart < fromDate ? fromDate : monthStart;
    const end = monthEnd > toDate ? toDate : monthEnd;
    windows.push({
      key: `${year}-${String(month + 1).padStart(2, "0")}`,
      from: formatDay(start),
      to: formatDay(end),
      calendarStart: formatDay(monthStart),
      calendarEnd: formatDay(monthEnd),
    });
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
  }
  return windows;
}

export function partialThreshold(today, lagDays, firstIncompleteDate = null) {
  if (firstIncompleteDate) return firstIncompleteDate;
  return formatDay(addDays(new Date(`${today}T00:00:00Z`), -lagDays));
}

export function isPartialWindow(window, today, lagDays, firstIncompleteDate = null) {
  if (window.from > window.calendarStart || window.to < window.calendarEnd) return true;
  return window.to >= partialThreshold(today, lagDays, firstIncompleteDate);
}
