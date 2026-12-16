import { env } from 'cloudflare:test';
import type {
  AdminConfigResponse,
  CatalogResponse,
  CreateOrderResponse,
  StaffLoginResponse,
} from '@cuadrochico/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncPolotabPrices } from '../src/polotab';
import {
  call,
  mockOutbound,
  type Outbound,
  orderInput,
  POLOTAB_KEY,
  polotabMenu,
  runCron,
  STAFF,
  testEnv,
} from './helpers';

let out: Outbound;
const on = () => testEnv({ POLOTAB_API_KEY: POLOTAB_KEY });

beforeEach(async () => {
  out = mockOutbound();
  await env.DB.batch(['staff_logins', 'polotab_prices'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function menu(e = on()) {
  return ((await (await call('/api/catalog', {}, e)).json()) as CatalogResponse).menu;
}
const priceOf = async (id: string, e = on()) =>
  (await menu(e)).items.find((i) => i.id === id)?.variants[0]?.priceCents;
const syrup = async (id: string, e = on()) =>
  (await menu(e)).modifierGroups.find((g) => g.id === 'jarabe')?.options.find((o) => o.id === id)?.priceCents;

async function checks(e = on()) {
  const login = await call('/api/staff/login', { method: 'POST', json: STAFF.manager }, e);
  const token = ((await login.json()) as StaffLoginResponse).token;
  const res = await call('/api/admin/estado', { headers: { authorization: `Bearer ${token}` } }, e);
  const body = (await res.json()) as AdminConfigResponse;
  return Object.fromEntries(body.checks.map((c) => [c.key, c]));
}

describe('precios de PoloTab', () => {
  it('sin POLOTAB_API_KEY la tienda cobra menu.json y no se llama a PoloTab', async () => {
    await runCron();
    expect(out.polotab.menuRequests).toBe(0);
    expect(await priceOf('matcha-latte', testEnv())).toBe(8500);
    expect((await checks(testEnv())).polotab).toMatchObject({ status: 'off' });
  });

  it('con la llave, la tienda y el servidor cobran el precio del POS', async () => {
    out.polotab.menus = polotabMenu({ items: { 'matcha-latte': 90 }, options: { 'jarabe/vainilla': 7 } });
    await runCron(on());
    expect(await priceOf('matcha-latte')).toBe(9000);
    expect(await priceOf('cold-brew')).toBe(7500);
    expect(await syrup('vainilla')).toBe(700);
    // Lo que no está en el mapa conserva el precio de menu.json.
    expect(await syrup('sin-jarabe')).toBe(0);

    const res = await call('/api/orders', { method: 'POST', json: orderInput() }, on());
    expect(res.status).toBe(201);
    const { order } = (await res.json()) as CreateOrderResponse;
    // 6 Cold Brew Latte con avena y vainilla ($78 + $7) + 6 Matcha Latte ($90), 10 % de descuento por 12.
    const subtotal = 6 * (7800 + 700) + 6 * 9000;
    expect(order.quote.subtotalCents).toBe(subtotal);
    expect(order.quote.totalCents).toBe(subtotal - Math.round(subtotal * 0.1));

    expect(out.telegram.find((t) => t.includes('Precios de mayoreo actualizados'))).toContain(
      'Matcha Latte: $85 → $90',
    );
    expect((await checks()).polotab).toMatchObject({ status: 'ok' });
  });

  it('si los precios no cambiaron, no avisa nada', async () => {
    await runCron(on());
    await runCron(on());
    expect(out.polotab.menuRequests).toBe(2);
    expect(out.polotab.tokenRequests).toBe(1);
    expect(out.telegram.filter((t) => t.includes('PoloTab'))).toEqual([]);
  });

  it('si PoloTab no responde, sigue la última lectura buena y avisa solo después de 24 h', async () => {
    out.polotab.menus = polotabMenu({ items: { 'chai-latte': 88 } });
    await syncPolotabPrices(on(), new Date('2026-12-10T12:00:00Z'));
    out.polotab.menus = null;
    out.telegram.length = 0;

    expect(await syncPolotabPrices(on(), new Date('2026-12-10T18:00:00Z'))).toMatchObject({
      status: 'error',
    });
    expect(await priceOf('chai-latte')).toBe(8800);
    expect(out.telegram).toEqual([]);
    expect((await checks()).polotab?.status).toBe('warn');

    await syncPolotabPrices(on(), new Date('2026-12-11T13:00:00Z'));
    await syncPolotabPrices(on(), new Date('2026-12-11T13:15:00Z'));
    const stale = out.telegram.filter((t) => t.includes('más de 24 h'));
    expect(stale).toHaveLength(1);
  });

  it('una bebida que desaparece del POS conserva su precio y se avisa una sola vez', async () => {
    out.polotab.menus = polotabMenu({ items: { 'cold-brew': 76 } });
    await runCron(on());
    out.polotab.menus = polotabMenu({ items: { 'cold-brew': 0 } });
    out.telegram.length = 0;
    await runCron(on());
    await runCron(on());

    expect(await priceOf('cold-brew')).toBe(7600);
    const problems = out.telegram.filter((t) => t.includes('no pudo leer estos precios'));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('«Cold Brew» no tiene un precio válido en PoloTab.');
    expect((await checks()).polotab?.detail).toContain('Cold Brew');
  });

  it('una llave mala no cambia nada y el admin dice por qué', async () => {
    const bad = testEnv({ POLOTAB_API_KEY: 'otra-llave' });
    await runCron(bad);
    expect(await priceOf('matcha-latte', bad)).toBe(8500);
    expect((await checks(bad)).polotab?.detail).toMatch(/rechazó la llave/);
  });

  it('una sucursal que la llave no permite se explica', async () => {
    const other = testEnv({
      POLOTAB_API_KEY: POLOTAB_KEY,
      POLOTAB_RESTAURANT_ID: '11111111-1111-4111-8111-111111111111',
    });
    await runCron(other);
    expect((await checks(other)).polotab?.detail).toMatch(/no tiene permiso para esta sucursal/);
  });
});

describe('POST /api/webhooks/polotab', () => {
  const hook = (type: string) =>
    call(
      '/api/webhooks/polotab',
      { method: 'POST', json: { id: crypto.randomUUID(), type, data: {} } },
      on(),
    );

  it('un cambio de precio dispara una lectura (máximo una cada 30 s)', async () => {
    expect((await hook('prices.created')).status).toBe(200);
    expect(out.polotab.menuRequests).toBe(1);
    await hook('items.updated');
    expect(out.polotab.menuRequests).toBe(1);
  });

  it('los avisos de pedidos no leen el menú', async () => {
    expect((await hook('orders.updated')).status).toBe(200);
    expect(out.polotab.menuRequests).toBe(0);
  });

  it('sin llave responde bien pero no hace nada', async () => {
    const res = await call('/api/webhooks/polotab', { method: 'POST', json: { type: 'prices.created' } });
    expect(res.status).toBe(200);
    expect(out.polotab.menuRequests).toBe(0);
  });
});
