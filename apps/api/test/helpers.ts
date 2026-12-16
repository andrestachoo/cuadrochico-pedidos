import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import {
  addDays,
  type CreateOrderRequest,
  defaultSettings,
  localDate,
  polotabMap,
  slotsFor,
  teamCatalogConfig,
  zonedToUtc,
} from '@cuadrochico/core';
import { vi } from 'vitest';
import { resetCalendarTokenCache } from '../src/calendar';
import type { Env } from '../src/env';
import worker from '../src/index';
import { resetGmailTokenCache } from '../src/mail';
import { resetPolotabTokenCache } from '../src/polotab';
import { hmacSha256Hex } from '../src/security';

export const ADMIN_TOKEN = 'admin-token-de-prueba-123';
export const MP_WEBHOOK_SECRET = 'mp-webhook-secret';

const HOUR = 3600_000;

/** Primer horario de entrega cuyo instante cae entre `minH` y `maxH` horas a partir de ahora. */
export function slotBetween(minH: number, maxH: number): { date: string; time: string } {
  const s = defaultSettings;
  const now = Date.now();
  let d = localDate(new Date(now + minH * HOUR), s.timezone);
  for (let i = 0; i < 30; i++, d = addDays(d, 1))
    for (const time of slotsFor(d, s)) {
      const t = zonedToUtc(d, time, s.timezone).getTime();
      if (t >= now + minH * HOUR && t <= now + maxH * HOUR) return { date: d, time };
    }
  throw new Error(`sin horario entre ${minH} y ${maxH} h`);
}

export function orderInput(over: Partial<CreateOrderRequest> = {}): CreateOrderRequest {
  return {
    customer: { name: 'Ana López', phone: '81 1234 5678', email: 'ana@example.com' },
    fulfillment: { type: 'pickup' },
    slot: slotBetween(240, 320),
    lines: [
      {
        itemId: 'cold-brew-latte',
        variantId: 'regular',
        options: { leche: 'avena', jarabe: 'vainilla' },
        qty: 6,
      },
      { itemId: 'matcha-latte', variantId: 'regular', qty: 6 },
    ],
    paymentMethod: 'transfer',
    paymentPlan: 'deposit',
    notes: 'Sin popote',
    ...over,
  };
}

// ---------- Llaves y secretos de prueba

async function serviceAccount() {
  const keys = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey('pkcs8', keys.privateKey)) as ArrayBuffer);
  let bin = '';
  for (const b of der) bin += String.fromCharCode(b);
  const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(bin).replace(/(.{64})/g, '$1\n')}\n-----END PRIVATE KEY-----\n`;
  return {
    publicKey: keys.publicKey,
    json: JSON.stringify({ client_email: 'pedidos@prueba.iam.gserviceaccount.com', private_key: pem }),
  };
}

const sa = await serviceAccount();

/** PINs de prueba (pocas iteraciones para que las pruebas sean rápidas). */
export const STAFF = { manager: { name: 'Rudy', pin: '1234' }, barista: { name: 'Sofía', pin: '5678' } };

async function staffEntry(n: string, r: string, pin: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 1000 },
    key,
    256,
  );
  const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
  return { n, r, s: b64(salt), h: b64(new Uint8Array(bits)), i: 1000 };
}

const staffPins = JSON.stringify([
  await staffEntry(STAFF.manager.name, 'Gerente', STAFF.manager.pin),
  await staffEntry(STAFF.barista.name, 'Barista', STAFF.barista.pin),
]);

export function testEnv(over: Partial<Env> = {}): Env {
  return {
    ...env,
    ADMIN_TOKEN,
    STAFF_PINS: staffPins,
    MP_ACCESS_TOKEN: 'TEST-mp-token',
    MP_WEBHOOK_SECRET,
    TRANSFER_BANK: 'Banco Prueba',
    TRANSFER_BENEFICIARY: 'Cuadrochico SA',
    TRANSFER_CLABE: '012345678901234567',
    TELEGRAM_BOT_TOKEN: 'bot-token',
    TELEGRAM_CHAT_ID: '-100',
    RESEND_API_KEY: 're_prueba',
    MAIL_FROM: 'Cuadrochico <pedidos@cuadrochico.test>',
    PUBLIC_URL: 'https://pedidos.test',
    GOOGLE_SERVICE_ACCOUNT_JSON: sa.json,
    GOOGLE_CALENDAR_ID: 'equipo@group.calendar.google.com',
    ...over,
  };
}

// ---------- fetch simulado: Mercado Pago, Telegram, Resend, Google y Turnstile

export interface MpPayment {
  id: number;
  status: string;
  external_reference: string;
  transaction_amount: number;
  fee_details: { type: string; amount: number }[];
}

export interface Outbound {
  preferences: Record<string, unknown>[];
  telegram: string[];
  mails: { from: string; to: string[]; subject: string; text: string; html: string }[];
  mailStatus: number;
  /** Correos mandados por la API de Gmail, ya decodificados. */
  gmail: { from: string; to: string; replyTo: string; subject: string; text: string; html: string }[];
  gmailStatus: number;
  gmailTokenRequests: number;
  /** CSV de la pestaña App del Excel publicada. */
  excelCsv: string;
  excelStatus: number;
  /** CSV de respuestas del Google Form del buzón. */
  inboxCsv: string;
  /** CSV por gid de las pestañas del catálogo del equipo; sin entrada → 404. */
  catalog: Record<string, string>;
  calendar: { method: string; url: string; body: Record<string, unknown> | null }[];
  tokenRequests: number;
  payments: Map<string, MpPayment>;
  refunds: { paymentId: string; idempotencyKey: string | null }[];
  refundStatus: number;
  calendarStatus: number;
  captchaOk: boolean;
  /** PoloTab: menú expandido del canal POS (`polotabMenu()`); null → 500. */
  polotab: {
    menus: unknown;
    tokenRequests: number;
    menuRequests: number;
    /** Pedidos en el POS por id, como los guarda el simulador (con `totalAmount` calculado). */
    orders: Map<string, PosOrderMock>;
    /** Llamadas a /orders/v1/orders*, en orden. */
    orderCalls: { method: string; path: string; body: unknown }[];
    /** Código con el que fallan las llamadas de pedidos (200 = no fallan). */
    orderStatus: number;
  };
}

export interface PosOrderMock {
  id: string;
  status: string;
  totalAmount: number;
  finishedAt?: string | null;
  orderItems: {
    priceId: string;
    quantity: number;
    status: string;
    orderItemModifiers: { priceId: string }[];
  }[];
  discounts: { amount: number }[];
  payments: { id?: string; status: string; totalAmount: number }[];
  [k: string]: unknown;
}

/** Llave de PoloTab de prueba (testEnv con `POLOTAB_API_KEY: POLOTAB_KEY`). */
export const POLOTAB_KEY = 'pt-llave-de-prueba';

let ptPrice = 0;
const ptPriceRow = (amount: number) => ({
  id: `00000000-0000-4000-8000-${String(++ptPrice).padStart(12, '0')}`,
  ownerType: 'chain',
  channelId: null,
  contextId: null,
  amount,
  deletedAt: null,
});

/** Menú expandido del canal POS como lo regresa PoloTab, con los precios de mostrador (en pesos). */
export function polotabMenu(over: { items?: Record<string, number>; options?: Record<string, number> } = {}) {
  const amounts: Record<string, number> = {
    'cinnamon-banana-latte': 85,
    'matcha-latte': 85,
    'chai-latte': 80,
    'cold-brew': 75,
    'cold-brew-latte': 78,
    'cold-brew-jamaica': 82,
    'cold-brew-tonic': 78,
    'cold-brew-lemonade': 82,
    ...over.items,
  };
  const groups = Object.entries(polotabMap.modifierGroups).map(([g, ref]) => ({
    id: ref.modifierGroupId,
    modifierItems: Object.entries(ref.options).map(([o, opt]) => ({
      id: opt.itemId,
      prices: [ptPriceRow(over.options?.[`${g}/${o}`] ?? (g === 'jarabe' ? 5 : 0))],
    })),
  }));
  const extras = new Map<string, unknown>();
  const byMenu = new Map<string, unknown[]>();
  for (const [key, ref] of Object.entries(polotabMap.items)) {
    const required = ref.requiredDefaults.map((d) => {
      const k = `${d.modifierGroupId}/${d.itemId}`;
      if (!extras.has(k))
        extras.set(k, {
          id: d.modifierGroupId,
          modifierItems: [{ id: d.itemId, taxId: ref.taxId, prices: [ptPriceRow(0)] }],
        });
      return extras.get(k);
    });
    const list = byMenu.get(ref.menuId) ?? [];
    list.push({
      id: ref.itemId,
      prices: [ptPriceRow(amounts[key] ?? 0)],
      modifierGroups: [...required, ...groups],
    });
    byMenu.set(ref.menuId, list);
  }
  return [...byMenu].map(([id, items]) => ({ id, items, modifierGroups: [] }));
}

function b64urlDecode(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** Credenciales de Gmail de prueba (testEnv con `gmailEnv`). */
export const GMAIL = { id: 'gmail-client', secret: 'gmail-secret', refresh: 'gmail-refresh' };
export const gmailEnv = (over: Partial<Env> = {}) =>
  testEnv({
    GMAIL_CLIENT_ID: GMAIL.id,
    GMAIL_CLIENT_SECRET: GMAIL.secret,
    GMAIL_REFRESH_TOKEN: GMAIL.refresh,
    MAIL_FROM: 'Cuadrochico Café <cuadrochicocafe@gmail.com>',
    ...over,
  });

const utf8 = (b64: string) => new TextDecoder().decode(b64urlDecode(b64.replace(/\s+/g, '')));
const unword = (h: string) => h.replace(/=\?UTF-8\?B\?([^?]+)\?=/g, (_, x: string) => utf8(x));

/** Lo mínimo para leer el MIME que arma mail.ts: encabezados y las dos partes en base64. */
function decodeMime(raw: string): Outbound['gmail'][number] {
  const msg = utf8(raw);
  const [head = '', ...rest] = msg.split('\r\n\r\n');
  const h = (name: string) => unword(head.match(new RegExp(`^${name}: (.*)$`, 'mi'))?.[1] ?? '');
  const body = rest.join('\r\n\r\n');
  const part = (type: string) =>
    utf8(
      body.split(`Content-Type: ${type}; charset=UTF-8`)[1]?.split('\r\n\r\n')[1]?.split('\r\n--')[0] ?? '',
    );
  return {
    from: h('From'),
    to: h('To'),
    replyTo: h('Reply-To'),
    subject: h('Subject'),
    text: part('text/plain'),
    html: part('text/html'),
  };
}

export function mockOutbound(): Outbound {
  resetCalendarTokenCache();
  resetGmailTokenCache();
  resetPolotabTokenCache();
  const out: Outbound = {
    preferences: [],
    telegram: [],
    mails: [],
    mailStatus: 200,
    gmail: [],
    gmailStatus: 200,
    gmailTokenRequests: 0,
    excelCsv: '',
    excelStatus: 200,
    inboxCsv: 'Marca temporal,id,tipo,datos\n',
    catalog: {},
    calendar: [],
    tokenRequests: 0,
    payments: new Map(),
    refunds: [],
    refundStatus: 201,
    calendarStatus: 200,
    captchaOk: true,
    polotab: {
      menus: polotabMenu(),
      tokenRequests: 0,
      menuRequests: 0,
      orders: new Map(),
      orderCalls: [],
      orderStatus: 200,
    },
  };
  /** Precio en pesos de cada priceId del menú simulado, para calcular el total como lo haría PoloTab. */
  const amountOf = (priceId: string): number => {
    let found = 0;
    const walk = (o: unknown): void => {
      if (Array.isArray(o)) o.forEach(walk);
      else if (o && typeof o === 'object') {
        const r = o as { id?: unknown; amount?: unknown };
        if (r.id === priceId && typeof r.amount === 'number') found = r.amount;
        else Object.values(o).forEach(walk);
      }
    };
    walk(out.polotab.menus);
    return found;
  };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    // Toda llamada a otro servicio lleva límite de tiempo (src/http.ts).
    if (!init?.signal) throw new Error(`fetch sin timeout: ${String(input)}`);
    const req = new Request(input as RequestInfo, init as RequestInit);
    const url = new URL(req.url);
    const form = url.host === 'oauth2.googleapis.com' || url.host === 'challenges.cloudflare.com';
    const text = req.method === 'GET' || req.method === 'DELETE' || form ? '' : await req.text();
    if (url.host === 'api.mercadopago.com' && url.pathname === '/checkout/preferences') {
      const body = JSON.parse(text) as Record<string, unknown>;
      out.preferences.push(body);
      return json({ id: 'pref-1', init_point: `https://mp.test/checkout/${body.external_reference}` }, 201);
    }
    const refund = url.pathname.match(/^\/v1\/payments\/([^/]+)\/refunds$/);
    if (url.host === 'api.mercadopago.com' && refund && req.method === 'POST') {
      out.refunds.push({ paymentId: refund[1] ?? '', idempotencyKey: req.headers.get('x-idempotency-key') });
      return out.refundStatus === 201
        ? json({ id: 1, status: 'approved' }, 201)
        : json({ message: 'insufficient_amount' }, out.refundStatus);
    }
    if (url.host === 'api.mercadopago.com' && url.pathname.startsWith('/v1/payments/')) {
      const p = out.payments.get(url.pathname.split('/').pop() ?? '');
      return p ? json(p) : json({ message: 'not found' }, 404);
    }
    if (url.host === 'api.telegram.org') {
      out.telegram.push((JSON.parse(text) as { text: string }).text);
      return json({ ok: true });
    }
    if (url.host === 'api.resend.com' && url.pathname === '/emails') {
      if (req.headers.get('authorization') !== 'Bearer re_prueba') return json({ message: 'bad key' }, 401);
      out.mails.push(JSON.parse(text) as Outbound['mails'][number]);
      return out.mailStatus === 200 ? json({ id: 'mail-1' }) : json({ message: 'rechazado' }, out.mailStatus);
    }
    if (url.host === 'docs.google.com' && url.pathname.includes('/buzon/'))
      return new Response(out.inboxCsv, { headers: { 'content-type': 'text/csv' } });
    const gid = url.searchParams.get('gid') ?? '';
    if (url.host === 'docs.google.com' && teamCatalogConfig.tabs.some((t) => t.gid === gid)) {
      const csv = out.catalog[gid];
      return csv === undefined
        ? new Response('no', { status: 404 })
        : new Response(csv, { headers: { 'content-type': 'text/csv' } });
    }
    if (url.host === 'docs.google.com' && url.pathname.endsWith('/pub'))
      return new Response(out.excelCsv, { status: out.excelStatus, headers: { 'content-type': 'text/csv' } });
    if (url.host === 'oauth2.googleapis.com') {
      const fd = await req.formData();
      if (fd.get('grant_type') === 'refresh_token') {
        out.gmailTokenRequests++;
        const ok =
          fd.get('client_id') === GMAIL.id &&
          fd.get('client_secret') === GMAIL.secret &&
          fd.get('refresh_token') === GMAIL.refresh;
        return ok
          ? json({ access_token: 'gmail-access', expires_in: 3599 })
          : json({ error: 'invalid_grant' }, 400);
      }
      out.tokenRequests++;
      const assertion = String(fd.get('assertion') ?? '');
      const [h, c, s] = assertion.split('.');
      const ok = await crypto.subtle.verify(
        'RSASSA-PKCS1-v1_5',
        sa.publicKey,
        b64urlDecode(s ?? ''),
        new TextEncoder().encode(`${h}.${c}`),
      );
      const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(c ?? ''))) as { scope: string };
      if (!ok || claims.scope !== 'https://www.googleapis.com/auth/calendar.events')
        return json({ error: 'invalid_grant' }, 400);
      return json({ access_token: 'google-access-token', expires_in: 3600 });
    }
    if (url.host === 'www.googleapis.com') {
      out.calendar.push({
        method: req.method,
        url: req.url,
        body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
      });
      if (req.headers.get('authorization') !== 'Bearer google-access-token') return json({}, 401);
      return out.calendarStatus === 204 ? new Response(null, { status: 204 }) : json({}, out.calendarStatus);
    }
    if (url.host === 'gmail.googleapis.com' && url.pathname === '/gmail/v1/users/me/messages/send') {
      if (req.headers.get('authorization') !== 'Bearer gmail-access') return json({}, 401);
      if (out.gmailStatus !== 200) return json({ error: { message: 'rechazado' } }, out.gmailStatus);
      out.gmail.push(decodeMime((JSON.parse(text) as { raw: string }).raw));
      return json({ id: 'msg-1' });
    }
    if (url.host === 'challenges.cloudflare.com') return json({ success: out.captchaOk });
    if (url.host === 'api.polotab.com' && url.pathname === '/auth/v1/restaurants/token') {
      out.polotab.tokenRequests++;
      if (req.headers.get('authorization') !== `Bearer ${POLOTAB_KEY}`)
        return json({ auth: false, message: 'Invalid API Key' }, 401);
      const { restaurantId } = JSON.parse(text) as { restaurantId: string };
      if (restaurantId !== polotabMap.restaurantId) return json({ message: 'Permission denied' }, 403);
      return json({ token: 'pt-token', expiryDate: new Date(Date.now() + 30 * 86400_000).toISOString() });
    }
    if (
      url.host === 'api.polotab.com' &&
      url.pathname === `/menus/v1/channels/${polotabMap.channelId}/menus`
    ) {
      out.polotab.menuRequests++;
      if (req.headers.get('authorization') !== 'Bearer pt-token')
        return json({ auth: false, message: 'Failed to authenticate cookie/token.' }, 500);
      return out.polotab.menus === null ? json({ message: 'down' }, 500) : json(out.polotab.menus);
    }
    if (url.host === 'api.polotab.com' && url.pathname.startsWith('/orders/v1/orders')) {
      const body = text ? (JSON.parse(text) as unknown) : null;
      out.polotab.orderCalls.push({ method: req.method, path: url.pathname, body });
      if (req.headers.get('authorization') !== 'Bearer pt-token')
        return json({ auth: false, message: 'Failed to authenticate cookie/token.' }, 500);
      if (out.polotab.orderStatus !== 200) return json({ message: 'POS caído' }, out.polotab.orderStatus);
      const [, id, action] = url.pathname.match(/^\/orders\/v1\/orders(?:\/([^/]+))?(?:\/(\w+))?$/) ?? [];
      const existing = id ? out.polotab.orders.get(id) : undefined;
      // Como el POS real: las líneas «en carrito» de un borrador no suman al total, pero el descuento sí resta.
      const withTotal = (o: PosOrderMock): PosOrderMock => {
        const lines = o.orderItems
          .filter((l) => l.status !== 'in_cart')
          .reduce(
            (s, l) =>
              s +
              l.quantity *
                (amountOf(l.priceId) + l.orderItemModifiers.reduce((m, x) => m + amountOf(x.priceId), 0)),
            0,
          );
        const discount = o.discounts.reduce((s, d) => s + d.amount, 0);
        return { ...o, totalAmount: Math.round((lines - discount) * 100) / 100 };
      };
      if (!id && req.method === 'POST') {
        const saved = withTotal(body as PosOrderMock);
        out.polotab.orders.set(saved.id, saved);
        return json(saved);
      }
      if (!existing) return json({ message: 'Order not found' }, 404);
      if (req.method === 'GET' && !action) return json(existing);
      if (req.method === 'DELETE' && !action) {
        if (existing.status !== 'draft') return json({ message: 'Only drafts' }, 400);
        out.polotab.orders.delete(existing.id);
        return json({});
      }
      if (action === 'publish') {
        // Publicar manda las líneas a preparación: desde ahí cuentan en el total.
        const published = withTotal({
          ...existing,
          status: (body as { status?: string } | null)?.status ?? 'completed',
          orderItems: existing.orderItems.map((l) =>
            l.status === 'in_cart' ? { ...l, status: 'pending' } : l,
          ),
        });
        out.polotab.orders.set(existing.id, published);
        return json({});
      }
      if (action === 'void') {
        existing.status = 'void';
        for (const p of existing.payments) if (p.status === 'completed') p.status = 'refunded';
        return json({});
      }
    }
    throw new Error(`fetch no simulado: ${req.method} ${req.url}`);
  });
  return out;
}

// ---------- Llamadas al Worker

export async function call(
  path: string,
  init: RequestInit & { json?: unknown } = {},
  e: Env = testEnv(),
): Promise<Response> {
  const headers = new Headers(init.headers);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(init.json);
  }
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://pedidos.test${path}`, { ...init, headers, body }) as Request<
      unknown,
      IncomingRequestCfProperties
    >,
    e,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

export const admin = (path: string, init: RequestInit & { json?: unknown } = {}, e?: Env) =>
  call(path, { ...init, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, ...init.headers } }, e);

export async function signedWebhook(paymentId: string, secret = MP_WEBHOOK_SECRET, e?: Env) {
  const ts = String(Date.now());
  const requestId = crypto.randomUUID();
  const v1 = await hmacSha256Hex(secret, `id:${paymentId};request-id:${requestId};ts:${ts};`);
  return call(
    `/api/webhooks/mercadopago?data.id=${paymentId}&type=payment`,
    {
      method: 'POST',
      headers: { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': requestId },
      json: { type: 'payment', action: 'payment.created', data: { id: paymentId } },
    },
    e,
  );
}

export async function runCron(e: Env = testEnv(), cron = '*/15 * * * *') {
  const ctx = createExecutionContext();
  await worker.scheduled({ scheduledTime: Date.now(), cron, noRetry() {} }, e, ctx);
  await waitOnExecutionContext(ctx);
}
