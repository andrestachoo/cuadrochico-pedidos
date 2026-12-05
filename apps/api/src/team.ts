/**
 * API de la app del equipo: precios, recetas y ajustes de costeo que comparten todos.
 * Cada cambio queda con quién lo hizo y cuándo (team_activity). Los celulares piden solo lo que cambió
 * desde su última consulta (`desde`), así que las borradas se marcan en lugar de borrarse.
 */

import {
  type InboxPostResponse,
  InboxPostSchema,
  isPrepRecipe,
  planImport,
  type TeamActivity,
  type TeamActivityResponse,
  type TeamChangesResponse,
  TeamChangesSchema,
  type TeamCostsResponse,
  type TeamExcelStatus,
  type TeamImportResponse,
  TeamImportSchema,
  type TeamIngredient,
  type TeamIngredientRow,
  TeamIngredientSchema,
  type TeamInventoryResponse,
  type TeamOpResult,
  type TeamRecipe,
  type TeamRecipeRow,
  TeamRecipeSchema,
  type TeamUnit,
  teamKey,
} from '@cuadrochico/core';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { readCatalog, syncCatalog } from './catalog';
import type { AppEnv } from './env';
import { syncExcelPrices } from './excel';
import { notifySoldOut, readEntries, readStock, saveEntries } from './inbox';
import { type Actor, actorFor } from './staff';

/** La app del equipo vive en GitHub Pages; solo ella puede llamar desde el navegador. */
export const TEAM_APP_ORIGIN = 'https://cuadrochicocafe.github.io';

/** Margen para no perder un cambio que se guardó mientras se leía. */
const CURSOR_OVERLAP_MS = 10_000;

interface IngredientDb {
  key: string;
  name: string;
  price_cents: number;
  qty: number;
  unit: TeamUnit;
  supplier: string;
  source: 'app' | 'excel';
  deleted: number;
  created_by: string;
  updated_by: string;
  updated_at: string;
}

interface RecipeDb {
  key: string;
  name: string;
  kind: 'drink' | 'prep';
  data_json: string;
  deleted: number;
  created_by: string;
  updated_by: string;
  updated_at: string;
}

const toIngredient = (r: IngredientDb): TeamIngredientRow => ({
  key: r.key,
  name: r.name,
  price: r.price_cents / 100,
  qty: r.qty,
  unit: r.unit,
  supplier: r.supplier,
  source: r.source,
  deleted: !!r.deleted,
  updatedBy: r.updated_by,
  updatedAt: r.updated_at,
});

const toRecipe = (r: RecipeDb): TeamRecipeRow => ({
  key: r.key,
  name: r.name,
  kind: r.kind,
  data: JSON.parse(r.data_json) as TeamRecipe,
  deleted: !!r.deleted,
  createdBy: r.created_by,
  updatedBy: r.updated_by,
  updatedAt: r.updated_at,
});

const money = (pesos: number) =>
  `$${pesos.toLocaleString('es-MX', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
export const describeIngredient = (i: { price: number; qty: number; unit: string }) =>
  `${money(i.price)} por ${i.qty} ${i.unit}`;

export function activityStatement(
  db: D1Database,
  a: Omit<TeamActivity, 'at'>,
  at: string,
): D1PreparedStatement {
  return db
    .prepare('INSERT INTO team_activity (at, actor, kind, item, action, detail) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(at, a.actor, a.kind, a.item, a.action, a.detail);
}

export function upsertIngredientStatement(
  db: D1Database,
  i: TeamIngredient,
  source: 'app' | 'excel',
  by: string,
  at: string,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO team_ingredients (key, name, price_cents, qty, unit, supplier, source, deleted, created_by, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET name = excluded.name, price_cents = excluded.price_cents, qty = excluded.qty,
         unit = excluded.unit, supplier = excluded.supplier, source = excluded.source, deleted = 0,
         updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    )
    .bind(
      teamKey(i.name),
      i.name.trim(),
      Math.round(i.price * 100),
      i.qty,
      i.unit,
      i.supplier,
      source,
      by,
      by,
      at,
    );
}

/** ¿Cambia algo de lo que se ve? Si no, no se escribe ni se anota en la actividad. */
export const sameIngredient = (r: IngredientDb, i: TeamIngredient) =>
  !r.deleted &&
  r.name === i.name.trim() &&
  r.price_cents === Math.round(i.price * 100) &&
  r.qty === i.qty &&
  r.unit === i.unit &&
  r.supplier === i.supplier;

export const getIngredient = (db: D1Database, key: string) =>
  db.prepare('SELECT * FROM team_ingredients WHERE key = ?').bind(key).first<IngredientDb>();
const getRecipe = (db: D1Database, key: string) =>
  db.prepare('SELECT * FROM team_recipes WHERE key = ?').bind(key).first<RecipeDb>();

async function getParams(db: D1Database) {
  const r = await db
    .prepare("SELECT value_json, updated_by, updated_at FROM team_settings WHERE key = 'params'")
    .first<{ value_json: string; updated_by: string; updated_at: string }>();
  return r
    ? {
        value: JSON.parse(r.value_json) as Record<string, unknown>,
        updatedBy: r.updated_by,
        updatedAt: r.updated_at,
      }
    : null;
}

const paramsStatement = (db: D1Database, value: Record<string, unknown>, by: string, at: string) =>
  db
    .prepare(
      `INSERT INTO team_settings (key, value_json, updated_by, updated_at) VALUES ('params', ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    )
    .bind(JSON.stringify(value), by, at);

function recipeStatement(db: D1Database, r: TeamRecipe, by: string, at: string) {
  return db
    .prepare(
      `INSERT INTO team_recipes (key, name, kind, data_json, deleted, created_by, updated_by, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET name = excluded.name, kind = excluded.kind, data_json = excluded.data_json,
         deleted = 0, created_by = CASE WHEN team_recipes.deleted = 1 THEN excluded.created_by ELSE team_recipes.created_by END,
         updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    )
    .bind(
      teamKey(r.nombre),
      r.nombre.trim(),
      isPrepRecipe(r) ? 'prep' : 'drink',
      JSON.stringify(r),
      by,
      by,
      at,
    );
}

const EXCEL_ONLY =
  'Este precio viene del Excel. Cámbialo en la pestaña App del Excel y aquí se actualiza solo.';

async function applyOp(
  db: D1Database,
  op: ReturnType<typeof TeamChangesSchema.parse>['ops'][number],
  actor: Actor,
  at: string,
): Promise<TeamOpResult> {
  const who = actor.name;
  if (op.type === 'ingredient') {
    const name = op.action === 'put' ? op.data.name : op.name;
    const key = teamKey(name);
    const cur = await getIngredient(db, key);
    if (cur && !cur.deleted && cur.source === 'excel') {
      if (op.action === 'put' && sameIngredient(cur, op.data)) return { ok: true };
      return { ok: false, reason: 'excel', message: EXCEL_ONLY };
    }
    if (op.action === 'delete') {
      if (!cur || cur.deleted) return { ok: true };
      await db.batch([
        db
          .prepare('UPDATE team_ingredients SET deleted = 1, updated_by = ?, updated_at = ? WHERE key = ?')
          .bind(who, at, key),
        activityStatement(
          db,
          { actor: who, kind: 'ingredient', item: cur.name, action: 'delete', detail: '' },
          at,
        ),
      ]);
      return { ok: true };
    }
    if (cur && sameIngredient(cur, op.data)) return { ok: true };
    const detail =
      describeIngredient(op.data) +
      (cur && !cur.deleted ? ` (antes ${describeIngredient(toIngredient(cur))})` : '');
    await db.batch([
      upsertIngredientStatement(db, op.data, 'app', who, at),
      activityStatement(
        db,
        {
          actor: who,
          kind: 'ingredient',
          item: op.data.name.trim(),
          action: cur && !cur.deleted ? 'update' : 'create',
          detail,
        },
        at,
      ),
    ]);
    return { ok: true };
  }

  if (op.type === 'recipe') {
    const name = op.action === 'put' ? op.data.nombre : op.name;
    const key = teamKey(name);
    const cur = await getRecipe(db, key);
    if (op.action === 'delete') {
      if (!cur || cur.deleted) return { ok: true };
      if (actor.role !== 'manager' && cur.created_by !== who)
        return {
          ok: false,
          reason: 'forbidden',
          message: `Solo ${cur.created_by} o un gerente pueden borrar «${cur.name}».`,
        };
      await db.batch([
        db
          .prepare('UPDATE team_recipes SET deleted = 1, updated_by = ?, updated_at = ? WHERE key = ?')
          .bind(who, at, key),
        activityStatement(
          db,
          { actor: who, kind: 'recipe', item: cur.name, action: 'delete', detail: '' },
          at,
        ),
      ]);
      return { ok: true };
    }
    if (cur && !cur.deleted && cur.data_json === JSON.stringify(op.data)) return { ok: true };
    await db.batch([
      recipeStatement(db, op.data, who, at),
      activityStatement(
        db,
        {
          actor: who,
          kind: 'recipe',
          item: op.data.nombre.trim(),
          action: cur && !cur.deleted ? 'update' : 'create',
          detail: isPrepRecipe(op.data) ? 'preparado' : 'bebida',
        },
        at,
      ),
    ]);
    return { ok: true };
  }

  const cur = await getParams(db);
  if (cur && JSON.stringify(cur.value) === JSON.stringify(op.data)) return { ok: true };
  await db.batch([
    paramsStatement(db, op.data, who, at),
    activityStatement(
      db,
      { actor: who, kind: 'params', item: 'Ajustes de costeo', action: 'update', detail: '' },
      at,
    ),
  ]);
  return { ok: true };
}

export const team = new Hono<AppEnv>();

team.use(
  '*',
  cors({
    origin: TEAM_APP_ORIGIN,
    allowMethods: ['GET', 'POST'],
    allowHeaders: ['Authorization', 'Content-Type'],
  }),
);
team.use('*', async (c, next) => {
  const header = c.req.header('authorization') ?? '';
  const actor = await actorFor(c.env, header.startsWith('Bearer ') ? header.slice(7) : '');
  if (!actor) return c.json({ error: 'unauthorized' }, 401);
  c.set('actor', actor);
  await next();
});

const isIso = (s: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(s);

team.get('/costos', async (c) => {
  const db = c.env.DB;
  const since = c.req.query('desde') ?? '';
  const now = new Date();
  const where = isIso(since) ? 'WHERE updated_at > ?' : '';
  const bind = (sql: string) => (where ? db.prepare(sql).bind(since) : db.prepare(sql));
  const [ing, rec, params, excel] = await Promise.all([
    bind(`SELECT * FROM team_ingredients ${where} ORDER BY name`).all<IngredientDb>(),
    bind(`SELECT * FROM team_recipes ${where} ORDER BY name`).all<RecipeDb>(),
    getParams(db),
    db.prepare("SELECT value_json FROM team_settings WHERE key = 'excel'").first<{ value_json: string }>(),
  ]);
  const body: TeamCostsResponse = {
    // Sin `desde` es la primera vez: las borradas no hacen falta.
    ingredients: ing.results.map(toIngredient).filter((x) => where || !x.deleted),
    recipes: rec.results.map(toRecipe).filter((x) => where || !x.deleted),
    params: params && (!where || params.updatedAt > since) ? params : null,
    excel: excel ? (JSON.parse(excel.value_json) as TeamExcelStatus) : null,
    cursor: new Date(now.getTime() - CURSOR_OVERLAP_MS).toISOString(),
  };
  return c.json(body);
});

team.post('/costos/cambios', async (c) => {
  const parsed = TeamChangesSchema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success)
    return c.json(
      {
        error: 'validation',
        issues: parsed.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })),
      },
      400,
    );
  const actor = c.get('actor');
  const results: TeamOpResult[] = [];
  for (const op of parsed.data.ops)
    results.push(await applyOp(c.env.DB, op, actor, new Date().toISOString()));
  const body: TeamChangesResponse = { results };
  return c.json(body);
});

/** La primera vez que un celular se conecta sube lo suyo: solo entra lo que el servidor no tiene. */
team.post('/costos/importar', async (c) => {
  const parsed = TeamImportSchema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) return c.json({ error: 'validation', issues: [] }, 400);
  const db = c.env.DB;
  const who = c.get('actor').name;
  let skipped = 0;
  const ingredients = parsed.data.ing.flatMap((raw) => {
    const x = raw as { n?: unknown; precio?: unknown; cant?: unknown; u?: unknown; prov?: unknown };
    const r = TeamIngredientSchema.safeParse({
      name: x.n,
      price: Number(x.precio),
      qty: Number(x.cant),
      unit: String(x.u ?? ''),
      supplier: typeof x.prov === 'string' ? x.prov : '',
    });
    if (!r.success) skipped++;
    return r.success ? [r.data] : [];
  });
  const recipes = parsed.data.bebidas.flatMap((raw) => {
    const r = TeamRecipeSchema.safeParse(raw);
    if (!r.success) skipped++;
    return r.success ? [r.data] : [];
  });
  const [ing, rec, params] = await Promise.all([
    db
      .prepare('SELECT key FROM team_ingredients WHERE deleted = 0 AND price_cents > 0')
      .all<{ key: string }>(),
    db.prepare('SELECT key FROM team_recipes WHERE deleted = 0').all<{ key: string }>(),
    getParams(db),
  ]);
  const plan = planImport(
    {
      pricedKeys: new Set(ing.results.map((r) => r.key)),
      recipeKeys: new Set(rec.results.map((r) => r.key)),
      params: params?.value ?? null,
    },
    { ingredients, recipes, params: parsed.data.params },
  );
  const at = new Date().toISOString();
  const stmts: D1PreparedStatement[] = [
    ...plan.ingredients.map((i) => upsertIngredientStatement(db, i, 'app', who, at)),
    ...plan.recipes.map((r) => recipeStatement(db, r, who, at)),
    ...(plan.params ? [paramsStatement(db, plan.params, who, at)] : []),
  ];
  const n = plan.ingredients.length + plan.recipes.length;
  if (n || plan.params)
    stmts.push(
      activityStatement(
        db,
        {
          actor: who,
          kind: 'recipe',
          item: 'lo de su celular',
          action: 'import',
          detail: `${plan.ingredients.length} precios y ${plan.recipes.length} recetas${plan.params ? ' y ajustes' : ''}`,
        },
        at,
      ),
    );
  if (stmts.length) await db.batch(stmts);
  const body: TeamImportResponse = {
    added: { ingredients: plan.ingredients.length, recipes: plan.recipes.length, params: !!plan.params },
    skipped,
  };
  return c.json(body);
});

team.get('/actividad', async (c) => {
  const limit = Math.min(Math.max(Number(c.req.query('limite')) || 50, 1), 200);
  const { results } = await c.env.DB.prepare(
    'SELECT at, actor, kind, item, action, detail FROM team_activity ORDER BY id DESC LIMIT ?',
  )
    .bind(limit)
    .all<TeamActivity>();
  const body: TeamActivityResponse = { activity: results };
  return c.json(body);
});

/** Un gerente puede forzar la lectura del Excel sin esperar al cron. */
team.post('/excel/sincronizar', async (c) => {
  if (c.get('actor').role !== 'manager') return c.json({ error: 'forbidden' }, 403);
  try {
    const status = await syncExcelPrices(c.env);
    if (!status) return c.json({ error: 'not_configured', message: 'Falta EXCEL_PRICES_CSV_URL.' }, 503);
    return c.json(status);
  } catch (err) {
    return c.json({ error: 'excel', message: err instanceof Error ? err.message : String(err) }, 502);
  }
});

// ---------- Catálogo leído por el servidor (etapa 3)

/** Todas las pestañas del catálogo. La primera vez (tabla vacía) las lee en ese momento. */
team.get('/catalogo', async (c) => {
  let body = await readCatalog(c.env.DB);
  if (!Object.keys(body.tabs).length) {
    await syncCatalog(c.env);
    body = await readCatalog(c.env.DB);
  }
  return c.json(body);
});

/** Un gerente puede forzar la lectura del catálogo sin esperar al cron (p. ej. después de editar la hoja). */
team.post('/catalogo/sincronizar', async (c) => {
  if (c.get('actor').role !== 'manager') return c.json({ error: 'forbidden' }, 403);
  return c.json(await syncCatalog(c.env));
});

// ---------- Buzón e inventario (etapa 2)

team.get('/buzon', async (c) => {
  const since = c.req.query('desde');
  const n = since !== undefined && /^\d+$/.test(since) ? Number(since) : null;
  return c.json(await readEntries(c.env.DB, n));
});

team.post('/buzon', async (c) => {
  const parsed = InboxPostSchema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success)
    return c.json(
      {
        error: 'validation',
        issues: parsed.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })),
      },
      400,
    );
  const who = c.get('actor').name;
  const fresh = await saveEntries(c.env, parsed.data.entries, who);
  if (fresh.length) c.executionCtx.waitUntil(notifySoldOut(c.env, fresh, who));
  const body: InboxPostResponse = { saved: parsed.data.entries.map((e) => e.id) };
  return c.json(body);
});

team.get('/inventario', async (c) => {
  const body: TeamInventoryResponse = { stock: await readStock(c.env.DB) };
  return c.json(body);
});
