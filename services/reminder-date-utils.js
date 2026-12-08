function isValidDateKey(dateKey) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
}

export function getCalendarDateKey(value, timeZone) {
  if (!value) return null;

  const valueString = String(value).trim();
  const dateOnly = /^(\d{4}-\d{2}-\d{2})(?:$|T|\s)/.exec(valueString);
  if (dateOnly) {
    return isValidDateKey(dateOnly[1]) ? dateOnly[1] : null;
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value: part }) => [type, part]));
  return `${values.year}-${values.month}-${values.day}`;
}

export function addDaysToDateKey(dateKey, days) {
  if (!isValidDateKey(dateKey) || !Number.isInteger(days)) {
    throw new Error("Data ou quantidade de dias inválida");
  }

  const [year, month, day] = dateKey.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
