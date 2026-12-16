-- Precios de mayoreo leídos de PoloTab (el POS). Una sola fila: la última lectura buena y el estado del intento.
-- Si una lectura falla, se conservan los precios anteriores; si nunca se ha leído, la tienda usa menu.json.

CREATE TABLE polotab_prices (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  -- PolotabPrices de core (centavos e id de precio por bebida y opción).
  prices_json TEXT,
  ok_at TEXT,
  tried_at TEXT,
  -- Por qué falló la última lectura completa ('' si salió bien).
  error TEXT NOT NULL DEFAULT '',
  -- Bebidas u opciones que no se pudieron leer en la última lectura (JSON de textos).
  problems_json TEXT NOT NULL DEFAULT '[]',
  -- Último aviso al equipo de que la lectura lleva más de 24 h fallando (uno al día como máximo).
  alerted_at TEXT,
  -- Los problemas que ya se avisaron, para no repetir el mismo aviso cada 15 minutos.
  problems_alerted TEXT NOT NULL DEFAULT '[]'
);
