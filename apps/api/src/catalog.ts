/**
 * Etapa 3: el servidor lee el catálogo de la app del equipo (pestañas publicadas del Google Sheet)
 * y guarda la última versión buena de cada pestaña en D1. La app pide todo junto en una sola llamada.
 */
import {
  type CatalogTabProblem,
  catalogTabNeedsAlert,
  catalogTabProblem,
  catalogTabProblemMessage,
  catalogTabRows,
  catalogTabUrl,
  type TeamCatalogConfig,
  type TeamCatalogResponse,
  teamCatalogConfig,
} from '@cuadrochico/core';
import type { Env } from './env';
import { notifyTeam } from './telegram';

const FETCH_TIMEOUT_MS = 10_000;

interface TabRow {
  tab_key: string;
  gid: string;
  csv: string | null;
  rows: number;
  ok_at: string | null;
  tried_at: string | null;
  error: string;
  alerted_at: string | null;
}

export interface CatalogSyncResult {
  ok: string[];
  failed: { key: string; error: string }[];
}

async function fetchTab(url: string): Promise<{ text: string } | { error: string }> {
  try {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    return { text: await res.text() };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** Lee todas las pestañas. Una pestaña que falla conserva su última versión buena; las demás se actualizan. */
export async function syncCatalog(
  env: Env,
  now = new Date(),
  cfg: TeamCatalogConfig = teamCatalogConfig,
): Promise<CatalogSyncResult> {
  const nowIso = now.toISOString();
  const reads = await Promise.all(cfg.tabs.map((t) => fetchTab(catalogTabUrl(cfg, t.gid))));
  const result: CatalogSyncResult = { ok: [], failed: [] };
  const statements = cfg.tabs.map((tab, i) => {
    const read = reads[i] ?? { error: 'sin respuesta' };
    let problem: CatalogTabProblem | null = null;
    if ('text' in read) problem = catalogTabProblem(read.text, tab);
    if ('text' in read && !problem) {
      result.ok.push(tab.key);
      return env.DB.prepare(
        `INSERT INTO team_catalog_tabs (tab_key, gid, csv, rows, ok_at, tried_at, error)
         VALUES (?, ?, ?, ?, ?, ?, '')
         ON CONFLICT (tab_key) DO UPDATE SET gid = excluded.gid, csv = excluded.csv, rows = excluded.rows,
           ok_at = excluded.ok_at, tried_at = excluded.tried_at, error = ''`,
      ).bind(tab.key, tab.gid, read.text, catalogTabRows(read.text, tab.header) ?? 0, nowIso, nowIso);
    }
    const error = 'error' in read ? read.error : catalogTabProblemMessage(problem ?? 'no_header', tab);
    result.failed.push({ key: tab.key, error });
    return env.DB.prepare(
      `INSERT INTO team_catalog_tabs (tab_key, gid, tried_at, error) VALUES (?, ?, ?, ?)
       ON CONFLICT (tab_key) DO UPDATE SET tried_at = excluded.tried_at, error = excluded.error`,
    ).bind(tab.key, tab.gid, nowIso, error);
  });
  await env.DB.batch(statements);
  if (result.failed.length) await alertStaleTabs(env, now);
  return result;
}

const fmt = (iso: string) =>
  new Intl.DateTimeFormat('es-MX', {
    timeZone: 'America/Monterrey',
    dateStyle: 'long',
    timeStyle: 'short',
  }).format(new Date(iso));

/** Avisa al Telegram del equipo (una vez al día) las pestañas que llevan más de 24 h sin leerse bien. */
async function alertStaleTabs(env: Env, now: Date): Promise<void> {
  const { results } = await env.DB.prepare("SELECT * FROM team_catalog_tabs WHERE error != ''").all<TabRow>();
  const stale = results.filter((r) =>
    catalogTabNeedsAlert({ error: r.error, okAt: r.ok_at, alertedAt: r.alerted_at }, now),
  );
  if (!stale.length) return;
  const lines = stale.map((r) => `• ${r.tab_key}: ${r.error} (última lectura buena: ${fmt(r.ok_at ?? '')})`);
  const sent = await notifyTeam(
    env,
    `⚠️ La app del equipo no ha podido leer estas pestañas de la hoja en más de 24 h; sigue usando la última versión buena:\n${lines.join('\n')}\nRevisa que sigan publicadas y que la fila de encabezado no se haya movido.`,
  );
  if (!sent) return;
  await env.DB.batch(
    stale.map((r) =>
      env.DB.prepare('UPDATE team_catalog_tabs SET alerted_at = ? WHERE tab_key = ?').bind(
        now.toISOString(),
        r.tab_key,
      ),
    ),
  );
}

/** Todas las pestañas por gid (así la app las busca igual que en su lista de pestañas). */
export async function readCatalog(db: D1Database): Promise<TeamCatalogResponse> {
  const { results } = await db.prepare('SELECT * FROM team_catalog_tabs').all<TabRow>();
  const tabs: TeamCatalogResponse['tabs'] = {};
  for (const r of results)
    tabs[r.gid] = {
      key: r.tab_key,
      csv: r.csv,
      rows: r.rows,
      okAt: r.ok_at,
      triedAt: r.tried_at,
      error: r.error,
    };
  return { tabs };
}
