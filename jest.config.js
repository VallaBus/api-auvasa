module.exports = {
  testEnvironment: 'node',
  collectCoverageFrom: [
    'lib/**/*.js',
    'routes/**/*.js',
    '!lib/**/*.test.js',
    '!node_modules/**'
  ],
  testMatch: [
    '**/tests/static-cache.test.js',
    '**/tests/observations.test.js',
    '**/tests/stop-metadata.test.js',
    '**/tests/demand-observations.test.js',
    '**/tests/shape-positions.test.js',
    '**/tests/scheduled-position-scope.test.js',
    '**/tests/demand-lookback.test.js',
    '**/tests/direct-observation-history.test.js',
    '**/tests/demand-http.test.js',
    '**/tests/prediction-destination.test.js',
    '**/tests/dormant-connector.test.js',
    '**/tests/stop-predictions.test.js',
    '**/tests/route-position-response.test.js',
    '**/tests/route-shape-map.test.js',
    '**/tests/propagated-eta.test.js',
    '**/tests/static-import-staging.test.js',
    '**/tests/generation-memo.test.js',
    '**/tests/realtime-snapshot.test.js',
    '**/tests/external-config.test.js',
    '**/tests/service-time.test.js',
    '**/tests/external-http.test.js',
    '**/tests/route-colors.test.js',
    '**/tests/migration-aliases.test.js',
    '**/tests/trip-id-routes.test.js',
    '**/tests/demand.test.js',
    '**/tests/realtime-follower.test.js',
    '**/tests/import-coordinator.test.js',
    '**/tests/delay-propagation.test.js',
    '**/tests/circuit-breaker.test.js',
    '**/tests/robust-gtfs-wrapper.test.js',
    '**/tests/health-endpoints.test.js',
    '**/tests/laregional-compatibility.test.js',
    '**/tests/gtfs-alerts.test.js',
    '**/tests/realtime-quality.test.js',
    '**/tests/realtime-scheduler.test.js'
  ],
  setupFilesAfterEnv: [],
  testTimeout: 30000,
  verbose: true,
  // Excluir tests que requieren Docker/testcontainers por ahora
  testPathIgnorePatterns: [
    '/node_modules/',
    'tests/endpoints.test.js'
  ]
};
