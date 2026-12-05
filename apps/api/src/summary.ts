import { dailySummary, localDate, type SummaryOrder } from '@cuadrochico/core';
import { type Env, settingsFor } from './env';
import type { OrderRow } from './orders';
import { notifyTeam } from './telegram';

/** Cron del resumen diario (7:31 en Monterrey = 13:31 UTC; Monterrey ya no cambia de horario). */
export const DAILY_SUMMARY_CRON = '31 13 * * *';

/** Manda al chat del equipo el resumen del día. Regresa el texto enviado, o null si no había nada. */
export async function sendDailySummary(env: Env, now = new Date()): Promise<string | null> {
  const settings = settingsFor(env);
  const today = localDate(now, settings.timezone);
  const { results } = await env.DB.prepare(
    `SELECT * FROM orders
     WHERE slot_date >= ? AND (status IN ('confirmed', 'ready') OR (status = 'pending_payment' AND expires_at > ?))
     ORDER BY slot_date, slot_time LIMIT 500`,
  )
    .bind(today, now.toISOString())
    .all<OrderRow>();
  const orders: SummaryOrder[] = results.map((r) => ({
    code: r.code,
    status: r.status,
    slot: { date: r.slot_date, time: r.slot_time },
    drinks: r.drinks,
    customerName: r.customer_name,
    totalCents: r.total_cents,
    paidCents: r.paid_cents,
    paymentMethod: r.payment_method,
    proofUploadedAt: r.proof_uploaded_at,
    expiresAt: r.expires_at,
  }));
  const text = dailySummary(orders, now, settings);
  if (text) await notifyTeam(env, text);
  return text;
}
