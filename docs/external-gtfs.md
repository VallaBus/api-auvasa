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
