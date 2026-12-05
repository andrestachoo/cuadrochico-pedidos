# App del equipo en vivo · plan en 4 etapas

**Meta:** que la app del equipo (la de la raíz del repo) deje de guardar todo en cada teléfono y sea una sola
app para todos: lo que uno cambia lo ven los demás al momento, se sabe quién cambió qué, y los Excel de
Finanzas del Drive siguen siendo la fuente de los precios.

**Decisiones de fondo**

- El backend es el mismo Worker de pedidos (`apps/api`, Cloudflare Workers + D1, plan gratis). Las rutas del
  equipo viven en `/api/equipo/*` y usan el mismo login con PIN (`/api/staff/login`).
- La app del equipo sigue siendo un solo `index.html` sin build. Se le agrega una capa de sincronización; no
  se reescribe.
- Funciona sin conexión: los cambios se guardan en el teléfono y suben al volver la señal.
- Los Excel mandan sobre los precios que traen. Lo que no está en un Excel se edita en la app.
- Cada cambio queda en una bitácora (`team_activity`) con quién, cuándo y qué.

## Etapa 1 · Costos y recetas compartidos (hecha)

- **Datos** (`migrations/0003_team_costs.sql`): `team_ingredients` (precio en centavos, cantidad, unidad,
  origen `app` o `excel`), `team_recipes` (bebidas y preparados, JSON de la receta), `team_settings`
  (parámetros de costeo y estado del Excel), `team_activity`.
- **API** (`apps/api/src/team.ts`):
  - `GET /api/equipo/costos?desde=` trae todo, o solo lo que cambió desde el cursor (incluye borrados).
  - `POST /api/equipo/costos/cambios` aplica una lista de cambios; responde uno por uno qué se aceptó.
  - `POST /api/equipo/costos/importar` sube lo de un teléfono **sin pisar** lo que el equipo ya tiene.
  - `GET /api/equipo/actividad` es la bitácora.
  - `POST /api/equipo/excel/sincronizar` (gerentes) fuerza la lectura de los Excel.
- **Reglas** (`packages/core/src/team.ts`, con pruebas): nombres sin acentos/mayúsculas como llave, unidades,
  validación, plan de importación, lectura del CSV del Excel.
- **Permisos:** todos los del equipo pueden agregar y cambiar. Borrar una receta: quien la hizo o un gerente.
  Los precios del Excel no se cambian desde la app.
- **App:** Costos y Calculadora se sincronizan solas (al guardar, cada minuto y al volver a la app). La
  primera vez, el teléfono guarda un respaldo, sube lo que el equipo no tiene y adopta la versión del equipo.
  Cada insumo y receta dice quién lo cambió y cuándo; *Cambios recientes del equipo* muestra la bitácora.
- **Excel** (`apps/api/src/excel.ts`): ver [excel.md](excel.md).

## Etapa 2 · Inventario en vivo y actividad del equipo (hecha)

- **Buzón** (`migrations/0004_team_inbox.sql`, `apps/api/src/inbox.ts`): conteos, agotados, extras, avisos,
  cierres de turno, peticiones de horario y temporada van a `team_entries` en vez de solo al Google Form.
  Mismo formato `{id, tipo, datos}` que ya usaba la app; el id lo pone el celular y evita duplicados.
  - `POST /api/equipo/buzon` guarda; `GET /api/equipo/buzon?desde=<n>` trae solo lo nuevo.
  - La app sigue mandando una copia al Form y el cron importa del Form lo que no llegó por la API (celulares
    con la versión anterior o sin señal con el servidor). Cuando todos tengan la versión 43, se puede apagar.
- **Inventario:** el conteo ahora lleva las cantidades (`datos.it`). El servidor guarda lo último de cada
  insumo/preparación por área en `team_stock` (`GET /api/equipo/inventario`); Compras usa el conteo más
  reciente de todo el equipo, no solo el de ese teléfono.
- **Pestaña Equipo** (gerentes, en Inventario): último conteo por área con quién y cuándo, conteos anteriores,
  y *Ver* muestra lo que se contó con sus unidades y qué hay que comprar. Abajo, la actividad del equipo
  (precios, recetas, conteos, agotados, avisos, turnos), filtrable por persona.
- **Telegram:** cuando alguien marca algo agotado desde la app, llega al chat del equipo.
- **Reglas** (`packages/core/src/inbox.ts`, con pruebas): validación de entradas, cantidades del conteo,
  texto de la actividad y lectura del CSV del Form.

## Etapa 3 · Catálogo leído por el servidor (hecha)

- Antes cada teléfono pedía 8 pestañas del Google Sheet (insumos, preparaciones, tareas, relevo, horario,
  parámetros, costos, temporada), con reintentos; con mala señal tardaba o se quedaba con la copia.
- Ahora el cron las lee cada 15 minutos (`apps/api/src/catalog.ts`) y guarda en D1 (`team_catalog_tabs`) la
  **última versión buena** de cada pestaña. La app las pide todas juntas a `GET /api/equipo/catalogo`.
- Una lectura no se guarda si Google responde una página en vez del CSV, si falta la fila de encabezado o si
  la pestaña quedó con menos filas de las esperadas (editada a medias). Se conserva la anterior y se guarda el
  motivo (`packages/core/src/teamCatalog.ts`, con pruebas).
- Los gerentes ven en el pie de la app «N pestañas de la hoja con problemas»; el detalle está en
  *Diagnóstico*. Para no esperar al cron: `POST /api/equipo/catalogo/sincronizar` (gerentes).
- Si el servidor no responde, la app lee la hoja directo como antes. La app sigue interpretando el CSV igual
  que siempre, así que una pestaña nueva solo requiere agregarla en `packages/core/data/team-catalog.json` y en
  `CSV` de `index.html`.

## Etapa 4 · La app del equipo en Cloudflare

- Servir `index.html` desde el mismo Worker en `equipo.<dominio>` (mismo origen que la API: sin CORS y con
  una cookie de sesión en vez del token en el teléfono).
- GitHub Pages se queda redirigiendo a la nueva dirección unos meses para no romper la app instalada.
- Requiere el dominio propio (también lo necesita el correo a clientes).

## Riesgos y cómo se cubren

| Riesgo | Cobertura |
|---|---|
| Dos personas cambian lo mismo a la vez | Gana el último que guarda; la bitácora deja ver qué había antes. |
| Alguien borra algo por error | Borrado suave (`deleted = 1`) y bitácora; un gerente lo puede recuperar en D1. |
| El Excel se rompe (`#REF!`) | Esa fila se ignora y se reporta; las demás se actualizan. |
| Se cae la red | Cola local; los cambios suben al volver. |
| Teléfono con datos viejos al estrenar la sincronización | Respaldo automático en `cc_costos_respaldo` antes de adoptar la versión del equipo. |
