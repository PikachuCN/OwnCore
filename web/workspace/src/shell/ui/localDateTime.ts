// Wall clock strings are for controls only. Never parse a date-only ISO string
// as a local day: that form is UTC and moves the day in negative offsets.
const pad = (n: number) => String(n).padStart(2, '0');
export function localDay(date: Date) {
  return String(date.getFullYear()).padStart(4, '0') + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

export function localDateTime(instant: string | null) {
  if (!instant) return '';
  const date = new Date(instant);
  return localDay(date) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

export function toUtc(value: string, original: string | null): string | null | undefined {
  if (!value) return null;
  if (original && value === localDateTime(original)) return original;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) return undefined;
  const utc = date.toISOString();
  // Reject nonexistent wall times, including the spring-forward gap.
  return localDateTime(utc) === value ? utc : undefined;
}

export function shiftDay(day: string, days: number, months = 0) {
  const date = new Date(day + 'T12:00');
  if (months) {
    const wanted = date.getDate();
    date.setDate(1);
    date.setMonth(date.getMonth() + months);
    const end = new Date(date);
    end.setMonth(end.getMonth() + 1, 0);
    date.setDate(Math.min(wanted, end.getDate()));
  }
  date.setDate(date.getDate() + days);
  return date.getFullYear() < 1 || date.getFullYear() > 9999 ? day : localDay(date);
}
