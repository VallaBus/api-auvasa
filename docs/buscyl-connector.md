# Conector GTFS de Buscyl

El productor `api-buscyl` funciona por separado. La API incorpora sus feeds solo con `BUSCYL_GTFS_ENABLED=true`. Sin esa variable no se consulta al productor y se conservan las fuentes existentes.

## Configuración

- `BUSCYL_GTFS_FEEDS` contiene un objeto JSON con claves estables y URL base de cada feed. Por ejemplo, `{"M5":"http://producer:3102/experimental/lines/ID_M5/","M28":"http://producer:3102/experimental/lines/ID_M28/"}`. Sustituir los identificadores por los UUID configurados en el productor.
- Cada base sirve `gtfs-static.zip`, `trip-updates` y `vehicle-positions`. Para un único feed también se admite `BUSCYL_GTFS_BASE_URL` en lugar del objeto JSON.
- `BUSCYL_GTFS_RT_ENABLED=false` limita la importación a los estáticos. Por defecto, al habilitar el conector se consultan también los feeds en tiempo real.
- Las URL deben ser HTTP(S), sin credenciales, consulta ni fragmento. HTTPS conserva la validación TLS.
- Los identificadores internos y públicos de viajes conservan el prefijo del feed, por ejemplo `BC:M5:<trip_id>`. Los códigos de parada publicados por GTFS deben revisarse para evitar colisiones con otras fuentes.

## Red y proxy

`compose.buscyl.example.yml` es un overlay para el servicio `apivallabus`. Define `BUSCYL_NETWORK` con el nombre de una red externa existente y combina el overlay con la configuración de despliegue. Conserva la red predeterminada. El productor debe unirse a esa misma red mediante su overlay documentado en su README.

Si el productor necesita salir mediante el proxy WARP compartido, configura `OUTBOUND_PROXY_URL` en el entorno del productor con su URL SOCKS5 autorizada. Utiliza `socks5h` si la resolución DNS debe pasar por el proxy. No se incluyen credenciales ni se modifica TLS. La API se conecta al productor por la red compartida.

## Verificación pendiente en producción

Confirmar autorización de acceso y reutilización, nombre y alcance de la red, resolución del productor, disponibilidad de los feeds y salida del productor por el proxy. Comprobar los códigos de parada, los identificadores, los colores y la correspondencia del tiempo real tras una importación controlada. Verificar la continuidad de AUVASA y Arroyo y preparar la reversión deshabilitando el conector y reimportando los estáticos. Este cambio no despliega servicios.
