export const BIZ_TIMEZONE = 'Asia/Shanghai';

export function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

export function isValidCalendarYmd(ymd) {
  if (typeof ymd !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return false;
  const [year, month, day] = ymd.split('-').map(Number);
  const lengths = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year > 0 && day > 0 && day <= lengths[month - 1];
}

const formatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: BIZ_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'long',
});

export function shanghaiParts(date = new Date()) {
  const p = Object.fromEntries(formatter.formatToParts(new Date(date))
    .filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  return {
    year: Number(p.year), month: Number(p.month), day: Number(p.day),
    month2: p.month, day2: p.day, hour: Number(p.hour), minute: Number(p.minute),
    second: Number(p.second), weekday: p.weekday,
    dateKey: `${p.year.padStart(4, '0')}-${p.month}-${p.day}`,
  };
}

export function shanghaiDateKey(date = new Date()) {
  return shanghaiParts(date).dateKey;
}

export function addDaysShanghai(dateKey, deltaDays) {
  const date = new Date(dateKey + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + deltaDays);
  return date.toISOString().slice(0, 10);
}

export function addCalendarYearShanghai(dateKey, years = 1) {
  const year = Number(dateKey.slice(0, 4)) + years;
  const md = dateKey.slice(5);
  return String(year).padStart(4, '0') + '-' + (md === '02-29' && !isLeapYear(year) ? '02-28' : md);
}

export function parseDbTimestampMs(raw) {
  if (Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string') return NaN;
  const value = raw.trim().replace(' ', 'T');
  if (!isValidCalendarYmd(value.slice(0, 10))) return NaN;
  return Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : value + 'Z');
}

export function shanghaiMinuteOfDay(date = new Date()) {
  const p = shanghaiParts(date);
  return p.hour * 60 + p.minute;
}

export function shanghaiHour(date = new Date()) {
  return shanghaiParts(date).hour;
}

export function goodnightBelongDateKey(date = new Date()) {
  const p = shanghaiParts(date);
  return p.hour < 5 ? addDaysShanghai(p.dateKey, -1) : p.dateKey;
}

export function shanghaiTimestampForHHMM(hhmm, dateKey) {
  if (typeof hhmm !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(hhmm) || !isValidCalendarYmd(dateKey)) {
    throw new RangeError('Expected HH:MM and YYYY-MM-DD');
  }
  const [year, month, day] = dateKey.split('-').map(Number);
  const [hour, minute] = hhmm.split(':').map(Number);
  // Date.UTC maps years 0..99 to 1900..1999.
  if (year < 100) return Date.parse(dateKey + 'T' + hhmm + ':00+08:00');
  return Date.UTC(year, month - 1, day, hour, minute, 0) - 8 * 3600_000;
}

export function shanghaiDayNumber(date = new Date()) {
  return Math.floor(Date.parse(shanghaiDateKey(date) + 'T00:00:00Z') / 86400000);
}
