const moment = require('moment-timezone');
const ZONE = 'Europe/Madrid';

// GTFS service time is a duration from local noon minus 12 *elapsed* hours,
// not a wall-clock reading. Validate and retain the actual calendar date.
function serviceDateKey(value, now=Date.now()) {
  const raw = value == null ? moment.tz(now, ZONE).format('YYYYMMDD') : String(value);
  if (!/^(?:\d{8}|\d{4}-\d{2}-\d{2})$/.test(raw)) return null;
  const key=raw.replace(/-/g,'');
  if (!/^\d{8}$/.test(key) || !moment.tz(key, 'YYYYMMDD', true, ZONE).isValid()) return null;
  return key;
}
function serviceStart(serviceDate) {
  const key = serviceDateKey(serviceDate);
  if (!key || serviceDate == null) return null;
  return moment.tz(key + '12:00', 'YYYYMMDDHH:mm', true, ZONE).valueOf() - 12 * 3600000;
}
function elapsedServiceSeconds(epoch, serviceDate) {
  const start=serviceStart(serviceDate);
  return start===null||!Number.isFinite(epoch)?null:Math.floor((epoch-start)/1000);
}
function gtfsEpoch(time, serviceDate) {
  const match = /^(\d{1,3}):([0-5]\d):([0-5]\d)$/.exec(time || '');
  const start = serviceStart(serviceDate);
  if (!match || start === null) return null;
  return start + (Number(match[1])*3600 + Number(match[2])*60 + Number(match[3]))*1000;
}
function gtfsDateTime(time, serviceDate) {
  const epoch = gtfsEpoch(time, serviceDate);
  return epoch === null ? null : moment.tz(epoch, ZONE).format('YYYY-MM-DDTHH:mm:ssZ');
}
// With no explicit date on the trip-sequence endpoint, only a one-date
// calendar exception (and no recurring calendar) is sufficient evidence.
// Never infer service day from provider-specific identifiers or wall time.
function uniqueServiceDate(serviceId, calendarDates, calendars) {
  if (typeof serviceId !== 'string' || calendars.some(c => c.service_id === serviceId)) return null;
  const rows = calendarDates.filter(c => c.service_id === serviceId);
  if (rows.length !== 1 || Number(rows[0].exception_type) !== 1) return null;
  return rows[0].date == null ? null : serviceDateKey(rows[0].date);
}
function minutesFromEpoch(epoch, now=Date.now()) {
  return Number.isFinite(epoch) ? Math.floor((epoch-now)/60000) : null;
}
module.exports = { serviceDateKey, serviceStart, gtfsEpoch, gtfsDateTime, uniqueServiceDate, minutesFromEpoch, elapsedServiceSeconds };
