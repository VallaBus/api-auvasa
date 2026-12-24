// GTFS service IDs are exact identifiers. The fallback below is deliberately
// limited to the malformed AUVASA parent/variant pattern observed in 2026.
function resolveActiveServices({ date, dayOfWeek, calendars, calendarDates, trips, routes }) {
  const day = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][dayOfWeek];
  const entries = calendarDates.filter((entry) => entry.date === date);
  const added = new Set(entries.filter((entry) => entry.exception_type === 1).map((entry) => entry.service_id));
  const removed = new Set(entries.filter((entry) => entry.exception_type === 2).map((entry) => entry.service_id));
  const active = new Set(calendars
    .filter((item) => item[day] === 1 && date >= item.start_date && date <= item.end_date)
    .map((item) => item.service_id));
  for (const id of removed) active.delete(id);
  for (const id of added) active.add(id);

  const auvasaRoutes = new Set(routes.filter((route) => String(route.agency_id) === '101').map((route) => route.route_id));
  const auvasaServices = new Set(trips.filter((trip) => auvasaRoutes.has(trip.route_id)).map((trip) => trip.service_id));
  // Never reinterpret an actual service as a parent, nor override a specific
  // exception. This ensures valid feeds follow standard GTFS semantics.
  const parents = [...added].filter((id) => !auvasaServices.has(id) && !removed.has(id));
  const explicit = new Set(entries.map((entry) => entry.service_id));
  const recovered = [];
  for (const item of calendars) {
    const id = item.service_id;
    if (!auvasaServices.has(id) || active.has(id) || explicit.has(id) || date < item.start_date || date > item.end_date) continue;
    const parent = parents.find((candidate) => id.startsWith(`${candidate}_`));
    if (parent) {
      active.add(id);
      recovered.push({ serviceId: id, parentServiceId: parent });
    }
  }
  return { serviceIds: active, recovered };
}
module.exports = { resolveActiveServices };
