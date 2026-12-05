import { env } from 'cloudflare:test';
import type { ApiError, CreateOrderResponse, OrderResponse } from '@cuadrochico/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { admin, call, mockOutbound, type Outbound, orderInput, runCron, slotBetween } from './helpers';

let out: Outbound;
beforeEach(() => {
  out = mockOutbound();
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function create(input = orderInput()) {
  const res = await call('/api/orders', { method: 'POST', json: input });
  return { res, body: (await res.json()) as CreateOrderResponse & ApiError };
}

const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6]);

function upload(code: string, token: string, body: BodyInit = JPG, type = 'image/jpeg') {
  return call(`/api/orders/${code}/comprobante?t=${token}`, {
    method: 'POST',
    headers: { 'content-type': type },
    body,
  });
}

describe('transferencia: plazo de 72 h para el comprobante', () => {
  it('no deja pagar por transferencia si la entrega es en menos de 72 h', async () => {
    const { res, body } = await create(orderInput({ slot: slotBetween(50, 70) }));
    expect(res.status).toBe(400);
    expect(body).toMatchObject({ error: 'validation' });
    expect(JSON.stringify(body)).toContain('72 horas antes de la entrega');
  });

  it('el pedido dice hasta cuándo puede llegar el comprobante', async () => {
    const { res, body } = await create();
    expect(res.status).toBe(201);
    expect(body.order.proof).toEqual({ uploadedAt: null, deadline: body.order.expiresAt });
  });

  it('el correo trae los pasos a seguir', async () => {
    await create();
    const mail = out.mails.at(-1);
    expect(mail?.text).toMatch(/Qué sigue:/);
    expect(mail?.text).toMatch(/Mándanos una captura del comprobante por Instagram a @cuadrochicocafe/);
    expect(mail?.html).toContain('href="https://ig.me/m/cuadrochicocafe"');
    expect(mail?.html).toContain('href="mailto:cuadrochicocafe@gmail.com?subject=');
    expect(mail?.text).toMatch(/aceptado cuando revisemos el comprobante/);
  });
});

describe('POST /api/orders/:code/comprobante', () => {
  it('guarda el comprobante, avisa al equipo y el pedido ya no vence mientras se revisa', async () => {
    const { body } = await create();
    const res = await upload(body.order.code, body.accessToken);
    expect(res.status).toBe(200);
    const after = (await res.json()) as OrderResponse;
    expect(after.order.status).toBe('pending_payment');
    expect(after.order.proof?.uploadedAt).toBeTruthy();
    expect(after.payment?.method).toBe('transfer');
    expect(out.telegram.at(-1)).toMatch(/📎 Comprobante recibido/);

    // El apartado (12 h) se recorre a la hora de entrega: el cron no lo vence mientras se revisa.
    const row = await env.DB.prepare('SELECT expires_at FROM orders WHERE code = ?')
      .bind(body.order.code)
      .first<{ expires_at: string }>();
    expect(Date.parse(row?.expires_at ?? '')).toBeGreaterThan(Date.now() + 200 * 3600_000);
    await runCron();
    const st = await env.DB.prepare('SELECT status FROM orders WHERE code = ?')
      .bind(body.order.code)
      .first<{ status: string }>();
    expect(st?.status).toBe('pending_payment');

    // El equipo lo ve y lo confirma.
    const file = await admin(`/api/admin/orders/${body.order.code}/comprobante`);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-type')).toBe('image/jpeg');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(JPG);
    const confirm = await admin(`/api/admin/orders/${body.order.code}`, {
      method: 'PATCH',
      json: { status: 'confirmed', paidCents: body.payment.amountCents },
    });
    expect(confirm.status).toBe(200);
    expect(out.mails.at(-1)?.subject).toMatch(/Recibimos tu pago/);
    expect(out.mails.at(-1)?.text).toMatch(/Revisamos tu comprobante/);
  });

  it('reemplaza el comprobante si sube otro', async () => {
    const { body } = await create();
    await upload(body.order.code, body.accessToken);
    const pdf = new TextEncoder().encode('%PDF-1.4 prueba');
    expect((await upload(body.order.code, body.accessToken, pdf, 'application/pdf')).status).toBe(200);
    expect(out.telegram.at(-1)).toMatch(/reemplaza al anterior/);
    const file = await admin(`/api/admin/orders/${body.order.code}/comprobante`);
    expect(file.headers.get('content-type')).toBe('application/pdf');
  });

  it('rechaza tipos de archivo raros, archivos grandes, token malo y Mercado Pago', async () => {
    const { body } = await create();
    const html = await upload(body.order.code, body.accessToken, '<script>', 'text/html');
    expect(html.status).toBe(409);
    expect(await html.json()).toMatchObject({ error: 'proof', problem: 'bad_type' });

    const big = await upload(body.order.code, body.accessToken, new Uint8Array(1_600_000));
    expect(await big.json()).toMatchObject({ error: 'proof', problem: 'too_big' });

    expect((await upload(body.order.code, 'token-malo')).status).toBe(404);

    const mp = await create(orderInput({ paymentMethod: 'mercadopago' }));
    const r = await upload(mp.body.order.code, mp.body.accessToken);
    expect(await r.json()).toMatchObject({ error: 'proof', problem: 'not_transfer' });
  });

  it('rechaza el comprobante después del plazo', async () => {
    const { body } = await create();
    await env.DB.prepare("UPDATE orders SET expires_at = '2020-01-01T00:00:00.000Z' WHERE code = ?")
      .bind(body.order.code)
      .run();
    const res = await upload(body.order.code, body.accessToken);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ problem: 'too_late' });
  });

  it('el comprobante solo lo ve el equipo', async () => {
    const { body } = await create();
    await upload(body.order.code, body.accessToken);
    expect((await call(`/api/admin/orders/${body.order.code}/comprobante`)).status).toBe(401);
    expect((await admin('/api/admin/orders/NOPE/comprobante')).status).toBe(404);
  });
});

describe('recordatorio del comprobante (cron)', () => {
  async function nearExpiry() {
    const { body } = await create();
    const created = new Date(Date.now() - 10 * 3600_000).toISOString();
    const expires = new Date(Date.now() + 2 * 3600_000).toISOString();
    await env.DB.prepare('UPDATE orders SET created_at = ?, expires_at = ? WHERE code = ?')
      .bind(created, expires, body.order.code)
      .run();
    return body;
  }
  const reminders = () => out.mails.filter((m) => m.subject.startsWith('Falta tu comprobante'));

  it('le escribe una sola vez al cliente que no ha mandado su comprobante', async () => {
    const body = await nearExpiry();
    await runCron();
    expect(reminders()).toHaveLength(1);
    expect(reminders()[0]?.subject).toBe(`Falta tu comprobante · pedido ${body.order.code}`);
    expect(reminders()[0]?.text).toMatch(
      /mándanos una captura del comprobante por Instagram a @cuadrochicocafe/,
    );
    expect(reminders()[0]?.html).toContain('Mandar por Instagram');
    await runCron();
    expect(reminders()).toHaveLength(1);
  });

  it('no le escribe si ya subió el comprobante', async () => {
    const body = await nearExpiry();
    await upload(body.order.code, body.accessToken);
    await env.DB.prepare('UPDATE orders SET expires_at = ? WHERE code = ?')
      .bind(new Date(Date.now() + 2 * 3600_000).toISOString(), body.order.code)
      .run();
    await runCron();
    expect(reminders()).toHaveLength(0);
  });
});
