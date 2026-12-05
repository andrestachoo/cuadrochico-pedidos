-- Etapa 3: catálogo de la app del equipo (pestañas del Google Sheet publicadas como CSV).
-- El cron guarda la última versión buena de cada pestaña; si una lectura falla, se queda la anterior.

CREATE TABLE team_catalog_tabs (
  tab_key TEXT PRIMARY KEY,
  gid TEXT NOT NULL,
  csv TEXT,
  rows INTEGER NOT NULL DEFAULT 0,
  ok_at TEXT,
  tried_at TEXT,
  error TEXT NOT NULL DEFAULT ''
);
