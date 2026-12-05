import { env } from 'cloudflare:test';
import type {
  InboxPostResponse,
  InboxResponse,
  StaffLoginResponse,
  TeamActivityResponse,
  TeamInventoryResponse,
} from '@cuadrochico/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { call, mockOutbound, type Outbound, runCron, STAFF, testEnv } from './helpers';

let out: Outbound;
beforeEach(async () => {
  out = mockOutbound();
  await env.DB.batch(
    ['staff_logins', 'team_entries', 'team_stock', 'team_activity'].map((t) =>
      env.DB.prepare(`DELETE FROM ${t}`),
    ),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

const FORM_URL = 'https://docs.google.com/spreadsheets/d/e/buzon/pub?output=csv';

async function session(who: { name: string; pin: string }): Promise<string> {
  const res = await call('/api/staff/login', { method: 'POST', json: { name: who.name, pin: who.pin } });
  return ((await res.json()) as StaffLoginResponse).token;
}
const as = (token: string, path: string, init: RequestInit & { json?: unknown } = {}, e = testEnv()) =>
  call(path, { ...init, headers: { authorization: `Bearer ${token}` } }, e);

async function post(token: string, entries: unknown[]) {
  const res = await as(token, '/api/equipo/buzon', { method: 'POST', json: { entries } });
  expect(res.status).toBe(200);
  return (await res.json()) as InboxPostResponse;
}
async function read(token: string, since?: number) {
  const res = await as(token, `/api/equipo/buzon${since === undefined ? '' : `?desde=${since}`}`);
  expect(res.status).toBe(200);
  return (await res.json()) as InboxResponse;
}
const stock = async (token: string) =>
  ((await (await as(token, '/api/equipo/inventario')).json()) as TeamInventoryResponse).stock;
const activity = async (token: string) =>
  ((await (await as(token, '/api/equipo/actividad')).json()) as TeamActivityResponse).activity;

const count = (id: string, ts: string, it: unknown[], area = 'Cocina') => ({
  id,
  tipo: 'conteo',
  datos: { v: 1, ts, u: 'Sofía', a: area, p: 0, n: it.length, it },
});

describe('buzón del equipo', () => {
  it('pide sesión', async () => {
    expect((await call('/api/equipo/buzon')).status).toBe(401);
    expect((await call('/api/equipo/inventario')).status).toBe(401);
  });

  it('lo que manda una barista lo lee el gerente, sin duplicados y por partes', async () => {
    const sofia = await session(STAFF.barista);
    const rudy = await session(STAFF.manager);
    const aviso = {
      id: 'aviso-1',
      tipo: 'aviso',
      datos: { v: 1, ts: new Date().toISOString(), u: 'Sofía', t: 'Llega leche a las 10' },
    };
    expect((await post(sofia, [aviso])).saved).toEqual(['aviso-1']);
    await post(sofia, [aviso]);
    const first = await read(rudy);
    expect(first.entries.map((e) => [e.id, e.by])).toEqual([['aviso-1', 'Sofía']]);
    expect(first.entries[0]?.datos).toEqual(aviso.datos);

    await post(rudy, [
      { id: 'aviso-2', tipo: 'aviso', datos: { v: 1, k: 'listo', ref: 'aviso-1', u: 'Rudy' } },
    ]);
    const next = await read(sofia, first.cursor);
    expect(next.entries.map((e) => e.id)).toEqual(['aviso-2']);
    expect((await read(sofia, next.cursor)).entries).toEqual([]);
    expect((await read(sofia, next.cursor)).cursor).toBe(next.cursor);

    const act = await activity(rudy);
    expect(act.map((a) => `${a.actor} ${a.action} ${a.item}`)).toEqual(['Sofía notice Llega leche a las 10']);
  });

  it('rechaza entradas mal formadas', async () => {
    const sofia = await session(STAFF.barista);
    const res = await as(sofia, '/api/equipo/buzon', {
      method: 'POST',
      json: { entries: [{ id: 'x y', tipo: 'conteo', datos: {} }] },
    });
    expect(res.status).toBe(400);
  });
});

describe('inventario', () => {
  it('el último conteo de cada insumo es el que vale, aunque llegue tarde uno viejo', async () => {
    const sofia = await session(STAFF.barista);
    const rudy = await session(STAFF.manager);
    await post(sofia, [
      count('conteo-2', '2026-12-05T15:00:00.000Z', [
        ['i', 'leche', 3, null],
        ['p', 'vainilla', 2, 1500],
      ]),
    ]);
    // Un conteo anterior que estaba en la cola de otro teléfono no pisa el nuevo.
    await post(rudy, [
      count('conteo-1', '2026-12-04T15:00:00.000Z', [
        ['i', 'leche', 9, null],
        ['i', 'cafe', 1, null],
      ]),
    ]);
    // Otra área es otro registro.
    await post(sofia, [
      count('conteo-3', '2026-12-05T16:00:00.000Z', [['i', 'leche', 5, null]], 'Cafetería'),
    ]);
    const s = await stock(rudy);
    const get = (id: string, area = 'Cocina') => s.find((x) => x.id === id && x.area === area);
    expect(get('leche')).toMatchObject({
      tipo: 'insumo',
      valor: 3,
      usuario: 'Sofía',
      ts: '2026-12-05T15:00:00.000Z',
    });
    expect(get('vainilla')).toMatchObject({ tipo: 'prep', valor: 2, ml: 1500 });
    expect(get('cafe')).toMatchObject({ valor: 1 });
    expect(get('leche', 'Cafetería')).toMatchObject({ valor: 5 });
    expect((await activity(rudy)).map((a) => `${a.actor} ${a.action} ${a.item} · ${a.detail}`)).toContain(
      'Sofía count Cocina · 2 cantidades',
    );
  });

  it('avisa por Telegram cuando algo se agota', async () => {
    const sofia = await session(STAFF.barista);
    await post(sofia, [
      {
        id: 'agotado-1',
        tipo: 'agotado',
        datos: { v: 1, ts: new Date().toISOString(), u: 'Sofía', n: ['Leche de avena'], nota: 'pedir hoy' },
      },
    ]);
    expect(out.telegram).toEqual(['🚫 Agotado (Sofía): Leche de avena\nNota: pedir hoy']);
    await post(sofia, [{ id: 'agotado-1', tipo: 'agotado', datos: { n: ['Leche de avena'] } }]);
    expect(out.telegram).toHaveLength(1);
  });
});

describe('respuestas del Google Form', () => {
  const formEnv = () => testEnv({ TEAM_INBOX_FORM_CSV_URL: FORM_URL });
  const row = (id: string, tipo: string, datos: unknown) =>
    `05/12/2026 9:00:00,${id},${tipo},"${JSON.stringify(datos).replace(/"/g, '""')}"`;

  it('el cron importa lo que falta, sin repetir y sin llenar Actividad de historia vieja', async () => {
    const rudy = await session(STAFF.manager);
    await post(rudy, [
      { id: 'aviso-app', tipo: 'aviso', datos: { v: 1, ts: new Date().toISOString(), u: 'Rudy', t: 'Hola' } },
    ]);
    const recent = new Date().toISOString();
    out.inboxCsv = [
      'Marca temporal,id,tipo,datos',
      row('aviso-app', 'aviso', { v: 1, u: 'Rudy', t: 'Hola' }),
      row('conteo-viejo', 'conteo', {
        v: 1,
        ts: '2026-01-01T10:00:00.000Z',
        u: 'Paulina',
        a: 'Cocina',
        n: 80,
      }),
      row('agotado-nuevo', 'agotado', { v: 1, ts: recent, u: 'Santiago', n: ['Matcha'] }),
    ].join('\n');
    await runCron(formEnv());
    await runCron(formEnv());
    const all = await read(rudy);
    expect(all.entries.map((e) => [e.id, e.by])).toEqual([
      ['aviso-app', 'Rudy'],
      ['conteo-viejo', 'Paulina'],
      ['agotado-nuevo', 'Santiago'],
    ]);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM team_entries WHERE source = 'form'").first<{
      n: number;
    }>();
    expect(n?.n).toBe(2);
    expect((await activity(rudy)).map((a) => `${a.actor} ${a.action}`)).toEqual([
      'Santiago soldout',
      'Rudy notice',
    ]);
    // Lo que llega del Form no manda Telegram: el celular viejo ya avisó por WhatsApp.
    expect(out.telegram).toEqual([]);
  });

  it('sin la liga configurada no hace nada', async () => {
    await runCron(testEnv());
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM team_entries').first<{ n: number }>();
    expect(n?.n).toBe(0);
  });
});
