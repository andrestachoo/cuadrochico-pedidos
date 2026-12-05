import { env } from 'cloudflare:test';
import { type StaffLoginResponse, type TeamCatalogResponse, teamCatalogConfig } from '@cuadrochico/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { call, mockOutbound, type Outbound, runCron, STAFF } from './helpers';

let out: Outbound;
beforeEach(async () => {
  out = mockOutbound();
  await env.DB.batch(['staff_logins', 'team_catalog_tabs'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});
afterEach(() => {
  vi.restoreAllMocks();
});

const gid = (key: string) => teamCatalogConfig.tabs.find((t) => t.key === key)?.gid ?? '';

async function session(who: { name: string; pin: string }): Promise<string> {
  const res = await call('/api/staff/login', { method: 'POST', json: who });
  return ((await res.json()) as StaffLoginResponse).token;
}
const as = (token: string, path: string, init: RequestInit = {}) =>
  call(path, { ...init, headers: { authorization: `Bearer ${token}` } });
const read = async (token: string) =>
  (await (await as(token, '/api/equipo/catalogo')).json()) as TeamCatalogResponse;

const INSUMOS = `Catálogo,,\n,,\nInsumo,Área,Proveedor\n${['Leche', 'Avena', 'Café', 'Vasos', 'Tapas', 'Hielo', 'Popotes'].map((n) => `${n},Barra,Costco`).join('\n')}\n`;
const PREP = 'Preparación,Envase\nCold brew,Garrafa\n';

function fullSheet() {
  for (const t of teamCatalogConfig.tabs) out.catalog[t.gid] = `${t.header},Dato\nUno,1\nDos,2\n`;
  out.catalog[gid('insumos')] = INSUMOS;
  out.catalog[gid('preparaciones')] = PREP;
}

describe('GET /api/equipo/catalogo', () => {
  it('la primera vez lee la hoja y devuelve todas las pestañas por gid', async () => {
    fullSheet();
    const token = await session(STAFF.barista);
    const body = await read(token);
    expect(Object.keys(body.tabs).sort()).toEqual(teamCatalogConfig.tabs.map((t) => t.gid).sort());
    const ins = body.tabs[gid('insumos')];
    expect(ins).toMatchObject({ key: 'insumos', csv: INSUMOS, rows: 7, error: '' });
    expect(ins?.okAt).toBeTruthy();
  });

  it('pide sesión del equipo', async () => {
    expect((await call('/api/equipo/catalogo')).status).toBe(401);
  });
});

describe('cron del catálogo', () => {
  it('si una pestaña falla, conserva la última versión buena y dice por qué', async () => {
    fullSheet();
    await runCron();
    const token = await session(STAFF.barista);
    const before = (await read(token)).tabs[gid('insumos')];

    // La hoja se edita a medias, otra se despublica y otra deja de responder.
    out.catalog[gid('insumos')] = 'Insumo,Área\nLeche,Barra\n';
    out.catalog[gid('preparaciones')] = '<!DOCTYPE html><html></html>';
    delete out.catalog[gid('horario')];
    out.catalog[gid('tareas')] = 'Momento,Tarea\nApertura,Prender máquina\nCierre,Lavar\n';
    await runCron();

    const after = await read(token);
    const ins = after.tabs[gid('insumos')];
    expect(ins?.csv).toBe(INSUMOS);
    expect(ins?.okAt).toBe(before?.okAt);
    expect(ins?.error).toMatch(/menos de 6 filas/);
    expect(after.tabs[gid('preparaciones')]?.csv).toBe(PREP);
    expect(after.tabs[gid('preparaciones')]?.error).toMatch(/página en vez del CSV/);
    expect(after.tabs[gid('horario')]?.error).toBe('HTTP 404');
    expect(after.tabs[gid('tareas')]).toMatchObject({ csv: out.catalog[gid('tareas')], error: '' });
  });

  it('una pestaña que nunca se leyó bien queda sin CSV', async () => {
    fullSheet();
    delete out.catalog[gid('temporada')];
    const body = await read(await session(STAFF.barista));
    expect(body.tabs[gid('temporada')]).toMatchObject({ csv: null, okAt: null, error: 'HTTP 404' });
  });
});

describe('POST /api/equipo/catalogo/sincronizar', () => {
  it('un gerente fuerza la lectura; un barista no puede', async () => {
    fullSheet();
    const barista = await session(STAFF.barista);
    expect((await as(barista, '/api/equipo/catalogo/sincronizar', { method: 'POST' })).status).toBe(403);
    const manager = await session(STAFF.manager);
    const res = await as(manager, '/api/equipo/catalogo/sincronizar', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: string[]; failed: unknown[] };
    expect(body.ok).toHaveLength(teamCatalogConfig.tabs.length);
    expect(body.failed).toEqual([]);
  });
});

describe('aviso de pestaña rota', () => {
  it('avisa una vez al día si una pestaña lleva más de 24 h sin leerse', async () => {
    fullSheet();
    await runCron();
    const old = new Date(Date.now() - 30 * 3600_000).toISOString();
    await env.DB.prepare("UPDATE team_catalog_tabs SET ok_at = ? WHERE tab_key = 'horario'").bind(old).run();
    delete out.catalog[gid('horario')];
    out.telegram.length = 0;
    await runCron();
    const alerts = () => out.telegram.filter((t) => t.includes('no ha podido leer'));
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toMatch(/• horario: HTTP 404/);
    await runCron();
    expect(alerts()).toHaveLength(1);
  });
});
