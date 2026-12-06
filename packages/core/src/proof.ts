import type { OrderStatus } from './api';
import { deliveryInstant } from './cancellation';
import type { PaymentMethod, Settings } from './schema';

/*
 * Pagos por transferencia: el pedido no se acepta hasta que el equipo revisa el comprobante,
 * y el comprobante tiene que llegar al menos `payments.transfer.proofLeadHours` antes de la entrega.
 */

const HOUR_MS = 3600_000;

/** Tiempo mínimo que el cliente necesita entre pedir y el límite del comprobante para que la transferencia tenga sentido. */
export const MIN_TRANSFER_WINDOW_HOURS = 2;

/** D1 guarda hasta 2 MB por fila: el comprobante se limita a 1.5 MB (la web comprime las fotos antes de subirlas). */
export const PROOF_MAX_BYTES = 1_500_000;
export const PROOF_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'] as const;
export type ProofType = (typeof PROOF_TYPES)[number];

type Slot = { date: string; time: string };

/** Último instante para que llegue el comprobante de una transferencia. */
export function proofDeadline(slot: Slot, settings: Settings): Date {
  return new Date(
    deliveryInstant(slot, settings).getTime() - settings.payments.transfer.proofLeadHours * HOUR_MS,
  );
}

/**
 * Si se puede pagar por transferencia un pedido para `slot` hecho en `now`.
 * `null` si sí; `'too_late'` si ya no da tiempo de mandar el comprobante.
 */
export function transferProblem(slot: Slot, now: Date, settings: Settings): 'too_late' | null {
  const window = proofDeadline(slot, settings).getTime() - now.getTime();
  return window >= MIN_TRANSFER_WINDOW_HOURS * HOUR_MS ? null : 'too_late';
}

export function transferTooLateMessage(settings: Settings): string {
  const h = settings.payments.transfer.proofLeadHours;
  const alternative = settings.payments.mercadopago.enabled
    ? 'Paga con Mercado Pago o elige una fecha más adelante.'
    : 'Elige una fecha más adelante.';
  return `Para pagar por transferencia, tu comprobante debe llegarnos al menos ${h} horas antes de la entrega y para esta fecha ya no da tiempo. ${alternative}`;
}

/**
 * Hasta cuándo un pedido por transferencia aparta su lugar sin comprobante:
 * `unpaidHoldHours` después de pedir, pero nunca después del límite del comprobante.
 */
export function transferExpiresAt(createdAt: Date, slot: Slot, settings: Settings): Date {
  const hold = createdAt.getTime() + settings.unpaidHoldHours * HOUR_MS;
  return new Date(Math.min(hold, proofDeadline(slot, settings).getTime()));
}

export type ProofProblem = 'not_transfer' | 'invalid_status' | 'too_late' | 'bad_type' | 'too_big' | 'empty';

/** Si el cliente puede subir este comprobante ahora. `null` si sí. */
export function proofUploadProblem(
  order: { paymentMethod: PaymentMethod; status: OrderStatus; slot: Slot; expiresAt: string | null },
  file: { contentType: string; size: number },
  now: Date,
  settings: Settings,
): ProofProblem | null {
  if (order.paymentMethod !== 'transfer') return 'not_transfer';
  if (order.status !== 'pending_payment') return 'invalid_status';
  const limit = Math.min(
    proofDeadline(order.slot, settings).getTime(),
    order.expiresAt ? Date.parse(order.expiresAt) : Number.POSITIVE_INFINITY,
  );
  if (now.getTime() > limit) return 'too_late';
  if (!(PROOF_TYPES as readonly string[]).includes(file.contentType)) return 'bad_type';
  if (file.size <= 0) return 'empty';
  if (file.size > PROOF_MAX_BYTES) return 'too_big';
  return null;
}

export function proofProblemMessage(p: ProofProblem, settings: Settings): string {
  switch (p) {
    case 'not_transfer':
      return 'Este pedido no se paga por transferencia.';
    case 'invalid_status':
      return 'Este pedido ya no está esperando pago.';
    case 'too_late':
      return `Ya pasó el plazo para mandar el comprobante (debe llegar al menos ${settings.payments.transfer.proofLeadHours} horas antes de la entrega). Escríbenos para ver si aún podemos ayudarte.`;
    case 'bad_type':
      return 'Sube una foto (JPG, PNG o WebP) o un PDF.';
    case 'too_big':
      return `El archivo pesa más de ${PROOF_MAX_BYTES / 1_000_000} MB. Sube una captura de pantalla o un PDF más ligero.`;
    case 'empty':
      return 'El archivo está vacío.';
  }
}

/**
 * Pasos a seguir después de pedir con transferencia. Se muestran igual en la pantalla de gracias,
 * en la página del pedido y en el correo. `deadline` ya viene formateado en la hora del negocio.
 */
export function transferNextSteps(
  settings: Settings,
  p: { code: string; amount: string; deadline: string },
): string[] {
  const where = [
    settings.contact.instagram ? `por Instagram a @${settings.contact.instagram}` : '',
    settings.contact.email ? `por correo a ${settings.contact.email}` : '',
  ].filter(Boolean);
  return [
    `Transfiere ${p.amount} a la CLABE de arriba y pon ${p.code} como concepto.`,
    where.length
      ? `Mándanos una captura del comprobante ${where.join(' o ')}, con tu código ${p.code}.`
      : `Mándanos una captura del comprobante respondiendo el correo de tu pedido, con tu código ${p.code}.`,
    `Tu pedido queda aceptado cuando revisemos el comprobante. Mándalo antes del ${p.deadline}; si no llega a tiempo, el pedido vence y se libera el horario.`,
  ];
}

export interface ProofChannel {
  kind: 'instagram' | 'email';
  /** Texto del botón. */
  label: string;
  url: string;
}

/**
 * Ligas para mandar el comprobante: el chat de Instagram de Cuadrochico y un correo con el asunto y el
 * código del pedido ya escritos. Vacío si no hay Instagram ni correo configurados.
 */
export function proofChannels(settings: Settings, code: string): ProofChannel[] {
  const out: ProofChannel[] = [];
  const { instagram, email } = settings.contact;
  if (instagram)
    out.push({
      kind: 'instagram',
      label: 'Mandar por Instagram',
      url: `https://ig.me/m/${encodeURIComponent(instagram)}`,
    });
  if (email) {
    const subject = encodeURIComponent(`Comprobante del pedido ${code}`);
    const body = encodeURIComponent(
      `Hola, les mando el comprobante de la transferencia del pedido ${code}. (Adjunta la captura antes de enviar.)`,
    );
    out.push({
      kind: 'email',
      label: 'Mandar por correo',
      url: `mailto:${email}?subject=${subject}&body=${body}`,
    });
  }
  return out;
}

/** Se le recuerda al cliente su comprobante cuando faltan estas horas para que venza el pedido. */
export const PROOF_REMINDER_HOURS = 3;

/**
 * Si toca recordarle el comprobante: transferencia sin comprobante, a menos de `PROOF_REMINDER_HOURS`
 * de vencer, y con al menos una hora desde que pidió (si el pedido nació casi vencido, no se le insiste).
 */
export function needsProofReminder(
  order: {
    paymentMethod: PaymentMethod;
    status: OrderStatus;
    createdAt: string;
    expiresAt: string | null;
    proofUploadedAt: string | null;
  },
  now: Date,
): boolean {
  if (order.paymentMethod !== 'transfer' || order.status !== 'pending_payment') return false;
  if (order.proofUploadedAt || !order.expiresAt) return false;
  const left = Date.parse(order.expiresAt) - now.getTime();
  const age = now.getTime() - Date.parse(order.createdAt);
  return left > 0 && left <= PROOF_REMINDER_HOURS * HOUR_MS && age >= HOUR_MS;
}
