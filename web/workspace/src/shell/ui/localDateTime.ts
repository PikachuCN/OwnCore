// Wall clock strings are for controls only. Never parse a date-only ISO string
// as a local day: that form is UTC and moves the day in negative offsets.
const pad = (n: number) => String(n).padStart(2, '0');
export function localDay(date: Date) {
  return String(date.getFullYear()).padStart(4, '0') + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

// Read civil time from the selected IANA zone, even on a device in another zone.
export function localDateTime(instant: string | null, timeZone?: string) {
  if (!instant) return '';
  const date = new Date(instant);
  if (timeZone) {
    const parts = new Intl.DateTimeFormat('en', {
      timeZone, calendar: 'gregory', numberingSystem: 'latn', hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', era: 'short',
    }).formatToParts(date);
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)!.value;
    const year = part('era') === 'BC' ? '0000' : part('year').padStart(4, '0');
    return year + '-' + part('month') + '-' + part('day') + 'T' + part('hour') + ':' + part('minute');
  }
  return localDay(date) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

// Probe both sides of a possible transition. IANA offsets can include partial
// hours and historical seconds. Only one matching instant is safe to accept.
function resolveWallTime(value: string, timeZone: string) {
  const wall = Date.parse(value + 'Z');
  if (!Number.isFinite(wall)) return undefined;
  const formatter = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'longOffset' });
  const matches = new Set<string>();
  const day = 86_400_000;
  for (const probe of [wall - day, wall, wall + day]) {
    const name = formatter.formatToParts(probe).find(p => p.type === 'timeZoneName')?.value ?? '';
    const offset = /^GMT(?:([+-])(\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(name);
    if (!offset) return undefined;
    const [, sign, h = 0, m = 0, s = 0] = offset;
    const seconds = (Number(h) * 3600 + Number(m) * 60 + Number(s)) * (sign === '-' ? -1 : 1);
    const date = new Date(wall - seconds * 1000);
    if (date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) continue;
    const utc = date.toISOString();
    if (localDateTime(utc, timeZone) === value) matches.add(utc);
  }
  return matches.size === 1 ? matches.values().next().value : undefined;
}

export function toUtc(value: string, original: string | null, timeZone?: string): string | null | undefined {
  if (!value) return null;
  if (original && value === localDateTime(original, timeZone)) return original;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return undefined;
  if (timeZone) return resolveWallTime(value, timeZone);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) return undefined;
  const utc = date.toISOString();
  // Reject nonexistent wall times, including the spring-forward gap.
  return localDateTime(utc) === value ? utc : undefined;
}

export function shiftDay(day: string, days: number, months = 0) {
  const date = new Date(day + 'T12:00Z');
  if (months) {
    const wanted = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + months);
    const end = new Date(date);
    end.setUTCMonth(end.getUTCMonth() + 1, 0);
    date.setUTCDate(Math.min(wanted, end.getUTCDate()));
  }
  date.setUTCDate(date.getUTCDate() + days);
  return date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999 ? day : date.toISOString().slice(0, 10);

}
