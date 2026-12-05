import { z } from 'zod';
import { parseCsv } from './team';

/*
 * Catálogo de la app del equipo (insumos, preparaciones, tareas, horario…): pestañas del Google Sheet
 * publicadas como CSV. El servidor las lee cada 15 minutos y guarda la última versión buena de cada una;
 * la app las pide todas juntas a /api/equipo/catalogo y las interpreta como siempre.
 */

export const TeamCatalogConfigSchema = z.object({
  /** Liga «Publicar en la web» del Sheet, sin `?gid=`. */
  base: z.url(),
  tabs: z
    .array(
      z.object({
        key: z.string().regex(/^[a-z]+$/),
        gid: z.string().regex(/^\d+$/),
        /** Texto de la primera celda del encabezado (la app busca la fila que empieza así). */
        header: z.string().min(1),
        /** Filas mínimas para considerar buena la lectura (insumos: más de 5, como la app). */
        minRows: z.number().int().nonnegative(),
      }),
    )
    .min(1),
});
export type TeamCatalogConfig = z.infer<typeof TeamCatalogConfigSchema>;
export type TeamCatalogTab = TeamCatalogConfig['tabs'][number];

export const catalogTabUrl = (cfg: Pick<TeamCatalogConfig, 'base'>, gid: string) =>
  `${cfg.base}?gid=${gid}&single=true&output=csv`;

const fold = (s: string | undefined) => (s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();

export type CatalogTabProblem = 'html' | 'no_header' | 'too_few_rows';

/** Filas de datos debajo del encabezado (las que la app leería). */
export function catalogTabRows(csv: string, header: string): number | null {
  const rows = parseCsv(csv);
  const h = rows.findIndex((r) => fold(r[0]) === fold(header));
  if (h < 0) return null;
  return rows.slice(h + 1).filter((r) => (r[0] ?? '').trim()).length;
}

/**
 * Si una lectura de la pestaña se puede guardar como «última versión buena». `null` si sí.
 * Google a veces responde 200 con una página HTML (inicio de sesión, error), o la hoja se edita a medias.
 */
export function catalogTabProblem(
  csv: string,
  tab: Pick<TeamCatalogTab, 'header' | 'minRows'>,
): CatalogTabProblem | null {
  if (/^\s*</.test(csv)) return 'html';
  const n = catalogTabRows(csv, tab.header);
  if (n === null) return 'no_header';
  return n < tab.minRows ? 'too_few_rows' : null;
}

export function catalogTabProblemMessage(
  p: CatalogTabProblem,
  tab: Pick<TeamCatalogTab, 'header' | 'minRows'>,
): string {
  switch (p) {
    case 'html':
      return 'Google respondió una página en vez del CSV (¿se dejó de publicar la pestaña?)';
    case 'no_header':
      return `no se encontró la fila de encabezado que empieza con «${tab.header}»`;
    case 'too_few_rows':
      return `tiene menos de ${tab.minRows} filas; parece editada a medias`;
  }
}

// GET /api/equipo/catalogo — todas las pestañas, por gid. `csv` es la última versión buena (null si nunca se leyó bien).
export interface TeamCatalogTabState {
  key: string;
  csv: string | null;
  rows: number;
  /** Última lectura buena (ISO UTC). */
  okAt: string | null;
  /** Último intento (ISO UTC). */
  triedAt: string | null;
  /** Por qué falló el último intento; vacío si salió bien. */
  error: string;
}
export interface TeamCatalogResponse {
  tabs: Record<string, TeamCatalogTabState>;
}

/** Horas que una pestaña puede fallar antes de avisar al equipo (y cada cuánto se repite el aviso). */
export const CATALOG_STALE_HOURS = 24;

/**
 * Si hay que avisar que una pestaña dejó de leerse: falló la última vez, su última lectura buena tiene más
 * de `CATALOG_STALE_HOURS` y no se ha avisado en ese mismo tiempo. Una pestaña que nunca se leyó bien no
 * avisa (la app ya lo muestra a los gerentes); así un tropiezo al estrenar no manda falsas alarmas.
 */
export function catalogTabNeedsAlert(
  tab: { error: string; okAt: string | null; alertedAt: string | null },
  now: Date,
): boolean {
  if (!tab.error || !tab.okAt) return false;
  const limit = CATALOG_STALE_HOURS * 3600_000;
  if (now.getTime() - Date.parse(tab.okAt) < limit) return false;
  return !tab.alertedAt || now.getTime() - Date.parse(tab.alertedAt) >= limit;
}
