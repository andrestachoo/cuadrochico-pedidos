import { env } from 'cloudflare:test';
import type { CreateOrderResponse, OrderResponse } from '@cuadrochico/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  admin,
  call,
  GMAIL,
  gmailEnv,
  mockOutbound,
  type Outbound,
  orderInput,
  runCron,
  testEnv,
} from './helpers';

let out: Outbound;
beforeEach(() => {
  out = mockOutbound();
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function create(input = orderInput(), e = testEnv()) {
  const res = await call('/api/orders', { method: 'POST', json: input }, e);
  expect(res.status).toBe(201);
  return (await res.json()) as CreateOrderResponse;
}

const events = async (code: string) =>
  (
    await env.DB.prepare('SELECT type, detail FROM order_events WHERE order_code = ? ORDER BY id')
      .bind(code)
      .all<{ type: string; detail: string }>()
  ).results;

describe('correo al cliente', () => {
  it('al crear el pedido le manda la liga para verlo y los datos para transferir', async () => {
    const created = await create(
      orderInput({ customer: { name: 'Ana López', phone: '81 1234 5678', email: ' Ana@Example.com ' } }),
    );
    const code = created.order.code;
    expect(out.mails).toHaveLength(1);
    const m = out.mails[0];
    expect(m?.to).toEqual(['ana@example.com']);
    expect(m?.from).toBe('Cuadrochico <pedidos@cuadrochico.test>');
    expect(m?.subject).toBe(`Tu pedido ${code} en Cuadrochico`);
    const url = `https://pedidos.test/pedido/${code}?t=${created.accessToken}`;
    expect(m?.text).toContain(url);
    expect(m?.html).toContain(`href="${url}"`);
    expect(m?.text).toContain('Hola, Ana.');
    expect(m?.text).toContain('CLABE: 012345678901234567');
    expect(m?.text).toContain(`Concepto: ${code}`);
    expect(m?.text).toContain('6 × ');

    // La liga del correo abre el pedido.
    const page = await call(`/api/orders/${code}?t=${created.accessToken}`);
    expect(((await page.json()) as OrderResponse).order.code).toBe(code);
    expect(await events(code)).toContainEqual({ type: 'email_sent', detail: m?.subject });
  });

  it('el HTML escapa lo que escribe el cliente', async () => {
    await create(
      orderInput({ customer: { name: '<b>Ana</b> López', phone: '81 1234 5678', email: 'ana@example.com' } }),
    );
    expect(out.mails[0]?.html).toContain('&lt;b&gt;Ana&lt;/b&gt;');
    expect(out.mails[0]?.html).not.toContain('<b>Ana</b>');
  });

  it('avisa cuando se confirma el pago, cuando está listo y cuando se cancela', async () => {
    const created = await create();
    const code = created.order.code;
    await admin(`/api/admin/orders/${code}`, {
      method: 'PATCH',
      json: { status: 'confirmed', paidCents: created.payment.amountCents },
    });
    await admin(`/api/admin/orders/${code}`, { method: 'PATCH', json: { status: 'ready' } });
    await admin(`/api/admin/orders/${code}`, { method: 'PATCH', json: { status: 'cancelled' } });
    const subjects = out.mails.map((m) => m.subject);
    expect(subjects).toEqual([
      `Tu pedido ${code} en Cuadrochico`,
      `Recibimos tu pago · pedido ${code}`,
      `Tu pedido ${code} está listo`,
      `Pedido ${code} cancelado`,
    ]);
    // Todos los avisos traen el botón «Ver mi pedido», con la misma liga que el primer correo.
    const link = `https://pedidos.test/pedido/${code}?t=${created.accessToken}`;
    for (const m of out.mails.slice(1)) {
      expect(m.html).toContain(`href="${link}"`);
      expect(m.html).toContain('Ver mi pedido');
    }
    expect(out.mails[1]?.text).toContain('Te falta pagar');
    // La dirección es liga a Google Maps y el encabezado lleva el logo.
    expect(out.mails[2]?.html).toContain(
      'https://www.google.com/maps/search/?api=1&amp;query=Av.%20Fundadores',
    );
    expect(out.mails[2]?.html).toContain('Cómo llegar');
    expect(out.mails[1]?.html).toContain('/email/logo.png');
  });

  it('a pedidos de antes de las ligas recuperables les dice dónde está su liga', async () => {
    const created = await create();
    const code = created.order.code;
    await env.DB.prepare("UPDATE orders SET token_hash = 'otro' WHERE code = ?").bind(code).run();
    await admin(`/api/admin/orders/${code}`, {
      method: 'PATCH',
      json: { status: 'confirmed', paidCents: created.payment.amountCents },
    });
    const m = out.mails.at(-1);
    expect(m?.html).not.toContain('Ver mi pedido');
    expect(m?.text).toContain(`«Tu pedido ${code} en Cuadrochico»`);
  });

  it('avisa cuando el pedido vence sin pago', async () => {
    const created = await create();
    await env.DB.prepare('UPDATE orders SET expires_at = ? WHERE code = ?')
      .bind(new Date(Date.now() - 60_000).toISOString(), created.order.code)
      .run();
    await runCron();
    expect(out.mails.at(-1)?.subject).toBe(`Pedido ${created.order.code} vencido`);
  });

  it('si Resend falla, el pedido se crea igual y queda registrado', async () => {
    out.mailStatus = 500;
    const created = await create();
    const ev = await events(created.order.code);
    expect(ev.find((e) => e.type === 'email_error')?.detail).toContain('Resend 500');
  });

  it('sin RESEND_API_KEY o MAIL_FROM no manda nada', async () => {
    await create(orderInput(), testEnv({ RESEND_API_KEY: undefined }));
    await create(orderInput(), testEnv({ MAIL_FROM: undefined }));
    expect(out.mails).toHaveLength(0);
  });

  it('pedidos viejos sin correo no fallan al cambiar de estado', async () => {
    const created = await create();
    await env.DB.prepare("UPDATE orders SET customer_email = '' WHERE code = ?")
      .bind(created.order.code)
      .run();
    const res = await admin(`/api/admin/orders/${created.order.code}`, {
      method: 'PATCH',
      json: { status: 'confirmed', paidCents: created.payment.amountCents },
    });
    expect(res.status).toBe(200);
    expect(out.mails).toHaveLength(1);
  });
});

describe('correo desde Gmail (sin dominio propio)', () => {
  it('con el permiso de Gmail manda por Gmail, con acentos y la liga, aunque también haya Resend', async () => {
    const created = await create(
      orderInput({ customer: { name: 'Ana López', phone: '81 1234 5678', email: 'ana@example.com' } }),
      gmailEnv({ MAIL_REPLY_TO: 'hola@cuadrochico.test' }),
    );
    const code = created.order.code;
    expect(out.mails).toHaveLength(0);
    expect(out.gmail).toHaveLength(1);
    const m = out.gmail[0];
    expect(m?.from).toBe('Cuadrochico Café <cuadrochicocafe@gmail.com>');
    expect(m?.to).toBe('ana@example.com');
    expect(m?.replyTo).toBe('hola@cuadrochico.test');
    expect(m?.subject).toBe(`Tu pedido ${code} en Cuadrochico`);
    const url = `https://pedidos.test/pedido/${code}?t=${created.accessToken}`;
    expect(m?.text).toContain(url);
    expect(m?.text).toContain('Hola, Ana.');
    expect(m?.html).toContain(`href="${url}"`);
    expect(await events(code)).toContainEqual({ type: 'email_sent', detail: m?.subject });
  });

  it('pide el acceso una vez y lo reusa', async () => {
    const created = await create(orderInput(), gmailEnv());
    await admin(
      `/api/admin/orders/${created.order.code}`,
      { method: 'PATCH', json: { status: 'ready' } },
      gmailEnv(),
    );
    expect(out.gmail.map((m) => m.subject)).toEqual([
      `Tu pedido ${created.order.code} en Cuadrochico`,
      `Tu pedido ${created.order.code} está listo`,
    ]);
    expect(out.gmailTokenRequests).toBe(1);
  });

  it('si el permiso venció, el pedido se crea igual y el motivo dice qué hacer', async () => {
    const created = await create(orderInput(), gmailEnv({ GMAIL_REFRESH_TOKEN: 'otro' }));
    expect(created.order.code).toBeTruthy();
    const ev = await events(created.order.code);
    expect(ev.find((e) => e.type === 'email_error')?.detail).toContain('GMAIL_REFRESH_TOKEN');
    expect(GMAIL.refresh).not.toBe('otro');
  });

  it('si Gmail rechaza el correo queda registrado', async () => {
    out.gmailStatus = 429;
    const created = await create(orderInput(), gmailEnv());
    expect((await events(created.order.code)).find((e) => e.type === 'email_error')?.detail).toContain(
      'Gmail 429',
    );
  });
});
