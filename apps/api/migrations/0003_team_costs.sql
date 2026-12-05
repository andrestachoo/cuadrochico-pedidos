-- App del equipo: precios, recetas y ajustes de costeo compartidos (etapa 1).
-- `key` es el nombre sin acentos ni mayúsculas (core.teamKey). Nada se borra de verdad: `deleted = 1`
-- deja la marca para que los celulares también lo quiten. Fechas en ISO UTC.

CREATE TABLE team_ingredients (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  price_cents INTEGER NOT NULL,
  qty REAL NOT NULL,
  unit TEXT NOT NULL,
  supplier TEXT NOT NULL DEFAULT '',
  -- 'app': lo capturó alguien en la app. 'excel': viene de la pestaña App del Excel y solo se cambia ahí.
  source TEXT NOT NULL DEFAULT 'app',
  deleted INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX team_ingredients_updated ON team_ingredients (updated_at);

CREATE TABLE team_recipes (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- 'drink' o 'prep'
  kind TEXT NOT NULL,
  -- La receta tal como la guarda la app (filas, rinde, temporada…).
  data_json TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX team_recipes_updated ON team_recipes (updated_at);

-- Ajustes de costeo (envases, costo fijo…) y estado de la sincronización con el Excel.
CREATE TABLE team_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Quién hizo qué y cuándo. kind: ingredient | recipe | params | excel.
CREATE TABLE team_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  item TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX team_activity_at ON team_activity (at);
