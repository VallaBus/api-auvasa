const express = require('express');
const routes = express.Router();
const {
  isAmbiguousTripId,
  getParada,
  getParadas,
  getLineas,
  getAlerts,
  getBusPosition,
  getBusPositionsForRoute,
  getStopPredictionsForRoute,
  getShapesForTrip,
  getStopsElementsForTrip,
  getSuspendedStops,
  getTripSequence,
  getRouteShapeMap,
  getGbfsParadas,
  checkServicesStatus,
} = require('../../lib/v2');
const { getAllCacheKeys } = require('../../lib/utils');
const observationConfig=require('../../lib/gtfs/config');
const configuredObservation=key=>observationConfig.agencies.some(a=>a.agency_key.startsWith('External:') && (a[key]||a.demandUrl));
const {parseStopIds}=require('../../lib/gtfs/demand-observations');
const {parseShapeId}=require('../../lib/gtfs/shape-positions');

const apicache = require('apicache');
const cache = apicache.middleware;

// Data validation
const Joi = require('joi');

// Esquema para stopCode
const stopCodeSchema = Joi.string()
  .regex(/^[a-zA-Z0-9:_-]+$/)
  .required()
  .messages({
    'string.base': 'El número de parada debe ser una cadena de texto.',
    'string.pattern.base':
      'El número de parada solo puede contener caracteres alfanuméricos, dos puntos, guiones y barras bajas.',
    'any.required': 'El número de parada es un campo obligatorio.',
  });

// Esquema para routeShortName
const routeShortNameSchema = Joi.string().regex(/^[a-zA-Z0-9:_-]+$/).required().messages({
  'string.base': 'El código de la línea debe ser una cadena de texto.',
  'string.pattern.base':
    'El código de la línea solo puede contener caracteres alfanuméricos, dos puntos, guiones y barras bajas.',
  'any.required': 'El código de la línea es un campo obligatorio.',
});

// Esquema para date en formato YYYYMMDD
const dateSchema = Joi.string()
  .pattern(/^\d{4}\d{2}\d{2}$/)
  .required()
  .messages({
    'string.base': 'La fecha debe ser una cadena de texto.',
    'string.pattern.base': 'La fecha debe tener el formato YYYYMMDD.',
    'any.required': 'La fecha es un campo obligatorio.',
  });

// Esquema para tripID
const tripIdSchema = Joi.string()
  .regex(/^[a-zA-Z0-9:@_-]+$/)
  .required()
  .messages({
    'string.base': 'El tripID debe ser una cadena de texto.',
    'string.pattern.base':
      'El tripID solo puede contener caracteres alfanuméricos, dos puntos (:), arrobas (@), guiones medios (-) y barras bajas (_).',
    'any.required': 'El tripID es un campo obligatorio.',
  });

routes.param('tripId', (req, res, next, tripId) => {
  if (!tripIdSchema.validate(tripId).error && isAmbiguousTripId(tripId)) {
    return res.status(409).json({error:'Identificador de viaje ambiguo. Usa el ID completo.'});
  }
  next();
});

// Redirecciona a /api-docs desde /
routes.get('/', function (req, res) {
  res.redirect('/api-docs');
});

/**
 * @openapi
 * /alertas:
 *   get:
 *     tags:
 *       - Alertas
 *     summary: Obtiene todas las alertas disponibles
 *     responses:
 *       200:
 *         description: Lista de alertas
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Alerta'
 */
routes.get('/alertas', async (req, res) => {
  const alerts = await getAlerts();
  return res.status(200).send(alerts);
});

routes.get('/getAllCache', (req, res) => {
  return res.json(getAllCacheKeys());
});

/**
 * @openapi
 * /parada/{stopCode}:
 *   get:
 *     tags:
 *       - Parada
 *     summary: Obtiene información detallada de una parada específica
 *     parameters:
 *       - name: stopCode
 *         in: path
 *         required: true
 *         schema:
 *           $ref: '#/components/schemas/StopCode'
 *     responses:
 *       200:
 *         description: Detalles de la parada solicitada
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ParadaDetails'
 */
routes.get('/parada/:stopCode', async (req, res) => {
  const { stopCode } = req.params;

  // Valida stopCode
  const stopCodeValidation = stopCodeSchema.validate(stopCode);
  if (stopCodeValidation.error) {
    return res.status(400).send(stopCodeValidation.error.details[0].message);
  }

  const response = await getParada(stopCode);
  return res.json(response);
});

/**
 * @openapi
 * /parada/{stopCode}/{routeShortName}:
 *   get:
 *     tags:
 *       - Parada
 *     summary: Obtiene información detallada de una parada específica para una línea determinada
 *     parameters:
 *       - name: stopCode
 *         in: path
 *         required: true
 *         schema:
 *           $ref: '#/components/schemas/StopCode'
 *       - name: routeShortName
 *         in: path
 *         required: true
 *         schema:
 *           $ref: '#/components/schemas/RouteShortName'
 *     responses:
 *       200:
 *         description: Detalles de la parada y la línea solicitada
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ParadaDetailsByLine'
 */
routes.get('/parada/:stopCode/:routeShortName', async (req, res) => {
  const { stopCode, routeShortName } = req.params;

  // Valida stopCode
  const stopCodeValidation = stopCodeSchema.validate(stopCode);
  if (stopCodeValidation.error) {
    return res.status(400).send(stopCodeValidation.error.details[0].message);
  }

  // Valida routeShortName
  const routeShortNameValidation = routeShortNameSchema.validate(routeShortName);
  if (routeShortNameValidation.error) {
    return res
      .status(400)
      .send(routeShortNameValidation.error.details[0].message);
  }

  const response = await getParada(stopCode, routeShortName);
  return res.json(response);
});

/**
 * @openapi
 * /parada/{stopCode}/{routeShortName}/{date}:
 *   get:
 *     tags:
 *       - Parada
 *     summary: Obtiene información detallada de una parada específica para una línea y fecha determinada
 *     parameters:
 *       - name: stopCode
 *         in: path
 *         required: true
 *         schema:
 *           $ref: '#/components/schemas/StopCode'
 *       - name: routeShortName
 *         in: path
 *         required: true
 *         schema:
 *           $ref: '#/components/schemas/RouteShortName'
 *       - name: date
 *         in: path
 *         required: true
 *         schema:
 *           $ref: '#/components/schemas/Date'
 *     responses:
 *       200:
 *         description: Detalles de la parada, la línea y la fecha solicitada
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ParadaDetailsByDate'
 */
routes.get('/parada/:stopCode/:routeShortName/:date', async (req, res) => {
  const { stopCode, routeShortName, date } = req.params;

  // Valida stopCode
  const stopCodeValidation = stopCodeSchema.validate(stopCode);
  if (stopCodeValidation.error) {
    return res.status(400).send(stopCodeValidation.error.details[0].message);
  }

  // Valida routeShortName
  const routeShortNameValidation = routeShortNameSchema.validate(routeShortName);
  if (routeShortNameValidation.error) {
    return res
      .status(400)
      .send(routeShortNameValidation.error.details[0].message);
  }

  // Valida date
  const dateValidation = dateSchema.validate(date);
  if (dateValidation.error) {
    return res.status(400).send(dateValidation.error.details[0].message);
  }

  const response = await getParada(stopCode, routeShortName, date);
  return res.json(response);
});

/**
 * @openapi
 * /paradas/suprimidas:
 *   get:
 *     tags:
 *       - Paradas
 *     summary: Obtiene información sobre paradas suspendidas
 *     responses:
 *       200:
 *         description: Lista de paradas suprimidas
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/SuspendedStop'
 */
routes.get('/paradas/suprimidas', async (req, res) => {
  const response = await getSuspendedStops();
  return res.json(response);
});

/**
 * @openapi
 * /paradas:
 *   get:
 *     tags:
 *       - Paradas
 *     summary: Obtiene información sobre todas las paradas disponibles
 *     responses:
 *       200:
 *         description: Lista de todas las paradas
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Parada'
 */
routes.get('/paradas', async (req, res) => {
  const response = await getParadas();
  return res.json(response);
});

/**
 * @openapi
 * /lineas:
 *   get:
 *     tags:
 *       - Lineas
 *     summary: Catálogo estático de líneas por identificador, sin consultas en tiempo real
 *     responses:
 *       200:
 *         description: Lista de líneas; el código público puede repetirse
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/LineaCatalogo'
 *       503:
 *         description: Datos estáticos no disponibles o en actualización
 */
routes.get('/lineas', async (req, res, next) => {
  try {
    return res.set('Cache-Control', 'no-store').json(await getLineas());
  } catch (error) {
    if (['GTFS database unavailable', 'GTFS static data is being replaced', 'GTFS static data changed during request'].includes(error.message)) {
      return res.set('Cache-Control', 'no-store').status(503).json({error:'Datos GTFS no disponibles'});
    }
    return next(error);
  }
});

/**
 * @openapi
 * /busPosition/{tripId}:
 *   get:
 *     tags:
 *       - Bus Position
 *     summary: Obtiene la posición actual de un autobús específico
 *     parameters:
 *       - name: tripId
 *         in: path
 *         required: true
 *         schema:
 *           $ref: '#/components/schemas/TripId'
 *     responses:
 *       200:
 *         description: Posición actual del autobús
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/BusPosition'
 */
routes.get('/busPosition/:tripId', async (req, res) => {
  const { tripId } = req.params;

  // Valida tripId
  const tripIdValidation = tripIdSchema.validate(tripId);
  if (tripIdValidation.error) {
    return res.status(400).send(tripIdValidation.error.details[0].message);
  }

  const response = await getBusPosition(tripId);
  return res.json(response);
});

/**
 * @openapi
 * /linePositions/{routeId}:
 *   get:
 *     tags: [Bus Position]
 *     summary: Obtiene posiciones GPS actuales de una línea sin exigir vínculo de expedición
 *     parameters:
 *       - name: routeId
 *         in: path
 *         required: true
 *         schema: {type: string}
 *     responses:
 *       200:
 *         description: Posiciones por línea; tripId será null si la fuente no identifica el viaje
 */
routes.get('/linePositions/:routeId', async (req, res,next) => {
  if(!configuredObservation('realtimeVehiclePositions')) return next();
  const {routeId} = req.params;
  const validation = stopCodeSchema.validate(routeId);
  if (validation.error) return res.status(400).send(validation.error.details[0].message);
  const query=req.query.demand;
  if(query!==undefined&&query!=='1')return res.status(400).json({error:'Solicitud de observaciones inválida'});
  const requestedShape=req.query.shapeId;
  if(requestedShape!==undefined){
    const shapeId=parseShapeId(requestedShape);
    if(!shapeId||!observationConfig.agencies.some(a=>a.demandShapePositions===true&&a.demandUrl))return res.status(400).json({error:'Variante no válida para posiciones'});
    const response=await getBusPositionsForRoute(routeId,query==='1',shapeId);
    return response?.invalidDemand?res.status(400).json(response):res.json(response);
  }
  const response = await (query==='1'?getBusPositionsForRoute(routeId,true):getBusPositionsForRoute(routeId));
  return response?.invalidDemand?res.status(400).json(response):res.json(response);
});

/**
 * @openapi
 * /linePredictions/{routeId}:
 *   get:
 *     tags: [Bus Position]
 *     summary: Obtiene predicciones de llegada reales separadas del horario programado
 *     parameters:
 *       - name: routeId
 *         in: path
 *         required: true
 *         schema: {type: string}
 *     responses:
 *       200:
 *         description: Predicciones por parada; no implican un viaje GTFS identificado
 */
routes.get('/linePredictions/:routeId', async (req, res,next) => {
  if(!configuredObservation('stopPredictionsUrl')) return next();
  const {routeId} = req.params;
  const validation = stopCodeSchema.validate(routeId);
  if (validation.error) return res.status(400).send(validation.error.details[0].message);
  const query=req.query.stopIds,stopIds=query===undefined?undefined:parseStopIds(query);
  if(query!==undefined&&!stopIds)return res.status(400).json({error:'Paradas no válidas para observaciones'});
  const response = await (stopIds?getStopPredictionsForRoute(routeId,stopIds):getStopPredictionsForRoute(routeId));
  return response?.invalidDemand?res.status(400).json(response):res.json(response);
});

/**
 * @openapi
 * /geojson/paradas/{tripId}:
 *   get:
 *     tags:
 *       - GeoJSON
 *     summary: Obtiene elementos de paradas para un viaje específico en formato GeoJSON
 *     parameters:
 *       - name: tripId
 *         in: path
 *         required: true
 *         schema:
 *           $ref: '#/components/schemas/TripId'
 *     responses:
 *       200:
 *         description: Elementos de paradas en formato GeoJSON
 *         content:
 *           application/geo+json:
 *             schema:
 *               $ref: '#/components/schemas/StopsGeoJson'
 */
routes.get('/geojson/paradas/:tripId', async (req, res) => {
  const { tripId } = req.params;

  // Valida tripId
  const tripIdValidation = tripIdSchema.validate(tripId);
  if (tripIdValidation.error) {
    return res.status(400).send(tripIdValidation.error.details[0].message);
  }

  const response = await getStopsElementsForTrip(tripId);
  return res.send(response);
});

/**
 * @openapi
 * /geojson/route/{routeId}/{shapeId}/{stopId}:
 *   get:
 *     tags: [GeoJSON]
 *     summary: Geometría estática exacta de una variante y sus paradas comunes, sin identificar un viaje.
 *     parameters:
 *       - {name: routeId, in: path, required: true, schema: {type: string}}
 *       - {name: shapeId, in: path, required: true, schema: {type: string}}
 *       - {name: stopId, in: path, required: true, schema: {type: string}}
 *     responses:
 *       200: {description: Geometría y paradas en dos FeatureCollection}
 *       400: {description: Identificador inválido}
 *       404: {description: No hay geometría estática compatible}
 */
routes.get('/geojson/route/:routeId/:shapeId/:stopId', async (req,res) => {
  const {routeId,shapeId,stopId}=req.params;
  const {validId}=require('../../lib/gtfs/route-shape-map');
  if (![routeId,shapeId,stopId].every(validId)) return res.status(400).json({error:'Identificadores inválidos'});
  const data=await getRouteShapeMap(routeId,shapeId,stopId);
  res.set('Cache-Control','no-store');
  return data?res.json(data):res.status(404).json({error:'No existe geometría compatible'});
});

/**
 * @openapi
 * /geojson/{tripId}:
 *   get:
 *     tags:
 *       - GeoJSON
 *     summary: Obtiene formas de viajes en formato GeoJSON
 *     parameters:
 *       - name: tripId
 *         in: path
 *         required: true
 *         schema:
 *           $ref: '#/components/schemas/TripId'
 *     responses:
 *       200:
 *         description: Formas de viajes en formato GeoJSON
 *         content:
 *           application/geo+json:
 *             schema:
 *               $ref: '#/components/schemas/ShapesGeoJson'
 */
routes.get('/geojson/:tripId', async (req, res) => {
  const { tripId } = req.params;

  // Valida tripId
  const tripIdValidation = tripIdSchema.validate(tripId);
  if (tripIdValidation.error) {
    return res.status(400).send(tripIdValidation.error.details[0].message);
  }

  const response = await getShapesForTrip(tripId);
  return res.send(response);
});

routes.get('/tripSequence/:tripId', async (req, res) => {
  const { tripId } = req.params;

  // Valida tripId
  const tripIdValidation = tripIdSchema.validate(tripId);
  if (tripIdValidation.error) {
    return res.status(400).send(tripIdValidation.error.details[0].message);
  }

  const response = await getTripSequence(tripId);
  return res.json(response);
});

/**
 * @openapi
 * /gbfs/paradas:
 *   get:
 *     tags:
 *       - Paradas
 *     summary: Obtiene información sobre todas las paradas GBFS disponibles
 *     responses:
 *       200:
 *         description: Lista de todas las paradas GBFS
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Parada'
 */
routes.get('/gbfs/paradas', async (req, res) => {
  const response = await getGbfsParadas();
  return res.json(response);
});

/**
 * @openapi
 * /status:
 *   get:
 *     tags:
 *       - Status
 *     summary: Obtiene el estado de los servicios GTFS y GBFS
 *     responses:
 *       200:
 *         description: Estado de los servicios
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 gtfs:
 *                   type: object
 *                   properties:
 *                     static:
 *                       type: boolean
 *                     realtime:
 *                       type: boolean
 *                 gbfs:
 *                   type: boolean
 */
routes.get('/status', async (req, res) => {
  const status = await checkServicesStatus();
  return res.json(status);
});

module.exports = routes;
