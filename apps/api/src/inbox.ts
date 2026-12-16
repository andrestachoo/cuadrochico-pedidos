/**
 * Buzón del equipo (etapa 2): conteos, agotados, avisos, cierres de turno y peticiones de horario.
 * Reemplaza al Google Form: los celulares mandan y leen aquí. Mientras haya celulares con la versión
 * anterior, el cron importa las respuestas del Form (el id evita duplicados).
 * Un conteo con cantidades (`datos.it`) actualiza `team_stock`, que es lo que usa Compras.
 */
import {
  describeEntry,
  type InboxEntry,
  type InboxEntryInput,
  type InboxResponse,
  parseInboxCsv,
  type StockItem,
  stockFromCount,
} from '@cuadrochico/core';
import type { Env } from './env';
import { timeout } from './http';
import { activityStatement } from './team';
import { notifyTeam } from './telegram';

/** Una entrada importada del Form que ya tiene más de esto no se anota en Actividad (es historia vieja). */
const ACTIVITY_MAX_AGE_MS = 2 * 86_400_000;

interface EntryDb {
  seq: number;
  id: string;
  tipo: string;
  data_json: string;
  actor: string;
  received_at: string;
}

const toEntry = (r: EntryDb): InboxEntry => ({
  id: r.id,
  tipo: r.tipo,
  datos: JSON.parse(r.data_json) as Record<string, unknown>,
  at: r.received_at,
  by: r.actor,
});

const stockStatement = (db: D1Database, s: StockItem, entryId: string) =>
  db
    .prepare(
      `INSERT INTO team_stock (tipo, item_id, area, value, ml, counted_at, counted_by, entry_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tipo, item_id, area) DO UPDATE SET value = excluded.value, ml = excluded.ml,
         counted_at = excluded.counted_at, counted_by = excluded.counted_by, entry_id = excluded.entry_id
       WHERE excluded.counted_at >= team_stock.counted_at`,
    )
    .bind(s.tipo, s.id, s.area, s.valor, s.ml, s.ts, s.usuario, entryId);

const entryTime = (e: InboxEntryInput, fallback: number) => {
  const t = typeof e.datos.ts === 'string' ? Date.parse(e.datos.ts) : Number.NaN;
  return Number.isNaN(t) ? fallback : t;
};

/**
 * Guarda entradas. Las que ya estaban se ignoran (mismo id). Devuelve solo las nuevas.
 * `actor`: quién manda (sesión). En las importadas del Form es `null` y se usa el nombre de la entrada.
 */
export async function saveEntries(
  env: Env,
  entries: InboxEntryInput[],
  actor: string | null,
  now = new Date(),
): Promise<InboxEntryInput[]> {
  if (!entries.length) return [];
  const db = env.DB;
  const at = now.toISOString();
  const source = actor ? 'app' : 'form';
  const who = (e: InboxEntryInput) =>
    actor ??
    (typeof e.datos.u === 'string' && e.datos.u.trim() ? e.datos.u.trim().slice(0, 60) : 'Formulario');

  const inserted = await db.batch(
    entries.map((e) =>
      db
        .prepare(
          'INSERT OR IGNORE INTO team_entries (id, tipo, data_json, actor, source, received_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind(e.id, e.tipo, JSON.stringify(e.datos), who(e), source, at),
    ),
  );
  const fresh = entries.filter((_, i) => (inserted[i]?.meta.changes ?? 0) > 0);

  const follow: D1PreparedStatement[] = [];
  for (const e of fresh) {
    if (e.tipo === 'conteo')
      for (const s of stockFromCount(e.datos, at, who(e))) follow.push(stockStatement(db, s, e.id));
    const a = describeEntry(e.tipo, e.datos);
    if (a && (actor || now.getTime() - entryTime(e, now.getTime()) < ACTIVITY_MAX_AGE_MS))
      follow.push(activityStatement(db, { actor: who(e), ...a }, at));
  }
  if (follow.length) await db.batch(follow);
  return fresh;
}

/** Aviso al chat del equipo cuando alguien marca algo agotado desde la app. */
export async function notifySoldOut(env: Env, fresh: InboxEntryInput[], actor: string): Promise<void> {
  for (const e of fresh) {
    if (e.tipo !== 'agotado') continue;
    const a = describeEntry(e.tipo, e.datos);
    if (a) await notifyTeam(env, `🚫 Agotado (${actor}): ${a.item}${a.detail ? `\nNota: ${a.detail}` : ''}`);
  }
}

/** Sin `since`, todo (como leía el CSV del Form); con `since`, solo lo que llegó después. */
export async function readEntries(db: D1Database, since: number | null): Promise<InboxResponse> {
  const { results } = await db
    .prepare('SELECT * FROM team_entries WHERE seq > ? ORDER BY seq')
    .bind(since ?? 0)
    .all<EntryDb>();
  return { entries: results.map(toEntry), cursor: results.at(-1)?.seq ?? since ?? 0 };
}

export async function readStock(db: D1Database): Promise<StockItem[]> {
  const { results } = await db
    .prepare('SELECT tipo, item_id, area, value, ml, counted_at, counted_by FROM team_stock')
    .all<{
      tipo: StockItem['tipo'];
      item_id: string;
      area: string;
      value: number;
      ml: number | null;
      counted_at: string;
      counted_by: string;
    }>();
  return results.map((r) => ({
    tipo: r.tipo,
    id: r.item_id,
    area: r.area,
    valor: r.value,
    ml: r.ml,
    ts: r.counted_at,
    usuario: r.counted_by,
  }));
}

/** Cron: trae al buzón lo que llegó por el Google Form (celulares que no se han actualizado). */
export async function importFormEntries(env: Env, now = new Date()): Promise<number | null> {
  const url = env.TEAM_INBOX_FORM_CSV_URL?.trim();
  if (!url?.startsWith('https://')) return null;
  const res = await fetch(url, { redirect: 'follow', signal: timeout() });
  if (!res.ok) throw new Error(`No se pudo leer el buzón del Form (HTTP ${res.status})`);
  const all = parseInboxCsv(await res.text());
  // Solo las que faltan: el Form trae toda la historia y D1 limita cuántas sentencias van por lote.
  const known = new Set<string>();
  for (let i = 0; i < all.length; i += 90) {
    const ids = all.slice(i, i + 90).map((e) => e.id);
    const { results } = await env.DB.prepare(
      `SELECT id FROM team_entries WHERE id IN (${ids.map(() => '?').join(',')})`,
    )
      .bind(...ids)
      .all<{ id: string }>();
    for (const r of results) known.add(r.id);
  }
  const missing = all.filter((e) => !known.has(e.id));
  let added = 0;
  for (let i = 0; i < missing.length; i += 50)
    added += (await saveEntries(env, missing.slice(i, i + 50), null, now)).length;
  return added;
}
