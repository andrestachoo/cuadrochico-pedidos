/**
 * Textos de los correos al cliente. Funciones puras: reciben el pedido y regresan asunto, texto y HTML.
 * La liga del pedido la arma quien llama (ver orderLink.ts); si falta, el correo remite al primer correo.
 */
import {
  formatMXN,
  mapsUrl,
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

/** Dirección de entrega o de recolección del pedido. */
function placeOf(r: OrderRow, settings: Settings): { label: string; address: string } {
  return r.fulfillment_type === 'delivery'
    ? { label: 'Entrega en', address: r.delivery_address ?? '' }
    : { label: 'Recoges en', address: settings.fulfillment.pickup.address };
}

/** Liga del pedido y dirección pública del sitio (para el logo). Cualquiera puede faltar. */
export interface MailContext {
  orderUrl: string | null;
  baseUrl: string | null;
}

/**
 * Un bloque del correo. `text`: párrafo (las ligas https se vuelven clicables). `button`: botón (`kind`
 * secundario = solo borde). `card`: recuadro con filas etiqueta/valor; un valor con `url` es liga.
 */
type Block =
  | { text: string }
  | { button: string; url: string; secondary?: boolean }
  | { card: { label: string; value: string; url?: string }[]; title?: string };

const C = {
  ink: '#13293d',
  muted: '#4a5a6a',
  cream: '#f6f2ea',
  paper: '#fffdf8',
  line: '#e3dccf',
  accent: '#b4501c',
};
const FONT = "font-family:'Helvetica Neue',Helvetica,Arial,sans-serif";

function contactLinks(settings: Settings): { label: string; url: string }[] {
  const out: { label: string; url: string }[] = [];
  const { instagram, email, whatsapp } = settings.contact;
  if (instagram) out.push({ label: `📸 @${instagram}`, url: `https://instagram.com/${instagram}` });
  const wa = whatsapp.replace(/\D/g, '');
  if (wa) out.push({ label: '💬 WhatsApp', url: `https://wa.me/${wa}` });
  if (email) out.push({ label: `✉️ ${email}`, url: `mailto:${email}` });
  return out;
}

const link = (url: string, label: string, style = `color:${C.ink}`) =>
  `<a href="${esc(url)}" style="${style}">${esc(label)}</a>`;

function blockText(b: Block): string {
  if ('button' in b) return `${b.button}:\n${b.url}`;
  if ('card' in b)
    return [
      ...(b.title ? [b.title] : []),
      ...b.card.map(
        (r) =>
          `${r.label}${r.label.endsWith('×') ? ' ' : ': '}${r.value}${r.url && !r.url.startsWith('mailto:') ? ` (${r.url})` : ''}`,
      ),
    ].join('\n');
  return b.text;
}

function blockHtml(b: Block): string {
  if ('button' in b)
    return `<p style="margin:22px 0 6px">${link(
      b.url,
      b.button,
      b.secondary
        ? `display:inline-block;border:2px solid ${C.ink};color:${C.ink};text-decoration:none;padding:10px 20px;border-radius:999px;font-weight:700`
        : `display:inline-block;background:${C.ink};color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:700`,
    )}</p>`;
  if ('card' in b) {
    const rows = b.card
      .map(
        (r) =>
          `<tr><td style="padding:6px 12px 6px 0;color:${C.muted};font-size:14px;vertical-align:top;white-space:nowrap">${esc(r.label)}</td><td style="padding:6px 0;font-size:15px;vertical-align:top">${
            r.url
              ? link(r.url, r.value, `color:${C.ink};font-weight:600`)
              : `<strong>${esc(r.value).replace(/\n/g, '<br>')}</strong>`
          }</td></tr>`,
      )
      .join('');
    return `<div style="background:${C.cream};border:1px solid ${C.line};border-radius:14px;padding:14px 16px;margin:18px 0">${
      b.title
        ? `<p style="margin:0 0 6px;font-weight:700;color:${C.accent};text-transform:uppercase;letter-spacing:.06em;font-size:12px">${esc(b.title)}</p>`
        : ''
    }<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%">${rows}</table></div>`;
  }
  return `<p style="margin:0 0 14px;line-height:1.55">${esc(b.text)
    .replace(/(https:\/\/\S+)/g, `<a href="$1" style="color:${C.ink}">$1</a>`)
    .replace(/\n/g, '<br>')}</p>`;
}

function render(
  settings: Settings,
  ctx: MailContext,
  title: string,
  blocks: Block[],
): { text: string; html: string } {
  const address = settings.fulfillment.pickup.address;
  const contacts = contactLinks(settings);
  const text = [
    title,
    ...blocks.map(blockText),
    '—',
    [settings.businessName, address, ...contacts.map((c) => `${c.label}: ${c.url}`)].join('\n'),
  ].join('\n\n');
  const base = ctx.baseUrl?.replace(/\/+$/, '') ?? null;
  const logo = base
    ? `<a href="${esc(base)}"><img src="${esc(base)}/email/logo.png" width="200" alt="Cuadrochico" style="display:block;border:0;width:200px;height:auto;margin:0 auto"></a>`
    : `<p style="margin:0;color:${C.cream};font-size:22px;font-weight:700;text-align:center">Cuadrochico</p>`;
  const vaso = base
    ? `<img src="${esc(base)}/email/vaso.png" width="28" alt="" style="display:block;border:0;width:28px;height:auto;margin:0 auto 8px">`
    : '';
  const preheader =
    blocks.find((b): b is { text: string } => 'text' in b && !b.text.startsWith('Hola'))?.text ?? title;
  const html = `<!doctype html><html lang="es-MX"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(title)}</title></head><body style="margin:0;padding:0;background:${C.cream}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader.slice(0, 140))}</div>
<div style="max-width:560px;margin:0 auto;padding:20px 12px;${FONT};font-size:16px;color:${C.ink}">
<div style="background:${C.ink};border-radius:18px 18px 0 0;padding:26px 20px 22px">${logo}<p style="margin:10px 0 0;text-align:center;color:${C.cream};font-size:13px;letter-spacing:.12em;text-transform:uppercase">Pedidos de mayoreo · todo frío</p></div>
<div style="background:${C.paper};border:1px solid ${C.line};border-top:0;border-radius:0 0 18px 18px;padding:26px 22px 22px">
<h1 style="margin:0 0 16px;font-size:24px;line-height:1.25;font-family:Georgia,'Times New Roman',serif;color:${C.ink}">${esc(title)}</h1>
${blocks.map(blockHtml).join('')}
</div>
<div style="text-align:center;padding:22px 10px 8px;font-size:13px;color:${C.muted};line-height:1.6">${vaso}<strong style="color:${C.ink}">${esc(settings.businessName)}</strong><br>${link(mapsUrl(address), address, `color:${C.muted}`)}${
    contacts.length
      ? `<p style="margin:14px 0 4px;font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:${C.muted}">Síguenos y escríbenos</p><p style="margin:0">${contacts
          .map((c) =>
            link(
              c.url,
              c.label,
              `display:inline-block;margin:4px 3px;padding:7px 14px;border-radius:999px;background:${C.ink};color:${C.cream};text-decoration:none;font-weight:600;font-size:13px`,
            ),
          )
          .join('')}</p>`
      : ''
  }</div>
</div></body></html>`;
  return { text, html };
}

/** Recuadro con el resumen del pedido: código, fecha y lugar (con liga a Google Maps). */
function orderCard(r: OrderRow, settings: Settings, title?: string): Block {
  const place = placeOf(r, settings);
  return {
    title,
    card: [
      { label: 'Pedido', value: r.code },
      { label: 'Cuándo', value: formatSlot(r.slot_date, r.slot_time) },
      { label: place.label, value: place.address, url: mapsUrl(place.address) },
    ],
  };
}

/** Botón al pedido; si no hay liga (pedidos viejos), dice dónde encontrarla. */
function orderButton(r: OrderRow, ctx: MailContext): Block {
  return ctx.orderUrl
    ? { button: 'Ver mi pedido', url: ctx.orderUrl }
    : { text: `Para ver el detalle, abre la liga del correo «Tu pedido ${r.code} en Cuadrochico».` };
}

/** Primer correo: confirma lo que pidió, cómo pagar y la liga para seguir su pedido. */
export function orderCreatedMail(
  r: OrderRow,
  settings: Settings,
  ctx: MailContext,
  payment: PaymentInstructions | null,
): Mail {
  const q = JSON.parse(r.quote_json) as Quote;
  const lines = q.lines.map((l) => {
    const extra = [l.variantLabel, ...l.options.map((o) => o.label)].filter(Boolean).join(', ');
    return { label: `${l.qty} ×`, value: `${l.name}${extra ? ` (${extra})` : ''}` };
  });
  const blocks: Block[] = [
    { text: `Hola, ${firstName(r.customer_name)}. Recibimos tu pedido; aquí va el resumen.` },
    orderCard(r, settings),
    { title: 'Lo que pediste', card: [...lines, { label: 'Total', value: formatMXN(r.total_cents) }] },
  ];
  if (payment?.method === 'transfer') {
    blocks.push({
      title: `Transfiere ${formatMXN(payment.amountCents)}`,
      card: [
        { label: 'Banco', value: payment.bank },
        { label: 'A nombre de', value: payment.beneficiary },
        { label: 'CLABE', value: payment.clabe },
        { label: 'Concepto', value: payment.reference },
      ],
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
      text: `Si no terminaste de pagar, puedes pagar ${formatMXN(payment.amountCents)} desde la página de tu pedido.`,
    });
  blocks.push(orderButton(r, ctx), {
    text: 'Con esa liga ves en qué va tu pedido y puedes cancelarlo si aún estás a tiempo.',
  });
  return {
    to: r.customer_email,
    subject: `Tu pedido ${r.code} en Cuadrochico`,
    ...render(settings, ctx, '¡Gracias por tu pedido!', blocks),
  };
}

/** Botones para mandar el comprobante (chat de Instagram y correo con el código ya escrito). */
function proofButtons(settings: Settings, code: string): Block[] {
  return proofChannels(settings, code).map((c, i) => ({ button: c.label, url: c.url, secondary: i > 0 }));
}

/** Recordatorio: el pedido por transferencia está por vencer y aún no llega el comprobante. */
export function proofReminderMail(r: OrderRow, settings: Settings, ctx: MailContext): Mail {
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
    orderCard(r, settings),
    orderButton(r, ctx),
  ];
  return {
    to: r.customer_email,
    subject: `Falta tu comprobante · pedido ${r.code}`,
    ...render(settings, ctx, 'Falta tu comprobante', blocks),
  };
}

/** Aviso de cambio de estado. null si ese cambio no se le avisa al cliente. */
export function statusMail(
  r: OrderRow,
  prev: OrderStatus,
  settings: Settings,
  ctx: MailContext,
): Mail | null {
  if (r.status === prev) return null;
  const hi = { text: `Hola, ${firstName(r.customer_name)}.` };
  const owes = r.total_cents - r.paid_cents;
  let subject: string;
  let title: string;
  let blocks: Block[];
  switch (r.status) {
    case 'confirmed':
      if (prev !== 'pending_payment') return null;
      subject = `Recibimos tu pago · pedido ${r.code}`;
      title = '¡Pedido confirmado!';
      blocks = [
        hi,
        {
          text: `${r.payment_method === 'transfer' ? 'Revisamos tu comprobante y recibimos' : 'Recibimos'} tu pago de ${formatMXN(r.paid_cents)}. Tu pedido quedó confirmado.`,
        },
        orderCard(r, settings),
      ];
      if (owes > 0) blocks.push({ text: `Te falta pagar ${formatMXN(owes)} al recibirlo.` });
      break;
    case 'ready': {
      subject = `Tu pedido ${r.code} está listo`;
      title = '¡Tu pedido está listo!';
      const place = placeOf(r, settings);
      blocks = [
        hi,
        {
          text:
            r.fulfillment_type === 'delivery'
              ? `Tu pedido ${r.code} está listo y sale pronto a tu dirección.`
              : `Tu pedido ${r.code} está listo. Ya puedes pasar por él.`,
        },
        orderCard(r, settings),
      ];
      if (r.fulfillment_type !== 'delivery')
        blocks.push({ button: 'Cómo llegar', url: mapsUrl(place.address), secondary: true });
      if (owes > 0) blocks.push({ text: `Pendiente por pagar: ${formatMXN(owes)}.` });
      break;
    }
    case 'cancelled':
      subject = `Pedido ${r.code} cancelado`;
      title = 'Pedido cancelado';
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
      title = 'Tu pedido venció';
      blocks = [
        hi,
        {
          text: `No recibimos ${r.payment_method === 'transfer' ? 'el comprobante de pago' : 'el pago'} de tu pedido ${r.code} a tiempo, así que liberamos el lugar. Si todavía lo quieres, haz un pedido nuevo.`,
        },
      ];
      if (ctx.baseUrl) blocks.push({ button: 'Hacer un pedido nuevo', url: ctx.baseUrl });
      break;
    default:
      return null;
  }
  blocks.push(orderButton(r, ctx));
  return { to: r.customer_email, subject, ...render(settings, ctx, title, blocks) };
}
