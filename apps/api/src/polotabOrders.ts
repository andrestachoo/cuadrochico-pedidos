/**
 * Pedidos de mayoreo → POS de PoloTab.
 *
 * - Al confirmarse el pago, el pedido entra a PoloTab como BORRADOR (no lo ve la barra todavía), con el anticipo
 *   como pago. Si el pago cambia antes de publicar, se reenvía con los mismos ids.
 * - A la apertura del día en que se prepara (el de la entrega; el anterior si son más de 24 bebidas) se publica
 *   «en preparación» y aparece en la vista de entregas del POS. Un gerente
 *   puede publicarlo antes desde el admin.
 * - Después, el POS manda: la tienda solo refleja «listo», «entregado» y lo cobrado en caja (webhook y cron).
 * - Si se cancela en la tienda: el borrador se borra; uno publicado se anula.
 *
 * Nunca bloquea al cliente: si PoloTab falla, el pedido sigue confirmado, el cron reintenta cada 15 minutos y el
 * equipo recibe un aviso por Telegram. Las reglas viven en core/polotab.ts; aquí solo red, D1 y avisos.
 */
import {
  type AdminPosState,
  addDays,
  buildPolotabOrder,
  formatMXN,
  localDate,
  polotabMap,
  polotabPublishAt,
  polotabPublishDue,
  type Quote,
  readPosOrder,
  reflectPosOrder,
  type Settings,
} from '@cuadrochico/core';
import { errText } from './alerts';
import { transition } from './db';
import { onPaymentUpdated, onStatusChanged } from './effects';
import { type Env, settingsFor } from './env';
import { getOrder, logEvent, type OrderRow, orderSummary } from './orders';
import { PolotabError, polotabEnabled, polotabRequest, storedPolotabPrices } from './polotab';
import { notifyTeam } from './telegram';

const publishOrder = (r: OrderRow) => ({ slot: { date: r.slot_date, time: r.slot_time }, drinks: r.drinks });

/** Interruptor: con la llave de PoloTab y `POLOTAB_ORDERS = "on"` en wrangler.jsonc. */
export function polotabOrdersEnabled(env: Env): boolean {
  return polotabEnabled(env) && env.POLOTAB_ORDERS?.trim().toLowerCase() === 'on';
}

/** Fila de `polotab_orders`. */
export interface PolotabOrderRow {
  order_code: string;
  polotab_id: string;
  created_at: string;
  sent_at: string | null;
  sent_paid_cents: number | null;
  published_at: string | null;
  closed_at: string | null;
  pos_status: string;
  pos_paid_cents: number;
  tried_at: string | null;
  error: string;
  error_alerted: string;
  late_paid_alerted: number;
}

const ACTIVE = ['confirmed', 'ready'];
const CANCELLED = ['cancelled', 'expired'];

async function readLink(db: D1Database, code: string): Promise<PolotabOrderRow | null> {
  return db.prepare('SELECT * FROM polotab_orders WHERE order_code = ?').bind(code).first<PolotabOrderRow>();
}

async function updateLink(
  db: D1Database,
  code: string,
  set: Partial<Omit<PolotabOrderRow, 'order_code' | 'polotab_id' | 'created_at'>>,
): Promise<void> {
  const keys = Object.keys(set) as (keyof typeof set)[];
  if (!keys.length) return;
  await db
    .prepare(`UPDATE polotab_orders SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE order_code = ?`)
    .bind(...keys.map((k) => set[k] ?? null), code)
    .run();
}

/** Guarda el error y lo avisa al equipo una sola vez (hasta que cambie el motivo). */
async function recordError(env: Env, r: OrderRow, link: PolotabOrderRow, error: string, now: Date) {
  await updateLink(env.DB, r.code, { error, tried_at: now.toISOString() });
  if (link.error_alerted === error) return;
  await logEvent(env.DB, r.code, 'polotab_error', error);
  const sent = await notifyTeam(
    env,
    `⚠️ PoloTab falló con el pedido ${orderSummary(r)}:\n${error}\nSe reintenta cada 15 minutos. Si no ha entrado al POS y la entrega es pronto, captúralo a mano.`,
  );
  if (sent) await updateLink(env.DB, r.code, { error_alerted: error });
}

/**
 * Pone al día un pedido en PoloTab. Lo llaman el cron (todos los pendientes), los cambios de estado o pago de la
 * tienda, el webhook de PoloTab y el botón del admin (`publishNow`: publica sin esperar al día en que se prepara la
 * entrega). Es idempotente: llamarlo de más no duplica nada.
 */
export async function syncPolotabOrder(
  env: Env,
  code: string,
  now = new Date(),
  { publishNow = false } = {},
): Promise<void> {
  if (!polotabOrdersEnabled(env)) return;
  const r = await getOrder(env.DB, code);
  if (!r) return;
  let link = await readLink(env.DB, code);
  if (link?.closed_at) return;
  if (!link && !ACTIVE.includes(r.status)) return; // Nunca se mandó: nada que hacer.

  const settings = settingsFor(env);
  try {
    if (CANCELLED.includes(r.status) && link) return await cancelInPos(env, r, link, now);
    if (!ACTIVE.includes(r.status) && !link?.published_at) return;
    if (!link) {
      await env.DB.prepare(
        `INSERT INTO polotab_orders (order_code, polotab_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT (order_code) DO NOTHING`,
      )
        .bind(code, crypto.randomUUID(), now.toISOString())
        .run();
      link = await readLink(env.DB, code);
      if (!link) return;
    }
    if (link.published_at) return await reflectFromPos(env, r, link, settings);
    await sendDraft(env, r, link, settings, now, publishNow);
  } catch (err) {
    console.error('polotab pedido', code, err);
    if (link) await recordError(env, r, link, errText(err), now);
  }
}

/** Manda (o reenvía) el borrador y, si ya es la apertura del día en que se prepara, lo publica. */
async function sendDraft(
  env: Env,
  r: OrderRow,
  link: PolotabOrderRow,
  settings: Settings,
  now: Date,
  publishNow: boolean,
) {
  const nowIso = now.toISOString();
  const needsSend = !link.sent_at || link.sent_paid_cents !== r.paid_cents || !!link.error;
  // Antes de reenviar, ver cómo está: si una publicación se cortó a medias, reenviar el borrador lo regresaría.
  if (needsSend && link.sent_at) {
    const current = await polotabRequest(env, `orders/v1/orders/${link.polotab_id}`).then(
      readPosOrder,
      (err) => {
        if (err instanceof PolotabError && err.status === 404) return null;
        throw err;
      },
    );
    if (current && current.status !== 'draft') {
      await updateLink(env.DB, r.code, { published_at: nowIso, pos_status: current.status, error: '' });
      await logEvent(env.DB, r.code, 'polotab_published', 'ya estaba publicado en el POS');
      return;
    }
  }
  if (needsSend) {
    const built = buildPolotabOrder(
      {
        code: r.code,
        polotabId: link.polotab_id,
        customerName: r.customer_name,
        customerPhone: r.customer_phone,
        notes: r.notes,
        fulfillment: r.fulfillment_type,
        deliveryAddress: r.delivery_address,
        deliveryReferences: r.delivery_references,
        slot: { date: r.slot_date, time: r.slot_time },
        quote: JSON.parse(r.quote_json) as Quote,
        paidCents: r.paid_cents,
        paymentMethod: r.payment_method,
        mpPaymentId: r.mp_payment_id,
      },
      await storedPolotabPrices(env.DB),
      polotabMap,
      settings.timezone,
    );
    if (!built.ok) return recordError(env, r, link, built.error, now);
    // El total que regresa aquí no sirve para comparar: en un borrador PoloTab no suma las bebidas (siguen «en
    // carrito») pero sí resta el descuento. Se revisa al publicar.
    const pos = readPosOrder(
      await polotabRequest(env, 'orders/v1/orders', { method: 'POST', json: built.body }, now.getTime()),
    );
    await updateLink(env.DB, r.code, {
      sent_at: nowIso,
      sent_paid_cents: r.paid_cents,
      tried_at: nowIso,
      error: '',
      error_alerted: '',
      pos_status: pos?.status ?? 'draft',
    });
    await logEvent(
      env.DB,
      r.code,
      'polotab_draft',
      link.sent_at ? `borrador actualizado (pagado ${r.paid_cents} centavos)` : `borrador ${link.polotab_id}`,
    );
  }
  if (!publishNow && !polotabPublishDue(publishOrder(r), now, settings)) return;
  await polotabRequest(
    env,
    `orders/v1/orders/${link.polotab_id}/publish`,
    { method: 'POST', json: { status: 'in_progress' } },
    now.getTime(),
  );
  await updateLink(env.DB, r.code, { published_at: nowIso, pos_status: 'in_progress' });
  await logEvent(env.DB, r.code, 'polotab_published', 'en la vista de entregas del POS');
  await checkPublishedTotal(env, r, link);
}

/** Ya publicado, PoloTab suma las bebidas: si su total no es el del pedido, se avisa una vez al publicar. */
async function checkPublishedTotal(env: Env, r: OrderRow, link: PolotabOrderRow) {
  const pos = await polotabRequest(env, `orders/v1/orders/${link.polotab_id}`).then(readPosOrder, () => null);
  if (pos?.totalCents == null || pos.totalCents === r.total_cents) return;
  const diff = `PoloTab calcula ${formatMXN(pos.totalCents)} y el pedido es de ${formatMXN(r.total_cents)}.`;
  await logEvent(env.DB, r.code, 'polotab_error', diff);
  await notifyTeam(
    env,
    `⚠️ El pedido ${orderSummary(r)} ya está en el POS, pero ${diff} Revisa el ticket antes de cobrar el saldo.`,
  );
}

/** Cancelado en la tienda: el borrador se borra y uno publicado se anula (PoloTab marca sus pagos como reembolsados). */
async function cancelInPos(env: Env, r: OrderRow, link: PolotabOrderRow, now: Date) {
  if (!link.sent_at && !link.published_at) {
    await updateLink(env.DB, r.code, { closed_at: now.toISOString() });
    return;
  }
  let detail: string;
  if (link.published_at) {
    await polotabRequest(
      env,
      `orders/v1/orders/${link.polotab_id}/void`,
      { method: 'POST', json: { voidReason: 'Cancelado en la tienda de mayoreo' } },
      now.getTime(),
    );
    detail = 'anulado en el POS';
  } else {
    try {
      await polotabRequest(env, `orders/v1/orders/${link.polotab_id}`, { method: 'DELETE' }, now.getTime());
    } catch (err) {
      if (!(err instanceof PolotabError && err.status === 404)) throw err;
    }
    detail = 'borrador eliminado del POS';
  }
  await updateLink(env.DB, r.code, { closed_at: now.toISOString(), error: '', error_alerted: '' });
  await logEvent(env.DB, r.code, 'polotab_closed', detail);
}

/** Ya publicado: el POS manda. Se lee el pedido de PoloTab y se refleja en la tienda. */
async function reflectFromPos(env: Env, r: OrderRow, link: PolotabOrderRow, settings: Settings) {
  const pos = readPosOrder(await polotabRequest(env, `orders/v1/orders/${link.polotab_id}`));
  if (!pos) throw new Error('PoloTab respondió algo que no es un pedido.');

  if (pos.status === 'void' && link.pos_status !== 'void')
    await notifyTeam(
      env,
      `⚠️ Anularon en el POS el pedido de mayoreo ${orderSummary(r)}. En la tienda sigue activo${r.paid_cents ? ` y lleva ${formatMXN(r.paid_cents)} pagados` : ''}: un gerente decide si se cancela desde el admin.`,
    );
  // Un pago registrado en la tienda después de publicar no llega solo al POS.
  if (r.paid_cents > pos.paidCents && r.paid_cents > link.late_paid_alerted && pos.status !== 'void') {
    const sent = await notifyTeam(
      env,
      `💳 El pedido ${orderSummary(r)} lleva ${formatMXN(r.paid_cents)} pagados en la tienda, pero el POS solo tiene ${formatMXN(pos.paidCents)}. Registra la diferencia (${formatMXN(r.paid_cents - pos.paidCents)}) en el POS para no cobrarla dos veces.`,
    );
    if (sent) await updateLink(env.DB, r.code, { late_paid_alerted: r.paid_cents });
  }
  await updateLink(env.DB, r.code, {
    pos_status: pos.status,
    pos_paid_cents: pos.paidCents,
    error: '',
    error_alerted: '',
  });

  const action = reflectPosOrder(pos, {
    status: r.status,
    paidCents: r.paid_cents,
    totalCents: r.total_cents,
  });
  if (!action.status && action.paidCents === undefined) return;
  const set: { status?: OrderRow['status']; paid_cents?: number } = {};
  const changes: string[] = [];
  if (action.status) {
    set.status = action.status;
    changes.push(`${r.status} → ${action.status}`);
  }
  if (action.paidCents !== undefined) {
    set.paid_cents = action.paidCents;
    changes.push(`pagado ${r.paid_cents} → ${action.paidCents} centavos`);
  }
  const updated = await transition(env.DB, r.code, r.status, set, {
    type: action.status ? 'status' : 'payment',
    detail: `${changes.join('; ')} (desde el POS)`,
  });
  if (!updated) return; // Alguien más lo cambió: el siguiente ciclo lo vuelve a ver.
  if (updated.status !== r.status) await onStatusChanged(env, updated, r.status, settings, 'system');
  else await onPaymentUpdated(env, updated, r.paid_cents, settings);
  if (action.status === 'completed' && updated.paid_cents < updated.total_cents)
    await notifyTeam(
      env,
      `⚠️ Entregaron en el POS el pedido ${orderSummary(updated)} con ${formatMXN(updated.total_cents - updated.paid_cents)} sin cobrar.`,
    );
}

/**
 * Cron: manda los borradores que falten, publica los del día, refleja los publicados y limpia los cancelados.
 * Solo pedidos con entrega desde ayer en adelante.
 */
export async function syncPolotabOrders(env: Env, now = new Date()): Promise<void> {
  if (!polotabOrdersEnabled(env)) return;
  const since = addDays(localDate(now, settingsFor(env).timezone), -1);
  const { results } = await env.DB.prepare(
    `SELECT o.code FROM orders o LEFT JOIN polotab_orders p ON p.order_code = o.code
     WHERE (o.status IN ('confirmed', 'ready') AND o.slot_date >= ?)
        OR (p.order_code IS NOT NULL AND p.closed_at IS NULL AND o.status IN ('cancelled', 'expired'))
     ORDER BY o.slot_date, o.slot_time LIMIT 100`,
  )
    .bind(since)
    .all<{ code: string }>();
  for (const { code } of results) await syncPolotabOrder(env, code, now);
}

/** Webhook `orders.*` de PoloTab: solo se usa el id; el pedido siempre se vuelve a pedir a la API. */
export async function onPolotabOrderEvent(env: Env, polotabId: string): Promise<void> {
  if (!polotabOrdersEnabled(env)) return;
  const link = await env.DB.prepare('SELECT order_code FROM polotab_orders WHERE polotab_id = ?')
    .bind(polotabId)
    .first<{ order_code: string }>();
  if (link) await syncPolotabOrder(env, link.order_code);
}

/**
 * Para la tarjeta del pedido en el admin: en qué va en el POS. Un pedido pagado sin fila todavía cuenta como
 * «waiting»: así se ve justo al marcarlo pagado (el envío corre después de responder) o si se pagó con el
 * interruptor apagado.
 */
export function posState(
  env: Env,
  link: PolotabOrderRow | null | undefined,
  r: OrderRow,
  settings: Settings,
): AdminPosState | null {
  if (!polotabOrdersEnabled(env)) return null;
  if (!link && !ACTIVE.includes(r.status)) return null;
  const stage = !link
    ? 'waiting'
    : link.closed_at
      ? 'closed'
      : link.published_at
        ? 'published'
        : link.sent_at
          ? 'draft'
          : 'waiting';
  return {
    stage,
    error: link?.error ?? '',
    publishAt:
      stage === 'draft' || stage === 'waiting'
        ? polotabPublishAt(publishOrder(r), settings).toISOString()
        : null,
  };
}

/** Las filas de `polotab_orders` de varios pedidos, por código. */
export async function polotabLinksFor(
  db: D1Database,
  codes: string[],
): Promise<Map<string, PolotabOrderRow>> {
  const out = new Map<string, PolotabOrderRow>();
  // D1 limita los parámetros por consulta: se piden en grupos (como eventsFor).
  for (let i = 0; i < codes.length; i += 90) {
    const chunk = codes.slice(i, i + 90);
    const { results } = await db
      .prepare(`SELECT * FROM polotab_orders WHERE order_code IN (${chunk.map(() => '?').join(', ')})`)
      .bind(...chunk)
      .all<PolotabOrderRow>();
    for (const l of results) out.set(l.order_code, l);
  }
  return out;
}

/** Por qué no se puede publicar ya desde el admin; null si sí se puede. */
export function publishNowProblem(
  env: Env,
  r: OrderRow,
  link: PolotabOrderRow | null | undefined,
): string | null {
  if (!polotabOrdersEnabled(env)) return 'Los pedidos al POS están apagados.';
  if (!ACTIVE.includes(r.status)) return 'Solo se publican pedidos pagados que no se han entregado.';
  if (link?.closed_at) return 'Este pedido ya se quitó del POS.';
  if (link?.published_at) return 'Este pedido ya está en el POS.';
  return null;
}

export interface PolotabOrdersStatus {
  sent: number;
  errors: { code: string; error: string }[];
}

/** Para «Estado de la configuración»: cuántos pedidos activos están en el POS y cuáles fallan. */
export async function polotabOrdersStatus(db: D1Database): Promise<PolotabOrdersStatus> {
  const { results } = await db
    .prepare(
      `SELECT p.order_code AS code, p.error, p.sent_at FROM polotab_orders p
       JOIN orders o ON o.code = p.order_code
       WHERE p.closed_at IS NULL AND o.status IN ('confirmed', 'ready')`,
    )
    .all<{ code: string; error: string; sent_at: string | null }>();
  return {
    sent: results.filter((x) => x.sent_at && !x.error).length,
    errors: results.filter((x) => x.error).map(({ code, error }) => ({ code, error })),
  };
}
