import {
  type AdminConfigResponse,
  type AdminOrder,
  type AdminOrdersResponse,
  type AdminTestResponse,
  type ApiError,
  type AvailabilityResponse,
  addDays,
  type CatalogResponse,
  type CreateOrderResponse,
  cancelProblem,
  cancelProblemMessage,
  chargeFor,
  checkSlot,
  dayAvailability,
  deliveryInstant,
  localDate,
  NO_BOOKINGS,
  needsProofReminder,
  needsSlotReminder,
  OrderInputSchema,
  type OrderResponse,
  type OrderStatus,
  type PaymentInstructions,
  PROOF_REMINDER_HOURS,
  proofProblemMessage,
  proofUploadProblem,
  quote,
  quoteErrorMessage,
  type Settings,
  type StaffListResponse,
  type StaffLoginResponse,
  slotProblemMessage,
  tooManyPendingMessage,
  tooManyPendingOrders,
  toPublicSettings,
  transferExpiresAt,
  transferProblem,
  transferTooLateMessage,
} from '@cuadrochico/core';
import { type Context, Hono } from 'hono';
import { cors } from 'hono/cors';
import { z } from 'zod';
import { alertError } from './alerts';
import { configChecks } from './config';
import { esc } from './customerMail';
import { bookingsBetween, insertOrder, transition } from './db';
import {
  onExpired,
  onOrderCreated,
  onPaymentUpdated,
  onProofReminder,
  onProofUploaded,
  onSlotReminder,
  onStatusChanged,
} from './effects';
import { type AppEnv, type Env, settingsFor } from './env';
import { sendMail } from './mail';
import { createPreference, feeCents, getPayment, toCents, verifySignature } from './mercadopago';
import { orderAccessToken, orderUrl } from './orderLink';
import {
  type EventRow,
  eventStatement,
  getOrder,
  logEvent,
  type OrderRow,
  toAdminOrder,
  toPublicOrder,
} from './orders';
import { menuFor, syncPolotabPrices } from './polotab';
import {
  onPolotabOrderEvent,
  polotabLinksFor,
  posState,
  publishNowProblem,
  syncPolotabOrder,
} from './polotabOrders';
import { newOrderCode, safeEqual, sha256Hex } from './security';
import { actorFor, login, publicStaff } from './staff';
import { TEAM_APP_ORIGIN, team } from './team';
import { notifyTeam } from './telegram';
import { verifyTurnstile } from './turnstile';

type C = Context<AppEnv>;

const fail = (c: C, status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 502 | 503 | 500, body: ApiError) =>
  c.json(body, status);

const zodIssues = (error: z.ZodError) =>
  error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message }));

/** Corre un efecto después de responder; en pruebas se espera con `waitOnExecutionContext`. */
function background(c: C, p: Promise<unknown>) {
  const safe = p.catch((err) => console.error('background', err));
  try {
    c.executionCtx.waitUntil(safe);
  } catch {
    // Sin ExecutionContext (no debería pasar en Workers): el efecto corre igual sin esperar.
  }
}

/**
 * Después de guardar un cambio de estado o de pago: avisos, correos y calendario (effects.ts) y el pedido en el
 * POS de PoloTab. Todo corre después de responder.
 */
function afterOrderChange(
  c: C,
  updated: OrderRow,
  prev: OrderRow,
  settings: Settings,
  by: 'customer' | 'admin' | 'system',
) {
  if (updated.status !== prev.status)
    background(c, onStatusChanged(c.env, updated, prev.status, settings, by));
  else background(c, onPaymentUpdated(c.env, updated, prev.paid_cents, settings));
  background(c, syncPolotabOrder(c.env, updated.code));
}

function paymentFor(r: OrderRow, settings: Settings): PaymentInstructions | null {
  if (r.status !== 'pending_payment') return null;
  if (r.payment_method === 'mercadopago')
    return r.mp_checkout_url
      ? { method: 'mercadopago', amountCents: r.due_now_cents, checkoutUrl: r.mp_checkout_url }
      : null;
  const t = settings.payments.transfer;
  if (!t.enabled) return null;
  return {
    method: 'transfer',
    amountCents: r.due_now_cents,
    bank: t.bank,
    beneficiary: t.beneficiary,
    clabe: t.clabe,
    reference: r.code,
  };
}

/** Busca el pedido y valida el token del cliente. Código inexistente y token incorrecto responden igual. */
async function orderWithToken(c: C): Promise<OrderRow | null> {
  const code = c.req.param('code')?.toUpperCase() ?? '';
  const token = c.req.query('t') ?? '';
  if (!token) return null;
  const row = await getOrder(c.env.DB, code);
  if (!row) return null;
  return safeEqual(await sha256Hex(token), row.token_hash) ? row : null;
}

async function uniqueCode(db: D1Database): Promise<string> {
  for (let i = 0; i < 8; i++) {
    const code = newOrderCode(i < 5 ? 4 : 5);
    if (!(await db.prepare('SELECT 1 FROM orders WHERE code = ?').bind(code).first())) return code;
  }
  throw new Error('No se pudo generar un código de pedido único');
}

export const app = new Hono<AppEnv>();

// Las respuestas de la API llevan datos personales: nunca se guardan en caché, no se interpretan como otro tipo
// de archivo y no mandan la URL (con el token del pedido) a otros sitios.
app.use('/api/*', async (c, next) => {
  await next();
  const h = c.res.headers;
  if (!h.has('cache-control')) h.set('cache-control', 'no-store');
  h.set('x-content-type-options', 'nosniff');
  h.set('referrer-policy', 'no-referrer');
  h.set('x-frame-options', 'DENY');
});

app.onError((err, c) => {
  console.error(err);
  // Avisa al equipo por ruta (no por URL completa): /api/orders/:code agrupa todos los pedidos.
  background(c, alertError(c.env, `${c.req.method} ${c.req.routePath}`, err));
  return fail(c, 500, { error: 'internal', message: 'Ocurrió un error inesperado. Intenta de nuevo.' });
});

// ---------- Público

app.get('/api/catalog', async (c) => {
  const body: CatalogResponse = {
    menu: await menuFor(c.env),
    settings: toPublicSettings(settingsFor(c.env)),
  };
  return c.json(body);
});

const AvailabilityQuery = z.object({
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  days: z.coerce.number().int().min(1).max(62).default(14),
  drinks: z.coerce.number().int().min(0).max(1000).default(0),
});

app.get('/api/availability', async (c) => {
  const parsed = AvailabilityQuery.safeParse(c.req.query());
  if (!parsed.success) return fail(c, 400, { error: 'validation', issues: zodIssues(parsed.error) });
  const settings = settingsFor(c.env);
  const now = new Date();
  const from = parsed.data.from ?? localDate(now, settings.timezone);
  const to = addDays(from, parsed.data.days - 1);
  const booked = settings.capacity ? await bookingsBetween(c.env.DB, from, to, now) : null;
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1))
    days.push(dayAvailability(d, now, settings, booked?.get(d) ?? NO_BOOKINGS, parsed.data.drinks));
  const body: AvailabilityResponse = { days };
  return c.json(body);
});

app.post('/api/orders', async (c) => {
  const env = c.env;
  const settings = settingsFor(env);
  const raw = await c.req.json().catch(() => undefined);
  const parsed = OrderInputSchema.safeParse(raw);
  if (!parsed.success) return fail(c, 400, { error: 'validation', issues: zodIssues(parsed.error) });
  const input = parsed.data;

  if (!settings.payments[input.paymentMethod].enabled)
    return fail(c, 400, {
      error: 'validation',
      issues: [{ path: 'paymentMethod', message: 'Ese método de pago no está disponible por ahora.' }],
    });

  if (
    env.TURNSTILE_SECRET &&
    !(await verifyTurnstile(
      env.TURNSTILE_SECRET,
      input.captchaToken,
      c.req.header('cf-connecting-ip') ?? null,
    ))
  )
    return fail(c, 400, {
      error: 'captcha',
      message: 'No pudimos verificar que no eres un robot. Recarga la página o pídenos por WhatsApp.',
    });

  // Tope de pedidos sin pagar por persona: cada uno aparta horario hasta vencer.
  const pending = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM orders
     WHERE status = 'pending_payment' AND (customer_email = ? OR customer_phone = ?)`,
  )
    .bind(input.customer.email, input.customer.phone)
    .first<{ n: number }>();
  if (tooManyPendingOrders(pending?.n ?? 0))
    return fail(c, 429, { error: 'too_many_pending', message: tooManyPendingMessage(settings.contact) });

  // El precio lo define el servidor: se recalcula con core, ignorando lo que mande el cliente.
  // El menú lleva los precios de PoloTab (los mismos que vio la tienda en /api/catalog).
  const menu = await menuFor(env);
  const q = quote(input.lines, {
    menu,
    settings,
    fulfillment: input.fulfillment.type,
    date: input.slot.date,
  });
  if (!q.ok)
    return fail(c, 422, {
      error: 'quote',
      messages: [...new Set(q.errors.map((e) => quoteErrorMessage(e, menu)))],
    });
  const qv = q.value;

  const now = new Date();
  const { date, time } = input.slot;
  const slotError = (problem: NonNullable<ReturnType<typeof checkSlot>>) =>
    fail(c, 409, { error: 'slot', problem, message: slotProblemMessage(problem, settings, qv.drinks) });
  const booked = settings.capacity
    ? ((await bookingsBetween(env.DB, date, date, now)).get(date) ?? NO_BOOKINGS)
    : NO_BOOKINGS;
  const problem = checkSlot(date, time, qv.drinks, now, settings, booked);
  if (problem) return slotError(problem);
  if (input.paymentMethod === 'transfer' && transferProblem(input.slot, now, settings))
    return fail(c, 400, {
      error: 'validation',
      issues: [{ path: 'paymentMethod', message: transferTooLateMessage(settings) }],
    });

  const code = await uniqueCode(env.DB);
  const accessToken = await orderAccessToken(env, code);
  const expiresAt = (
    input.paymentMethod === 'transfer'
      ? transferExpiresAt(now, input.slot, settings)
      : new Date(now.getTime() + settings.unpaidHoldHours * 3600_000)
  ).toISOString();
  const { dueNowCents } = chargeFor(qv, input.paymentPlan);
  const origin = new URL(c.req.url).origin;
  const link = orderUrl(origin, code, accessToken);

  let checkoutUrl: string | null = null;
  if (input.paymentMethod === 'mercadopago') {
    try {
      checkoutUrl = await createPreference(env.MP_ACCESS_TOKEN ?? '', {
        code,
        title: `Pedido ${code} · ${qv.drinks} bebidas · ${settings.businessName}`,
        amountCents: dueNowCents,
        backUrl: link,
        notificationUrl: `${origin}/api/webhooks/mercadopago`,
        expiresAt,
      });
    } catch (err) {
      console.error('mercadopago', err);
      return fail(c, 502, {
        error: 'payment_provider',
        message: 'Mercado Pago no respondió. Intenta de nuevo o elige transferencia.',
      });
    }
  }

  const f = input.fulfillment;
  const row: OrderRow = {
    code,
    token_hash: await sha256Hex(accessToken),
    status: 'pending_payment',
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    expires_at: expiresAt,
    slot_date: date,
    slot_time: time,
    fulfillment_type: f.type,
    delivery_address: f.type === 'delivery' ? f.address : '',
    delivery_references: f.type === 'delivery' ? f.references : '',
    customer_name: input.customer.name,
    customer_phone: input.customer.phone,
    customer_email: input.customer.email,
    payment_method: input.paymentMethod,
    payment_plan: input.paymentPlan,
    quote_json: JSON.stringify(qv),
    drinks: qv.drinks,
    total_cents: qv.totalCents,
    due_now_cents: dueNowCents,
    paid_cents: 0,
    provider_fee_cents: input.paymentMethod === 'transfer' ? 0 : null,
    notes: input.notes,
    mp_checkout_url: checkoutUrl,
    mp_payment_id: null,
    proof_uploaded_at: null,
  };

  if (!(await insertOrder(env.DB, row, qv.lines, settings.capacity, now))) {
    // Otro pedido ocupó el lugar entre la verificación y el guardado.
    const again = (await bookingsBetween(env.DB, date, date, now)).get(date) ?? NO_BOOKINGS;
    return slotError(checkSlot(date, time, qv.drinks, now, settings, again) ?? 'slot_full');
  }

  const payment = paymentFor(row, settings);
  if (!payment) throw new Error('Método de pago sin instrucciones');
  background(c, onOrderCreated(env, row, settings, link, payment));
  const body: CreateOrderResponse = { order: toPublicOrder(row, settings, now), accessToken, payment };
  return c.json(body, 201);
});

app.get('/api/orders/:code', async (c) => {
  const row = await orderWithToken(c);
  if (!row) return fail(c, 404, { error: 'not_found' });
  const settings = settingsFor(c.env);
  const body: OrderResponse = { order: toPublicOrder(row, settings), payment: paymentFor(row, settings) };
  return c.json(body);
});

/**
 * El cliente sube su comprobante de transferencia. Se guarda el último que suba. El pedido sigue esperando
 * pago (lo confirma el equipo al revisarlo), pero su apartado se recorre a la entrega para que no venza.
 */
app.post('/api/orders/:code/comprobante', async (c) => {
  const row = await orderWithToken(c);
  if (!row) return fail(c, 404, { error: 'not_found' });
  const settings = settingsFor(c.env);
  const now = new Date();
  const contentType = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const declared = Number(c.req.header('content-length') ?? '0');
  const order = {
    paymentMethod: row.payment_method,
    status: row.status,
    slot: { date: row.slot_date, time: row.slot_time },
    expiresAt: row.proof_uploaded_at ? null : row.expires_at,
  };
  const proofFail = (problem: NonNullable<ReturnType<typeof proofUploadProblem>>) =>
    fail(c, 409, { error: 'proof', problem, message: proofProblemMessage(problem, settings) });
  // Antes de leer el cuerpo: así un archivo enorme o un pedido fuera de plazo no se descarga completo.
  const early = proofUploadProblem(order, { contentType, size: declared || 1 }, now, settings);
  if (early) return proofFail(early);
  const data = await c.req.arrayBuffer();
  const problem = proofUploadProblem(order, { contentType, size: data.byteLength }, now, settings);
  if (problem) return proofFail(problem);

  const nowIso = now.toISOString();
  const deliveryIso = deliveryInstant(order.slot, settings).toISOString();
  const replaced = !!row.proof_uploaded_at;
  const [, upd] = await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO order_proofs (order_code, uploaded_at, content_type, size, data) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (order_code) DO UPDATE SET uploaded_at = excluded.uploaded_at,
         content_type = excluded.content_type, size = excluded.size, data = excluded.data`,
    ).bind(row.code, nowIso, contentType, data.byteLength, data),
    c.env.DB.prepare(
      `UPDATE orders SET proof_uploaded_at = ?, expires_at = MAX(COALESCE(expires_at, ''), ?), updated_at = ?
       WHERE code = ? AND status = 'pending_payment'`,
    ).bind(nowIso, deliveryIso, nowIso, row.code),
    eventStatement(
      c.env.DB,
      row.code,
      'proof',
      `${replaced ? 'comprobante reemplazado' : 'comprobante subido'} (${contentType}, ${Math.round(data.byteLength / 1000)} KB)`,
      now,
    ),
  ]);
  if (!upd || upd.meta.changes === 0) return proofFail('invalid_status');
  const updated = (await getOrder(c.env.DB, row.code)) ?? row;
  background(c, onProofUploaded(c.env, updated, replaced));
  const body: OrderResponse = {
    order: toPublicOrder(updated, settings, now),
    payment: paymentFor(updated, settings),
  };
  return c.json(body);
});

app.post('/api/orders/:code/cancel', async (c) => {
  const row = await orderWithToken(c);
  if (!row) return fail(c, 404, { error: 'not_found' });
  const settings = settingsFor(c.env);
  const now = new Date();
  const problem = cancelProblem(
    {
      createdAt: new Date(row.created_at),
      slot: { date: row.slot_date, time: row.slot_time },
      status: row.status,
    },
    now,
    settings,
  );
  if (problem)
    return fail(c, 409, {
      error: 'not_cancellable',
      problem,
      message: cancelProblemMessage(problem, settings),
    });
  const updated = await transition(
    c.env.DB,
    row.code,
    row.status,
    { status: 'cancelled' },
    { type: 'status', detail: `${row.status} → cancelled (cliente)` },
    now,
  );
  if (!updated)
    return fail(c, 409, {
      error: 'not_cancellable',
      problem: 'invalid_status',
      message: cancelProblemMessage('invalid_status', settings),
    });
  afterOrderChange(c, updated, row, settings, 'customer');
  const body: OrderResponse = { order: toPublicOrder(updated, settings, now), payment: null };
  return c.json(body);
});

// ---------- Webhooks (PoloTab y Mercado Pago)

/**
 * Webhook de PoloTab. Del aviso solo se usa el tipo y el id, nunca su contenido: un cambio de precio o de menú
 * dispara una lectura nueva del canal POS (máximo una cada 30 s) y un aviso de pedido hace que se vuelva a pedir
 * ese pedido a la API. Así un aviso falso no puede meter un precio ni cambiar un pedido. La documentación de
 * PoloTab no dice cómo firma con el «secreto del webhook»; se registran los nombres de los encabezados (no sus
 * valores) para verificarlo con la primera entrega real.
 */
const POLOTAB_CATALOG_EVENT = /^(prices|items|menus|menu_groups|modifier_groups|size_groups|sizes)\./;
app.post('/api/webhooks/polotab', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { type?: unknown; data?: { id?: unknown } } | null;
  const type = typeof body?.type === 'string' ? body.type : '';
  console.log('polotab webhook', type, [...c.req.raw.headers.keys()].join(','));
  if (POLOTAB_CATALOG_EVENT.test(type))
    background(c, syncPolotabPrices(c.env, new Date(), { minIntervalMs: 30_000 }));
  const id = body?.data?.id;
  if (type.startsWith('orders.') && typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id))
    background(c, onPolotabOrderEvent(c.env, id));
  return c.json({ ok: true });
});

app.post('/api/webhooks/mercadopago', async (c) => {
  const env = c.env;
  const settings = settingsFor(env);
  if (!settings.payments.mercadopago.enabled || !env.MP_ACCESS_TOKEN || !env.MP_WEBHOOK_SECRET)
    return fail(c, 503, { error: 'payment_provider', message: 'Mercado Pago no está configurado.' });

  const body = (await c.req.json().catch(() => ({}))) as { type?: string; data?: { id?: string | number } };
  const dataId = c.req.query('data.id') ?? (body.data?.id !== undefined ? String(body.data.id) : undefined);
  const valid = await verifySignature(
    env.MP_WEBHOOK_SECRET,
    c.req.header('x-signature'),
    c.req.header('x-request-id'),
    dataId,
  );
  if (!valid) return fail(c, 401, { error: 'unauthorized' });

  const type = c.req.query('type') ?? body.type ?? c.req.query('topic');
  if (type !== 'payment' || !dataId) return c.json({ ok: true });

  const payment = await getPayment(env.MP_ACCESS_TOKEN, dataId);
  const code = payment.external_reference ?? '';
  const row = await getOrder(env.DB, code);
  if (!row) {
    console.warn('webhook: pago sin pedido', dataId, code);
    return c.json({ ok: true });
  }
  const paid = toCents(payment.transaction_amount);
  const detail = `pago ${payment.id}: ${payment.status}, ${paid} centavos`;

  if (payment.status !== 'approved') {
    await logEvent(env.DB, row.code, 'mp_payment', detail);
    return c.json({ ok: true });
  }
  if (row.mp_payment_id === String(payment.id)) return c.json({ ok: true }); // reintento ya procesado
  if (paid < row.due_now_cents) {
    await logEvent(env.DB, row.code, 'payment_insufficient', `${detail}; se esperaban ${row.due_now_cents}`);
    return c.json({ ok: true });
  }
  if (row.status !== 'pending_payment' && row.status !== 'expired') {
    await logEvent(env.DB, row.code, 'payment_unexpected', `${detail}; estado ${row.status}`);
    return c.json({ ok: true });
  }
  const updated = await transition(
    env.DB,
    row.code,
    row.status,
    {
      status: 'confirmed',
      paid_cents: paid,
      provider_fee_cents: feeCents(payment),
      mp_payment_id: String(payment.id),
    },
    { type: 'status', detail: `${row.status} → confirmed (Mercado Pago, ${detail})` },
  );
  if (updated) afterOrderChange(c, updated, row, settings, 'system');
  return c.json({ ok: true });
});

// ---------- Equipo: login con PIN

app.use('/api/staff/*', cors({ origin: TEAM_APP_ORIGIN, allowMethods: ['GET', 'POST'] }));
app.use('/api/staff', cors({ origin: TEAM_APP_ORIGIN, allowMethods: ['GET'] }));

app.get('/api/staff', (c) => {
  const body: StaffListResponse = { staff: publicStaff(c.env) };
  return c.json(body);
});

const StaffLoginSchema = z.object({
  name: z.string().min(1).max(60),
  pin: z.string().regex(/^\d{4,8}$/, 'El PIN son de 4 a 8 números.'),
});

app.post('/api/staff/login', async (c) => {
  const parsed = StaffLoginSchema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) return fail(c, 400, { error: 'validation', issues: zodIssues(parsed.error) });
  const r = await login(c.env, parsed.data.name, parsed.data.pin);
  if (r.ok) {
    const body: StaffLoginResponse = { token: r.token, ...r.actor, expiresAt: r.expiresAt };
    return c.json(body);
  }
  if (r.reason === 'locked')
    return fail(c, 429, {
      error: 'locked',
      message: 'Demasiados intentos con este nombre. Espera 15 minutos o pide ayuda a un gerente.',
    });
  return fail(c, 401, { error: 'unauthorized' });
});

// ---------- Equipo: precios, recetas y ajustes compartidos (app del equipo)

app.route('/api/equipo', team);

// ---------- Administración (admin de pedidos: gerentes y baristas)

app.use('/api/admin/*', async (c, next) => {
  const header = c.req.header('authorization') ?? '';
  const actor = await actorFor(c.env, header.startsWith('Bearer ') ? header.slice(7) : '');
  if (!actor) return fail(c, 401, { error: 'unauthorized' });
  c.set('actor', actor);
  await next();
});

/** Lo que un barista puede marcar; todo lo demás es de gerente. */
const BARISTA_STATUSES: readonly OrderStatus[] = ['ready', 'completed'];

const STATUSES = ['pending_payment', 'confirmed', 'ready', 'completed', 'cancelled', 'expired'] as const;
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'fecha AAAA-MM-DD');

const AdminOrdersQuery = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  status: z.enum(STATUSES).optional(),
});

async function eventsFor(db: D1Database, codes: string[]): Promise<Map<string, EventRow[]>> {
  const out = new Map<string, EventRow[]>();
  // D1 limita los parámetros por consulta: se piden en grupos.
  for (let i = 0; i < codes.length; i += 90) {
    const chunk = codes.slice(i, i + 90);
    const { results } = await db
      .prepare(
        `SELECT order_code, at, type, detail FROM order_events
         WHERE order_code IN (${chunk.map(() => '?').join(', ')}) ORDER BY id`,
      )
      .bind(...chunk)
      .all<EventRow & { order_code: string }>();
    for (const { order_code, ...e } of results) out.set(order_code, [...(out.get(order_code) ?? []), e]);
  }
  return out;
}

/** Pedidos para el admin, con su historial y cómo van en el POS. */
async function adminOrders(env: Env, rows: OrderRow[]): Promise<AdminOrder[]> {
  const codes = rows.map((r) => r.code);
  const [events, links] = await Promise.all([eventsFor(env.DB, codes), polotabLinksFor(env.DB, codes)]);
  const settings = settingsFor(env);
  return rows.map((r) =>
    toAdminOrder(
      r,
      events.get(r.code) ?? [],
      posState(env, links.get(r.code), r, settings.timezone),
      settings,
    ),
  );
}

app.get('/api/admin/orders', async (c) => {
  const parsed = AdminOrdersQuery.safeParse(c.req.query());
  if (!parsed.success) return fail(c, 400, { error: 'validation', issues: zodIssues(parsed.error) });
  const { from, to, status } = parsed.data;
  const filters: [string, string | undefined][] = [
    ['slot_date >= ?', from],
    ['slot_date <= ?', to],
    ['status = ?', status],
  ];
  const active = filters.filter((f): f is [string, string] => f[1] !== undefined);
  const where = active.map(([sql]) => sql);
  const binds = active.map(([, v]) => v);
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM orders ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY slot_date, slot_time, created_at LIMIT 500`,
  )
    .bind(...binds)
    .all<OrderRow>();
  const body: AdminOrdersResponse = { orders: await adminOrders(c.env, results) };
  return c.json(body);
});

const AdminUpdateSchema = z
  .object({
    status: z.enum(STATUSES).optional(),
    paidCents: z.number().int().nonnegative().optional(),
    note: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

app.patch('/api/admin/orders/:code', async (c) => {
  const env = c.env;
  const parsed = AdminUpdateSchema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) return fail(c, 400, { error: 'validation', issues: zodIssues(parsed.error) });
  const code = c.req.param('code').toUpperCase();
  const row = await getOrder(env.DB, code);
  if (!row) return fail(c, 404, { error: 'not_found' });
  const settings = settingsFor(env);
  const { status, paidCents, note } = parsed.data;
  const actor = c.get('actor');
  // Un barista solo marca listo o entregado; al entregar puede registrar el saldo cobrado (el total exacto).
  const baristaOk =
    (status === undefined || BARISTA_STATUSES.includes(status)) &&
    (paidCents === undefined || (status === 'completed' && paidCents === row.total_cents));
  if (actor.role !== 'manager' && !baristaOk)
    return fail(c, 403, {
      error: 'forbidden',
      message: 'Solo un gerente puede cambiar pagos, confirmar o cancelar pedidos.',
    });

  let current = row;
  if (status !== undefined || paidCents !== undefined) {
    const set: { status?: OrderStatus; paid_cents?: number } = {};
    const changes: string[] = [];
    if (status !== undefined && status !== row.status) {
      set.status = status;
      changes.push(`${row.status} → ${status}`);
    }
    if (paidCents !== undefined && paidCents !== row.paid_cents) {
      set.paid_cents = paidCents;
      changes.push(`pagado ${row.paid_cents} → ${paidCents} centavos`);
    }
    if (changes.length) {
      const updated = await transition(env.DB, code, row.status, set, {
        type: set.status ? 'status' : 'payment',
        detail: `${changes.join('; ')} (${actor.name})`,
      });
      if (!updated)
        return fail(c, 409, {
          error: 'internal',
          message: 'El pedido cambió mientras lo editabas. Recarga.',
        });
      current = updated;
      afterOrderChange(c, current, row, settings, 'admin');
    }
  }
  if (note) await logEvent(env.DB, code, 'note', `${note} (${actor.name})`);

  const [order] = await adminOrders(env, [current]);
  return c.json({ order });
});

/** Publica el borrador en el POS ya, sin esperar a la mañana de la entrega (p. ej. para probar o adelantar). */
app.post('/api/admin/orders/:code/pos', async (c) => {
  const env = c.env;
  if (c.get('actor').role !== 'manager')
    return fail(c, 403, { error: 'forbidden', message: 'Solo un gerente puede publicar en el POS.' });
  const code = c.req.param('code').toUpperCase();
  const row = await getOrder(env.DB, code);
  if (!row) return fail(c, 404, { error: 'not_found' });
  const [link] = (await polotabLinksFor(env.DB, [code])).values();
  const problem = publishNowProblem(env, row, link);
  if (problem) return fail(c, 409, { error: 'locked', message: problem });
  await syncPolotabOrder(env, code, new Date(), { publishNow: true });
  await logEvent(env.DB, code, 'note', `publicado en el POS antes de tiempo (${c.get('actor').name})`);
  const [order] = await adminOrders(env, [(await getOrder(env.DB, code)) ?? row]);
  return c.json({ order });
});

// ---------- Estado de la configuración (gerentes)

const managerOnly = (c: C) =>
  c.get('actor').role === 'manager'
    ? null
    : fail(c, 403, { error: 'forbidden', message: 'Solo un gerente puede ver la configuración.' });

app.get('/api/admin/estado', async (c) => {
  const denied = managerOnly(c);
  if (denied) return denied;
  const body: AdminConfigResponse = { checks: await configChecks(c.env) };
  return c.json(body);
});

const AdminTestSchema = z.discriminatedUnion('channel', [
  z.object({ channel: z.literal('telegram') }),
  z.object({ channel: z.literal('email'), to: z.email('correo no válido') }),
]);

/** Manda un mensaje de prueba para confirmar que Telegram o el correo quedaron bien configurados. */
app.post('/api/admin/estado/prueba', async (c) => {
  const denied = managerOnly(c);
  if (denied) return denied;
  const parsed = AdminTestSchema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) return fail(c, 400, { error: 'validation', issues: zodIssues(parsed.error) });
  const who = c.get('actor').name;
  let body: AdminTestResponse;
  if (parsed.data.channel === 'telegram') {
    const ok = await notifyTeam(c.env, `🧪 Mensaje de prueba de ${who}: los avisos del equipo funcionan.`);
    body = {
      ok,
      detail: ok
        ? 'Listo: revisa el chat del equipo en Telegram.'
        : 'No se pudo mandar. Revisa TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID, y que el bot esté en el grupo.',
    };
  } else {
    const problem = await sendMail(c.env, {
      to: parsed.data.to,
      subject: 'Correo de prueba · Cuadrochico',
      text: `Este es un correo de prueba que mandó ${who} desde el admin de pedidos. Si te llegó, los correos a clientes funcionan.`,
      html: `<p>Este es un correo de prueba que mandó ${esc(who)} desde el admin de pedidos.</p><p>Si te llegó, los correos a clientes funcionan.</p>`,
    });
    body = problem
      ? { ok: false, detail: `No se pudo mandar: ${problem}` }
      : { ok: true, detail: `Listo: revisa la bandeja de ${parsed.data.to} (y la carpeta de spam).` };
  }
  return c.json(body);
});

/** El comprobante que subió el cliente, para que el equipo lo revise antes de confirmar el pago. */
app.get('/api/admin/orders/:code/comprobante', async (c) => {
  const proof = await c.env.DB.prepare('SELECT content_type, data FROM order_proofs WHERE order_code = ?')
    .bind(c.req.param('code').toUpperCase())
    .first<{ content_type: string; data: ArrayBuffer | number[] }>();
  if (!proof) return fail(c, 404, { error: 'not_found' });
  return new Response(new Uint8Array(proof.data), {
    headers: {
      'content-type': proof.content_type,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-disposition': 'inline',
    },
  });
});

app.all('/api/*', (c) => fail(c, 404, { error: 'not_found' }));

// Todo lo demás es la app web (con fallback SPA). Sin ASSETS (pruebas, web sin compilar) responde 404.
app.all('*', (c) => (c.env.ASSETS ? c.env.ASSETS.fetch(c.req.raw) : c.text('Not found', 404)));

/** Cron: expira los pedidos sin pagar cuyo apartado venció. */
export async function expireOverdue(env: Env, now = new Date()): Promise<string[]> {
  const nowIso = now.toISOString();
  const { results } = await env.DB.prepare(
    `UPDATE orders SET status = 'expired', updated_at = ?
     WHERE status = 'pending_payment' AND expires_at <= ? RETURNING *`,
  )
    .bind(nowIso, nowIso)
    .all<OrderRow>();
  const codes = results.map((r) => r.code);
  if (codes.length)
    await env.DB.batch(
      codes.map((code) =>
        eventStatement(env.DB, code, 'status', 'pending_payment → expired (sin pago a tiempo)', now),
      ),
    );
  await onExpired(env, results, settingsFor(env));
  return codes;
}

/** Cron: recuerda una sola vez el comprobante a las transferencias que están por vencer sin él. */
export async function remindMissingProofs(env: Env, now = new Date()): Promise<string[]> {
  const nowIso = now.toISOString();
  const until = new Date(now.getTime() + PROOF_REMINDER_HOURS * 3600_000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT * FROM orders o
     WHERE status = 'pending_payment' AND payment_method = 'transfer' AND proof_uploaded_at IS NULL
       AND expires_at > ? AND expires_at <= ?
       AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.order_code = o.code AND e.type = 'proof_reminder')`,
  )
    .bind(nowIso, until)
    .all<OrderRow>();
  const due = results.filter((r) =>
    needsProofReminder(
      {
        paymentMethod: r.payment_method,
        status: r.status,
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        proofUploadedAt: r.proof_uploaded_at,
      },
      now,
    ),
  );
  if (!due.length) return [];
  // El evento va primero: si el correo tarda y el cron vuelve a correr, no se manda dos veces.
  await env.DB.batch(
    due.map((r) =>
      eventStatement(env.DB, r.code, 'proof_reminder', 'recordatorio de comprobante al cliente', now),
    ),
  );
  await onProofReminder(env, due, settingsFor(env));
  return due.map((r) => r.code);
}

/**
 * Cron: recuerda una sola vez su entrega a los pedidos pagados que son en las próximas 24 h
 * (ver needsSlotReminder). Igual que con el comprobante, el evento va antes que el correo.
 */
export async function remindUpcomingOrders(env: Env, now = new Date()): Promise<string[]> {
  const settings = settingsFor(env);
  const today = localDate(now, settings.timezone);
  const { results } = await env.DB.prepare(
    `SELECT * FROM orders o
     WHERE status IN ('confirmed', 'ready') AND slot_date BETWEEN ? AND ?
       AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.order_code = o.code AND e.type = 'slot_reminder')`,
  )
    .bind(today, addDays(today, 2))
    .all<OrderRow>();
  const due = results.filter((r) =>
    needsSlotReminder(
      {
        status: r.status,
        createdAt: new Date(r.created_at),
        slot: { date: r.slot_date, time: r.slot_time },
      },
      now,
      settings,
    ),
  );
  if (!due.length) return [];
  await env.DB.batch(
    due.map((r) =>
      eventStatement(env.DB, r.code, 'slot_reminder', 'recordatorio de la entrega al cliente', now),
    ),
  );
  await onSlotReminder(env, due, settings, now);
  return due.map((r) => r.code);
}
