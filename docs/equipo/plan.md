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

## Etapa 2 · Inventario en vivo y actividad del equipo

- Conteos de inventario, agotados, peticiones y fin de temporada van a la API en vez del Google Form/Apps
  Script: tablas `team_counts` (un conteo por barista y turno) y `team_stock` (último conteo por insumo).
- Un gerente ve el último conteo de cada barista, con hora y diferencias contra el anterior.
- Pantalla *Actividad* con todo lo que pasa (precios, recetas, conteos, agotados), filtrable por persona.
- Avisos a Telegram cuando algo se agota o un conteo sale muy distinto del anterior.
- Migración: mientras tanto el Apps Script sigue funcionando; se apaga cuando la API tenga una semana sin fallas.

## Etapa 3 · Catálogo leído por el servidor

- Hoy cada teléfono lee el catálogo (insumos, recetario, proveedores) del CSV publicado del Google Sheet.
- El cron lo lee en el servidor, lo guarda en D1 y la app lo pide a la API: carga más rápido, funciona igual
  sin conexión y un error de la hoja no rompe la app (se queda con la última versión buena).
- Mismo patrón que los Excel de precios: la hoja manda, la app muestra cuándo se leyó y qué filas fallaron.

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
