import { env } from 'cloudflare:test';
import {
  type AdminConfigResponse,
  type AdminOrder,
  type AdminOrdersResponse,
  type ApiError,
  addDays,
  type CreateOrderResponse,
  defaultSettings,
  derivedUuid,
  type StaffLoginResponse,
  slotsFor,
  weekdayOf,
  zonedToUtc,
} from '@cuadrochico/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncPolotabPrices } from '../src/polotab';
import { type PolotabOrderRow, syncPolotabOrders } from '../src/polotabOrders';
import {
  admin,
  call,
  mockOutbound,
  type Outbound,
  orderInput,
  POLOTAB_KEY,
  type PosOrderMock,
  STAFF,
  testEnv,
} from './helpers';

let out: Outbound;
const on = () => testEnv({ POLOTAB_API_KEY: POLOTAB_KEY, POLOTAB_ORDERS: 'on' });
const TZ = defaultSettings.timezone;

beforeEach(async () => {
  out = mockOutbound();
  await env.DB.batch(['staff_logins', 'polotab_prices'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await syncPolotabPrices(on());
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function createOrder(e = on(), input = orderInput()) {
  const res = await call('/api/orders', { method: 'POST', json: input }, e);
  expect(res.status).toBe(201);
  return (await res.json()) as CreateOrderResponse;
}
const patch = (code: string, json: unknown, e = on()) =>
  admin(`/api/admin/orders/${code}`, { method: 'PATCH', json }, e);

/** Pedido por transferencia con el anticipo confirmado desde el admin. */
async function confirmedOrder(e = on(), input = orderInput()) {
  const created = await createOrder(e, input);
  await patch(created.order.code, { status: 'confirmed', paidCents: created.payment.amountCents }, e);
  return created;
}

const link = (code: string) =>
  env.DB.prepare('SELECT * FROM polotab_orders WHERE order_code = ?').bind(code).first<PolotabOrderRow>();
const ours = (code: string) =>
  env.DB.prepare('SELECT status, paid_cents, total_cents FROM orders WHERE code = ?')
    .bind(code)
    .first<{ status: string; paid_cents: number; total_cents: number }>();
const posOrder = (id: string): PosOrderMock => {
  const o = out.polotab.orders.get(id);
  if (!o) throw new Error(`sin pedido ${id} en el POS`);
  return o;
};
const upserts = () =>
  out.polotab.orderCalls.filter((c) => c.method === 'POST' && c.path === '/orders/v1/orders');
/** Hora de apertura (en Monterrey) de un día. */
const openingOf = (date: string) =>
  zonedToUtc(date, defaultSettings.hours[weekdayOf(date)]?.[0]?.[0] ?? '', TZ).getTime();
/** 5 minutos después de abrir el día de la entrega: ya toca publicar un pedido de 24 bebidas o menos. */
const morningOf = (created: CreateOrderResponse) => new Date(openingOf(created.order.slot.date) + 5 * 60_000);
const posWebhook = (id: string, e = on()) =>
  call(
    '/api/webhooks/polotab',
    { method: 'POST', json: { id: 'evt-1', type: 'orders.updated', data: { id } } },
    e,
  );

async function checks(e = on()) {
  const login = await call('/api/staff/login', { method: 'POST', json: STAFF.manager }, e);
  const token = ((await login.json()) as StaffLoginResponse).token;
  const res = await call('/api/admin/estado', { headers: { authorization: `Bearer ${token}` } }, e);
  return Object.fromEntries(((await res.json()) as AdminConfigResponse).checks.map((c) => [c.key, c]));
}

describe('pedidos al POS de PoloTab', () => {
  it('apagado (sin POLOTAB_ORDERS = "on") no manda nada', async () => {
    const e = testEnv({ POLOTAB_API_KEY: POLOTAB_KEY });
    const created = await confirmedOrder(e);
    await syncPolotabOrders(e, morningOf(created));
    expect(out.polotab.orderCalls).toEqual([]);
    expect((await checks(e)).polotab_orders).toMatchObject({ status: 'off' });
  });

  it('al confirmar el pago entra como borrador con el anticipo, y el total cuadra al centavo', async () => {
    const created = await confirmedOrder();
    const code = created.order.code;
    const l = await link(code);
    expect(l?.sent_at).toBeTruthy();
    expect(l?.published_at).toBeNull();

    const [call1] = upserts();
    const body = call1?.body as PosOrderMock;
    expect(body).toMatchObject({
      id: l?.polotab_id,
      type: 'takeout',
      status: 'draft',
      externalOrderReference: code,
      payments: [
        {
          paymentMethod: 'bank_transfer',
          status: 'completed',
          totalAmount: created.payment.amountCents / 100,
        },
      ],
    });
    expect(body.notes).toContain('cold brew');
    // En borrador PoloTab no suma las bebidas, solo resta el descuento: ese total no es error.
    expect(posOrder(body.id).totalAmount).toBeLessThan(0);
    expect(l?.error).toBe('');
    expect(out.polotab.orderCalls.some((c) => c.path.endsWith('/publish'))).toBe(false);
    expect((await checks()).polotab_orders).toMatchObject({ status: 'ok' });
    expect(out.telegram.filter((t) => t.includes('PoloTab'))).toEqual([]);

    // Al publicar ya suma todo y cuadra al centavo.
    await syncPolotabOrders(on(), morningOf(created));
    expect(Math.round(posOrder(body.id).totalAmount * 100)).toBe(created.order.quote.totalCents);
    expect(out.telegram.filter((t) => t.includes('PoloTab calcula'))).toEqual([]);
  });

  it('un borrador que quedó atorado por el total del borrador se reenvía y se publica', async () => {
    const created = await confirmedOrder();
    const code = created.order.code;
    // Así lo dejó la versión anterior, que comparaba el total del borrador.
    await env.DB.prepare('UPDATE polotab_orders SET error = ?, error_alerted = error WHERE order_code = ?')
      .bind(
        'PoloTab calculó un total de -$23 y el pedido es de $427: se queda como borrador sin publicar.',
        code,
      )
      .run();
    await syncPolotabOrders(on());
    expect((await link(code))?.error).toBe('');
    expect((await checks()).polotab_orders).toMatchObject({ status: 'ok' });
    await syncPolotabOrders(on(), morningOf(created));
    expect((await link(code))?.published_at).toBeTruthy();
  });

  it('si cambia lo pagado antes de publicar, reenvía el mismo pedido con el pago nuevo', async () => {
    const created = await confirmedOrder();
    const code = created.order.code;
    await patch(code, { paidCents: created.order.quote.totalCents });
    const [first, second] = upserts().map((c) => c.body as PosOrderMock);
    expect(second?.id).toBe(first?.id);
    expect(second?.payments).toEqual([
      expect.objectContaining({
        id: derivedUuid(first?.id ?? '', 'payment'),
        totalAmount: created.order.quote.totalCents / 100,
      }),
    ]);
    // Sin cambios, el cron no vuelve a mandarlo.
    await syncPolotabOrders(on());
    expect(upserts()).toHaveLength(2);
  });

  it('hasta 24 bebidas se publica en preparación a la hora de apertura del día de la entrega', async () => {
    const created = await confirmedOrder();
    const id = (await link(created.order.code))?.polotab_id ?? '';
    const due = openingOf(created.order.slot.date);
    await syncPolotabOrders(on(), new Date(due - 60_000));
    expect(posOrder(id).status).toBe('draft');
    await syncPolotabOrders(on(), new Date(due));
    expect(out.polotab.orderCalls.find((c) => c.path.endsWith('/publish'))?.body).toEqual({
      status: 'in_progress',
    });
    expect(posOrder(id).status).toBe('in_progress');
    expect((await link(created.order.code))?.published_at).toBeTruthy();
  });

  it('más de 24 bebidas se publica a la apertura del día anterior, cuando se preparan', async () => {
    const created = await confirmedOrder(
      on(),
      orderInput({ lines: [{ itemId: 'cold-brew', variantId: 'regular', qty: 30, options: {} }] }),
    );
    const id = (await link(created.order.code))?.polotab_id ?? '';
    // El último día abierto antes de la entrega (se saltan cerrados y festivos, p. ej. el 25 de diciembre).
    let prep = addDays(created.order.slot.date, -1);
    while (!slotsFor(prep, defaultSettings).length) prep = addDays(prep, -1);
    const due = openingOf(prep);
    await syncPolotabOrders(on(), new Date(due - 60_000));
    expect(posOrder(id).status).toBe('draft');
    await syncPolotabOrders(on(), new Date(due));
    expect(posOrder(id).status).toBe('in_progress');
  });

  it('lo que hace el barista en el POS se refleja: listo, cobro del saldo y entregado', async () => {
    const created = await confirmedOrder();
    const code = created.order.code;
    const id = (await link(code))?.polotab_id ?? '';
    await syncPolotabOrders(on(), morningOf(created));
    out.mails.length = 0;

    posOrder(id).status = 'waiting_for_pickup';
    await posWebhook(id);
    expect((await ours(code))?.status).toBe('ready');
    expect(out.mails.map((m) => m.subject).join(' ')).toMatch(/listo/i);

    const total = created.order.quote.totalCents;
    const o = posOrder(id);
    o.status = 'completed';
    o.finishedAt = new Date().toISOString();
    o.payments.push({ status: 'completed', totalAmount: (total - created.payment.amountCents) / 100 });
    await posWebhook(id);
    expect(await ours(code)).toMatchObject({ status: 'completed', paid_cents: total });
    expect(out.telegram.some((t) => t.includes('sin cobrar'))).toBe(false);
  });

  it('cancelar antes de publicar borra el borrador; después de publicar lo anula', async () => {
    const a = await confirmedOrder();
    const idA = (await link(a.order.code))?.polotab_id ?? '';
    await patch(a.order.code, { status: 'cancelled' });
    expect(out.polotab.orders.has(idA)).toBe(false);
    expect((await link(a.order.code))?.closed_at).toBeTruthy();

    const b = await confirmedOrder();
    const idB = (await link(b.order.code))?.polotab_id ?? '';
    await syncPolotabOrders(on(), morningOf(b));
    await patch(b.order.code, { status: 'cancelled' });
    expect(posOrder(idB).status).toBe('void');
    expect(out.polotab.orderCalls.find((c) => c.path.endsWith('/void'))?.body).toEqual({
      voidReason: 'Cancelado en la tienda de mayoreo',
    });
  });

  it('si PoloTab falla, el pedido sigue confirmado, avisa una vez y el cron reintenta', async () => {
    out.polotab.orderStatus = 500;
    const created = await confirmedOrder();
    const code = created.order.code;
    await syncPolotabOrders(on());
    expect((await ours(code))?.status).toBe('confirmed');
    const alerts = out.telegram.filter((t) => t.includes('PoloTab falló'));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('POS caído');
    expect((await checks()).polotab_orders).toMatchObject({ status: 'warn' });

    out.polotab.orderStatus = 200;
    await syncPolotabOrders(on());
    expect((await link(code))?.error).toBe('');
    expect(out.polotab.orders.size).toBe(1);
    expect((await checks()).polotab_orders).toMatchObject({ status: 'ok' });
  });

  it('si al publicar PoloTab calcula otro total, se avisa una vez', async () => {
    const created = await createOrder(
      on(),
      orderInput({ lines: [{ itemId: 'cold-brew', variantId: 'regular', qty: 12, options: {} }] }),
    );
    const code = created.order.code;
    await patch(code, { status: 'confirmed', paidCents: created.payment.amountCents });
    // PoloTab cobra otra cosa por el mismo precio (p. ej. un impuesto) y el borrador se reenvía.
    out.polotab.menus = JSON.parse(JSON.stringify(out.polotab.menus).replace(/"amount":75/g, '"amount":72'));
    await patch(code, { paidCents: created.order.quote.totalCents });
    const l = await link(code);
    expect(l?.error).toBe('');
    await syncPolotabOrders(on(), morningOf(created));
    await syncPolotabOrders(on(), new Date(morningOf(created).getTime() + 15 * 60_000));
    expect(posOrder(l?.polotab_id ?? '').status).toBe('in_progress');
    const alerts = out.telegram.filter((t) => t.includes('PoloTab calcula'));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('ya está en el POS');
  });

  it('un pago registrado en la tienda después de publicar se avisa una sola vez', async () => {
    const created = await confirmedOrder();
    await syncPolotabOrders(on(), morningOf(created));
    await patch(created.order.code, { paidCents: created.order.quote.totalCents });
    await syncPolotabOrders(on());
    const late = out.telegram.filter((t) => t.includes('Registra la diferencia'));
    expect(late).toHaveLength(1);
  });

  it('anulado en el POS: la tienda no cancela sola, avisa una vez', async () => {
    const created = await confirmedOrder();
    const id = (await link(created.order.code))?.polotab_id ?? '';
    await syncPolotabOrders(on(), morningOf(created));
    posOrder(id).status = 'void';
    await posWebhook(id);
    await posWebhook(id);
    expect((await ours(created.order.code))?.status).toBe('confirmed');
    expect(out.telegram.filter((t) => t.includes('Anularon en el POS'))).toHaveLength(1);
  });

  it('el admin muestra en qué va el pedido en el POS y cuándo se publica solo', async () => {
    const created = await confirmedOrder();
    const { date } = created.order.slot;
    const res = await admin(`/api/admin/orders?from=${date}&to=${date}`, {}, on());
    const listed = ((await res.json()) as AdminOrdersResponse).orders.find(
      (o) => o.code === created.order.code,
    );
    expect(listed?.pos).toEqual({
      stage: 'draft',
      error: '',
      publishAt: new Date(openingOf(date)).toISOString(),
    });
    // Sin pagar no está en el POS.
    const unpaid = await createOrder();
    const res2 = await admin(`/api/admin/orders?from=${date}&to=${date}`, {}, on());
    const other = ((await res2.json()) as AdminOrdersResponse).orders.find(
      (o) => o.code === unpaid.order.code,
    );
    expect(other?.pos).toBeNull();
  });

  it('justo al marcarlo pagado la tarjeta ya trae el POS y el botón de publicar', async () => {
    const created = await createOrder();
    const res = await patch(created.order.code, {
      status: 'confirmed',
      paidCents: created.payment.amountCents,
    });
    const { order } = (await res.json()) as { order: AdminOrder };
    // El envío corre después de responder: todavía no hay borrador, pero ya cuenta como pendiente de entrar.
    expect(order.pos).toMatchObject({ stage: 'waiting', error: '' });
    expect(order.pos?.publishAt).toBeTruthy();
    expect((await link(created.order.code))?.sent_at).toBeTruthy();

    // Con el interruptor apagado no se muestra nada del POS.
    const off = testEnv({ POLOTAB_API_KEY: POLOTAB_KEY });
    const other = await createOrder(off);
    const res2 = await patch(
      other.order.code,
      { status: 'confirmed', paidCents: other.payment.amountCents },
      off,
    );
    expect(((await res2.json()) as { order: AdminOrder }).order.pos).toBeNull();
  });

  it('un gerente puede publicar el borrador en el POS sin esperar a la mañana', async () => {
    const created = await confirmedOrder();
    const code = created.order.code;
    const id = (await link(code))?.polotab_id ?? '';
    const publish = (e = on()) => admin(`/api/admin/orders/${code}/pos`, { method: 'POST' }, e);

    const res = await publish();
    expect(res.status).toBe(200);
    const { order } = (await res.json()) as { order: AdminOrder };
    expect(order.pos).toMatchObject({ stage: 'published', error: '', publishAt: null });
    expect(posOrder(id).status).toBe('in_progress');
    expect(Math.round(posOrder(id).totalAmount * 100)).toBe(created.order.quote.totalCents);
    expect(order.events.some((e) => e.detail.includes('antes de tiempo'))).toBe(true);

    // Ya publicado: no se vuelve a publicar.
    const again = await publish();
    expect(again.status).toBe(409);
    expect(((await again.json()) as ApiError).error).toBe('locked');
    expect(out.polotab.orderCalls.filter((c) => c.path.endsWith('/publish'))).toHaveLength(1);
  });

  it('publicar ya: solo gerentes, solo pedidos pagados y con el interruptor prendido', async () => {
    const created = await confirmedOrder();
    const code = created.order.code;
    const login = await call('/api/staff/login', { method: 'POST', json: STAFF.barista }, on());
    const token = ((await login.json()) as StaffLoginResponse).token;
    const barista = await call(
      `/api/admin/orders/${code}/pos`,
      { method: 'POST', headers: { authorization: `Bearer ${token}` } },
      on(),
    );
    expect(barista.status).toBe(403);

    const off = testEnv({ POLOTAB_API_KEY: POLOTAB_KEY });
    expect((await admin(`/api/admin/orders/${code}/pos`, { method: 'POST' }, off)).status).toBe(409);

    const unpaid = await createOrder();
    expect((await admin(`/api/admin/orders/${unpaid.order.code}/pos`, { method: 'POST' }, on())).status).toBe(
      409,
    );
    expect((await admin('/api/admin/orders/CC-NADA/pos', { method: 'POST' }, on())).status).toBe(404);
    expect(out.polotab.orderCalls.filter((c) => c.path.endsWith('/publish'))).toEqual([]);
  });

  it('un aviso de un pedido que no es de la tienda no hace nada', async () => {
    await posWebhook('11111111-1111-4111-8111-111111111111');
    expect(out.polotab.orderCalls).toEqual([]);
  });
});
