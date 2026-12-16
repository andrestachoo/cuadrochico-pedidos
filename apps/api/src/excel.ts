/**
 * Precios de los Excel del Drive (Finanzas CC, Finanzas Cocina): la pestaña App de cada uno, publicada
 * como CSV, manda sobre los precios de la app.
 * El cron la lee cada 15 minutos. Lo que cambió se guarda con source = 'excel' (en la app no se edita);
 * si un insumo sale de la pestaña, vuelve a ser editable en la app y conserva su último precio.
 */
import { type ExcelPrices, parseExcelPrices, type TeamExcelStatus, teamKey } from '@cuadrochico/core';
import type { Env } from './env';
import { timeout } from './http';
import {
  activityStatement,
  describeIngredient,
  getIngredient,
  sameIngredient,
  upsertIngredientStatement,
} from './team';

const BY = 'Excel';

/** Una o varias ligas (Finanzas CC, Finanzas Cocina…), separadas por espacios, comas o saltos de línea. */
export const excelUrls = (env: Env) =>
  (env.EXCEL_PRICES_CSV_URL ?? '')
    .split(/[\s,]+/)
    .map((u) => u.trim())
    .filter((u) => u.startsWith('https://'));

/** Lee todos los Excel. Si uno falla, no se cambia nada: mejor precios de hace 15 minutos que precios a medias. */
async function readAll(urls: string[]): Promise<ExcelPrices> {
  const rows: ExcelPrices['rows'] = [];
  const problems: ExcelPrices['problems'] = [];
  const seen = new Set<string>();
  for (const [n, url] of urls.entries()) {
    const label = urls.length > 1 ? ` (Excel ${n + 1})` : '';
    const res = await fetch(url, { redirect: 'follow', signal: timeout() });
    if (!res.ok) throw new Error(`No se pudo leer el Excel${label} (HTTP ${res.status})`);
    const one = parseExcelPrices(await res.text());
    problems.push(...one.problems.map((p) => ({ ...p, name: p.name + label })));
    for (const r of one.rows) {
      const k = teamKey(r.name);
      if (seen.has(k)) {
        problems.push({ line: 0, name: r.name + label, reason: 'ya viene en otro Excel; se usa el primero' });
        continue;
      }
      seen.add(k);
      rows.push(r);
    }
  }
  return { rows, problems };
}

export async function syncExcelPrices(env: Env, now = new Date()): Promise<TeamExcelStatus | null> {
  const urls = excelUrls(env);
  if (!urls.length) return null;
  const { rows, problems } = await readAll(urls);
  if (!rows.length) throw new Error('La pestaña App del Excel no tiene precios; no se cambió nada.');

  const db = env.DB;
  const at = now.toISOString();
  const stmts: D1PreparedStatement[] = [];
  const keys = new Set<string>();
  for (const row of rows) {
    const key = teamKey(row.name);
    keys.add(key);
    const cur = await getIngredient(db, key);
    if (cur && cur.source === 'excel' && sameIngredient(cur, row)) continue;
    stmts.push(upsertIngredientStatement(db, row, 'excel', BY, at));
    const before =
      cur && !cur.deleted
        ? ` (antes ${describeIngredient({ price: cur.price_cents / 100, qty: cur.qty, unit: cur.unit })})`
        : '';
    stmts.push(
      activityStatement(
        db,
        {
          actor: BY,
          kind: 'excel',
          item: row.name,
          action: cur && !cur.deleted ? 'update' : 'create',
          detail: describeIngredient(row) + before,
        },
        at,
      ),
    );
  }

  const { results: gone } = await db
    .prepare("SELECT key, name FROM team_ingredients WHERE source = 'excel' AND deleted = 0")
    .all<{ key: string; name: string }>();
  for (const g of gone.filter((x) => !keys.has(x.key))) {
    stmts.push(
      db
        .prepare("UPDATE team_ingredients SET source = 'app', updated_by = ?, updated_at = ? WHERE key = ?")
        .bind(BY, at, g.key),
      activityStatement(
        db,
        {
          actor: BY,
          kind: 'excel',
          item: g.name,
          action: 'release',
          detail: 'ya no está en el Excel; se puede editar en la app',
        },
        at,
      ),
    );
  }

  const status: TeamExcelStatus = { lastSync: at, rows: rows.length, problems };
  stmts.push(
    db
      .prepare(
        `INSERT INTO team_settings (key, value_json, updated_by, updated_at) VALUES ('excel', ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      )
      .bind(JSON.stringify(status), BY, at),
  );
  await db.batch(stmts);
  return status;
}
