import {
  type ApiError,
  cancelProblemMessage,
  formatMXN,
  mapsUrl,
  type OrderResponse,
  type PaymentInstructions,
  type PublicOrder,
  proofChannels,
  type Settings,
  transferNextSteps,
} from '@cuadrochico/core';
import { useEffect, useState } from 'preact/hooks';
import { api, apiErrorMessage, toApiError } from '../api';
import { CancellationPolicy } from '../components/CancellationPolicy';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { CopyButton } from '../components/CopyButton';
import { Lines } from '../components/Lines';
import { contactLink, endDot, formatInstant, formatLocalDate, STATUS_LABEL } from '../lib';

export function OrderPage({ settings, code, token }: { settings: Settings; code: string; token: string }) {
  const [state, setState] = useState<
    { status: 'loading' } | { status: 'error'; error: ApiError } | { status: 'ready'; data: OrderResponse }
  >({ status: 'loading' });

  useEffect(() => {
    api
      .order(code, token)
      .then((data) => setState({ status: 'ready', data }))
      .catch((e: unknown) => setState({ status: 'error', error: toApiError(e) }));
  }, [code, token]);

  if (state.status === 'loading') return <p aria-live="polite">Cargando tu pedido…</p>;
  if (state.status === 'error')
    return (
      <div role="alert" class="error">
        <p>{apiErrorMessage(state.error)}</p>
      </div>
    );

  const cancel = async (): Promise<ApiError | null> => {
    try {
      const data = await api.cancelOrder(code, token);
      setState({ status: 'ready', data });
      return null;
    } catch (e) {
      return toApiError(e);
    }
  };

  return (
    <OrderView settings={settings} order={state.data.order} payment={state.data.payment} onCancel={cancel} />
  );
}

const HEADLINE: Record<PublicOrder['status'], string> = {
  pending_payment: '¡Ya casi! Falta tu pago',
  confirmed: '¡Listo! Ya estamos en ello',
  ready: 'Tu pedido está listo',
  completed: 'Pedido entregado. ¡Gracias!',
  cancelled: 'Pedido cancelado',
  expired: 'El pedido venció',
};

const TRACK = [
  { label: 'Pedido recibido', statuses: ['pending_payment', 'confirmed', 'ready', 'completed'] },
  { label: 'Pago confirmado', statuses: ['confirmed', 'ready', 'completed'] },
  { label: 'Listo para recoger', statuses: ['ready', 'completed'] },
  { label: 'Entregado', statuses: ['completed'] },
] as const;

/** Seguimiento del pedido. Cancelados y vencidos no lo muestran: ahí la página lo explica en texto. */
function Tracker({ status }: { status: PublicOrder['status'] }) {
  if (status === 'cancelled' || status === 'expired') return null;
  const done = TRACK.filter((s) => (s.statuses as readonly string[]).includes(status)).length;
  return (
    <ol class="tracker" aria-label="Avance del pedido">
      {TRACK.map((s, i) => {
        const state = i < done ? 'done' : i === done ? 'next' : '';
        return (
          <li key={s.label} class={state} aria-current={i === done - 1 ? 'step' : undefined}>
            <span class="dot" aria-hidden="true" />
            <span>
              {s.label}
              {i < done && <span class="sr-only"> (hecho)</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

interface ViewProps {
  settings: Settings;
  order: PublicOrder;
  payment: PaymentInstructions | null;
  onCancel: () => Promise<ApiError | null>;
  /** Sube el comprobante de transferencia; regresa el mensaje de error o null. */
}

/** Pasos a seguir de una transferencia y subida del comprobante. */
function ProofSection({
  settings,
  order,
  amountCents,
}: {
  settings: Settings;
  order: PublicOrder;
  amountCents: number;
}) {
  if (!order.proof) return null;
  const uploaded = order.proof.uploadedAt;
  if (uploaded)
    return (
      <div class="proof-upload">
        <p class="proof-ok" role="status">
          <strong>Recibimos tu comprobante</strong> el {formatInstant(uploaded, settings.timezone)}. Lo
          estamos revisando; te avisamos por correo cuando tu pedido quede aceptado.
        </p>
      </div>
    );
  const deadline = formatInstant(order.proof.deadline, settings.timezone);
  const steps = transferNextSteps(settings, { code: order.code, amount: formatMXN(amountCents), deadline });
  const channels = proofChannels(settings, order.code);
  return (
    <div class="proof-upload">
      <h4>Qué sigue</h4>
      <ol class="steps">
        {steps.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      {channels.length > 0 && (
        <div class="proof-send">
          {channels.map((c) => (
            <a
              key={c.kind}
              class={c.kind === 'instagram' ? 'btn primary' : 'btn'}
              href={c.url}
              target={c.kind === 'instagram' ? '_blank' : undefined}
              rel={c.kind === 'instagram' ? 'noopener noreferrer' : undefined}
            >
              {c.kind === 'instagram' ? '📸 ' : '✉️ '}
              {c.label}
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

/** "Escríbenos por Instagram" → "escríbenos por Instagram" (solo la primera letra, para seguir la frase). */
const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

/** Qué pasa con el dinero si cancela ahora (antes del plazo siempre se devuelve todo lo pagado). */
function refundPromise(order: PublicOrder): string {
  if (order.paidCents <= 0)
    return order.paymentMethod === 'transfer'
      ? 'Aún no tenemos registrado ningún pago. Si ya nos transferiste, escríbenos y te lo devolvemos.'
      : 'Aún no tenemos registrado ningún pago, así que no hay nada que devolver.';
  return order.paymentMethod === 'mercadopago'
    ? `Te devolvemos ${formatMXN(order.paidCents)} automáticamente al mismo medio con el que pagaste en Mercado Pago.`
    : `Te devolvemos ${formatMXN(order.paidCents)} por transferencia; te escribimos para confirmar tu cuenta.`;
}

export function OrderView({ settings, order, payment, onCancel }: ViewProps) {
  const [dialog, setDialog] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const balance = Math.max(0, order.quote.totalCents - order.paidCents);
  const when = `${formatLocalDate(order.slot.date)} a las ${order.slot.time}`;
  const address =
    order.fulfillment.type === 'delivery' ? order.fulfillment.address : settings.fulfillment.pickup.address;
  // La dirección abre Google Maps (en el celular, la app de mapas).
  const where = (
    <>
      en{' '}
      <a href={mapsUrl(address)} target="_blank" rel="noopener noreferrer">
        {address}
      </a>
    </>
  );
  const deadline = order.cancellation.deadline
    ? formatInstant(order.cancellation.deadline, settings.timezone)
    : null;
  const contact = contactLink(settings);

  const confirmCancel = async () => {
    setBusy(true);
    const err = await onCancel();
    setBusy(false);
    setDialog(false);
    setCancelError(err ? apiErrorMessage(err) : null);
  };

  return (
    <article class="order" aria-labelledby="order-title">
      <p class="eyebrow">Pedido {order.code}</p>
      <h2 id="order-title" tabIndex={-1}>
        {order.status === 'pending_payment' && order.proof?.uploadedAt
          ? 'Estamos revisando tu comprobante'
          : HEADLINE[order.status]}
      </h2>
      <p class="status sr-only" role="status">
        {STATUS_LABEL[order.status]}
      </p>
      <Tracker status={order.status} />
      <p class="muted small">Guarda este enlace: con él puedes consultar tu pedido cuando quieras.</p>

      {order.status === 'pending_payment' && payment && (
        <section class="card" aria-labelledby="pay-title">
          <h3 id="pay-title">Cómo pagar {formatMXN(payment.amountCents)}</h3>
          {payment.method === 'transfer' ? (
            <dl class="bank">
              <div>
                <dt>Banco</dt>
                <dd>{payment.bank}</dd>
              </div>
              <div>
                <dt>Titular</dt>
                <dd>{payment.beneficiary}</dd>
              </div>
              <div>
                <dt>CLABE</dt>
                <dd class="mono">
                  {payment.clabe} <CopyButton value={payment.clabe} label="CLABE" />
                </dd>
              </div>
              <div>
                <dt>Concepto</dt>
                <dd class="mono">
                  {payment.reference} <CopyButton value={payment.reference} label="concepto" />
                </dd>
              </div>
              <div>
                <dt>Monto</dt>
                <dd>{formatMXN(payment.amountCents)}</dd>
              </div>
            </dl>
          ) : (
            <a class="btn primary" href={payment.checkoutUrl}>
              Pagar con Mercado Pago
            </a>
          )}
          {payment.method === 'transfer' ? (
            <ProofSection settings={settings} order={order} amountCents={payment.amountCents} />
          ) : (
            order.expiresAt && (
              <p>Apartamos tu horario hasta el {formatInstant(order.expiresAt, settings.timezone)}.</p>
            )
          )}
        </section>
      )}

      {(order.status === 'confirmed' || order.status === 'ready') && (
        <p>
          Te esperamos el {when} {where}
          {endDot(address)}
          {balance > 0 && ` Al recoger pagas ${formatMXN(balance)}.`}
        </p>
      )}
      {order.status === 'cancelled' && (
        <p>
          Cancelamos tu pedido y liberamos el horario.
          {order.paidCents > 0 && ' Te mandamos por correo cuánto te devolvemos y por dónde.'} Si tienes
          dudas,{' '}
          <a href={contact.href} target="_blank" rel="noopener noreferrer">
            {lowerFirst(contact.label)}
          </a>
          .
        </p>
      )}
      {order.status === 'expired' && (
        <p>
          No recibimos el pago a tiempo y se liberó el horario. Puedes hacer un pedido nuevo o{' '}
          <a href={contact.href} target="_blank" rel="noopener noreferrer">
            {lowerFirst(contact.label)}
          </a>
          .
        </p>
      )}

      <section class="card" aria-labelledby="detail-title">
        <h3 id="detail-title">Detalle</h3>
        <p>
          Entrega: {when} {where}
          {endDot(address)} A nombre de {order.customerName}.
        </p>
        <Lines lines={order.quote.lines} />
        <dl class="totals">
          {order.quote.discountCents > 0 && (
            <div>
              <dt>Descuento ({order.quote.discountPercent}&nbsp;%)</dt>
              <dd>−{formatMXN(order.quote.discountCents)}</dd>
            </div>
          )}
          <div class="total">
            <dt>Total</dt>
            <dd>{formatMXN(order.quote.totalCents)}</dd>
          </div>
          <div>
            <dt>Pagado</dt>
            <dd>{formatMXN(order.paidCents)}</dd>
          </div>
          <div>
            <dt>Por pagar</dt>
            <dd>{formatMXN(balance)}</dd>
          </div>
        </dl>
        <p class="muted small">
          Plan elegido:{' '}
          {order.paymentPlan === 'full'
            ? 'liquidar el 100\u00a0%'
            : `anticipo del ${settings.depositPercent}\u00a0%`}
          .
        </p>
      </section>

      {!order.cancellation.refundable && (
        <p class="warning" role="note">
          <strong>{cancelProblemMessage('not_refundable_order', settings)}</strong>
        </p>
      )}
      {order.cancellation.refundable && deadline && order.cancellation.canCancelNow && (
        <p>Puedes cancelar hasta el {deadline}.</p>
      )}

      {(order.status === 'pending_payment' || order.status === 'confirmed') && (
        <CancellationPolicy settings={settings} />
      )}

      {cancelError && (
        <p class="error" role="alert">
          {cancelError}
        </p>
      )}
      {order.cancellation.canCancelNow && (
        <button type="button" class="btn danger" onClick={() => setDialog(true)}>
          Cancelar pedido
        </button>
      )}

      {dialog && (
        <ConfirmDialog
          title="¿Cancelar tu pedido?"
          confirmLabel="Sí, cancelar pedido"
          cancelLabel="No, conservarlo"
          busy={busy}
          onConfirm={confirmCancel}
          onClose={() => setDialog(false)}
        >
          {deadline && <p>Puedes cancelar hasta el {deadline}.</p>}
          <p>{refundPromise(order)}</p>
          <p>Esta acción no se puede deshacer.</p>
        </ConfirmDialog>
      )}
    </article>
  );
}
