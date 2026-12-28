const DEFAULT_MIN_VEHICLES_FOR_VALIDATION = 5;

const countRecordsCreatedSince = (records, timestamp) =>
  records.filter(
    (record) => Number(record.created_timestamp) >= Number(timestamp),
  ).length;

// Imported feed namespaces are also present on entity/vehicle IDs. A
// position without trip_id may still belong to an independent RT feed.
const isGeneralRealtimeRow = row =>
  ![row.trip_id, row.id, row.vehicle_id, row.route_id].some(value =>
    /^(?:LR:|EXT:)/.test(String(value ?? '')));

const assessRealtimeImport = ({
  tripUpdates,
  vehiclePositions,
  startedAt,
  minVehiclesForValidation = DEFAULT_MIN_VEHICLES_FOR_VALIDATION,
  excludeIndependent = true,
}) => {
  const tripUpdatesCount = countRecordsCreatedSince(excludeIndependent ? tripUpdates.filter(isGeneralRealtimeRow) : tripUpdates, startedAt);
  const vehiclePositionsCount = countRecordsCreatedSince(
    excludeIndependent ? vehiclePositions.filter(isGeneralRealtimeRow) : vehiclePositions,
    startedAt,
  );
  const hasActiveService = vehiclePositionsCount >= minVehiclesForValidation;
  const suspicious =
    hasActiveService && tripUpdatesCount < vehiclePositionsCount;

  return {
    hasActiveService,
    suspicious,
    tripUpdatesCount,
    vehiclePositionsCount,
  };
};

const updateRealtimeWithQualityRetry = async ({
  importRealtime,
  getTripUpdates,
  getVehiclePositions,
  retryDelay,
  excludeIndependent = true,
  wait = (delay) => new Promise((resolve) => setTimeout(resolve, delay)),
  now = () => Date.now(),
  onPartial = () => {},
  withImportAssessment = task => task(),
  onAccepted = null,
}) => {
  const importAndAssess = () => withImportAssessment(async () => {
    const startedAt = Math.floor(now() / 1000);

    await importRealtime();

    const quality = assessRealtimeImport({
      tripUpdates: getTripUpdates(),
      vehiclePositions: getVehiclePositions(),
      startedAt,
      excludeIndependent,
    });
    if (!quality.suspicious && onAccepted) await onAccepted({startedAt,receivedAt:now()});
    return quality;
  });

  let quality = await importAndAssess();

  if (!quality.suspicious) {
    return { quality, retried: false };
  }

  onPartial(quality);
  await wait(retryDelay);
  quality = await importAndAssess();

  return { quality, retried: true };
};

module.exports = {
  DEFAULT_MIN_VEHICLES_FOR_VALIDATION,
  assessRealtimeImport,
  countRecordsCreatedSince,
  updateRealtimeWithQualityRetry,
};
