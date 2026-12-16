/**
 * PoloTab (el POS) manda en el precio de mayoreo. El cron lee cada 15 minutos el menú del canal POS, guarda en
 * D1 la última lectura buena y la tienda cotiza con ella. Si PoloTab no responde, sigue la última lectura; si
 * nunca se ha leído o falta POLOTAB_API_KEY, la tienda usa menu.json como antes.
 * Las reglas (leer, conservar, aplicar, comparar) viven en core/polotab.ts; aquí solo red, D1 y avisos.
 */
import {
  applyPolotabPrices,
  catalogTabNeedsAlert,
  defaultMenu,
  extractPolotabPrices,
  type Menu,
  menuPriceChanges,
  mergePolotabPrices,
  type PolotabMap,
  type PolotabPrices,
  polotabMap,
} from '@cuadrochico/core';
import type { Env } from './env';
import { notifyTeam } from './telegram';

const API = 'https://api.polotab.com/';
const FETCH_TIMEOUT_MS = 10_000;

export function polotabEnabled(env: Env): boolean {
  return !!env.POLOTAB_API_KEY?.trim();
}

const restaurantId = (env: Env) => env.POLOTAB_RESTAURANT_ID?.trim() || polotabMap.restaurantId;

// ---------- Token de la sucursal (la llave de cuenta da tokens de 30 días)

let cachedToken: { key: string; token: string; expiresAt: number } | null = null;

/** Solo para pruebas. */
export function resetPolotabTokenCache() {
  cachedToken = null;
}

async function restaurantToken(env: Env, now: number): Promise<string> {
  const key = `${env.POLOTAB_API_KEY}|${restaurantId(env)}`;
  if (cachedToken && cachedToken.key === key && cachedToken.expiresAt - now > 3600_000)
    return cachedToken.token;
  const res = await fetch(`${API}auth/v1/restaurants/token`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.POLOTAB_API_KEY?.trim()}`, 'content-type': 'application/json' },
    body: JSON.stringify({ restaurantId: restaurantId(env) }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => null)) as {
    token?: string;
    expiryDate?: string;
    message?: string;
  };
  if (!res.ok || !body?.token)
    throw new Error(
      res.status === 403
        ? 'La llave de PoloTab no tiene permiso para esta sucursal (revisa que esté marcada en la llave).'
        : `PoloTab rechazó la llave (HTTP ${res.status}${body?.message ? `: ${body.message}` : ''}).`,
    );
  const expiresAt = Date.parse(body.expiryDate ?? '') || now + 24 * 3600_000;
  cachedToken = { key, token: body.token, expiresAt };
  return body.token;
}

/** Error de la API de PoloTab con su código HTTP (p. ej. 404 al borrar un borrador que ya no existe). */
export class PolotabError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * Llamada con el token de la sucursal. Un token vencido regresa 500 con `auth: false`: se pide otro una vez.
 * Los errores llevan el mensaje de PoloTab, para que el equipo vea el motivo en Telegram.
 */
export async function polotabRequest(
  env: Env,
  path: string,
  init: { method?: 'GET' | 'POST' | 'DELETE'; json?: unknown } = {},
  now = Date.now(),
): Promise<unknown> {
  const method = init.method ?? 'GET';
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await restaurantToken(env, now);
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.json !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init.json !== undefined ? JSON.stringify(init.json) : undefined,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => null)) as { auth?: boolean; message?: unknown } | null;
    if (body && typeof body === 'object' && 'auth' in body && body.auth === false) {
      cachedToken = null;
      continue;
    }
    if (!res.ok) {
      const why = typeof body?.message === 'string' ? `: ${body.message.slice(0, 200)}` : '';
      throw new PolotabError(
        `PoloTab respondió HTTP ${res.status} en ${method} ${path.split('?')[0]}${why}.`,
        res.status,
      );
    }
    return body;
  }
  throw new PolotabError('PoloTab no aceptó el token de la sucursal.', 401);
}

// ---------- Estado en D1

interface PricesRow {
  prices_json: string | null;
  ok_at: string | null;
  tried_at: string | null;
  error: string;
  problems_json: string;
  alerted_at: string | null;
  problems_alerted: string;
}

export interface PolotabStatus {
  okAt: string | null;
  triedAt: string | null;
  error: string;
  problems: string[];
}

async function readRow(db: D1Database): Promise<PricesRow | null> {
  return db.prepare('SELECT * FROM polotab_prices WHERE id = 1').first<PricesRow>();
}

const parsePrices = (json: string | null): PolotabPrices | null =>
  json ? (JSON.parse(json) as PolotabPrices) : null;

export async function polotabStatus(db: D1Database): Promise<PolotabStatus | null> {
  const r = await readRow(db);
  if (!r) return null;
  return {
    okAt: r.ok_at,
    triedAt: r.tried_at,
    error: r.error,
    problems: JSON.parse(r.problems_json) as string[],
  };
}

/** La última lectura buena de precios de PoloTab (con los ids que piden los pedidos), o `null`. */
export async function storedPolotabPrices(db: D1Database): Promise<PolotabPrices | null> {
  return parsePrices((await readRow(db))?.prices_json ?? null);
}

/** El menú con el que cotizan la tienda y el servidor: menu.json con los precios de PoloTab encima. */
export async function menuFor(env: Env): Promise<Menu> {
  if (!polotabEnabled(env)) return defaultMenu;
  const r = await readRow(env.DB);
  return applyPolotabPrices(defaultMenu, parsePrices(r?.prices_json ?? null));
}

// ---------- Lectura

export type PolotabSyncResult =
  | { status: 'off' }
  | { status: 'skipped' }
  | { status: 'ok'; changes: string[]; problems: string[] }
  | { status: 'error'; error: string };

const fmt = (iso: string) =>
  new Intl.DateTimeFormat('es-MX', {
    timeZone: 'America/Monterrey',
    dateStyle: 'long',
    timeStyle: 'short',
  }).format(new Date(iso));

/**
 * Lee los precios del canal POS de PoloTab y los guarda. `minIntervalMs`: no vuelve a leer si el último intento
 * fue hace menos (para los webhooks, que pueden llegar en ráfaga).
 */
export async function syncPolotabPrices(
  env: Env,
  now = new Date(),
  opts: { minIntervalMs?: number; map?: PolotabMap } = {},
): Promise<PolotabSyncResult> {
  if (!polotabEnabled(env)) return { status: 'off' };
  const map = opts.map ?? polotabMap;
  const nowIso = now.toISOString();
  const row = await readRow(env.DB);
  if (opts.minIntervalMs && row?.tried_at && now.getTime() - Date.parse(row.tried_at) < opts.minIntervalMs)
    return { status: 'skipped' };

  let raw: unknown;
  let error = '';
  try {
    raw = await polotabRequest(env, `menus/v1/channels/${map.channelId}/menus`, {}, now.getTime());
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const extract = error ? { error } : extractPolotabPrices(raw, map);
  if ('error' in extract) {
    await env.DB.prepare(
      `INSERT INTO polotab_prices (id, tried_at, error) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET tried_at = excluded.tried_at, error = excluded.error`,
    )
      .bind(nowIso, extract.error)
      .run();
    await alertIfStale(env, now);
    return { status: 'error', error: extract.error };
  }

  const prev = parsePrices(row?.prices_json ?? null);
  const merged = mergePolotabPrices(prev, extract.prices, map);
  const changes = menuPriceChanges(
    applyPolotabPrices(defaultMenu, prev),
    applyPolotabPrices(defaultMenu, merged),
  );
  const problems = [...extract.problems].sort();
  const problemsKey = JSON.stringify(problems);
  const newProblems = problems.length > 0 && problemsKey !== (row?.problems_alerted ?? '[]');

  await env.DB.prepare(
    `INSERT INTO polotab_prices (id, prices_json, ok_at, tried_at, error, problems_json, problems_alerted)
     VALUES (1, ?, ?, ?, '', ?, ?)
     ON CONFLICT (id) DO UPDATE SET prices_json = excluded.prices_json, ok_at = excluded.ok_at,
       tried_at = excluded.tried_at, error = '', problems_json = excluded.problems_json,
       problems_alerted = excluded.problems_alerted, alerted_at = NULL`,
  )
    .bind(JSON.stringify(merged), nowIso, nowIso, problemsKey, problems.length ? problemsKey : '[]')
    .run();

  if (changes.length)
    await notifyTeam(
      env,
      `💲 Precios de mayoreo actualizados desde PoloTab:\n${changes.map((c) => `• ${c}`).join('\n')}\nLa tienda ya cotiza con ellos; los pedidos que ya estaban hechos conservan su precio.`,
    );
  if (newProblems)
    await notifyTeam(
      env,
      `⚠️ La tienda de mayoreo no pudo leer estos precios de PoloTab y sigue con el anterior:\n${problems.map((p) => `• ${p}`).join('\n')}\nRevisa el producto en el Backoffice de PoloTab (que siga en el menú del POS y con precio).`,
    );
  return { status: 'ok', changes, problems };
}

/** Avisa al Telegram del equipo (una vez al día) si los precios llevan más de 24 h sin poder leerse. */
async function alertIfStale(env: Env, now: Date): Promise<void> {
  const r = await readRow(env.DB);
  if (!r || !catalogTabNeedsAlert({ error: r.error, okAt: r.ok_at, alertedAt: r.alerted_at }, now)) return;
  const sent = await notifyTeam(
    env,
    `⚠️ La tienda de mayoreo lleva más de 24 h sin poder leer los precios de PoloTab (${r.error}). Sigue cobrando los de la última lectura buena (${fmt(r.ok_at ?? '')}).`,
  );
  if (sent)
    await env.DB.prepare('UPDATE polotab_prices SET alerted_at = ? WHERE id = 1')
      .bind(now.toISOString())
      .run();
}
