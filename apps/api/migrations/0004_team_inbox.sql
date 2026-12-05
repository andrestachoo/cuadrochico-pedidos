-- App del equipo, etapa 2: el buzón (conteos, agotados, avisos, cierres, horario…) y el inventario.
-- Antes vivía en un Google Form; el cron sigue importando sus respuestas para no perder las de celulares
-- con la versión anterior. Fechas en ISO UTC.

CREATE TABLE team_entries (
  -- Orden de llegada: los celulares piden `?desde=seq` y solo reciben lo nuevo.
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Lo pone el celular (p. ej. conteo-lx3k9a1b): mandar dos veces la misma entrada no la duplica.
  id TEXT NOT NULL UNIQUE,
  tipo TEXT NOT NULL,
  data_json TEXT NOT NULL,
  actor TEXT NOT NULL,
  -- 'app': llegó por la API. 'form': se importó del Google Form.
  source TEXT NOT NULL DEFAULT 'app',
  received_at TEXT NOT NULL
);
CREATE INDEX team_entries_tipo ON team_entries (tipo, seq);

-- Lo último que se contó de cada insumo o preparación por área (para Compras).
CREATE TABLE team_stock (
  tipo TEXT NOT NULL,
  item_id TEXT NOT NULL,
  area TEXT NOT NULL,
  value REAL NOT NULL,
  ml REAL,
  counted_at TEXT NOT NULL,
  counted_by TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  PRIMARY KEY (tipo, item_id, area)
);
