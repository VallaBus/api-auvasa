const express = require('express');
const cors = require('cors');
const swaggerUi = require('swagger-ui-express');
const swaggerDocument = require('./swagger');
const v2Routes = require('./routes/v2');
const { router: healthRoutes } = require('./routes/health');
const { initializeGtfs } = require('./lib/gtfs');

const defaultRoutes = v2Routes;
const app = express();
// Static generations must be reconciled before serving schedules after expiry.
const {isStaticReady} = require('./lib/gtfs/external-import');
app.use((req,res,next) => {
  if (!isStaticReady()) {
    if (/^\/(?:v2\/)?lineas\/?$/i.test(req.path)) res.set('Cache-Control', 'no-store');
    return res.status(503).json({error:'GTFS static unavailable'});
  }
  next();
});
// Configuraciones
app.set('port', process.env.PORT || 3000);
app.set('json spaces', 2);

// Permitir todas las peticiones CORS
app.use(cors({ origin: '*' }));

(async () => {
  await initializeGtfs();
  // Rutas
  app.use('/health', healthRoutes);
  app.use('/v2', v2Routes);
  // Swagger
  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));
  app.use('/', defaultRoutes);

  // Iniciando el servidor, escuchando...
  app.listen(app.get('port'), process.env.HOST || '0.0.0.0', (error) => {
    if (error) {
      console.error('Failed to start server:', error);
      return;
    }
    console.log(`Server listening on port ${app.get('port')}`);
  });
})();

// Export the Express API
module.exports = app;
