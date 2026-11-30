# Mi Tablón

**App:** https://mastersito3.github.io/mi-tablon/  
**Servidor de avisos:** https://mi-tablon-avisos.davidx470.workers.dev

Se publica sola con cada cambio en `main` (ver `.github/workflows/desplegar.yml`). Necesita los secretos `CLOUDFLARE_API_TOKEN` y `CLOUDFLARE_ACCOUNT_ID` en el repositorio.

App para el iPhone con tus tareas, citas y notas en un tablón de corcho. Te manda los avisos al móvil aunque tengas la app cerrada.

## Qué hay aquí

| Carpeta / archivo | Qué es |
|---|---|
| `index.html` | La app: tablón, calendario y asistente con el ordenador antiguo. |
| `parser.js` | El asistente: entiende frases como «tengo cita con el médico el jueves a las diez y media». |
| `sw.js` | Recibe los avisos y deja que la app funcione sin conexión. |
| `manifest.webmanifest`, `icons/` | El nombre y el icono de la app en la pantalla de inicio. |
| `config.js` | La dirección del servidor de avisos. |
| `worker/` | El servidor de avisos (Cloudflare Worker con base de datos D1). |

## Cómo se pone en marcha

### 1. La app (GitHub Pages)
1. Sube esta carpeta a un repositorio de GitHub llamado `mi-tablon`.
2. En GitHub, ve a Settings › Pages y publica desde la rama `main`, carpeta `/ (root)`.
3. La app queda en `https://<tu-usuario>.github.io/mi-tablon/`.

### 2. El servidor de avisos (Cloudflare, gratis)
Dentro de `worker/`:

```sh
npx wrangler login
npx wrangler d1 create mi-tablon            # copia el "database_id" que te da
# pega ese id en wrangler.toml, en database_id
npx wrangler deploy
```

Te devolverá una dirección del tipo `https://mi-tablon-avisos.<algo>.workers.dev`. Ponla en `config.js`:

```js
window.TABLON_CONFIG = { api: "https://mi-tablon-avisos.<algo>.workers.dev" };
```

Las tablas de la base de datos y las claves para mandar avisos se crean solas la primera vez.

### 3. En el iPhone (iOS 16.4 o una versión más nueva)
1. Abre la dirección de la app en **Safari**.
2. Pulsa Compartir › **Añadir a pantalla de inicio**.
3. Abre Mi Tablón desde el icono y pulsa **Activar avisos**.
4. En Ajustes de la app, pulsa «Mandarme un aviso de prueba».

## Usarla en otro dispositivo
En **Ajustes y otros dispositivos** está el código de tu tablón. Cópialo y pégalo en el otro dispositivo para ver allí los mismos post-its. No se lo des a nadie: con él se puede ver tu tablón.
