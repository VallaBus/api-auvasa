# Proxy de salida opcional

## Proxy HTTP(S) opcional de la API

Node 26 admite el proxy de entorno de forma nativa. Por defecto la imagen no lo activa. Para habilitarlo, aplicar `compose.outbound-proxy.example.yml` junto al Compose habitual y proporcionar las variables desde el entorno local protegido.

```dotenv
HTTP_PROXY=http://proxy.example.org:8080
HTTPS_PROXY=http://proxy.example.org:8080
NO_PROXY=localhost,127.0.0.1,.internal.example.org,producer.example.org
```

El overlay establece `NODE_USE_ENV_PROXY=1`. Sin el overlay se puede establecer esa variable explícitamente al iniciar Node. Revisar también las variables en minúsculas, que tienen precedencia. Incluir en `NO_PROXY` los destinos internos y productores que deban conectarse directamente. El ajuste afecta a las solicitudes HTTP(S) globales de Node, incluidas las fuentes existentes. Mantener las credenciales fuera del repositorio y evitar imprimir la configuración expandida.

El proxy debe ser HTTP o HTTPS. Para una salida SOCKS se necesita un proxy HTTP(S) compatible externo. No se instala ningún túnel en la imagen. Se conserva la validación TLS. Véase la [documentación de Node](https://nodejs.org/download/release/v26.15.1/docs/api/http.html#built-in-proxy-support).
