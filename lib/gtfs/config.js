const { externalAgencies } = require('./external-config');
const { environment } = require('../utils');

const { GTFS_DIR } = environment;

const configuredRealtimeExpirationSeconds = Number.parseInt(
  environment.GTFS_RT_EXPIRATION_SECONDS,
  10,
);
const gtfsRealtimeExpirationSeconds =
  Number.isInteger(configuredRealtimeExpirationSeconds) &&
  configuredRealtimeExpirationSeconds > 0
    ? configuredRealtimeExpirationSeconds
    : 180;

const config = {
  sqlitePath: `${GTFS_DIR}/database.sqlite`,
  downloadTimeout: 30000, // Default 30 second timeout for realtime feeds (native support in v4.18.0)
  agencies: [
    {
      agency_key: 'AUVASA',
      path: `${GTFS_DIR}/static`,
      "realtimeAlerts": {
        "url": "http://212.170.201.204:50080/GTFSRTapi/api/alert",
        "timeout": 10000 // Shorter timeout for alerts (10s) as they're more prone to hanging
      },
      "realtimeTripUpdates": {
        "url": "http://212.170.201.204:50080/GTFSRTapi/api/tripupdate",
        "timeout": 15000 // 15s timeout for trip updates
      },
      "realtimeVehiclePositions": {
        "url": "http://212.170.201.204:50080/GTFSRTapi/api/vehicleposition",
        "timeout": 15000 // 15s timeout for vehicle positions
      }
    },
    {
      agency_key: 'ECSA',
      path: `${GTFS_DIR}/static/ecsa`,
    },
    {
      agency_key: 'LaRegional',
      url: process.env.LA_REGIONAL_GTFS_STATIC_URL || 'http://127.0.0.1:3101/gtfs-static.zip',
      prefix: 'LR:',
      ...(process.env.LA_REGIONAL_GTFS_RT_ENABLED === 'false' ? {} : { realtimeTripUpdates: {
        url:
          process.env.LA_REGIONAL_GTFS_RT_TRIP_UPDATES_URL ||
          'http://127.0.0.1:3101/trip-updates',
        timeout: 15000,
      },
      realtimeVehiclePositions: {
        url:
          process.env.LA_REGIONAL_GTFS_RT_VEHICLE_POSITIONS_URL ||
          'http://127.0.0.1:3101/vehicle-positions',
        timeout: 15000,
      },
      }),
    },
    {
      agency_key: 'LaRegionalRioShOverlay',
      path: `${GTFS_DIR}/static/laregional-overlay`,
      prefix: 'LR:',
    },
    ...externalAgencies(),
    {
      agency_key: 'LINECAR',
      path: `${GTFS_DIR}/static/linecar`,
    },
  ],
  staticUrl: 'http://212.170.201.204:50080/GTFSRTapi/api/GTFSFile',
  ignoreDuplicates: true,
  ignoreErrors: true,
  gtfsRealtimeExpirationSeconds,
};

module.exports = config;
