/**
 * Textos de los correos al cliente. Funciones puras: reciben el pedido y regresan asunto, texto y HTML.
 * La liga del pedido lleva el token de acceso, que solo existe al crearlo (en la base solo queda su huella).
 * Por eso solo el primer correo trae la liga; los avisos de cambio de estado remiten a ese correo.
 */
import {
  formatMXN,
  type OrderStatus,
  type PaymentInstructions,
  proofChannels,
  type Quote,
  type Settings,
  transferNextSteps,
} from '@cuadrochico/core';
import type { Mail } from './mail';
import type { OrderRow } from './orders';

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );

/** "sábado 12 de diciembre a las 10:30" a partir de la fecha y hora locales del pedido. */
export function formatSlot(date: string, time: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const day = new Intl.DateTimeFormat('es-MX', {
    timeZone: 'UTC',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1, 12)));
  return `${day} a las ${time}`;
}

/** Instante ISO en la hora del negocio: "miércoles 2 de diciembre a las 12:00". */
export function formatInstant(iso: string, timeZone: string): string {
  const d = new Date(iso);
  const day = new Intl.DateTimeFormat('es-MX', {
    timeZone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(d);
  const time = new Intl.DateTimeFormat('es-MX', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(d);
  return `${day} a las ${time}`;
}

const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? '';

function where(r: OrderRow, settings: Settings): string {
  return r.fulfillment_type === 'delivery'
    ? `Entrega en ${r.delivery_address}`
    : `Recoges en ${settings.fulfillment.pickup.address}`;
}

function contactLines(settings: Settings): string[] {
  const out: string[] = [];
  const wa = settings.contact.whatsapp.replace(/\D/g, '');
  if (wa) out.push(`WhatsApp: https://wa.me/${wa}`);
  if (settings.contact.instagram) out.push(`Instagram: https://instagram.com/${settings.contact.instagram}`);
  return out;
}

/** Un bloque del correo: párrafos de texto plano; las líneas que empiezan con http se vuelven ligas en HTML. */
type Block = { text: string } | { button: string; url: string };

function render(settings: Settings, blocks: Block[]): { text: string; html: string } {
  const footer = [settings.businessName, ...contactLines(settings)];
  const text = [
    ...blocks.map((b) => ('button' in b ? `${b.button}:\n${b.url}` : b.text)),
    '—',
    footer.join('\n'),
  ].join('\n\n');
  const para = (t: string) =>
    `<p style="margin:0 0 14px;line-height:1.5">${esc(t)
      .replace(/(https:\/\/\S+)/g, '<a href="$1" style="color:#1f5c4a">$1</a>')
      .replace(/\n/g, '<br>')}</p>`;
  const body = blocks
    .map((b) =>
      'button' in b
        ? `<p style="margin:20px 0"><a href="${esc(b.url)}" style="display:inline-block;background:#1f5c4a;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600">${esc(b.button)}</a></p>`
        : para(b.text),
    )
    .join('');
  const html = `<!doctype html><html lang="es-MX"><body style="margin:0;background:#f6f3ee"><div style="max-width:560px;margin:0 auto;padding:24px 20px;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:16px;color:#1d1d1b">${body}<hr style="border:0;border-top:1px solid #ddd;margin:24px 0"><div style="font-size:13px;color:#666">${footer.map(para).join('')}</div></div></body></html>`;
  return { text, html };
}

/** Primer correo: confirma lo que pidió, cómo pagar y la liga para seguir su pedido. */
export function orderCreatedMail(
  r: OrderRow,
  settings: Settings,
  orderUrl: string,
  payment: PaymentInstructions | null,
): Mail {
  const q = JSON.parse(r.quote_json) as Quote;
  const lines = q.lines
    .map((l) => {
      const extra = [l.variantLabel, ...l.options.map((o) => o.label)].filter(Boolean).join(', ');
      return `${l.qty} × ${l.name}${extra ? ` (${extra})` : ''}`;
    })
    .join('\n');
  const blocks: Block[] = [
    { text: `Hola, ${firstName(r.customer_name)}. Recibimos tu pedido ${r.code}.` },
    { text: `${formatSlot(r.slot_date, r.slot_time)}\n${where(r, settings)}` },
    { text: `${lines}\n\nTotal: ${formatMXN(r.total_cents)}` },
  ];
  if (payment?.method === 'transfer') {
    blocks.push({
      text: [
        `Transfiere ${formatMXN(payment.amountCents)}:`,
        `Banco: ${payment.bank}`,
        `A nombre de: ${payment.beneficiary}`,
        `CLABE: ${payment.clabe}`,
        `Concepto: ${payment.reference}`,
      ].join('\n'),
    });
    const steps = transferNextSteps(settings, {
      code: r.code,
      amount: formatMXN(payment.amountCents),
      deadline: formatInstant(r.expires_at ?? r.created_at, settings.timezone),
    });
    blocks.push({ text: `Qué sigue:\n${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}` });
    blocks.push(...proofButtons(settings, r.code));
  } else if (payment?.method === 'mercadopago')
    blocks.push({
      text: `Si no terminaste de pagar, puedes pagar ${formatMXN(payment.amountCents)} desde la liga de abajo.`,
    });
  blocks.push(
    { button: 'Ver mi pedido', url: orderUrl },
    {
      text: 'Con esa liga ves en qué va tu pedido y puedes cancelarlo si aún estás a tiempo. Guarda este correo.',
    },
  );
  return { to: r.customer_email, subject: `Tu pedido ${r.code} en Cuadrochico`, ...render(settings, blocks) };
}

/** Botones para mandar el comprobante (chat de Instagram y correo con el código ya escrito). */
function proofButtons(settings: Settings, code: string): Block[] {
  return proofChannels(settings, code).map((c) => ({ button: c.label, url: c.url }));
}

/** Recordatorio: el pedido por transferencia está por vencer y aún no llega el comprobante. */
export function proofReminderMail(r: OrderRow, settings: Settings): Mail {
  const where = [
    settings.contact.instagram ? `por Instagram a @${settings.contact.instagram}` : '',
    settings.contact.email ? `por correo a ${settings.contact.email}` : '',
  ].filter(Boolean);
  const deadline = formatInstant(r.expires_at ?? r.created_at, settings.timezone);
  const blocks: Block[] = [
    { text: `Hola, ${firstName(r.customer_name)}.` },
    {
      text: `Aún no recibimos el comprobante de tu transferencia de ${formatMXN(r.due_now_cents)} para el pedido ${r.code}. Tu pedido queda aceptado cuando lo revisemos.`,
    },
    {
      text: `Si ya transferiste, mándanos una captura del comprobante ${where.length ? where.join(' o ') : 'respondiendo este correo'} antes del ${deadline}. Si no llega a tiempo, el pedido vence y se libera el horario.`,
    },
    ...proofButtons(settings, r.code),
    { text: SEE_FIRST(r.code) },
  ];
  return {
    to: r.customer_email,
    subject: `Falta tu comprobante · pedido ${r.code}`,
    ...render(settings, blocks),
  };
}

const SEE_FIRST = (code: string) =>
  `Para ver el detalle, abre la liga del correo «Tu pedido ${code} en Cuadrochico».`;

/** Aviso de cambio de estado. null si ese cambio no se le avisa al cliente. */
export function statusMail(r: OrderRow, prev: OrderStatus, settings: Settings): Mail | null {
  if (r.status === prev) return null;
  const hi = { text: `Hola, ${firstName(r.customer_name)}.` };
  let subject: string;
  let blocks: Block[];
  switch (r.status) {
    case 'confirmed':
      if (prev !== 'pending_payment') return null;
      subject = `Recibimos tu pago · pedido ${r.code}`;
      blocks = [
        hi,
        {
          text: `${r.payment_method === 'transfer' ? 'Revisamos tu comprobante y recibimos' : 'Recibimos'} tu pago de ${formatMXN(r.paid_cents)}. Tu pedido ${r.code} quedó confirmado para el ${formatSlot(r.slot_date, r.slot_time)}.`,
        },
      ];
      if (r.paid_cents < r.total_cents)
        blocks.push({ text: `Te falta pagar ${formatMXN(r.total_cents - r.paid_cents)} al recibirlo.` });
      break;
    case 'ready':
      subject = `Tu pedido ${r.code} está listo`;
      blocks = [
        hi,
        {
          text:
            r.fulfillment_type === 'delivery'
              ? `Tu pedido ${r.code} está listo y sale pronto a ${r.delivery_address}.`
              : `Tu pedido ${r.code} está listo. Pasa por él a ${settings.fulfillment.pickup.address}.`,
        },
      ];
      if (r.paid_cents < r.total_cents)
        blocks.push({ text: `Pendiente por pagar: ${formatMXN(r.total_cents - r.paid_cents)}.` });
      break;
    case 'cancelled':
      subject = `Pedido ${r.code} cancelado`;
      blocks = [
        hi,
        { text: `Tu pedido ${r.code} del ${formatSlot(r.slot_date, r.slot_time)} quedó cancelado.` },
        ...(r.paid_cents > 0
          ? [{ text: 'Si te corresponde un reembolso, te lo devolvemos al mismo medio de pago.' }]
          : []),
      ];
      break;
    case 'expired':
      subject = `Pedido ${r.code} vencido`;
      blocks = [
        hi,
        {
          text: `No recibimos ${r.payment_method === 'transfer' ? 'el comprobante de pago' : 'el pago'} de tu pedido ${r.code} a tiempo, así que liberamos el lugar. Si todavía lo quieres, haz un pedido nuevo.`,
        },
      ];
      break;
    default:
      return null;
  }
  blocks.push({ text: SEE_FIRST(r.code) });
  return { to: r.customer_email, subject, ...render(settings, blocks) };
}
