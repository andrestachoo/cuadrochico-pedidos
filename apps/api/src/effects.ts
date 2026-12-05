/**
 * Efectos secundarios de los cambios de estado: avisos de Telegram, correos al cliente y Google Calendar.
 * Corren después de responder (`waitUntil`) y nunca hacen fallar el flujo del pedido.
 */
import {
  formatMXN,
  type OrderStatus,
  type PaymentInstructions,
  type Quote,
  type Settings,
  slotDayWord,
} from '@cuadrochico/core';
import { calendarEnabled, deleteOrderEvent, upsertOrderEvent } from './calendar';
import {
  type MailContext,
  orderCreatedMail,
  paymentMail,
  proofReminderMail,
  slotReminderMail,
  statusMail,
} from './customerMail';
import type { Env } from './env';
import { type Mail, mailEnabled, sendMail } from './mail';
import { refundPayment } from './mercadopago';
import { orderLinkFor } from './orderLink';
import { logEvent, type OrderRow, refundCentsFor } from './orders';
import { notifyTeam } from './telegram';

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Estados en los que el pedido tiene evento en el calendario. */
const ON_CALENDAR: readonly OrderStatus[] = ['confirmed', 'ready', 'completed'];

async function syncCalendar(env: Env, r: OrderRow, settings: Settings): Promise<void> {
  if (!calendarEnabled(env)) return;
  try {
    await upsertOrderEvent(
      env,
      {
        code: r.code,
        slot: { date: r.slot_date, time: r.slot_time },
        customerName: r.customer_name,
        quote: JSON.parse(r.quote_json) as Quote,
        paymentPlan: r.payment_plan,
        paidCents: r.paid_cents,
        notes: r.notes,
      },
      settings,
    );
    await logEvent(env.DB, r.code, 'calendar_synced');
  } catch (err) {
    console.error('calendar', r.code, err);
    await logEvent(env.DB, r.code, 'calendar_error', errText(err)).catch(() => {});
  }
}

async function removeCalendar(env: Env, code: string): Promise<void> {
  if (!calendarEnabled(env)) return;
  try {
    await deleteOrderEvent(env, code);
    await logEvent(env.DB, code, 'calendar_removed');
  } catch (err) {
    console.error('calendar', code, err);
    await logEvent(env.DB, code, 'calendar_error', errText(err)).catch(() => {});
  }
}

const summary = (r: OrderRow) =>
  `${r.code} · ${r.drinks} bebidas · ${r.customer_name} · ${r.slot_date} ${r.slot_time}`;

/** Liga del pedido (si se puede volver a armar) y dirección del sitio para los correos posteriores al primero. */
async function mailContext(env: Env, r: OrderRow): Promise<MailContext> {
  return { orderUrl: await orderLinkFor(env, r), baseUrl: env.PUBLIC_URL ?? null };
}

/** Manda un correo al cliente y deja constancia en el historial del pedido. Pedidos viejos sin correo se saltan. */
async function mailCustomer(env: Env, code: string, mail: Mail | null): Promise<void> {
  if (!mail?.to || !mailEnabled(env)) return;
  const problem = await sendMail(env, mail);
  if (problem) console.error('mail', code, problem);
  await logEvent(env.DB, code, problem ? 'email_error' : 'email_sent', problem ?? mail.subject).catch(
    () => {},
  );
}

export async function onOrderCreated(
  env: Env,
  r: OrderRow,
  settings: Settings,
  orderUrl: string,
  payment: PaymentInstructions | null,
): Promise<void> {
  const method = r.payment_method === 'transfer' ? 'transferencia' : 'Mercado Pago';
  const plan = r.payment_plan === 'full' ? 'liquidar 100 %' : 'anticipo';
  await Promise.all([
    notifyTeam(
      env,
      `🆕 Pedido nuevo ${summary(r)}\nTotal ${formatMXN(r.total_cents)} · por cobrar ahora ${formatMXN(r.due_now_cents)} (${plan}, ${method}).\nTel. ${r.customer_phone}`,
    ),
    mailCustomer(
      env,
      r.code,
      orderCreatedMail(
        r,
        settings,
        { orderUrl, baseUrl: env.PUBLIC_URL ?? new URL(orderUrl).origin },
        payment,
      ),
    ),
  ]);
}

/** El cliente subió su comprobante de transferencia: el equipo lo revisa y confirma el pago en el admin. */
export async function onProofUploaded(env: Env, r: OrderRow, replaced: boolean): Promise<void> {
  await notifyTeam(
    env,
    `📎 ${replaced ? 'Comprobante nuevo (reemplaza al anterior)' : 'Comprobante recibido'} ${summary(r)}
Por cobrar ${formatMXN(r.due_now_cents)} por transferencia. Revísalo en el admin y confirma el pago.`,
  );
}

/** Cron: transferencias por vencer sin comprobante. Solo correo al cliente. */
export async function onProofReminder(env: Env, rows: OrderRow[], settings: Settings): Promise<void> {
  await Promise.all(
    rows.map(async (r) =>
      mailCustomer(env, r.code, proofReminderMail(r, settings, await mailContext(env, r))),
    ),
  );
}

/** Cron: recordatorio de la entrega a pedidos pagados (un día antes). */
export async function onSlotReminder(
  env: Env,
  rows: OrderRow[],
  settings: Settings,
  now: Date,
): Promise<void> {
  await Promise.all(
    rows.map(async (r) =>
      mailCustomer(
        env,
        r.code,
        slotReminderMail(
          r,
          settings,
          await mailContext(env, r),
          slotDayWord({ date: r.slot_date, time: r.slot_time }, now, settings),
        ),
      ),
    ),
  );
}

/**
 * Llamar cuando el admin cambia lo pagado sin cambiar el estado: el saldo del evento del calendario se actualiza
 * y, si entró dinero, el cliente recibe su recibo.
 */
export async function onPaymentUpdated(
  env: Env,
  r: OrderRow,
  prevPaidCents: number,
  settings: Settings,
): Promise<void> {
  if (r.paid_cents === prevPaidCents) return;
  await Promise.all([
    ON_CALENDAR.includes(r.status) ? syncCalendar(env, r, settings) : null,
    mailContext(env, r).then((ctx) =>
      mailCustomer(env, r.code, paymentMail(r, prevPaidCents, settings, ctx)),
    ),
  ]);
}

/** Cron: los pedidos sin pagar que vencieron. Solo se le avisa al cliente (no estaban en el calendario). */
export async function onExpired(env: Env, rows: OrderRow[], settings: Settings): Promise<void> {
  await Promise.all(
    rows.map(async (r) =>
      mailCustomer(env, r.code, statusMail(r, 'pending_payment', settings, await mailContext(env, r))),
    ),
  );
}

/** Llamar después de guardar un cambio de estado de `prev` a `r.status`. */
export async function onStatusChanged(
  env: Env,
  r: OrderRow,
  prev: OrderStatus,
  settings: Settings,
  by: 'customer' | 'admin' | 'system',
): Promise<void> {
  if (r.status === prev) return;
  const tasks: Promise<unknown>[] = [];
  if (r.status === 'confirmed' && !ON_CALENDAR.includes(prev)) {
    tasks.push(
      notifyTeam(
        env,
        `✅ Pago confirmado ${summary(r)}\nPagado ${formatMXN(r.paid_cents)} de ${formatMXN(r.total_cents)}.`,
      ),
    );
    tasks.push(syncCalendar(env, r, settings));
  }
  if ((r.status === 'cancelled' || r.status === 'expired') && ON_CALENDAR.includes(prev))
    tasks.push(removeCalendar(env, r.code));
  if (r.status === 'cancelled' && by !== 'system') tasks.push(handleCancel(env, r, settings, by));
  tasks.push(
    mailContext(env, r).then((ctx) => mailCustomer(env, r.code, statusMail(r, prev, settings, ctx))),
  );
  await Promise.all(tasks);
}

/**
 * Cancelación (del cliente o desde el admin) con la misma regla de reembolso: Mercado Pago se reembolsa solo;
 * la transferencia (o un reembolso fallido) se avisa para hacerla a mano.
 */
async function handleCancel(
  env: Env,
  r: OrderRow,
  settings: Settings,
  by: 'customer' | 'admin',
): Promise<void> {
  const refund = refundCentsFor(r, settings);
  let text: string;
  if (!refund)
    text =
      r.paid_cents > 0
        ? `Sin reembolso: se canceló a menos de ${settings.cancellationHours} h de la entrega (política).`
        : 'No hay pagos que devolver.';
  else if (r.payment_method === 'mercadopago' && r.mp_payment_id && env.MP_ACCESS_TOKEN) {
    try {
      await refundPayment(env.MP_ACCESS_TOKEN, r.mp_payment_id, `refund-${r.code}`);
      await logEvent(env.DB, r.code, 'mp_refund', `pago ${r.mp_payment_id}: ${refund} centavos`);
      text = `Reembolsado automáticamente por Mercado Pago: ${formatMXN(refund)}.`;
    } catch (err) {
      console.error('mp refund', r.code, err);
      await logEvent(env.DB, r.code, 'mp_refund_error', errText(err)).catch(() => {});
      text = `⚠️ Mercado Pago no pudo reembolsar (${errText(err).slice(0, 120)}). Devolver a mano: ${formatMXN(refund)} desde Mercado Pago. Tel. ${r.customer_phone}`;
    }
  } else text = `Devolver a mano: ${formatMXN(refund)} por transferencia. Tel. ${r.customer_phone}`;
  await notifyTeam(
    env,
    `❌ ${by === 'customer' ? 'El cliente canceló' : 'Cancelado desde el admin'} ${summary(r)}\n${text}`,
  );
}
