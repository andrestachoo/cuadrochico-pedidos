import { env } from 'cloudflare:test';
import type {
  StaffLoginResponse,
  TeamActivityResponse,
  TeamChangesResponse,
  TeamCostsResponse,
  TeamExcelStatus,
  TeamImportResponse,
  TeamOp,
} from '@cuadrochico/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { call, mockOutbound, type Outbound, runCron, STAFF, testEnv } from './helpers';

let out: Outbound;
beforeEach(async () => {
  out = mockOutbound();
  await env.DB.batch(
    ['staff_logins', 'team_ingredients', 'team_recipes', 'team_settings', 'team_activity'].map((t) =>
      env.DB.prepare(`DELETE FROM ${t}`),
    ),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

const EXCEL_URL = 'https://docs.google.com/spreadsheets/d/e/prueba/pub?gid=9&single=true&output=csv';
const excelEnv = () => testEnv({ EXCEL_PRICES_CSV_URL: EXCEL_URL });

async function session(who: { name: string; pin: string }): Promise<string> {
  const res = await call('/api/staff/login', { method: 'POST', json: { name: who.name, pin: who.pin } });
  expect(res.status).toBe(200);
  return ((await res.json()) as StaffLoginResponse).token;
}

const as = (token: string, path: string, init: RequestInit & { json?: unknown } = {}, e = testEnv()) =>
  call(path, { ...init, headers: { authorization: `Bearer ${token}` } }, e);

async function costs(token: string, since = '') {
  const res = await as(token, `/api/equipo/costos${since ? `?desde=${encodeURIComponent(since)}` : ''}`);
  expect(res.status).toBe(200);
  return (await res.json()) as TeamCostsResponse;
}

async function change(token: string, ops: TeamOp[]) {
  const res = await as(token, '/api/equipo/costos/cambios', { method: 'POST', json: { ops } });
  expect(res.status).toBe(200);
  return ((await res.json()) as TeamChangesResponse).results;
}

async function activity(token: string) {
  return ((await (await as(token, '/api/equipo/actividad')).json()) as TeamActivityResponse).activity;
}

const sugar = { name: 'Azúcar', price: 530, qty: 25, unit: 'kg' };
const vanilla = {
  nombre: 'Vanilla',
  cat: 'Preparado',
  esTemp: false,
  rinde: { c: '1900', u: 'ml' },
  filas: [
    { n: 'Agua', c: '1200', u: 'ml' },
    { n: 'Azúcar', c: '1200', u: 'g' },
  ],
};

describe('acceso', () => {
  it('pide sesión del equipo', async () => {
    expect((await call('/api/equipo/costos')).status).toBe(401);
    expect((await as('s.falso.firma', '/api/equipo/costos')).status).toBe(401);
  });

  it('solo la app del equipo puede llamar desde el navegador', async () => {
    const res = await call('/api/equipo/costos', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://cuadrochicocafe.github.io',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type',
      },
    });
    expect(res.headers.get('access-control-allow-origin')).toBe('https://cuadrochicocafe.github.io');
    expect(res.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('authorization');
  });
});

describe('precios y recetas compartidos', () => {
  it('lo que guarda uno lo ve el otro, con quién y cuándo', async () => {
    const rudy = await session(STAFF.manager);
    const sofia = await session(STAFF.barista);
    expect(
      await change(rudy, [
        { type: 'ingredient', action: 'put', data: sugar },
        { type: 'recipe', action: 'put', data: vanilla },
        { type: 'params', action: 'put', data: { envases: { llevar_caliente: 3, llevar_frio: 9 } } },
      ]),
    ).toEqual([{ ok: true }, { ok: true }, { ok: true }]);

    const got = await costs(sofia);
    expect(got.ingredients).toEqual([
      expect.objectContaining({
        key: 'azucar',
        name: 'Azúcar',
        price: 530,
        qty: 25,
        unit: 'kg',
        source: 'app',
        updatedBy: 'Rudy',
      }),
    ]);
    expect(got.recipes).toEqual([
      expect.objectContaining({
        key: 'vanilla',
        kind: 'prep',
        data: vanilla,
        createdBy: 'Rudy',
        deleted: false,
      }),
    ]);
    expect(got.params?.value).toEqual({ envases: { llevar_caliente: 3, llevar_frio: 9 } });

    const log = await activity(sofia);
    expect(log.map((a) => [a.actor, a.kind, a.item, a.action])).toEqual([
      ['Rudy', 'params', 'Ajustes de costeo', 'update'],
      ['Rudy', 'recipe', 'Vanilla', 'create'],
      ['Rudy', 'ingredient', 'Azúcar', 'create'],
    ]);
  });

  it('con `desde` solo trae lo que cambió, incluidas las borradas', async () => {
    const rudy = await session(STAFF.manager);
    await change(rudy, [
      { type: 'ingredient', action: 'put', data: sugar },
      { type: 'ingredient', action: 'put', data: { name: 'Sal', price: 119, qty: 4, unit: 'kg' } },
    ]);
    const first = await costs(rudy);
    expect(first.ingredients).toHaveLength(2);
    // Simula que pasó tiempo: lo anterior queda antes del cursor.
    await env.DB.prepare("UPDATE team_ingredients SET updated_at = '2026-01-01T00:00:00.000Z'").run();
    await change(rudy, [
      { type: 'ingredient', action: 'put', data: { ...sugar, price: 560 } },
      { type: 'ingredient', action: 'delete', name: 'sal' },
    ]);
    const next = await costs(rudy, '2026-06-01T00:00:00.000Z');
    expect(next.ingredients.map((i) => [i.name, i.price, i.deleted])).toEqual([
      ['Azúcar', 560, false],
      ['Sal', 119, true],
    ]);
    expect(next.params).toBeNull();
    // Sin `desde` (primera vez) no manda las borradas.
    expect((await costs(rudy)).ingredients.map((i) => i.name)).toEqual(['Azúcar']);
    const log = await activity(rudy);
    expect(log[0]).toMatchObject({ item: 'Sal', action: 'delete' });
    expect(log[1]).toMatchObject({
      item: 'Azúcar',
      action: 'update',
      detail: '$560 por 25 kg (antes $530 por 25 kg)',
    });
  });

  it('guardar lo mismo otra vez no escribe ni ensucia la actividad', async () => {
    const rudy = await session(STAFF.manager);
    await change(rudy, [{ type: 'ingredient', action: 'put', data: sugar }]);
    await change(rudy, [
      { type: 'ingredient', action: 'put', data: { ...sugar } },
      { type: 'recipe', action: 'put', data: vanilla },
      { type: 'recipe', action: 'put', data: vanilla },
    ]);
    expect((await activity(rudy)).map((a) => a.item)).toEqual(['Vanilla', 'Azúcar']);
  });

  it('una receta solo la borra quien la hizo o un gerente', async () => {
    const rudy = await session(STAFF.manager);
    const sofia = await session(STAFF.barista);
    await change(rudy, [{ type: 'recipe', action: 'put', data: vanilla }]);
    await change(sofia, [{ type: 'recipe', action: 'put', data: { ...vanilla, nombre: 'Canela' } }]);

    const [no] = await change(sofia, [{ type: 'recipe', action: 'delete', name: 'Vanilla' }]);
    expect(no).toEqual({
      ok: false,
      reason: 'forbidden',
      message: 'Solo Rudy o un gerente pueden borrar «Vanilla».',
    });
    expect(await change(sofia, [{ type: 'recipe', action: 'delete', name: 'canela' }])).toEqual([
      { ok: true },
    ]);
    expect(await change(rudy, [{ type: 'recipe', action: 'delete', name: 'vanilla' }])).toEqual([
      { ok: true },
    ]);
    expect((await costs(rudy)).recipes).toEqual([]);
  });

  it('valida lo que llega', async () => {
    const rudy = await session(STAFF.manager);
    const bad = await as(rudy, '/api/equipo/costos/cambios', {
      method: 'POST',
      json: {
        ops: [{ type: 'ingredient', action: 'put', data: { name: 'Sal', price: -1, qty: 1, unit: 'kg' } }],
      },
    });
    expect(bad.status).toBe(400);
    const empty = await as(rudy, '/api/equipo/costos/cambios', { method: 'POST', json: { ops: [] } });
    expect(empty.status).toBe(400);
  });
});

describe('primera conexión de un celular', () => {
  it('sube lo suyo sin pisar lo que ya está en el servidor', async () => {
    const rudy = await session(STAFF.manager);
    const sofia = await session(STAFF.barista);
    await change(rudy, [
      {
        type: 'ingredient',
        action: 'put',
        data: { name: 'Leche entera', price: 36.33, qty: 1.5, unit: 'l' },
      },
      { type: 'recipe', action: 'put', data: vanilla },
      { type: 'params', action: 'put', data: { fijo: 0, envases: { llevar_caliente: 3 } } },
    ]);
    const phone = {
      ing: [
        { n: 'Leche Entera', precio: 42, cant: 1, u: 'l' },
        { n: 'Sal', precio: 33, cant: 1, u: 'kg' },
        { n: 'Cacao', precio: 0, cant: 1, u: 'kg' },
        { n: '', precio: 1, cant: 1, u: 'kg' },
      ],
      bebidas: [vanilla, { ...vanilla, nombre: 'Caramelo' }],
      params: { fijo: 0, envases: { llevar_caliente: 4, llevar_frio: 9 } },
    };
    const res = await as(sofia, '/api/equipo/costos/importar', { method: 'POST', json: phone });
    expect(res.status).toBe(200);
    expect((await res.json()) as TeamImportResponse).toEqual({
      added: { ingredients: 1, recipes: 1, params: true },
      skipped: 1,
    });
    const got = await costs(rudy);
    expect(got.ingredients.map((i) => [i.name, i.price])).toEqual([
      ['Leche entera', 36.33],
      ['Sal', 33],
    ]);
    expect(got.recipes.map((r) => [r.name, r.createdBy])).toEqual([
      ['Caramelo', 'Sofía'],
      ['Vanilla', 'Rudy'],
    ]);
    expect(got.params?.value).toEqual({ fijo: 0, envases: { llevar_caliente: 3, llevar_frio: 9 } });
    expect((await activity(rudy))[0]).toMatchObject({
      actor: 'Sofía',
      action: 'import',
      detail: '1 precios y 1 recetas y ajustes',
    });
  });
});

describe('precios del Excel', () => {
  const CSV = [
    'Insumo,Precio,Cantidad,Unidad,Proveedor',
    'Azúcar,$560.00,25000,g,Costco',
    'Café en grano para tolva,390,1000,g,Avenamar',
    'Jarabe simple,#DIV/0!,2000,ml,',
  ].join('\n');

  it('el cron los lee, mandan sobre la app y avisan qué filas no pudo leer', async () => {
    const rudy = await session(STAFF.manager);
    await change(rudy, [{ type: 'ingredient', action: 'put', data: sugar }]);
    out.excelCsv = CSV;
    await runCron(excelEnv());

    const got = await costs(rudy);
    expect(got.ingredients.map((i) => [i.name, i.price, i.qty, i.unit, i.source, i.updatedBy])).toEqual([
      ['Azúcar', 560, 25000, 'g', 'excel', 'Excel'],
      ['Café en grano para tolva', 390, 1000, 'g', 'excel', 'Excel'],
    ]);
    expect(got.excel).toMatchObject({
      rows: 2,
      problems: [{ line: 4, name: 'Jarabe simple', reason: 'precio vacío o con texto' }],
    } satisfies Partial<TeamExcelStatus>);
    expect((await activity(rudy)).find((a) => a.item === 'Azúcar' && a.actor === 'Excel')?.detail).toBe(
      '$560 por 25000 g (antes $530 por 25 kg)',
    );

    // En la app ya no se puede cambiar ni borrar; guardar el mismo valor sí pasa sin error.
    const [put, del, same] = await change(rudy, [
      { type: 'ingredient', action: 'put', data: { ...sugar, price: 600 } },
      { type: 'ingredient', action: 'delete', name: 'Azúcar' },
      {
        type: 'ingredient',
        action: 'put',
        data: { name: 'Azúcar', price: 560, qty: 25000, unit: 'g', supplier: 'Costco' },
      },
    ]);
    expect(put).toMatchObject({ ok: false, reason: 'excel' });
    expect(del).toMatchObject({ ok: false, reason: 'excel' });
    expect(same).toEqual({ ok: true });
  });

  it('sin cambios no escribe; si un insumo sale del Excel, vuelve a ser editable', async () => {
    const rudy = await session(STAFF.manager);
    out.excelCsv = CSV;
    await runCron(excelEnv());
    const n = (await activity(rudy)).length;
    await runCron(excelEnv());
    expect(await activity(rudy)).toHaveLength(n);

    out.excelCsv = CSV.split('\n').slice(0, 2).join('\n');
    await runCron(excelEnv());
    const cafe = (await costs(rudy)).ingredients.find((i) => i.name.startsWith('Café'));
    expect(cafe).toMatchObject({ source: 'app', price: 390 });
    expect(
      await change(rudy, [
        {
          type: 'ingredient',
          action: 'put',
          data: { name: cafe?.name ?? '', price: 400, qty: 1000, unit: 'g' },
        },
      ]),
    ).toEqual([{ ok: true }]);
  });

  it('si el Excel falla o viene vacío no toca nada y avisa al equipo', async () => {
    const rudy = await session(STAFF.manager);
    await change(rudy, [{ type: 'ingredient', action: 'put', data: sugar }]);
    out.excelStatus = 500;
    await runCron(excelEnv());
    out.excelStatus = 200;
    out.excelCsv = 'Insumo,Precio,Cantidad,Unidad\n';
    await runCron(excelEnv());
    expect((await costs(rudy)).ingredients[0]).toMatchObject({ price: 530, source: 'app' });
    expect(out.telegram.some((t) => t.includes('lectura del Excel de precios'))).toBe(true);
  });

  it('lee varios Excel; si un insumo se repite, gana el primero', async () => {
    const rudy = await session(STAFF.manager);
    out.excelCsv = CSV;
    const two = testEnv({ EXCEL_PRICES_CSV_URL: `${EXCEL_URL}\n${EXCEL_URL.replace('gid=9', 'gid=7')}` });
    const res = await as(rudy, '/api/equipo/excel/sincronizar', { method: 'POST' }, two);
    const status = (await res.json()) as TeamExcelStatus;
    expect(status.rows).toBe(2);
    expect(status.problems.map((p) => p.name)).toEqual([
      'Jarabe simple (Excel 1)',
      'Jarabe simple (Excel 2)',
      'Azúcar (Excel 2)',
      'Café en grano para tolva (Excel 2)',
    ]);
  });

  it('un gerente puede forzar la lectura; un barista no', async () => {
    const rudy = await session(STAFF.manager);
    const sofia = await session(STAFF.barista);
    out.excelCsv = CSV;
    expect((await as(sofia, '/api/equipo/excel/sincronizar', { method: 'POST' }, excelEnv())).status).toBe(
      403,
    );
    const res = await as(rudy, '/api/equipo/excel/sincronizar', { method: 'POST' }, excelEnv());
    expect(res.status).toBe(200);
    expect(((await res.json()) as TeamExcelStatus).rows).toBe(2);
    expect((await as(rudy, '/api/equipo/excel/sincronizar', { method: 'POST' })).status).toBe(503);
  });
});
