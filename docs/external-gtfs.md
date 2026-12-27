# GTFS externos opcionales

La API utiliza su importador GTFS existente. `EXTERNAL_GTFS_FEEDS` vacío o ausente desactiva los feeds externos. Cada clave identifica de forma estable un feed y forma el prefijo `EXT:<clave>:`. Los identificadores completos se conservan en las respuestas. Si un ID sin prefijo corresponde a varios viajes, la API responde 409 y requiere el ID completo.

## Configuración local

Crear un archivo de entorno local fuera del repositorio con un valor JSON como el siguiente. Las direcciones son ficticias.

```dotenv
EXTERNAL_GTFS_FEEDS='{"sample":{"staticUrl":"https://example.org/feed.zip","tripUpdatesUrl":"https://example.org/updates.pb","vehiclePositionsUrl":"https://example.org/positions.pb","alertsUrl":"https://example.org/alerts.pb"}}'
EXTERNAL_GTFS_NETWORK=local_shared
```

Solo `staticUrl` es obligatorio. Las URL deben ser HTTP(S) autorizadas. Cada feed se valida de forma independiente antes de la importación conjunta. Un feed inaccesible o inválido se omite en esa actualización. Los fallos de tiempo real se reintentan por feed. La API conserva la base activa si falla la importación preparada.

Para conectar un productor privado, combinar el Compose habitual con un override local. `compose.external-gtfs.example.yml` muestra una red externa existente y la red predeterminada. Si el servicio base tiene otras redes, incluirlas también en el override local y comprobar el resultado con `docker compose config` antes de usarlo. El Compose base no requiere ninguna red nueva. No guardar el archivo local ni credenciales en Git.

Verificar de forma autorizada la conectividad, los códigos de parada, los IDs y la calidad de cada feed antes de habilitarlo. El proxy de la API se configura por separado en [Proxy de salida](outbound-proxy.md).

## Sustitución explícita de rutas (opcional)

Cada feed puede incluir un array `replacesRoutes`. Sin este campo, el
comportamiento sigue siendo exclusivamente aditivo. Cada entrada exige:

- `sourceRouteId`: ID exacto de la ruta anterior tras la importación (incluye
  el prefijo, si existe).
- `sourceAgencyIds`: IDs exactos permitidos de la agencia anterior.
- `destinationRouteId`: ID bruto de la ruta nueva, antes del prefijo externo.
- `horizonDays`: horizonte móvil de 1–62 días a partir de hoy (Europe/Madrid).
- `minServiceDays`: número mínimo de días con servicio programado válido
  dentro del horizonte (ajustar al patrón real, p. ej., servicios nocturnos
  semanales). No equiparar ausencia de servicio con error automáticamente.

Ejemplo ficticio:

```json
{"sample":{"staticUrl":"https://example.org/feed.zip","replacesRoutes":[{"sourceRouteId":"OLD:R1","sourceAgencyIds":["OLD:agency"],"destinationRouteId":"new-r1","horizonDays":30,"minServiceDays":10}]}}
```

El conjunto de reemplazos de cada feed es indivisible: se comprueba sobre una
SQLite temporal con todas las fuentes, incluyendo que existe cada ruta
anterior y cada destino exacto con servicio. Si falta un destino, la cobertura
es insuficiente o el feed falla, se omite el feed completo y se vuelven a
importar las fuentes anteriores sin perder sus rutas. Los feeds independientes
válidos se conservan. Se eliminan únicamente las rutas/trips/horarios elegidos
y las relaciones que refieren a ellos; las otras rutas y paradas compartidas
se conservan. El cambio de SQLite es atómico. La cobertura mínima es un
control auxiliar, no una prueba de equivalencia de trayectos o fechas de
servicio exactas: verificar la correspondencia antes de configurar reemplazos.
Los alias de cliente y la retirada de productores anteriores son pasos
separados: no apagar una fuente anterior hasta verificar la sustitución.

## Observaciones en tiempo real bajo demanda (opcional)

Un feed puede declarar un `demandUrl` HTTP(S) privado en vez de las URLs de
actualización periódica (`tripUpdatesUrl`, `vehiclePositionsUrl`, `alertsUrl`,
`stopPredictionsUrl`). No combinar ambos modos en un mismo feed. El horario,
los alias y el último GTFS válido conservan su funcionamiento. No se consulta
el endpoint de demanda durante la carga de horarios, el listado de paradas,
el estado de servicios ni para una consulta fechada.

El detalle de la línea puede anunciar `observations.demand: true` junto a los
identificadores exactos `observations.stopIds`. Para solicitar observaciones de
parada, usar `GET /v2/linePredictions/:routeId?stopIds=<lista>` (1–8 identificadores
exactos separados por coma, codificados en URL). Para solicitar GPS de una línea,
usar `GET /v2/linePositions/:routeId?demand=1` solo en una vista activa de la línea.
No se aceptan códigos públicos ambiguos en una solicitud nueva de demanda. Sin
estos parámetros, las consultas solo leen datos ya disponibles en caché y no
generan interés nuevo para un feed de demanda. Las consultas antiguas de feeds
periódicos mantienen su comportamiento.

Una solicitud válida devuelve observaciones disponibles y frescas, o un estado
pendiente/no disponible sin bloquear la carga del horario. No se atribuye una
observación a un viaje GTFS sin evidencia; los GPS de demanda se devuelven a nivel
de línea, con `tripId: null` y fecha de medida desconocida (`timestamp: null`).
El consumidor incluye el SHA256 del GTFS estático importado en la solicitud al
productor, y no utiliza observaciones de una generación distinta. Un productor
con una generación más reciente puede rechazar la solicitud sin consultar el
origen. No se registra el URL privado ni su configuración en Git.

Las predicciones independientes conservadas tras una actualización sin datos
pueden incluir `predictionType: "retained"`; las calculadas a partir de una
parada anterior verificada incluyen `predictionType: "propagated"` y
`sourceStopId`. Ambas son estimaciones, no observaciones nuevas, y conservan la
recepción original y el límite de antigüedad de 90 segundos; nunca identifican
un viaje o vehículo.

El indicador opcional del feed `demandLookback: true` (desactivado por defecto)
habilita la búsqueda acotada de una observación anterior cuando una parada
consultada no tiene un ETA utilizable ni datos anteriores en la caché local.
Requiere que el productor soporte lecturas selectivas `cacheOnly: true` con
`shapeIds` y pruebas de observación `fetched_no_eta`, además de la clase de
admisión `auxiliary`. Se consultan hasta ocho paradas anteriores de la variante
solo en la caché del productor; como máximo se admite una consulta auxiliar
nueva por petición explícita, con deduplicación y pausa de 120 segundos por
parada y por línea. Un límite local conservador de 50 admisiones al día se mantiene en el modo
predeterminado (`demandLookbackBudget: "daily"`). Si el productor ofrece un
presupuesto de tasa persistente, declarar expresamente
`demandLookbackBudget: "rate"` junto con `demandLookback: true`: en ese modo
no se aplica el límite diario local y prevalecen los límites físicos por
minuto/hora del productor, incluidos los de admisiones auxiliares. La pausa por
parada y por línea, las comprobaciones de datos y la deduplicación son idénticas
en ambos modos. Nunca se amplía el presupuesto ni se efectúan
consultas programadas a raíz de esta función. Una respuesta pendiente,
inválida, bloqueada o ambigua no autoriza una consulta auxiliar.

## Municipios de paradas (metadatos opcionales)

Un feed puede declarar un stopMetadataUrl HTTP(S) privado. Se consulta una
vez durante la actualización estática existente, después de seleccionar un
archivo GTFS válido, con el parámetro sha256 igual a los bytes del ZIP
seleccionado. El documento JSON esperado contiene schemaVersion: 1,
feedSha256 y stops (lista de objetos stopId y municipality). Los identificadores
son los stop_id exactos del ZIP, no códigos públicos ni nombres de parada.
No se modifica el GTFS estándar.

La información se valida y guarda por contenido, unida a la misma generación
estática y al URL configurado. Si el proveedor no responde o devuelve datos
inválidos o incompletos, se conserva la última información válida de ese mismo
ZIP y URL. La ausencia de metadatos nunca bloquea el horario ni el tiempo real.
Un ZIP nuevo no hereda nombres de otro ZIP sin verificación.

El listado existente /v2/paradas puede incluir parada.municipio cuando existe
un nombre verificado y no ambiguo para el identificador de parada o su grupo
de equivalencias explícitamente validado. El nombre original y los
identificadores no cambian. Las consultas de usuario no descargan metadatos.

### Posiciones GPS independientes por variante (opcional)

Si el proveedor privado de `demandUrl` admite lecturas de posiciones exactas por
variante (incluido `cacheOnly:true`), puede habilitarse explícitamente
`demandShapePositions: true` en la configuración de ese feed. El flag es
opt-in; no activa un recolector periódico ni modifica las consultas de líneas
urbanas o del GTFS estático. No habilitarlo contra un proveedor que no respete
el contrato de lectura sin tráfico de origen.

Una fila actual del horario anuncia `observations.shapePositions: true` cuando
la capacidad está disponible. Con el `lineaId` y `shapeId` opacos y exactos,
el cliente puede llamar:

- `GET /v2/linePositions/:routeId?shapeId=:shapeId&demand=1`: interés explícito
  por esa única variante, compartido por todos los clientes. Como máximo se
  admite un interés normal por feed/ruta/variante cada 60 segundos en el
  proceso; el proveedor sigue aplicando su límite físico compartido. El
  resultado puede ser pendiente.
- `GET /v2/linePositions/:routeId?shapeId=:shapeId`: lectura pura del material
  ya disponible, sin interés de origen. Se comparte un caché de 5 segundos.
  Una comprobación posterior (p. ej. 5,5 segundos tras un pendiente) no
  genera una nueva consulta de origen.

Solo con el parámetro nuevo se devuelve `{version:1,state,positions,coverage}`,
donde `state` es `fresh`, `pending` o `unavailable`. Cada posición incluye
`lineaId`, `shapeId`, `vehicleId`, coordenadas, `receivedAt`, `ageSeconds` y
`tripId:null`/`timestamp:null`: no se afirma la identidad de una expedición
ni la hora exacta de medición. La respuesta antigua sin `shapeId` sigue siendo
un array. Las posiciones solo se aceptan para la variante de esa ruta en la
generación GTFS activa, con SHA y recepción originales verificadas, y caducan
a los 90 segundos. Una lista vacía reciente solo se considera fiable mediante
prueba de recepción exacta del proveedor. Datos de otra variante, conflicto,
error o versión incompatible se descartan.

En las consultas del horario actual sin fecha explícita, cuando una ruta anuncia
`observations.shapePositions: true`, cada fila de `horarios` puede incluir
también `shapeId` y `stopId` exactos. Son datos estáticos del mismo
`trip_id` y `stop_sequence` de esa fila: se derivan de los viajes y tiempos
de parada ya consultados y de la agrupación física de parada verificada.
Se omiten si la pertenencia es ambigua, no está configurada o no corresponde
al horario actual. No cambian el viaje ni certifican qué vehículo realiza la
expedición.

Estas claves permiten mostrar vehículos independientes de la variante en un
mapa ya abierto para el horario programado, aunque no haya predicción de
llegada. Se aplica el mismo contrato de posiciones, límites y caducidad; no se
convierte el dato de GPS en posición de la expedición seleccionada.

Una respuesta de posiciones por variante puede indicar `state: "retained"`
o `state: "pending"` junto con `coverage[0].retained: true` y
`retainedReason` (pendiente, red, HTTP, presupuesto o cola, como
`pending|network|http|budget|queue`). Solo se acepta esta prueba explícita
del proveedor si las posiciones pertenecen a la misma ruta, variante y
generación GTFS, con una recepción original válida y menos de 90 segundos.
Es una última ubicación conocida, no una medición nueva; puede mostrarse como
tal sin reiniciar su caducidad. No se conserva una respuesta indisponible
genérica ni se consulta de nuevo el origen para retener una ubicación. Una
respuesta vacía exacta confirmada, un conflicto o cambio de generación
invalida la evidencia anterior. Las respuestas antiguas siguen siendo válidas
sin este indicador opcional.

### Reloj del día de servicio

Para un feed que codifica las horas según GTFS (duración transcurrida desde el mediodía local menos 12 horas), configure opcionalmente `scheduleTimeBasis: "gtfs"` dentro de su entrada en `EXTERNAL_GTFS_FEEDS`. No active esta opción para un proveedor que todavía exporte horas de reloj civil durante los cambios de hora. Sin la opción se conserva el comportamiento anterior; no modifica los ficheros ni las fuentes urbanas o heredadas.

En las respuestas programadas de un feed con esta opción, `llegada` conserva la duración GTFS original, `fechaHoraLlegada` representa el instante real con el desplazamiento UTC de Madrid y `serviceDate` (YYYYMMDD) identifica el día de calendario GTFS consultado. El parámetro de fecha sigue seleccionando un día de servicio, no un rango civil: para viajes de madrugada consulte el día precedente cuando proceda. Los cálculos de tiempo restante y desfase afectados usan instantes absolutos. La secuencia de un viaje sin fecha explícita solo ancla su horario al calendario si hay una única fecha activa demostrable, sin interpretar sufijos de IDs.
