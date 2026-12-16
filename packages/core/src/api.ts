/**
 * Contrato HTTP entre `apps/web` y `apps/api`. Cualquier cambio aquí es un cambio de API:
 * actualiza ambos lados en el mismo commit.
 */
import type { CancelProblem } from './cancellation';
import type { Quote } from './pricing';
import type { ProofProblem } from './proof';
import type { DayAvailability, SlotProblem } from './schedule';
import type { Menu, OrderInputRaw, PaymentMethod, PaymentPlan, Settings } from './schema';

export type OrderStatus =
  /** Creado, esperando el pago. Aparta su lugar hasta `expiresAt`. */
  | 'pending_payment'
  /** Pago recibido (anticipo o total, según `paymentPlan`): entra a producción. */
  | 'confirmed'
  /** Preparado, listo para entregar. */
  | 'ready'
  /** Entregado y liquidado. */
  | 'completed'
  | 'cancelled'
  /** No se pagó a tiempo; liberó su capacidad. */
  | 'expired';

/** Estados que ocupan capacidad de producción. */
export const ACTIVE_STATUSES: readonly OrderStatus[] = ['pending_payment', 'confirmed', 'ready'];

/** Configuración visible para el cliente: sin datos bancarios (se dan solo al crear un pedido). */
export type PublicSettings = Omit<Settings, 'payments'> & {
  payments: { transfer: { enabled: boolean; proofLeadHours: number }; mercadopago: { enabled: boolean } };
};

export function toPublicSettings(s: Settings): PublicSettings {
  return {
    ...s,
    payments: {
      transfer: { enabled: s.payments.transfer.enabled, proofLeadHours: s.payments.transfer.proofLeadHours },
      mercadopago: { enabled: s.payments.mercadopago.enabled },
    },
  };
}

// GET /api/catalog
export interface CatalogResponse {
  menu: Menu;
  settings: PublicSettings;
}

// GET /api/availability?from=YYYY-MM-DD&days=14&drinks=12
export interface AvailabilityResponse {
  days: DayAvailability[];
}

// POST /api/orders  (cuerpo: OrderInputRaw)
export type CreateOrderRequest = OrderInputRaw;

/** `amountCents` siempre es lo que se cobra ahora: `chargeFor(quote, paymentPlan).dueNowCents`. */
export type PaymentInstructions =
  | {
      method: 'transfer';
      amountCents: number;
      bank: string;
      beneficiary: string;
      clabe: string;
      /** Concepto que el cliente debe poner en la transferencia (el código del pedido). */
      reference: string;
    }
  | { method: 'mercadopago'; amountCents: number; checkoutUrl: string };

export interface PublicOrder {
  code: string;
  status: OrderStatus;
  createdAt: string;
  /** Hasta cuándo se aparta el lugar si no se paga; null si ya no aplica. */
  expiresAt: string | null;
  slot: { date: string; time: string };
  fulfillment: { type: 'pickup' } | { type: 'delivery'; address: string; references: string };
  customerName: string;
  paymentMethod: PaymentMethod;
  paymentPlan: PaymentPlan;
  quote: Quote;
  paidCents: number;
  notes: string;
  /** Solo transferencias: el comprobante que subió el cliente (null si aún no) y hasta cuándo puede mandarlo. */
  proof: {
    uploadedAt: string | null;
    /** Límite para que llegue el comprobante (ISO UTC): el menor entre el apartado y `proofLeadHours` antes de la entrega. */
    deadline: string;
  } | null;
  /** Calculado por el servidor con `cancelProblem()` al responder. El texto de la política sale de `cancellationPolicyText()`. */
  cancellation: {
    /** `false` si se creó con menos de `cancellationHours` de anticipación: no se cancela ni se reembolsa. */
    refundable: boolean;
    /** Hasta cuándo se puede cancelar (ISO UTC); null si no es reembolsable. */
    deadline: string | null;
    canCancelNow: boolean;
  };
}

export interface CreateOrderResponse {
  order: PublicOrder;
  /** Token secreto para consultar el pedido sin cuenta: /pedido/:code?t=token */
  accessToken: string;
  payment: PaymentInstructions;
}

// GET /api/orders/:code?t=token
export interface OrderResponse {
  order: PublicOrder;
  payment: PaymentInstructions | null;
}

// POST /api/orders/:code/comprobante?t=token — cuerpo: el archivo (image/jpeg|png|webp o application/pdf,
// hasta PROOF_MAX_BYTES). Responde OrderResponse. El pedido sigue en `pending_payment` hasta que el equipo lo
// revise, pero ya no vence. 409 { error: 'proof' } si no se puede (plazo, estado, tipo o tamaño).
// GET /api/admin/orders/:code/comprobante — el archivo, para el equipo.

// POST /api/orders/:code/cancel?t=token — el cliente cancela en plazo. Responde OrderResponse.
// El servidor pasa el pedido a `cancelled`, avisa al equipo por Telegram y reembolsa Mercado Pago solo (transferencia, a mano).

// Errores: todos los endpoints responden { error } con estos códigos.
export type ApiError =
  | { error: 'validation'; issues: { path: string; message: string }[] }
  | { error: 'quote'; messages: string[] }
  | { error: 'slot'; problem: SlotProblem; message: string }
  | { error: 'captcha'; message: string }
  | { error: 'too_many_pending'; message: string }
  | { error: 'not_cancellable'; problem: CancelProblem; message: string }
  | { error: 'proof'; problem: ProofProblem; message: string }
  | { error: 'not_found' }
  | { error: 'unauthorized' }
  | { error: 'forbidden'; message: string }
  | { error: 'locked'; message: string }
  | { error: 'payment_provider'; message: string }
  | { error: 'internal'; message: string };

// ---------- Equipo: login con PIN personal

/** Gerente: todo. Barista: ver pedidos y producción, y marcar listo o entregado. */
export type StaffRole = 'manager' | 'barista';

// GET /api/staff — nombres para el login (sin PINs).
export interface StaffListResponse {
  staff: { name: string; role: StaffRole }[];
}

// POST /api/staff/login — 401 si el PIN no coincide; 429 { error: 'locked' } tras 5 intentos fallidos.
export interface StaffLoginRequest {
  name: string;
  pin: string;
}
export interface StaffLoginResponse {
  /** Va como `Authorization: Bearer <token>` en /api/admin/*. */
  token: string;
  name: string;
  role: StaffRole;
  expiresAt: string;
}

// ---------- Administración (Authorization: Bearer <token de sesión> o <ADMIN_TOKEN>)
// Un barista recibe 403 { error: 'forbidden' } si intenta algo de gerente.

export interface AdminOrder extends PublicOrder {
  customerPhone: string;
  customerEmail: string;
  updatedAt: string;
  events: { at: string; type: string; detail: string }[];
  /** Comisión real que cobró Mercado Pago (de `fee_details` del pago); 0 en transferencias, null si aún no se sabe. */
  providerFeeCents: number | null;
  /** Monto a devolver a mano si se canceló a tiempo (`refundFor()`); null si no aplica. */
  refundCents: number | null;
  /** El pedido en el POS de PoloTab; null si nunca se mandó (sin pagar o con los pedidos al POS apagados). */
  pos: AdminPosState | null;
}

export interface AdminPosState {
  /**
   * `waiting`: aún no entra (lo reintenta el cron). `draft`: borrador, la barra todavía no lo ve.
   * `published`: en la vista de entregas del POS. `closed`: se borró o anuló en el POS al cancelar.
   */
  stage: 'waiting' | 'draft' | 'published' | 'closed';
  /** El último error de PoloTab con este pedido; vacío si no hay. */
  error: string;
  /** Cuándo se publica solo (ISO), mientras es borrador. */
  publishAt: string | null;
}

// POST /api/admin/orders/:code/pos — solo gerentes: publica el borrador en el POS sin esperar a la mañana de la
// entrega. Responde el pedido con su `pos` al día; 409 { error: 'locked' } si no se puede publicar.

// GET /api/admin/orders?from=YYYY-MM-DD&to=YYYY-MM-DD&status=confirmed
export interface AdminOrdersResponse {
  orders: AdminOrder[];
}

// PATCH /api/admin/orders/:code
export interface AdminUpdateOrderRequest {
  status?: OrderStatus;
  /** Monto total recibido hasta ahora (p. ej. al confirmar una transferencia). */
  paidCents?: number;
  note?: string;
}

// ---------- Estado de la configuración (solo gerentes). Dice qué está listo, nunca el valor de un secreto.

export type ConfigStatus = 'ok' | 'warn' | 'off';
export interface ConfigCheck {
  key: string;
  label: string;
  status: ConfigStatus;
  /** Qué falta o qué pasó la última vez, en español. */
  detail: string;
}

// GET /api/admin/estado
export interface AdminConfigResponse {
  checks: ConfigCheck[];
}

// POST /api/admin/estado/prueba — manda un mensaje de prueba. Responde { ok, detail }.
export type AdminTestRequest = { channel: 'telegram' } | { channel: 'email'; to: string };
export interface AdminTestResponse {
  ok: boolean;
  detail: string;
}
