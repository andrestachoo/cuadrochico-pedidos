import type { OrderStatus } from './api';
import { formatMXN } from './pricing';
import { addDays, localDate } from './schedule';
import type { PaymentMethod, Settings } from './schema';

/*
 * Resumen diario para el chat del equipo (Telegram): qué se entrega hoy y mañana, qué comprobantes
 * esperan revisión y qué transferencias están por vencer sin comprobante.
 */

export interface SummaryOrder {
  code: string;
  status: OrderStatus;
  slot: { date: string; time: string };
  drinks: number;
  customerName: string;
  totalCents: number;
  paidCents: number;
  paymentMethod: PaymentMethod;
  proofUploadedAt: string | null;
  expiresAt: string | null;
}

const DELIVERING: readonly OrderStatus[] = ['confirmed', 'ready'];

const STATUS_TEXT: Partial<Record<OrderStatus, string>> = {
  pending_payment: 'falta pago',
  confirmed: 'por preparar',
  ready: 'listo',
};

/** "sábado, 19 de diciembre" de una fecha local YYYY-MM-DD. */
export function dayLabel(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Intl.DateTimeFormat('es-MX', {
    timeZone: 'UTC',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1, 12)));
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function dayBlock(title: string, orders: SummaryOrder[]): string[] {
  if (!orders.length) return [`${title}: sin entregas.`];
  const drinks = orders.reduce((s, o) => s + o.drinks, 0);
  const lines = [
    `${title}: ${plural(orders.length, 'pedido', 'pedidos')} · ${plural(drinks, 'bebida', 'bebidas')}`,
  ];
  for (const o of [...orders].sort((a, b) => a.slot.time.localeCompare(b.slot.time))) {
    const owes = o.totalCents - o.paidCents;
    lines.push(
      `• ${o.slot.time} ${o.code} · ${o.drinks} · ${o.customerName} · ${STATUS_TEXT[o.status] ?? o.status}${owes > 0 && o.status !== 'pending_payment' ? ` · cobrar ${formatMXN(owes)}` : ''}`,
    );
  }
  return lines;
}

/**
 * Texto del resumen del día, o `null` si no hay nada que contar (para no mandar mensajes vacíos).
 * `orders`: pedidos activos o pendientes de pago desde hoy en adelante.
 */
export function dailySummary(orders: SummaryOrder[], now: Date, settings: Settings): string | null {
  const today = localDate(now, settings.timezone);
  const tomorrow = addDays(today, 1);
  const on = (date: string) =>
    orders.filter(
      (o) => o.slot.date === date && (DELIVERING.includes(o.status) || o.status === 'pending_payment'),
    );
  const todays = on(today);
  const tomorrows = on(tomorrow);
  const toReview = orders.filter((o) => o.status === 'pending_payment' && o.proofUploadedAt);
  const dayEnd = now.getTime() + 24 * 3600_000;
  const expiring = orders.filter(
    (o) =>
      o.status === 'pending_payment' &&
      o.paymentMethod === 'transfer' &&
      !o.proofUploadedAt &&
      o.expiresAt &&
      Date.parse(o.expiresAt) <= dayEnd,
  );
  if (!todays.length && !tomorrows.length && !toReview.length && !expiring.length) return null;

  const out = [
    `☀️ Resumen · ${dayLabel(today)}`,
    '',
    ...dayBlock('Hoy', todays),
    '',
    ...dayBlock('Mañana', tomorrows),
  ];
  if (toReview.length) out.push('', `📎 Comprobantes por revisar: ${toReview.map((o) => o.code).join(', ')}`);
  if (expiring.length)
    out.push(
      '',
      `⏳ Transferencias sin comprobante que vencen en menos de 24 h: ${expiring.map((o) => o.code).join(', ')}`,
    );
  return out.join('\n');
}
