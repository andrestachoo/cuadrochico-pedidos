import type { OrderStatus } from './api';
import { deliveryInstant } from './cancellation';
import { addDays, localDate } from './schedule';
import type { Settings } from './schema';

const HOUR_MS = 3600_000;

/** El recordatorio de la entrega sale cuando faltan a lo más estas horas. */
export const SLOT_REMINDER_HOURS = 24;

type Slot = { date: string; time: string };

/**
 * Si toca recordarle al cliente su entrega: pedido pagado (confirmado o listo), a menos de
 * `SLOT_REMINDER_HOURS` y a más de una hora de la entrega, y hecho hace al menos 12 h
 * (si acaba de pedir, el correo de confirmación ya le dijo todo).
 */
export function needsSlotReminder(
  order: { status: OrderStatus; createdAt: Date; slot: Slot },
  now: Date,
  settings: Settings,
): boolean {
  if (order.status !== 'confirmed' && order.status !== 'ready') return false;
  const left = deliveryInstant(order.slot, settings).getTime() - now.getTime();
  const age = now.getTime() - order.createdAt.getTime();
  return left > HOUR_MS && left <= SLOT_REMINDER_HOURS * HOUR_MS && age >= 12 * HOUR_MS;
}

/** "hoy" o "mañana" según la fecha local de la entrega; null si es otro día. */
export function slotDayWord(slot: Slot, now: Date, settings: Settings): 'hoy' | 'mañana' | null {
  const today = localDate(now, settings.timezone);
  if (slot.date === today) return 'hoy';
  if (slot.date === addDays(today, 1)) return 'mañana';
  return null;
}
