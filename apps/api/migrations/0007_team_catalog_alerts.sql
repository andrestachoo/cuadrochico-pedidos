-- Cuándo se avisó al equipo que una pestaña del catálogo lleva más de 24 h sin poder leerse (uno al día como máximo).
ALTER TABLE team_catalog_tabs ADD COLUMN alerted_at TEXT;
