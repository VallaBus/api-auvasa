const {
  environment,
  getCacheKey,
  storeInCache,
  checkCache,
  compareObjects,
  getAllCacheKeys,
} = require('../utils');
const {
  GTFS_REFRESH_RATE,
  GTFS_REFRESH_JITTER,
  GTFS_RT_RETRY_DELAY,
  GTFS_STATIC_REFRESH_RATE,
  GTFS_RT_CACHE,
} = environment;
const gtfsConfig = require('./config');
const {setStaticReady,isStaticReady,getStopMunicipality} = require('./external-import');
const {groupMunicipality}=require('./stop-metadata');
const {hasExternalSelector,isDormantConnector,baselineDatabaseUsable}=require('./dormant-connector');
const {createRealtimeImportGate,realtimeConfigs} = require('./import-coordinator');
const importGate = createRealtimeImportGate();
const { createSnapshotVersions } = require('./snapshot-versions');
const versions = createSnapshotVersions();
let staticUnavailable = false;
const { createGenerationMemo } = require('./generation-memo');
const makeStaticMemo = limit => createGenerationMemo({
  version: () => versions.version().staticEpoch, isStable: () => !staticUnavailable && versions.isStable(), limit,
});
const calendarMemo = makeStaticMemo(16);
const catalogueMemo = makeStaticMemo(1);
const routeCatalogueMemo = makeStaticMemo(1);
const {indexHint}=require('./circular-hint');
const hintMemo=makeStaticMemo(32);
const destinationMemo = makeStaticMemo(64);
const routeShapeMapMemo = makeStaticMemo(64);
const propagationMemo = makeStaticMemo(16);
const demandMembershipMemo=makeStaticMemo(64);
const demandShapeMemo=makeStaticMemo(64);
const demandDigestMemo=makeStaticMemo(16);
const invalidateStaticMemos = () => {
  calendarMemo.invalidate();
  catalogueMemo.invalidate();
  routeCatalogueMemo.invalidate();
  destinationMemo.invalidate(); hintMemo.invalidate();
  routeShapeMapMemo.invalidate();
  propagationMemo.invalidate();
  demandMembershipMemo.invalidate();
  demandShapeMemo.invalidate();
  demandDigestMemo.invalidate();
};
const coordinateImport = task => importGate.static(() => versions.swap(async () => {
  invalidateStaticMemos();
  try {
    const result = await task();
    staticUnavailable = false;
    return result;
  } catch (error) {
    if (error.gtfsUnavailable) { staticUnavailable = true; setStaticReady(false); }
    throw error;
  }
  finally { invalidateStaticMemos(); }
}));
const importRealtime = task => importGate.realtime(() => versions.realtime(task));
const {createHistoryCapture}=require('./history-capture');
const historyCapture=createHistoryCapture({enabled:process.env.HISTORY_CAPTURE_ENABLED==='true',
  directory:process.env.HISTORY_CAPTURE_SPOOL,sqlitePath:gtfsConfig.sqlitePath,
  exclusive:task=>importGate.static(task),isEpochCurrent:epoch=>versions.isStable()&&versions.version().staticEpoch===epoch,
  maxBytes:Number(process.env.HISTORY_CAPTURE_MAX_BYTES)||undefined});
const withStaticSnapshot = task => versions.read(() => {
  if (staticUnavailable) throw new Error('GTFS database unavailable');
  return task();
});

const rtConfigs = realtimeConfigs(gtfsConfig);
const hasExternalFeeds = gtfsConfig.agencies.some(a => a.agency_key.startsWith('External:'));
let activeExternalKeys = new Set();
const externalSelectorPresentAtStartup=hasExternalSelector(gtfsConfig);
const dormantConnector=()=>isDormantConnector(gtfsConfig,externalSelectorPresentAtStartup,activeExternalKeys);
const standardTimeForId = id => typeof id==='string' && gtfsConfig.agencies.some(a=>a.scheduleTimeBasis==='gtfs' && activeExternalKeys.has(a.agency_key) && typeof a.prefix==='string' && id.startsWith(a.prefix));
const externalRefreshes = new Map();
const {
  updateRealtimeWithQualityRetry,
} = require('./realtime-quality');
const { createRealtimeScheduler } = require('./realtime-scheduler');
const moment = require('moment-timezone');
const { createRealtimeSnapshot, delayFromSnapshot } = require('./realtime-snapshot');
const { importGtfs } = require('./helpers/import');
const { updateGtfsHealth, updateGtfsCalendarCompatibility } = require('../../routes/health');
const { resolveActiveServices } = require('./service-calendar');
const {serviceDateKey,gtfsEpoch,gtfsDateTime,uniqueServiceDate,minutesFromEpoch,elapsedServiceSeconds}=require('./service-time');
const {
  discoveryStopCode,
  internalTripCandidates,
  publicStopCode,
  publicTripId,
  responseStopCode,
  resolveLaRegionalStopIds,
} = require('./compatibility');
const {loadMigrationAliases,createMigrationResolver,unique} = require('./migration-aliases');
const {formatRouteVehiclePositions} = require('./route-position-response');
const {createStopPredictionsManager} = require('./stop-predictions');
const {createDemandObservationsManager}=require('./demand-observations');
const {createShapePositionsManager}=require('./shape-positions');
const demandCache=require('./external-static-cache');
const {indexRouteDestinations,validatePredictionDestinations} = require('./prediction-destination');
const {indexRouteTrips,propagatePredictions,freshSource,predictionsState,chooseLookbackCandidate}=require('./propagated-eta');
const {createDemandLookback}=require('./demand-lookback');
const {observationFeed,makeObservations} = require('./observations');
const {indexScheduledPositionProof}=require('./scheduled-position-scope');
const {createExternalRealtimeUpdate} = require('./external-realtime-guard');
const migrationAliases = loadMigrationAliases();
const migrationResolver = () => createMigrationResolver(migrationAliases, activeExternalKeys);
const stopPredictionsManager = createStopPredictionsManager();
const demandLookback=createDemandLookback();
const shapePositionsManager=createShapePositionsManager();
const demandManager=createDemandObservationsManager({onInvalidate:feed=>{demandLookback.invalidate(feed);shapePositionsManager.invalidate(feed);}});

let gtfs;
let staticUpdateInProgress = false;
let expiryReconciliationPending = false;
const counters = {
  changes: 0,
  total: 0,
};
const configuredRealtimeRetryDelay = Number.parseInt(
  GTFS_RT_RETRY_DELAY,
  10,
);
const realtimeRetryDelay =
  Number.isInteger(configuredRealtimeRetryDelay) &&
  configuredRealtimeRetryDelay > 0
    ? configuredRealtimeRetryDelay
    : 7000;

// Definir la función que se ejecutará al recibir la señal SIGINT
function handleSIGINT() {
  console.log('¡Deteniendo la ejecución del script!');

  // Mostrar el número de cambios y el total de paradas
  console.log('Counters:');
  console.log(counters);

  // Puedes realizar cualquier limpieza o acciones adicionales aquí antes de salir
  process.exit();
}

// Registrar la función para manejar la señal SIGINT
process.on('SIGINT', handleSIGINT);

// Función de inicio
const initializeGtfs = async () => {
  return new Promise((resolve, reject) => {
    import('gtfs').then(async (module) => {
      gtfs = module;
      const liveDb = gtfs.openDb(gtfsConfig);
      try {
        staticUnavailable = !['stops','routes','trips'].every(table =>
          Boolean(liveDb.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()));
      } catch { staticUnavailable = true; }

      // Descargar e importar estáticos
      async function updateStaticGtfs({cacheOnly = false, required = false} = {}) {
        if (staticUpdateInProgress) {
          console.warn('⏭️ Actualización GTFS estática omitida: ya hay una en curso');
          return;
        }

        staticUpdateInProgress = true;
        try {
          console.log('🔄 Actualizando GTFS estático (descarga + reimportación SQLite)...');
          await importGtfs({cacheOnly, coordinateSwap:coordinateImport, onCommit: keys => {
            const previousKeys = activeExternalKeys;
            activeExternalKeys = new Set(keys);
            for (const key of new Set([...previousKeys,...activeExternalKeys])) {stopPredictionsManager.invalidate(key);demandManager.invalidate(key);}
            if (!expiryReconciliationPending) setStaticReady(true);
            invalidateStaticMemos();
          }});
          for (const key of activeExternalKeys) {
            externalRefreshes.get(key)?.();
          }
          await getActiveServiceIds();
          console.log('✅ GTFS estático actualizado y reimportado correctamente');
        } catch (error) {
          console.error('Error al importar estáticos importGtfs():', error);
          if (error.gtfsUnavailable) { staticUnavailable=true;setStaticReady(false); }
          if (required) throw error;
          return false;
        } finally {
          staticUpdateInProgress = false;
        }
        return true;
      }

      // Ejecutar inmediatamente la primera vez
      const retainPriorBaseline=dormantConnector() && !staticUnavailable && baselineDatabaseUsable(liveDb);
      const initialUpdated=await updateStaticGtfs({cacheOnly:hasExternalFeeds, required:!retainPriorBaseline});
      if (!initialUpdated) {
        if (!retainPriorBaseline || staticUnavailable || !dormantConnector() ||
            !baselineDatabaseUsable(gtfs.openDb(gtfsConfig))) {
          setStaticReady(false);
          throw new Error('GTFS static unavailable after initial import');
        }
        // The dormant connector preserves production's previous valid baseline
        // on a nonfatal import failure. The existing timer retries later.
        await getActiveServiceIds();
        setStaticReady(true);
        console.warn('GTFS estático: se conserva la base anterior tras fallo de importación');
      }

      // Repetir el ciclo completo, incluyendo la reimportación de SQLite.
      // Se programa al terminar cada intento para evitar solapamientos y para
      // que un error no impida el siguiente reintento.
      const scheduleStaticUpdate = () => {
        setTimeout(async () => {
          await updateStaticGtfs();
          scheduleStaticUpdate();
        }, GTFS_STATIC_REFRESH_RATE || 43200000);
      };
      scheduleStaticUpdate();
      const scheduleExpiryCheck = () => {
        const nextMidnight = moment.tz('Europe/Madrid').add(1,'day').startOf('day').valueOf();
        const reconcile = async () => {
          expiryReconciliationPending = true;
          setStaticReady(false);
          const ok = await updateStaticGtfs({cacheOnly:true});
          if (ok) {
            expiryReconciliationPending = false;
            setStaticReady(true);
            scheduleExpiryCheck();
          }
          else setTimeout(reconcile,60000).unref();
        };
        setTimeout(reconcile,Math.max(1,nextMidnight-Date.now())).unref();
      };
      if (hasExternalFeeds) scheduleExpiryCheck();

      // Subscribe before the first general download, which can be slow.
      if (rtConfigs.arroyo.agencies.length) {
        const updateArroyo = () => importRealtime(async () => {
          await gtfs.updateGtfsRealtime({...rtConfigs.arroyo,ignoreErrors:false});
          console.log('✅ Arroyo independent realtime refresh completed');
        });
        await updateArroyo().catch(error => console.error('Arroyo RT refresh failed:', error.message));
        const updatesUrl = process.env.LA_REGIONAL_GTFS_RT_UPDATES_URL;
        if (updatesUrl) {
          const follower = require('./realtime-follower').createRealtimeFollower({url:updatesUrl,update:updateArroyo,onError:error=>console.error('Arroyo notification/import failed:',error.message)});
          follower.start();
        } else {
          const arroyoScheduler = createRealtimeScheduler({update:updateArroyo,refreshRate:10000,refreshJitter:0,onError:error=>console.error('Arroyo RT refresh failed:',error.message)});
          arroyoScheduler.start();
        }
      }

      // Cada feed externo se actualiza de forma independiente.
      rtConfigs.external.agencies.forEach(agency => {
        const update = createExternalRealtimeUpdate({
          gate:{realtime:task => importGate.realtime(() => versions.realtime(task))}, isActive:()=>activeExternalKeys.has(agency.agency_key),
          update:()=>gtfs.updateGtfsRealtime({...rtConfigs.external, agencies:[agency], ignoreErrors:false}),
        });
        const onError = () => console.error('External GTFS realtime refresh failed:', agency.agency_key);
        const scheduler = createRealtimeScheduler({update, refreshRate: 15000, refreshJitter: 0, onError});
        externalRefreshes.set(agency.agency_key, () => { update().catch(onError); });
        update().catch(onError).finally(() => scheduler.start());
      });

      // Importar GTFS realtime
      try {
        await updateGtfsRt();
      } catch (error) {
        console.error('Error al actualizar la caché de GTFS:', error);
      }

      // Programar cada actualización al terminar la anterior y añadir jitter
      // para no sincronizarnos con la ventana de regeneración del proveedor.
      const realtimeScheduler = createRealtimeScheduler({
        update: updateGtfsRt,
        refreshRate: GTFS_REFRESH_RATE,
        refreshJitter: GTFS_REFRESH_JITTER,
        onError: (error) => {
          console.error('Error inesperado en el scheduler GTFS realtime:', error);
        },
      });
      realtimeScheduler.start();


      if (hasExternalFeeds) setImmediate(() => { void updateStaticGtfs(); });
      resolve();
    }).catch(reject);
  });
};

const updateGtfsRt = () => updateGeneralGtfsRt();
const updateGeneralGtfsRt = async () => {
  try {
    console.log('🔄 Updating GTFS realtime data with native timeout support...');

    let historyToken=null;
    const { quality: importQuality } = await updateRealtimeWithQualityRetry({
      importRealtime: () => historyCapture.enabled
        ? gtfs.updateGtfsRealtime(rtConfigs.general)
        : importRealtime(() => gtfs.updateGtfsRealtime(rtConfigs.general)),
      ...(historyCapture.enabled?{
        withImportAssessment: importRealtime,
        onAccepted: ({startedAt,receivedAt})=>{
          try{historyToken=historyCapture.prepare(gtfs.openDb(gtfsConfig),{staticEpoch:versions.version().staticEpoch,startedAt,receivedAt});}
          catch(error){console.warn('history_capture_snapshot_gap '+error.message);}
        }
      }:{}),
      getTripUpdates: () => gtfs.getTripUpdates().filter(row=>!String(row.trip_id||'').startsWith('LR:') && !String(row.trip_id||'').startsWith('EXT:')),
      getVehiclePositions: () => gtfs.getVehiclePositions().filter(row=>!String(row.trip_id||'').startsWith('LR:') && !String(row.trip_id||'').startsWith('EXT:')),
      retryDelay: realtimeRetryDelay,
      excludeIndependent: !dormantConnector(),
      onPartial: (quality) => {
        console.warn(
          `⚠️ Lote GTFS-RT parcial: ${quality.tripUpdatesCount} viajes y ${quality.vehiclePositionsCount} vehículos. Reintentando en ${realtimeRetryDelay} ms...`,
        );
      },
    });

    if (importQuality.suspicious) {
      throw new Error(
        `GTFS-RT trip updates incompleto tras reintento: ${importQuality.tripUpdatesCount} viajes para ${importQuality.vehiclePositionsCount} vehículos`,
      );
    }

    // Update health tracking
    updateGtfsHealth(true);
    if(historyToken) await historyCapture.complete(historyToken);
    console.log('✅ GTFS realtime data updated successfully');

    // Solo guardamos en caché los tiempos RT si está activado en la configuración
    if (GTFS_RT_CACHE === 'True') {
      console.log('*** Iniciando actualización de datos de GTFS en caché...***');
      
      // Recuperar los datos actualizados
      const stopTimesUpdates = gtfs.getStopTimeUpdates();

      // Clave base para la caché
      const cacheKey = 'gtfsStopTimesUpdates';

      let hasUpdates = false;

      for (let update of stopTimesUpdates) {
        const key = `${cacheKey}:${update.trip_id}-${update.stop_sequence}`;

        // Si la clave existe en caché, comprobar si hay cambios
        if (checkCache(key)) {
          const cachedUpdate = getCacheKey(key);
          const hasChanged = compareObjects(cachedUpdate, update);
          if (hasChanged) {
            console.log(`La clave ${key} existe en caché y ha cambiado. Actualizando...`);
            // Solo actualizar el caché si el nuevo valor no está vacío
            if (update && Object.keys(update).length > 0) {
              storeInCache(key, update);
              hasUpdates = true;
            } else {
              console.log(`La clave ${key} vino vacía, dejamos la existente en caché`);
            }
          }
        } else {
          // Solo guardar en caché si el nuevo valor no está vacío
          if (update && Object.keys(update).length > 0) {
            storeInCache(key, update);
            console.log(`Nueva clave ${key} añadida`);
          } else {
            console.log(`La clave ${key} vino vacía, no se añade a la caché`);
          }
        }
      }

      if (hasUpdates) counters.changes++;
      counters.total++;

      console.log({ counters });
      console.log('*** Datos de GTFS actualizados en caché. ***');
    }
  } catch (error) {
    // Update health tracking with error
    updateGtfsHealth(false, error);
    
    // Manejar errores específicos de red
    if (error instanceof TypeError && error.message === 'fetch failed') {
      console.error('❌ Error de red al actualizar los datos GTFS en tiempo real:', error.cause);
    } else if (error.message && error.message.includes('timeout')) {
      console.error('⏰ Timeout al actualizar los datos GTFS en tiempo real:', error.message);
    } else {
      console.error('❌ Error al actualizar los datos de GTFS:', error.message);
    }
    
    // No lanzamos el error, permitimos que la aplicación continúe
    console.log('🔄 Continuando con la ejecución a pesar del error...');
  }
};

// Obtenemos la información de todas las paradas
const buildLegacyStopCatalogue = async () => {
  const gtfsStops = await gtfs.getStops();

  const paradas = await Promise.all(
    gtfsStops.map(async (stop) => {
      const routes = await gtfs.getRoutes({ stop_id: stop.stop_id });
      const routeNames = routes.map(
        (route) => route.route_short_name || route.route_long_name,
      );

      return {
        parada: {
          nombre: stop.stop_name,
          numero: discoveryStopCode(stop),
        },
        // TODO: Ver si gtfs tiene datos del tipo de parada
        lineas: {
          ordinarias: routeNames, // Aquí obtenemos las líneas para esta parada
        },
        ubicacion: {
          x: stop.stop_lon,
          y: stop.stop_lat,
        },
      };
    }),
  );
  return paradas;
};

const buildStopCatalogue = async () => {
  if (dormantConnector()) return buildLegacyStopCatalogue();
  const gtfsStops = await gtfs.getStops();
  const resolver=migrationResolver();
  // The replacement import can retain historical stop rows for alias lookup.
  // Discovery must only advertise physical stops still referenced by live routes.
  const servingRoutes = new Map(await Promise.all(gtfsStops.map(async stop=>[stop.stop_id,await gtfs.getRoutes({stop_id:stop.stop_id})])));
  return resolver.groupStops(gtfsStops.filter(stop=>servingRoutes.get(stop.stop_id)?.length)).map(group=>{
    const stop=group.canonical;
    const routes=group.members.flatMap(s=>servingRoutes.get(s.stop_id));
    const selected=resolver.selectRoutes(routes);
    const routeNames=[...new Set(selected.map(route=>resolver.routeFields(route).linea||route.route_long_name))];
    const municipio=groupMunicipality(group,getStopMunicipality);
    return {
      parada:{nombre:stop.stop_name,numero:group.entry?.displayCode||discoveryStopCode(stop),...resolver.stopFields(group),...(municipio?{municipio}:{})},
      lineas:{ordinarias:routeNames,detalle:selected.map(route=>({...resolver.routeFields(route),lineaId:route.route_id,operador:route.agency_id}))},
      ubicacion:{x:stop.stop_lon,y:stop.stop_lat},
    };
  });
};

const gtfsGetStops = () => withStaticSnapshot(async () =>
  structuredClone(await catalogueMemo.get('catalogue', buildStopCatalogue)));

const getStopsForPublicCode = async (stopNumber) => {
  if (dormantConnector()) {
    const laRegionalStopIds=resolveLaRegionalStopIds(stopNumber);
    if (laRegionalStopIds) return gtfs.getStops({stop_id:laRegionalStopIds});
    return gtfs.getStops({stop_code:stopNumber});
  }
  const code=String(stopNumber), legacyIds=resolveLaRegionalStopIds(code)||[];
  const direct=await gtfs.getStops({stop_code:code});
  const internalIds=new Set(legacyIds);
  // Public numeric codes are not necessarily internal numeric stop IDs.
  if(code.includes(':')||code.includes('-'))internalIds.add(code);
  const resolver=migrationResolver();
  const groups=resolver.requestedGroups(code,legacyIds,direct);
  let aliased=[];
  if(groups.length){
    const candidates=await gtfs.getStops({stop_id:[...new Set(groups.flatMap(resolver.idsFor))]});
    const served=(await Promise.all(candidates.map(async stop=>({stop,routes:await gtfs.getRoutes({stop_id:stop.stop_id})})))).filter(row=>row.routes.length).map(row=>row.stop);
    const active=resolver.activeGroups(served);
    const activeIds=new Set(active.flatMap(resolver.idsFor));
    aliased=served.filter(stop=>activeIds.has(stop.stop_id));
  }
  const internal=internalIds.size?await gtfs.getStops({stop_id:[...internalIds]}):[];
  const candidates=unique([...direct,...internal,...aliased],stop=>stop.stop_id);
  const live=await Promise.all(candidates.map(async stop=>({stop,routes:await gtfs.getRoutes({stop_id:stop.stop_id})})));
  return live.filter(row=>row.routes.length).map(row=>row.stop);
};

const publicSchedule = (schedule) => ({
  ...schedule,
  trip_id: publicTripId(schedule.trip_id),
});

const publicRealtime = (realtime) => ({
  ...realtime,
  trip_id: publicTripId(realtime.trip_id),
  vehicleId: publicTripId(realtime.vehicleId),
});

const publicRouteColor = (value) => {
  if (typeof value !== 'string' || !/^[0-9a-f]{6}$/i.test(value)) return null;
  return `#${value.toUpperCase()}`;
};

const buildRouteCatalogue = async () => {
  const resolver = migrationResolver();
  const routes = resolver.selectRoutes(await gtfs.getRoutes());
  return routes.map(route => {
    const fields = resolver.routeFields(route);
    return {
      ...fields,
      lineaId: route.route_id,
      linea: fields.linea || route.route_long_name || route.route_id,
      codigoPublico: fields.codigoPublico || route.route_short_name || null,
      operador: route.agency_id ?? null,
      nombreLinea: route.route_long_name || route.route_short_name || route.route_id,
      colorLinea: publicRouteColor(route.route_color),
      colorTexto: publicRouteColor(route.route_text_color),
    };
  }).sort((a,b) => a.lineaId < b.lineaId ? -1 : a.lineaId > b.lineaId ? 1 : 0);
};

const gtfsGetRoutes = () => withStaticSnapshot(async () => {
  if (!gtfs || !isStaticReady()) throw new Error('GTFS database unavailable');
  const catalogue = await routeCatalogueMemo.get('catalogue', buildRouteCatalogue);
  if (!isStaticReady()) throw new Error('GTFS database unavailable');
  return structuredClone(catalogue);
});

// Obtenemos la información de una parada
const getStop = async (stopNumber, routeShortName, date) => {
  const legacyOnly=dormantConnector();
  const gtfsStop = await getStopsForPublicCode(stopNumber);

  // Comprobamos que la parada existe y tiene al menos un elemento
  if (!gtfsStop || gtfsStop.length === 0) {
    return { error: 'No existe esa parada' };
  }
  // Asumiendo que solo necesitas un subconjunto de los datos de la parada
  const resolver=migrationResolver();
  const stopGroups = legacyOnly?[]:resolver.groupStops(gtfsStop);
  const parada = legacyOnly ? gtfsStop.map(stop=>({
    parada:stop.stop_name,numeroParada:responseStopCode(stop,stopNumber),
    latitud:stop.stop_lat,longitud:stop.stop_lon,url:stop.stop_url,datosFecha:date,
  })) : stopGroups.map(group=>{
    const stop=group.canonical;
    return {parada:stop.stop_name,numeroParada:group.entry?stopNumber:responseStopCode(stop,stopNumber),
      latitud:stop.stop_lat,longitud:stop.stop_lon,url:stop.stop_url,datosFecha:date,...resolver.stopFields(group)};
  });

  const stopTimes = (
    await Promise.all(
      gtfsStop.map((stop) => gtfs.getStoptimes({ stop_id: stop.stop_id })),
    )
  ).flat();
  // Utiliza Set para reducir a valores únicos y mejorar la búsqueda posterior
  const uniqueTripIds = new Set(stopTimes.map((stopTime) => stopTime.trip_id));

  const trips = await gtfs.getTrips({
    trip_id: Array.from(uniqueTripIds),
  });
  // Utiliza Map para acceder a las rutas por id en O(1)
  const routeMap = new Map(trips.map((trip) => [trip.route_id, trip]));
  const gtfsRoutes = await gtfs.getRoutes({
    route_id: Array.from(routeMap.keys()),
  });

  // Crear un mapa de trip_headsigns por route_id
  const tripHeadsignMap = new Map(
    trips.map((trip) => [trip.route_id, trip.trip_headsign]),
  );

  const routes = legacyOnly
    ? (routeShortName ? gtfsRoutes.filter(route=>route.route_short_name===routeShortName) : gtfsRoutes)
    : resolver.selectRoutes(gtfsRoutes,routeShortName);
  // Reuse exact route, stop identity and physical alias groups already read.
  const configuredObservations=new Map();
  if (!legacyOnly && !date && isStaticReady()) for (const route of routes) {
    const feed=observationFeed(route,gtfsConfig.agencies,activeExternalKeys);
    if (feed) configuredObservations.set(route.route_id,feed);
  }
  const stopsByRoute = new Map();
  if ([...configuredObservations.values()].some(feed=>feed.stopPredictionsUrl||feed.demandUrl)) {
    const tripRoutes=new Map(trips.map(trip=>[trip.trip_id,trip.route_id]));
    for (const row of stopTimes) {
      const routeId=tripRoutes.get(row.trip_id);
      if (!(configuredObservations.get(routeId)?.stopPredictionsUrl||configuredObservations.get(routeId)?.demandUrl)) continue;
      if (!stopsByRoute.has(routeId)) stopsByRoute.set(routeId,new Set());
      stopsByRoute.get(routeId).add(row.stop_id);
    }
  }

  // Only allocate the proof index when a current route opts in. Reuse the
  // already-loaded exact trips and stop_times once for this static snapshot.
  let scheduledPositionProof;
  const lineas = await Promise.all(
    routes.map(async (route) => {
      const scheduleRows = (
        await Promise.all(
          gtfsStop.map((stop) =>
            getStopSchedule(
              {
                stop_id: stop.stop_id,
                route_id: route.route_id,
              },
              date,
            ),
          ),
        )
      )
        .flat()
        .sort((a, b) => a.serviceDate && b.serviceDate ? Date.parse(a.fechaHoraLlegada)-Date.parse(b.fechaHoraLlegada) : a.tiempoRestante-b.tiempoRestante);
      const horarios=legacyOnly?scheduleRows:unique(scheduleRows,row=>`${row.trip_id}:${row.stop_sequence}`);

      let realtime = [];
      // Si hemos pasado fecha pasada/futura no habrá datos realtime
      // Solo sacamos realtime si no hay fecha definida (datos de hoy)
      if (!date && route.route_short_name !== 'RioSh') {
        //realtime = await getRTStopTimes({ stopTimes, route });
        realtime = await getRTStopTimes(horarios, route);
      }

      const destino = tripHeadsignMap.get(route.route_id) || '';
      const observations=configuredObservations.has(route.route_id) ? makeObservations({
        route,agencies:gtfsConfig.agencies,active:activeExternalKeys,ready:isStaticReady(),date,
        stopIds:stopsByRoute.get(route.route_id)||new Set(),stopGroups,
      }) : undefined;

      return {
        ...(legacyOnly ? {linea:route.route_short_name} : resolver.routeFields(route)),
        lineaId: route.route_id,
        ...(!legacyOnly ? {operador:route.agency_id}:{}),
        nombreLinea: route.route_long_name || route.route_short_name,
        colorLinea: publicRouteColor(route.route_color),
        colorTexto: publicRouteColor(route.route_text_color),
        // FIXME: El destino ya no se mostrará global por línea, si no por cada trip individual. Pendiente de borrar del endpoint.
        destino: destino,
        horarios: horarios.map(row=>{
          if(observations?.shapePositions!==true||!observations.stopIds.length)return publicSchedule(row);
          scheduledPositionProof ||= indexScheduledPositionProof(trips,stopTimes);
          const proof=scheduledPositionProof(route,configuredObservations.get(route.route_id),observations,row);
          return publicSchedule(proof?{...row,...proof}:row);
        }),
        realtime: realtime.map(publicRealtime),
        ...(observations ? {observations} : {}),
      };
    }),
  );

  return {
    parada,
    lineas,
  };
};

// El calendario se comparte por fecha local y generación estática.
const getActiveServiceIds = date => withStaticSnapshot(async () => {
  const now = date
    ? moment.tz(date, 'YYYYMMDD', 'Europe/Madrid')
    : moment().tz('Europe/Madrid');
  const currentDate = Number(now.format('YYYYMMDD'));
  return calendarMemo.get(currentDate, async () => {
    const epoch = versions.version().staticEpoch;
    const calendarDates = await gtfs.getCalendarDates();
    const calendars = await gtfs.getCalendars();
    const { serviceIds, recovered } = resolveActiveServices({
      date: currentDate,
      dayOfWeek: now.day(),
      calendars,
      calendarDates,
      trips: await gtfs.getTrips(),
      routes: await gtfs.getRoutes(),
    });
    if (versions.isStable() && epoch === versions.version().staticEpoch &&
        currentDate === Number(moment().tz('Europe/Madrid').format('YYYYMMDD'))) {
      updateGtfsCalendarCompatibility({ date: currentDate, recovered });
      if (recovered.length) {
        console.warn(`GTFS AUVASA: fallback de calendario activo para ${recovered.length} servicios`,
          JSON.stringify(recovered.slice(0, 10)));
      }
    }
    return serviceIds;
  });
});

// Obtenemos los horarios de una parada específica
// Esta función filtra los horarios de llegada de los autobuses en una parada dada, considerando solo los servicios activos para la fecha proponcionada.
const getStopSchedule = async ({ stop_id, route_id }, date) => {
  const standard=standardTimeForId(route_id);
  const serviceDate=standard?serviceDateKey(date):null;
  if (standard&&!serviceDate) return [];
  // Obtiene los service_id activos para la fecha proponcionada
  const activeServiceIds = await getActiveServiceIds(standard?serviceDate:date);

  // Recupera todos los viajes para la linea especificada
  const allTrips = await gtfs.getTrips({ route_id });

  // Filtra los viajes para incluir solo aquellos con service_id activo
  const activeTrips = allTrips.filter((trip) =>
    activeServiceIds.has(trip.service_id),
  );

  // Obtiene los tiempos de parada para la parada especificada
  const stopTimes = await gtfs.getStoptimes({ stop_id });

  // Crea un mapa de trip_headsigns por trip_id para buscar el destino más rápido
  const tripHeadsignMap = new Map(
    activeTrips.map((trip) => [trip.trip_id, trip.trip_headsign]),
  );

  // Filtra los tiempos de parada para incluir solo aquellos que corresponden a viajes activos y mapea los tiempos de parada a un formato más legible, incluyendo el tiempo restante y el destino
  const activeTripIds = new Set(activeTrips.map(trip => trip.trip_id));
  const hintIndex=stopTimes.some(row=>activeTripIds.has(row.trip_id)&&!row.stop_headsign?.trim()) && getStopMunicipality(stop_id)
    ? await hintMemo.get(route_id,()=>indexHint(gtfs.openDb(gtfsConfig),route_id,getStopMunicipality)).catch(()=>null)
    : null;
  const filteredStopTimes = stopTimes
    .filter((stopTime) =>
      activeTripIds.has(stopTime.trip_id),
    )
    .map((stopTime) => {
      const corrected=standard?gtfsDateTime(stopTime.arrival_time,serviceDate):null;
      if (standard&&!corrected) return null;
      const legacyArrival=getFullArrivalDateTime(stopTime.arrival_time,date);
      const fullArrivalDateTime=standard?corrected:legacyArrival;
      // Preserve the established explicit-date remaining field on ordinary
      // unchanged clock rows. On affected rows/current service use the epoch.
      const remaining=standard&&(!date||Date.parse(fullArrivalDateTime)!==Date.parse(legacyArrival))
        ? minutesFromEpoch(Date.parse(fullArrivalDateTime)) : getRemainingMinutes(stopTime.arrival_time);
      return {
        trip_id: stopTime.trip_id,
        stop_sequence: stopTime.stop_sequence,
        llegada: stopTime.arrival_time,
        tiempoRestante: remaining,
        destino: stopTime.stop_headsign?.trim() || tripHeadsignMap.get(stopTime.trip_id) || '',
        ...(hintIndex?.get(stopTime.trip_id)?.get(stopTime.stop_sequence) ? {viaMunicipio:hintIndex.get(stopTime.trip_id).get(stopTime.stop_sequence)}:{}),
        fechaHoraLlegada: fullArrivalDateTime,
        ...(standard?{serviceDate}:{}),
      };
    })
    .filter(Boolean)
    .sort((a,b)=>standard?Date.parse(a.fechaHoraLlegada)-Date.parse(b.fechaHoraLlegada):a.tiempoRestante-b.tiempoRestante); // Ordena los tiempos de parada por tiempo restante

  // Devuelve los tiempos de parada filtrados y ordenados
  return filteredStopTimes;
};

//
const getRTStopTimes = async (stopTimes, route) => {
  // Crear un mapa para búsqueda rápida
  const stopTimesMap = new Map(
    stopTimes.map((sT) => [`${sT.trip_id}-${sT.stop_sequence}`, sT]),
  );

  const snapshot = createRealtimeSnapshot(
    gtfs, stopTimes.map(s => s.trip_id), versions.version(), undefined,
    { stops: stopTimes, routeId: route.route_id },
  );
  const rtStopTimesMap = new Map(
    snapshot.updates.filter(row => row.route_id === route.route_id)
      .map(row => [`${row.trip_id}-${row.stop_sequence}`, row]),
  );
  const vehiclePositionsMap = new Map();
  for (const [tripId, positions] of snapshot.positions) {
    vehiclePositionsMap.set(tripId, positions.map(position => ({
      vehicleId: position.vehicle_id,
      matricula: position.vehicle_license_plate,
      latitud: position.latitude,
      longitud: position.longitude,
      velocidad: position.speed,
      ocupacion: position.occupancy_status,
    })));
  }

  // Iterar sobre los elementos en stopTimesMap
  const rtStopTimesNew = Array.from(stopTimesMap).map(
    async ([key, scheduledStop]) => {
      const rtSt = rtStopTimesMap.get(key);

      // OPTIMIZACIÓN: Usar lookup O(1) en lugar de consulta individual
      const vehiclePosition = vehiclePositionsMap.get(scheduledStop.trip_id) || [];
      const hasVehiclePosition = vehiclePosition && vehiclePosition.length > 0;

      let updated_arrival;
      let schedule_relationship;
      let propagated = 'false';
      let delay;
      let scheduled_arrival = scheduledStop.fechaHoraLlegada;
      // Si no hay actualización RT para un trip_id programado
      if (rtSt === undefined) {
        // Si no hay datos realtime buscamos el delay más cercano
        // y lo aplicamos a la hora programada
        const propagatedDelay = getPropagatedDelay(
          snapshot, scheduledStop.trip_id,
          scheduledStop.stop_sequence, scheduledStop.serviceDate,
        );
        if (propagatedDelay) {
          updated_arrival = moment
            .tz(scheduled_arrival, 'UTC')
            .tz('Europe/Madrid')
            .add(propagatedDelay, 'seconds')
            .format('YYYY-MM-DDTHH:mm:ssZ');
          propagated = 'true';
          schedule_relationship = 'SCHEDULED';
        } else {
          updated_arrival = null;
        }

        // Calculamos el delay ya que arrival_delay puede venir vacío
        if (scheduled_arrival && updated_arrival) {
          const shiftSeconds =
            (new Date(scheduled_arrival) - new Date(updated_arrival)) / 1000;
          const shiftMinutes =
            Math.sign(shiftSeconds) * Math.abs(Math.floor(shiftSeconds / 60));
          // Si es menor de 60s lo mostramos como 0
          delay = Math.abs(shiftSeconds) < 60 ? 0 : shiftMinutes;
        }

        return {
          trip_id: scheduledStop.trip_id,
          vehicleId: hasVehiclePosition ? vehiclePosition[0].vehicleId : null,
          matricula: hasVehiclePosition ? vehiclePosition[0].matricula : null,
          stop_sequence: scheduledStop.stop_sequence,
          desfase: delay !== undefined ? delay : null,
          latitud: hasVehiclePosition ? vehiclePosition[0].latitud : null,
          longitud: hasVehiclePosition ? vehiclePosition[0].longitud : null,
          velocidad: hasVehiclePosition ? vehiclePosition[0].velocidad : null,
          ocupacion: hasVehiclePosition ? vehiclePosition[0].ocupacion : null,
          propagated_delay: propagated ? propagated : null,
          fechaHoraLlegada: updated_arrival,
          schedule_relationship: schedule_relationship
            ? schedule_relationship
            : null,
        };
      }

      // Si hay datos RT los usamos directamente
      let arrivalTime;
      let fullArrivalDateTime;
      if (rtSt.arrival_timestamp) {
        let timestamp = new Date(rtSt.arrival_timestamp * 1000).toISOString();
        arrivalTime = moment
          .tz(timestamp, 'UTC')
          .tz('Europe/Madrid')
          .format('HH:mm:ss');
        fullArrivalDateTime = moment
          .tz(timestamp, 'UTC')
          .tz('Europe/Madrid')
          .format('YYYY-MM-DDTHH:mm:ssZ');
      } else {
        return null;
      }

      return {
        trip_id: rtSt.trip_id,
        vehicleId: hasVehiclePosition ? vehiclePosition[0].vehicleId : null,
        matricula: hasVehiclePosition ? vehiclePosition[0].matricula : null,
        llegada: arrivalTime,
        tiempoRestante: scheduledStop.serviceDate ? minutesFromEpoch(Date.parse(fullArrivalDateTime)) : getRemainingMinutes(arrivalTime),
        desfase: calculateTimeShift({ scheduledStop, rtSt }),
        latitud: hasVehiclePosition ? vehiclePosition[0].latitud : null,
        longitud: hasVehiclePosition ? vehiclePosition[0].longitud : null,
        velocidad: hasVehiclePosition ? vehiclePosition[0].velocidad : null,
        ocupacion: hasVehiclePosition ? vehiclePosition[0].ocupacion : null,
        propagated_delay: propagated ? propagated : null,
        fechaHoraLlegada: fullArrivalDateTime,
        estado: rtSt.schedule_relationship ? rtSt.schedule_relationship : null,
      };
    },
  );

  // Esperar a que todas las promesas se resuelvan
  const resolvedStopTimes = await Promise.all(rtStopTimesNew);

  // Filtrar cualquier objeto que sea null
  const filteredStopTimes = resolvedStopTimes.filter(
    (stopTime) => stopTime !== null && stopTime.fechaHoraLlegada !== undefined,
  );

  // Ordenar si es necesario
  filteredStopTimes.sort((a, b) => {
    // Si alguno de los elementos es null, colócalo al final
    if (a.fechaHoraLlegada === null) return 1;
    if (b.fechaHoraLlegada === null) return -1;

    // Si ninguno es null, procede con la comparación normal
    return standardTimeForId(route.route_id) ? Date.parse(a.fechaHoraLlegada)-Date.parse(b.fechaHoraLlegada) : a.fechaHoraLlegada.localeCompare(b.fechaHoraLlegada);
  });

  return filteredStopTimes;
};

// Antigua función getRTStopTimes que hacía uso de CACHE
// TODO: Eliminar cuando ya no sea necesario para pruebas
// Obtenemos las actualizaciones en tiempo real de una parada
const getRTStopTimesLegacy = async ({ stopTimes, route }) => {
  // Crear un mapa para búsqueda rápida
  const stopTimesMap = new Map(
    stopTimes.map((sT) => [`${sT.trip_id}-${sT.stop_sequence}`, sT]),
  );

  // Iteremos los datos RT en cache para la línea indicada
  // y que el trip_id y stop_sequence exista en los datos programados
  const rtStopTimes = (await getCachedRtStopTimes())
    .filter(rtSt => {
      const key = `${rtSt.trip_id}-${rtSt.stop_sequence}`;
      return rtSt.route_id === route.route_id && stopTimesMap.has(key);
    })
    .map(async rtSt => {
      const key = `${rtSt.trip_id}-${rtSt.stop_sequence}`;
      const scheduledStop = stopTimesMap.get(key);
      let arrivalTime;
      let fullArrivalDateTime;
      // rtSt.arrival_timestamp a veces viene como null, si es así devolvemos vacío
      if (rtSt.arrival_timestamp) {
        // Convertimos el Unix timestamp a ms y luego a una cadena ISO 8601
        let timestamp = new Date(rtSt.arrival_timestamp * 1000).toISOString();
        arrivalTime = moment
          .tz(timestamp, 'UTC')
          .tz('Europe/Madrid')
          .format('HH:mm:ss');
        // Fecha completa del timestamp en zona horaria local
        fullArrivalDateTime = moment
          .tz(timestamp, 'UTC')
          .tz('Europe/Madrid')
          .format('YYYY-MM-DDTHH:mm:ssZ');
      } else {
        return [];
      }
      // Obtener la posición del vehículo
      const vehiclePosition = await gtfsGetBusPosition(rtSt.trip_id);

      // Comprobar si vehiclePosition existe y tiene al menos un elemento
      const hasVehiclePosition = vehiclePosition && vehiclePosition.length > 0;
      return {
        trip_id: rtSt.trip_id,
        vehicleId: hasVehiclePosition ? vehiclePosition[0].vehicleId : null,
        matricula: hasVehiclePosition ? vehiclePosition[0].matricula : null,
        llegada: arrivalTime,
        tiempoRestante: scheduledStop.serviceDate ? minutesFromEpoch(Date.parse(fullArrivalDateTime)) : getRemainingMinutes(arrivalTime),
        desfase: calculateTimeShift({ scheduledStop, rtSt }),
        latitud: hasVehiclePosition ? vehiclePosition[0].latitud : null,
        longitud: hasVehiclePosition ? vehiclePosition[0].longitud : null,
        velocidad: hasVehiclePosition ? vehiclePosition[0].velocidad : null,
        ocupacion: hasVehiclePosition ? vehiclePosition[0].ocupacion : null,
        fechaHoraLlegada: fullArrivalDateTime, // Incluye la fecha y hora completa de llegada
        estado: rtSt.schedule_relationship ? rtSt.schedule_relationship : null,
      };
    });

  // Esperar a que todas las promesas se resuelvan
  const resolvedStopTimes = await Promise.all(rtStopTimes);

  // Filtrar cualquier objeto que tenga llegada como undefined
  const filteredStopTimes = resolvedStopTimes.filter(
    (stopTime) => stopTime.llegada !== undefined,
  );

  // Ordenar si es necesario
  filteredStopTimes.sort((a, b) => standardTimeForId(route.route_id) ? Date.parse(a.fechaHoraLlegada)-Date.parse(b.fechaHoraLlegada) : a.llegada.localeCompare(b.llegada));

  return filteredStopTimes;
};

const getCachedRtStopTimes = async () => {
  const cacheKey = 'gtfsStopTimesUpdates';
  const cachedUpdates = getAllCacheKeys(cacheKey) || {};
  return Object.values(cachedUpdates);
};

const ALERT_ENTITY_METADATA_FIELDS = new Set([
  'alert_id',
  'created_timestamp',
  'expiration_timestamp',
]);

const normalizeAlertId = (value) => {
  if (value === undefined || value === null || value === '') {
    return null;
  }

  return String(value);
};

const getAlertInformedEntities = (alert) => {
  if (
    Array.isArray(alert.informed_entity) &&
    alert.informed_entity.length > 0
  ) {
    return alert.informed_entity;
  }

  if (
    Array.isArray(alert.informed_entities) &&
    alert.informed_entities.length > 0
  ) {
    return alert.informed_entities;
  }

  return [];
};

const getAlertEntitySelector = (entity) => {
  if (!entity || typeof entity !== 'object') {
    return null;
  }

  return Object.fromEntries(
    Object.entries(entity)
      .filter(([key]) => !ALERT_ENTITY_METADATA_FIELDS.has(key))
      .sort(([keyA], [keyB]) => keyA.localeCompare(keyB)),
  );
};

const canonicalizeAlertValue = (value) => {
  if (Array.isArray(value)) {
    return value
      .map(canonicalizeAlertValue)
      .sort((valueA, valueB) =>
        JSON.stringify(valueA).localeCompare(JSON.stringify(valueB)),
      );
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([keyA], [keyB]) => keyA.localeCompare(keyB))
        .map(([key, nestedValue]) => [
          key,
          canonicalizeAlertValue(nestedValue),
        ]),
    );
  }

  return value === undefined ? null : value;
};

const serializeAlertKey = (value) =>
  JSON.stringify(canonicalizeAlertValue(value));

const parseActivePeriod = (activePeriod) => {
  if (typeof activePeriod !== 'string') {
    return activePeriod ?? null;
  }

  try {
    return JSON.parse(activePeriod);
  } catch {
    return activePeriod;
  }
};

const getAlertContent = (alert) => ({
  cause: alert.cause ?? null,
  effect: alert.effect ?? null,
  activePeriod: alert.active_period ?? null,
  startTime: alert.start_time ?? null,
  endTime: alert.end_time ?? null,
  headerText: alert.header_text ?? alert.headline ?? null,
  descriptionText: alert.description_text ?? alert.description ?? null,
});

const getUniqueAlertEntities = (entities) => {
  const seen = new Set();

  return entities.filter((entity) => {
    const key = serializeAlertKey(getAlertEntitySelector(entity));
    if (seen.has(key)) {
      return false;
    }

    seen.add(key);
    return true;
  });
};

const formatServiceAlerts = (serviceAlerts, lineas, paradas) => {
  const routesById = new Map(
    lineas.map((linea) => [normalizeAlertId(linea.route_id), linea]),
  );
  const stopsById = new Map(
    paradas.map((parada) => [normalizeAlertId(parada.stop_id), parada]),
  );
  const stopsByCode = new Map(
    paradas.map((parada) => [normalizeAlertId(parada.stop_code), parada]),
  );
  const seenAlerts = new Set();
  const formattedAlerts = [];

  for (const alert of serviceAlerts) {
    const content = getAlertContent(alert);
    const alertId = normalizeAlertId(alert.id ?? alert.alert_id);
    const informedEntities = getUniqueAlertEntities(
      getAlertInformedEntities(alert),
    );
    const entitiesForOutput = informedEntities.length
      ? informedEntities
      : [null];
    const informedEntitiesKey = informedEntities.map(getAlertEntitySelector);

    for (const entity of entitiesForOutput) {
      const entitySelector = getAlertEntitySelector(entity);
      const deduplicationKey = serializeAlertKey({
        content: {
          cause: content.cause,
          effect: content.effect,
          header_text: content.headerText,
          description_text: content.descriptionText,
          url: alert.url ?? null,
          tts_header_text: alert.tts_header_text ?? null,
          tts_description_text: alert.tts_description_text ?? null,
          severity_level: alert.severity_level ?? null,
        },
        informed_entities: informedEntitiesKey,
        active_period: parseActivePeriod(content.activePeriod),
        start_time: content.startTime,
        end_time: content.endTime,
        entity: entitySelector,
      });

      if (seenAlerts.has(deduplicationKey)) {
        continue;
      }
      seenAlerts.add(deduplicationKey);

      const routeId = normalizeAlertId(entity?.route_id);
      const stopId = normalizeAlertId(entity?.stop_id);
      const routeInfo = routeId ? routesById.get(routeId) : null;
      const stopInfo = stopId
        ? stopsById.get(stopId) || stopsByCode.get(stopId)
        : null;

      formattedAlerts.push({
        id: alertId,
        cause: content.cause,
        effect: alert.effect ?? null,
        active_period: content.activePeriod,
        url: alert.url ?? null,
        header_text: content.headerText,
        description_text: content.descriptionText,
        ruta: {
          causa: content.cause,
          gtfsRouteId: routeId,
          linea: routeInfo?.route_short_name ?? null,
          parada: stopInfo?.stop_code ?? null,
          start_time: content.startTime,
          end_time: content.endTime,
          active_period: content.activePeriod,
          is_update: alert.is_updated ?? null,
        },
        resumen: content.headerText,
        descripcion: content.descriptionText,
      });
    }
  }

  return formattedAlerts;
};

const readGtfsAlerts = async (gtfsClient = gtfs) => {
  try {
    if (!gtfsClient) {
      return { alerts: [], valid: false };
    }

    const [serviceAlerts, lineas, paradas] = await Promise.all([
      Promise.resolve(gtfsClient.getServiceAlerts()),
      Promise.resolve(gtfsClient.getRoutes()),
      Promise.resolve(gtfsClient.getStops()),
    ]);

    const alerts = formatServiceAlerts(
      Array.isArray(serviceAlerts) ? serviceAlerts : [],
      Array.isArray(lineas) ? lineas : [],
      Array.isArray(paradas) ? paradas : [],
    );
    return { alerts, valid: Array.isArray(serviceAlerts) };
  } catch (error) {
    console.error(error);
    // Si hay algún error devolvemos un array vacío.
    return { alerts: [], valid: false };
  }
};

const gtfsGetAlerts = async (gtfsClient = gtfs) => (await readGtfsAlerts(gtfsClient)).alerts;

// Obtener los minutos restantes hasta la llegada de la hora indicada
const getRemainingMinutes = (targetTime) => {
  const now = new Date();
  const targetDate = getDateFromTime(targetTime);
  return Math.floor((targetDate - now) / (1000 * 60));
};

// Función para obtener la fecha y hora completa de llegada
const getFullArrivalDateTime = (targetTime, providedDate) => {
  // Si providedDate es null, usamos la fecha de hoy
  const now = providedDate
    ? moment(providedDate).tz('Europe/Madrid')
    : moment().tz('Europe/Madrid');
  let [hh, mm, ss] = targetTime.split(':');
  hh = parseInt(hh);
  mm = parseInt(mm);
  ss = parseInt(ss);

  // Ajustar la hora si es mayor a 24 para indicar que es del día siguiente
  if (hh >= 24) {
    // Resta 24 a la hora y suma un día a la fecha
    hh -= 24;
    now.add(1, 'days');
  }

  const targetDate = now.clone().hour(hh).minute(mm).second(ss);
  // Formatear la fecha y hora sin milisegundos y en la zona horaria de Madrid
  return targetDate.format('YYYY-MM-DDTHH:mm:ssZ');
};

// Obtenemos el desfase entre el horario programado y el horario en tiempo real
const calculateTimeShift = ({ scheduledStop, rtSt }) => {
  const scheduledTime = scheduledStop.serviceDate ? new Date(scheduledStop.fechaHoraLlegada) : getDateFromTime(scheduledStop.llegada);
  const rtTime = new Date(rtSt.arrival_timestamp * 1000);
  const shiftSeconds = (scheduledTime - rtTime) / 1000;

  // Calcular el desfase en minutos, manteniendo el signo
  const shiftMinutes =
    Math.sign(shiftSeconds) * Math.abs(Math.floor(shiftSeconds / 60));

  // Si el desfase es menor a 60 segundos, considerarlo como 0
  return Math.abs(shiftSeconds) < 60 ? 0 : shiftMinutes;
};

// Obtener la fecha para la hora indicada en formato HH:mm:ss
const getDateFromTime = (time) => {
  const now = new Date();
  const [hh, mm, ss] = time.split(':');
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, ss);
};

const tripPrefixes = gtfsConfig.agencies.map(a => a.prefix).filter(Boolean);
const matchingTripIds = tripId => {
  if (!gtfs) return [];
  return internalTripCandidates(tripId, [...new Set(tripPrefixes)])
    .filter(candidate => candidate && gtfs.getTrips({trip_id:candidate}).length);
};
const isAmbiguousTripId = tripId => matchingTripIds(tripId).length > 1;
const resolveInternalTripId = tripId => {
  const matches = matchingTripIds(tripId);
  return matches.length > 1 ? null : (matches[0] || String(tripId ?? ''));
};

// Función para obtener todas las posiciones de vehículos en tiempo real
const gtfsGetBusPosition = async (tripId) => {
  try {
    const matches=matchingTripIds(tripId);
    if(matches.length>1)return {error:'Identificador de viaje ambiguo'};
    if(!matches.length&&!dormantConnector())return {error:`No hay datos disponibles en tiempo real para el viaje ${tripId}.`};
    const internalTripId=matches[0]||String(tripId??'');
    // A leftover realtime row cannot establish a trip that the static import retired.
    const vehiclePositions = await gtfs.getVehiclePositions({ trip_id: internalTripId });

    if (!vehiclePositions || vehiclePositions.length === 0) {
      return {
        error: `No hay datos disponibles en tiempo real para el viaje ${tripId}.`,
      };
    }

    return vehiclePositions.map(position => ({
      updateId: position.update_id,
      latitud: position.latitude,
      longitud: position.longitude,
      velocidad: position.speed,
      tripId: publicTripId(position.trip_id),
      vehicleId: publicTripId(position.vehicle_id),
      matricula: position.vehicle_license_plate,
      ocupacion: position.occupancy_status,
      timestamp: position.timestamp,
      isUpdated: position.isUpdated,
    }));
  } catch (error) {
    console.error(
      'Error al obtener las posiciones de los vehículos para el viaje %s:',
      tripId,
      error
    );
    return { error: 'Error al procesar la solicitud.' };
  }
};

// Route-level vehicle positions are independent of trip linkage. This is
// deliberately separate from /busPosition/:tripId: never fabricate a trip_id
// just to make a live marker fit a trip-oriented response.
async function getDemandRoute(routeIdentifier,kind,stopIds=[]) {
  if(typeof routeIdentifier!=='string'||!routeIdentifier.startsWith('EXT:')||!isStaticReady()||staticUnavailable||!versions.isStable())return null;
  const feed=gtfsConfig.agencies.find(a=>a.demandUrl&&activeExternalKeys.has(a.agency_key)&&routeIdentifier.startsWith(a.prefix));
  if(!feed)return null;
  const route=gtfs.openDb(gtfsConfig).prepare('SELECT * FROM routes WHERE route_id=?').get(routeIdentifier);
  if(!route)return null;
  const epoch=versions.version().staticEpoch,demandEpoch=demandManager.epoch(feed.agency_key),valid=()=>isStaticReady()&&!staticUnavailable&&versions.isStable()&&versions.version().staticEpoch===epoch&&demandManager.epoch(feed.agency_key)===demandEpoch&&activeExternalKeys.has(feed.agency_key);
  const digest=await demandDigestMemo.get(feed.agency_key,()=>demandCache.readGeneration(demandCache.cacheDirectory(gtfsConfig)).feeds[feed.agency_key]?.current?.digest);
  if(!valid()||!digest)return null;
  if(stopIds.length){
    const members=await demandMembershipMemo.get(routeIdentifier,()=>new Set(gtfs.openDb(gtfsConfig).prepare('SELECT DISTINCT st.stop_id FROM stop_times st JOIN trips t ON st.trip_id=t.trip_id WHERE t.route_id=?').all(routeIdentifier).map(x=>x.stop_id)));
    if(!valid()||stopIds.some(id=>!id.startsWith(feed.prefix)||!members?.has(id)))return null;
  }
  return {route,context:{feed,digest,kind,route:routeIdentifier.slice(feed.prefix.length),stops:stopIds.map(id=>id.slice(feed.prefix.length)).sort(),valid}};
}
async function formatDemandPredictions({context},result){
  const empty={version:1,coverage:[],predictions:[],state:'unavailable'};
  if(!context.valid())return empty;
  const predictions=await validatePredictionDestinations(result.predictions,routeId=>destinationMemo.get(routeId,()=>indexRouteDestinations(gtfs.openDb(gtfsConfig),routeId)));
  const refreshed=demandManager.refresh({...result,predictions});
  return context.valid()?{version:1,coverage:[refreshed.coverage],predictions:refreshed.predictions,state:refreshed.state}:empty;
}
async function formatDemandPositions({route,context},result){
  if(!context.valid()||!result.positions.length)return [];
  const shapes=await demandShapeMemo.get(route.route_id,()=>new Set(gtfs.openDb(gtfsConfig).prepare('SELECT DISTINCT shape_id FROM trips WHERE route_id=?').all(route.route_id).map(x=>x.shape_id)));
  if(!context.valid())return [];
  const resolver=migrationResolver();
  return demandManager.refresh(result).positions.filter(p=>shapes?.has(p.shapeId)).map(p=>({lineaId:route.route_id,...resolver.routeFields(route),tripId:null,vehicleId:p.vehicleId,latitud:p.latitude,longitud:p.longitude,velocidad:null,timestamp:null,receivedAt:p.receivedAt,isUpdated:null}));
}
async function demandPredictions(routeIdentifier,stopIds){
  const demand=await getDemandRoute(routeIdentifier,'stop-predictions',stopIds);
  if(!demand)return {error:'Ruta o paradas no disponibles para observaciones',invalidDemand:true};
  const {context}=demand;
  const result=await demandManager.get(context);
  const lookbackRevision=demandLookback.observeGeneration(context,result.generationId,result.generationObservedAt);
  const lookbackGeneration=lookbackRevision?result.generationId:null;
  const direct=await formatDemandPredictions(demand,result);
  if(!context.valid())return formatDemandPredictions(demand,result);
  const withPredictions=(rows,estimated=false)=>({...direct,predictions:rows,
    state:predictionsState(direct.state,rows),
    ...(estimated?{coverage:(direct.coverage||[]).map(c=>({...c,partial:true}))}:{})});
  // Direct evidence may be superseded by another user's overlapping batch.
  const currentDirect=()=>demandManager.current(context,demandManager.refresh({...result,predictions:direct.predictions}).predictions);
  const mergeSources=(normal,auxiliary)=>{
    const rows=new Map(),conflicts=new Set();
    for(const row of [...normal,...auxiliary]){
      const key=JSON.stringify([row.routeId,row.stopId,row.predictionId]),prior=rows.get(key);
      if(!prior||Date.parse(row.receivedAt)>Date.parse(prior.receivedAt)){rows.set(key,row);conflicts.delete(key);}
      else if(row.receivedAt===prior.receivedAt&&(row.arrivalTime!==prior.arrivalTime||row.shapeId!==prior.shapeId||row.destination!==prior.destination))conflicts.add(key);
    }
    return [...rows].filter(([key])=>!conflicts.has(key)).map(([,row])=>row);
  };
  const auxiliaryCurrent=()=>demandLookback.isCurrentGeneration(context,lookbackGeneration,lookbackRevision);
  const currentSources=observations=>auxiliaryCurrent()?mergeSources(observations.normal,observations.auxiliary):observations.normal;
  const history=async()=>{
    const observations=demandManager.history(context),auxiliary=demandLookback.sources(context,lookbackGeneration,lookbackRevision);
    const checkedAt=Date.now();
    const validate=rows=>validatePredictionDestinations(rows,routeId=>
      destinationMemo.get(routeId,()=>indexRouteDestinations(gtfs.openDb(gtfsConfig),routeId)));
    const [normal,extra]=await Promise.all([validate(observations),validate(auxiliary)]);
    if(!context.valid())return {normal:[],auxiliary:[]};
    const normalFresh=demandManager.current(context,demandManager.refresh({predictions:normal,positions:[],checkedAt}).predictions);
    const auxFresh=auxiliaryCurrent()?demandManager.refresh({predictions:extra,positions:[],checkedAt}).predictions:[];
    return {normal:normalFresh,auxiliary:auxFresh};
  };
  const retain=(observations,rows,now)=>observations.filter(p=>stopIds.includes(p.stopId)&&
    !rows.some(d=>d.stopId===p.stopId)&&freshSource(p,now,{allowNow:true}))
    .map(p=>({...p,predictionType:'retained'}));
  try {
    let observations=await history();
    if(!context.valid())return formatDemandPredictions(demand,result);
    let stamp=Date.now(),freshDirect=currentDirect().filter(p=>freshSource(p,stamp,{allowNow:true}));
    let retained=retain(observations.normal,freshDirect,stamp);
    let missing=stopIds.filter(id=>![...freshDirect,...retained].some(p=>p.stopId===id));
    // Preserve the last coherent target observation before trying propagation.
    // The historical original row remains internal and never becomes a
    // derived source row or receives a renewed timestamp.
    const lookbackPossible=targets=>context.feed.demandLookback===true&&auxiliaryCurrent()&&targets.some(id=>
      result.availableStopIds?.includes(id.slice(context.feed.prefix.length))||demandLookback.hasTarget(context,id,lookbackGeneration,lookbackRevision));
    if(!missing.length||(!currentSources(observations).some(p=>p.shapeId)&&!lookbackPossible(missing)))
      return withPredictions([...freshDirect,...retained],retained.length>0);
    const day=moment().tz('Europe/Madrid'),date=day.format('YYYYMMDD');
    const activeToday=await getActiveServiceIds(date);
    const activeYesterday=day.hour()<5?await getActiveServiceIds(day.clone().subtract(1,'day').format('YYYYMMDD')):new Set();
    const index=await propagationMemo.get(routeIdentifier,()=>indexRouteTrips(gtfs.openDb(gtfsConfig),routeIdentifier));
    observations=await history();
    if(!context.valid())return formatDemandPredictions(demand,result);
    stamp=Date.now();const wall=moment(stamp).tz('Europe/Madrid');
    freshDirect=currentDirect().filter(p=>freshSource(p,stamp,{allowNow:true}));
    retained=retain(observations.normal,freshDirect,stamp);
    if(wall.format('YYYYMMDD')!==date||(wall.hour()<5)!==(day.hour()<5))
      return withPredictions([...freshDirect,...retained],retained.length>0);
    missing=stopIds.filter(id=>![...freshDirect,...retained].some(p=>p.stopId===id));
    let propagated=propagatePredictions({routeId:routeIdentifier,targets:missing,direct:freshDirect,cached:currentSources(observations),
      index,activeToday,activeYesterday,now:stamp});
    const unresolved=missing.filter(id=>!propagated.some(p=>p.stopId===id));
    if(lookbackPossible(unresolved)){
      const targets=unresolved.filter(id=>result.availableStopIds?.includes(id.slice(context.feed.prefix.length))||demandLookback.hasTarget(context,id,lookbackGeneration,lookbackRevision));
      const elapsedSeconds=standardTimeForId(routeIdentifier)?{
        today:elapsedServiceSeconds(stamp,date),
        yesterday:elapsedServiceSeconds(stamp,day.clone().subtract(1,'day').format('YYYYMMDD')),
      }:undefined;
      const candidate=chooseLookbackCandidate({index,targets,activeToday,activeYesterday,elapsedSeconds,
        wallSeconds:wall.hour()*3600+wall.minute()*60+wall.second()});
      const stillMissing=()=>{
        if(!candidate||!context.valid()||!auxiliaryCurrent())return false;
        const t=Date.now(),local=moment(t).tz('Europe/Madrid');
        if(local.format('YYYYMMDD')!==date||(local.hour()<5)!==(day.hour()<5))return false;
        const nowDirect=currentDirect(),raw=demandManager.history(context),aux=demandLookback.sources(context,lookbackGeneration,lookbackRevision);
        if([...nowDirect,...raw].some(p=>p.stopId===candidate.target&&freshSource(p,t,{allowNow:true})))return false;
        const sources=mergeSources(raw,aux);
        if(sources.some(p=>p.stopId===candidate.source&&p.shapeId===candidate.shapeId&&freshSource(p,t)))return false;
        return !propagatePredictions({routeId:routeIdentifier,targets:[candidate.target],direct:nowDirect,cached:sources,
          index,activeToday,activeYesterday,now:t}).length;
      };
      if(candidate){
        await demandLookback.resolve(context,candidate,result,c=>demandManager.get(c),stillMissing,lookbackRevision);
        if(!context.valid())return formatDemandPredictions(demand,result);
        observations=await history();
        if(!context.valid())return formatDemandPredictions(demand,result);
        stamp=Date.now();const after=moment(stamp).tz('Europe/Madrid');
        freshDirect=currentDirect().filter(p=>freshSource(p,stamp,{allowNow:true}));
        retained=retain(observations.normal,freshDirect,stamp);
        if(after.format('YYYYMMDD')!==date||(after.hour()<5)!==(day.hour()<5))
          return withPredictions([...freshDirect,...retained],retained.length>0);
        missing=stopIds.filter(id=>![...freshDirect,...retained].some(p=>p.stopId===id));
        propagated=propagatePredictions({routeId:routeIdentifier,targets:missing,direct:freshDirect,cached:currentSources(observations),
          index,activeToday,activeYesterday,now:stamp});
      }
    }
    return withPredictions([...freshDirect,...retained,...propagated],retained.length>0||propagated.length>0);
  } catch {
    // Optional history/index failures may not break current direct arrivals.
    if(!context.valid())return formatDemandPredictions(demand,result);
    return withPredictions(currentDirect());
  }
}
// Exact optional scoped GPS is opt-in. The public route-wide array and legacy
// trip positions remain unchanged; no provider request on invalid membership.
async function scopedPositions(routeIdentifier,shapeId,demand){
  const invalid=()=>({error:'Ruta o variante no disponible para posiciones',invalidDemand:true});
  const empty=()=>({version:1,state:'unavailable',positions:[],coverage:[]});
  const selected=await getDemandRoute(routeIdentifier,'vehicle-positions');
  if(!selected||selected.context.feed.demandShapePositions!==true||typeof shapeId!=='string'||!shapeId.startsWith(selected.context.feed.prefix))return invalid();
  const {route,context}=selected;
  const shapes=await demandShapeMemo.get(route.route_id,()=>new Set(gtfs.openDb(gtfsConfig).prepare('SELECT DISTINCT shape_id FROM trips WHERE route_id=?').all(route.route_id).map(x=>x.shape_id)));
  if(!context.valid())return empty();
  if(!shapes?.has(shapeId))return invalid();
  const scoped={...context,positionShapeId:shapeId.slice(context.feed.prefix.length)};
  const result=await shapePositionsManager.get(scoped,demand);
  if(!context.valid())return empty();
  const fresh=shapePositionsManager.refresh(scoped,result),resolver=migrationResolver();
  return {version:1,state:fresh.state,coverage:[fresh.coverage],positions:fresh.positions.map(p=>({lineaId:route.route_id,...resolver.routeFields(route),shapeId:p.shapeId,tripId:null,vehicleId:p.vehicleId,latitud:p.latitude,longitud:p.longitude,velocidad:null,timestamp:null,receivedAt:p.receivedAt,ageSeconds:p.ageSeconds,isUpdated:null}))};
}
async function demandPositions(routeIdentifier){
  const demand=await getDemandRoute(routeIdentifier,'vehicle-positions');
  if(!demand)return {error:'Ruta no disponible para observaciones',invalidDemand:true};
  return formatDemandPositions(demand,await demandManager.get(demand.context));
}
const gtfsGetBusPositionsForRoute = async (routeIdentifier) => {
  const demand=await getDemandRoute(routeIdentifier,'vehicle-positions');
  if(demand)return formatDemandPositions(demand,demandManager.cached(demand.context));
  try {
    const resolver = migrationResolver();
    const allRoutes = await gtfs.getRoutes();
    const selected = resolver.selectRoutes(allRoutes, routeIdentifier);
    if (!selected.length) return {error: 'No existe esa línea'};
    const positions = await gtfs.getVehiclePositions();
    const linkedTripIds = [...new Set(positions.map(p => p.trip_id).filter(Boolean))];
    const trips = linkedTripIds.length ? await gtfs.getTrips({trip_id:linkedTripIds}) : [];
    return formatRouteVehiclePositions({
      routes:selected,
      positions,
      trips,
      routeFields:route => resolver.routeFields(route),
      publicTripId,
    });
  } catch (error) {
    console.error('Error al obtener posiciones de vehículos por línea:', error);
    return {error: 'Error al procesar la solicitud.'};
  }
};

const gtfsGetStopPredictionsForRoute = async routeIdentifier => {
  const demand=await getDemandRoute(routeIdentifier,'stop-predictions');
  if(demand)return formatDemandPredictions(demand,demandManager.cached(demand.context));
  try {
    const resolver = migrationResolver();
    const selected = resolver.selectRoutes(await gtfs.getRoutes(), routeIdentifier);
    if (!selected.length) return {error:'No existe esa línea'};
    const feedKeys = [...new Set(selected.map(route => {
      const match = String(route.route_id || '').match(/^EXT:([a-zA-Z0-9_-]+):/);
      return match ? `External:${match[1]}` : null;
    }).filter(Boolean))];
    if (!isStaticReady() || !feedKeys.length || feedKeys.some(key => !activeExternalKeys.has(key)))
      return {error:'No hay predicciones actuales disponibles'};
    const feeds = gtfsConfig.agencies.filter(feed => feedKeys.includes(feed.agency_key) && feed.stopPredictionsUrl);
    if (!feeds.length) return {error:'No hay predicciones actuales disponibles'};
    const results = await Promise.all(feeds.map(feed => stopPredictionsManager.get(feed)));
    if (!isStaticReady() || feedKeys.some(key => !activeExternalKeys.has(key)))
      return {error:'No hay predicciones actuales disponibles'};
    const available = results.filter(Boolean);
    if (!available.length) return {error:'No hay predicciones actuales disponibles'};
    const routeIds = new Set(selected.map(route => route.route_id));
    const rows = available.flatMap(result => result.predictions).filter(row => routeIds.has(row.routeId));
    // Only the optional, already-requested line prediction endpoint reads
    // this index. No new query for schedules, old-format rows or urban routes.
    const predictions=await validatePredictionDestinations(rows,routeId=>
      destinationMemo.get(routeId,()=>indexRouteDestinations(gtfs.openDb(gtfsConfig),routeId)));
    if (!isStaticReady() || feedKeys.some(key => !activeExternalKeys.has(key)))
      return {error:'No hay predicciones actuales disponibles'};
    return {version:1,coverage:available.map(result=>result.coverage),predictions};
  } catch (error) {
    console.error('Error al obtener predicciones actuales por línea:',error);
    return {error:'Error al procesar la solicitud.'};
  }
};

// Función para recuperar el geojson de los recorridos de un trip_id
const fetchShapesForTrip = async (tripId) => {
  try {
    const internalTripId = resolveInternalTripId(tripId);
    if (internalTripId === null) return {error: 'Identificador de viaje ambiguo'};
    const shapes = await gtfs.getShapesAsGeoJSON({
      trip_id: internalTripId,
    });
    return shapes;
  } catch (error) {
    console.error('Error fetching shapes:', error);
    return null;
  }
};

// Función para recuperar el geojson de las paradas de un trip_id
const fetchStopsForTrip = async (tripId) => {
  try {
    const internalTripId = resolveInternalTripId(tripId);
    if (internalTripId === null) return {error: 'Identificador de viaje ambiguo'};
    const shapes = await gtfs.getStopsAsGeoJSON({
      trip_id: internalTripId,
    });
    return shapes;
  } catch (error) {
    console.error('Error fetching shapes:', error);
    return null;
  }
};

// Definimos términos que se usan indistintamente al referirse a los nombres de las paradas
function normalizeStopName(name) {
  // Reemplazar palabras clave por sus equivalentes
  const replacements = {
    'C/': 'calle',
    'fte': 'frente',
    'plza': 'plaza',
    'pza': 'plaza',
    'pº': 'paseo',
    'esq': 'esquina',
    'sta': 'santa',
    'Avda': 'avenida',
    'Ctra': 'carretera',
  };

  // Aplicar reemplazos
  let normalizedName = name;
  for (const [key, value] of Object.entries(replacements)) {
    // Solo reemplazar si el valor no está ya presente en el nombre normalizado
    if (!normalizedName.includes(value)) {
      normalizedName = normalizedName.replace(new RegExp(key, 'gi'), value);
    }
  }

  // Convertir a minúsculas y eliminar espacios, puntos y comas
  return normalizedName
    .toLowerCase()
    .replace(/[\s.,]+/g, ' ')
    .trim();
}

const getSuspendedStops = async () => {
  try {
    // Obtener las alertas
    const {alerts, valid} = await readGtfsAlerts();
    if (valid && alerts.length === 0) return [];

    // Obtener todas las paradas
    const allStops = await gtfsGetStops();

    // Objeto para almacenar las paradas suprimidas de manera única
    const suspendedStopsMap = {};

    // Iterar sobre las alertas
    for (const alert of alerts) {
      // Extraer el nombre de la parada de la descripción de la alerta
      const match = alert.descripcion.match(
        /Paradas suprimidas:\s*(.+)|Parada suprimida:\s*(.+)|Línea \d+ sentido .+ desviada desde .+ hasta .+ Parada suprimida:\s*(.+)|Parada suprimida (\d+) (.+)/,
      );
      if (match) {
        let stopNames;
        // Comprobar si el tercer grupo capturado (el número de parada) está presente
        if (match[3]) {
          // Si el número de parada está presente, combinar el nombre de la parada sin el número
          stopNames = match[5]
            ? match[5]
                .trim()
                .split(',')
                .map((name) => name.trim())
            : [];
        } else {
          // Si el número de parada no está presente, usar el primer o segundo grupo capturado
          stopNames =
            match[1] || match[2]
              ? (match[1] || match[2])
                  .trim()
                  .split(',')
                  .map((name) => name.trim())
              : [];
        }

        // Iterar sobre cada nombre de parada y procesarlos
        for (const stopName of stopNames) {
          // Limpiar el nombre de la parada eliminando espacios, puntos y comas
          const cleanedStopName = stopName.replace(/[\s.,]+/g, ' ').trim();

          // Buscar la parada en el listado de todas las paradas
          const suspendedStop = allStops.find(
            (stop) =>
              normalizeStopName(stop.parada.nombre) ===
              normalizeStopName(cleanedStopName),
          );

          // Si la parada se encuentra y no está ya en el mapa, agregarla
          if (
            suspendedStop &&
            !suspendedStopsMap[suspendedStop.parada.nombre]
          ) {
            suspendedStopsMap[suspendedStop.parada.nombre] = {
              nombre: suspendedStop.parada.nombre,
              numero: suspendedStop.parada.numero,
            };
          }
        }
      }
    }

    // Convertir el objeto en un array y devolverlo
    return Object.values(suspendedStopsMap);
  } catch (error) {
    console.error('Error al obtener las paradas suprimidas:', error);
    return [];
  }
};

const suspendedStops = () => withStaticSnapshot(getSuspendedStops);

const getPropagatedDelay = (snapshot, tripId, stopSequence, serviceDate) =>
  delayFromSnapshot({
    stopSequence,
    stoptimes: snapshot.stoptimes.get(tripId) || [],
    updates: snapshot.byTrip.get(tripId) || [],
    updateBySequence: snapshot.bySequence.get(tripId),
    scheduledEpoch: time => serviceDate ? (gtfsEpoch(time,serviceDate) ?? NaN)/1000 : Date.parse(getFullArrivalDateTime(time))/1000,
    scheduledArrival: time => serviceDate ? (gtfsDateTime(time,serviceDate) || 'Invalid Date') : getFullArrivalDateTime(time),
  });

// Devuelve una lista de paradas para un tripId con su info y
// sus tiempos programados y en tiempo real de llegada
const getTripSequence = async (tripId) => {
  try {
    const internalTripId = resolveInternalTripId(tripId);
    if (internalTripId === null) return {error: 'Identificador de viaje ambiguo'};
    // Consultamos los stop times para ese trip_id
    const stoptimes = gtfs.getStoptimes({ trip_id: internalTripId });

    // Si no hay stoptimes, devolvemos array vacio
    if (stoptimes.length === 0) {
      return [];
    }

    const standard=standardTimeForId(internalTripId);
    // Trip sequence has no requested date. A single-date calendar exception
    // is proof for a date-specific trip; do not parse a provider ID suffix.
    let serviceDate=null;
    if (standard) {
      const trips=gtfs.getTrips({trip_id:internalTripId});
      if(trips.length===1){const service_id=trips[0].service_id;
        serviceDate=uniqueServiceDate(service_id,gtfs.getCalendarDates({service_id}),gtfs.getCalendars({service_id}));}
    }
    const snapshot = createRealtimeSnapshot(gtfs, [internalTripId], versions.version(), stoptimes);

    // Extraemos stop_ids de stoptimes
    const stopIds = stoptimes.map((stoptime) => stoptime.stop_id);

    // Consultamos los stops usando los stop_ids
    const stops = gtfs.getStops({ stop_id: stopIds });

    // Mapeamos los stoptimes a sus stops correspondientes y ordenmos por stop_sequence
    const stopsWithSequence = stoptimes
      .map(async (stoptime) => {
        const stop = stops.find((stop) => stop.stop_id === stoptime.stop_id);

        const scheduledArrival = snapshot.stoptimes.get(internalTripId)
          .filter(row => row.stop_id === stop.stop_id && row.stop_sequence === stoptime.stop_sequence);
        const realTimeArrival = snapshot.bySequence.get(internalTripId)?.get(stoptime.stop_sequence) || [];

        let scheduled_arrival;
        if (scheduledArrival.length > 0) {
          scheduled_arrival = standard ? (serviceDate?gtfsDateTime(scheduledArrival[0].arrival_time,serviceDate):null) : getFullArrivalDateTime(scheduledArrival[0].arrival_time);
        }

        let updated_arrival;
        let schedule_relationship;
        let propagated = 'false';
        let delay;
        if (
          (!standard || serviceDate) && realTimeArrival.length > 0 &&
          realTimeArrival[0].arrival_timestamp
        ) {
          let timestamp = new Date(
            realTimeArrival[0].arrival_timestamp * 1000,
          ).toISOString();
          updated_arrival = moment
            .tz(timestamp, 'UTC')
            .tz('Europe/Madrid')
            .format('YYYY-MM-DDTHH:mm:ssZ');
          schedule_relationship = realTimeArrival[0].schedule_relationship;
        } else {
          // Si no hay datos realtime buscamos el delay más cercano
          // y lo aplicamos a la hora programada
          const propagatedDelay = standard&&!serviceDate ? null : getPropagatedDelay(
            snapshot, internalTripId,
            stoptime.stop_sequence, serviceDate,
          );
          if (scheduled_arrival && propagatedDelay) {
            updated_arrival = moment
              .tz(scheduled_arrival, 'UTC')
              .tz('Europe/Madrid')
              .add(propagatedDelay, 'seconds')
              .format('YYYY-MM-DDTHH:mm:ssZ');
            propagated = 'true';
            schedule_relationship = 'SCHEDULED';
          } else {
            updated_arrival = null;
          }
        }

        // Calculamos el delay ya que arrival_delay puede venir vacío
        if (scheduled_arrival && updated_arrival) {
          const shiftSeconds =
            (new Date(scheduled_arrival) - new Date(updated_arrival)) / 1000;
          const shiftMinutes =
            Math.sign(shiftSeconds) * Math.abs(Math.floor(shiftSeconds / 60));
          // Si es menor de 60s lo mostramos como 0
          delay = Math.abs(shiftSeconds) < 60 ? 0 : shiftMinutes;
        }

        return {
          stop_id: publicStopCode(stop),
          stop_code: publicStopCode(stop),
          stop_name: stop.stop_name,
          stop_sequence: stoptime.stop_sequence,
          stop_lat: stop.stop_lat,
          stop_lon: stop.stop_lon,
          scheduled_arrival: scheduled_arrival ? scheduled_arrival : null,
          updated_arrival: updated_arrival ? updated_arrival : null,
          delay: delay !== undefined ? delay : null,
          propagated_delay: propagated ? propagated : null,
          schedule_relationship: schedule_relationship
            ? schedule_relationship
            : null,
        };
      })
      .sort((a, b) => a.stop_sequence - b.stop_sequence);

    return await Promise.all(stopsWithSequence);
  } catch (err) {
    console.error('Error getting stops for trip:', err);
    throw err;
  }
};

const gtfsGetStop = (...args) => withStaticSnapshot(() => getStop(...args));
const gtfsGetTripSequence = (...args) => withStaticSnapshot(() => getTripSequence(...args));
const {getRouteShapeMap} = require('./route-shape-map');
const gtfsGetRouteShapeMap = (routeId,shapeId,stopId) => withStaticSnapshot(() => {
  if (!isStaticReady()) return null;
  const external=routeId.match(/^EXT:([a-zA-Z0-9_-]+):/);
  if (external && !activeExternalKeys.has(`External:${external[1]}`)) return null;
  return routeShapeMapMemo.get(JSON.stringify([routeId,shapeId,stopId]),()=>
    getRouteShapeMap(gtfs.openDb(gtfsConfig),routeId,shapeId,stopId));
});
const requireAvailable = task => staticUnavailable ? Promise.reject(new Error('GTFS database unavailable')) : task();

module.exports = {
  gtfsGetStop,
  getStopsForPublicCode: (...args) => withStaticSnapshot(() => getStopsForPublicCode(...args)),
  isAmbiguousTripId,
  gtfsGetStops,
  gtfsGetRoutes,
  initializeGtfs,
  gtfsGetAlerts: (...args) => requireAvailable(() => withStaticSnapshot(() => gtfsGetAlerts(...args))),
  gtfsGetBusPosition: (...args) => requireAvailable(() => withStaticSnapshot(() => gtfsGetBusPosition(...args))),
  gtfsGetBusPositionsForRoute: (route,demand=false,shapeId) => requireAvailable(() => shapeId?scopedPositions(route,shapeId,demand):demand?demandPositions(route):withStaticSnapshot(() => gtfsGetBusPositionsForRoute(route))),
  gtfsGetStopPredictionsForRoute: (route,stopIds) => requireAvailable(() => stopIds?demandPredictions(route,stopIds):withStaticSnapshot(() => gtfsGetStopPredictionsForRoute(route))),
  fetchShapesForTrip: (...args) => requireAvailable(() => withStaticSnapshot(() => fetchShapesForTrip(...args))),
  fetchStopsForTrip: (...args) => requireAvailable(() => withStaticSnapshot(() => fetchStopsForTrip(...args))),
  gtfsGetTripSequence,
  gtfsGetRouteShapeMap,
  suspendedStops,
};
