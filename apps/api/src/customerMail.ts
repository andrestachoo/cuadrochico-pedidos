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
import { type OrderRow, refundCentsFor } from './orders';

/** Escapa texto para meterlo en HTML (lo que escribe el cliente o el equipo). */
export const esc = (s: string) =>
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
  | { card: { label: string; value: string; url?: string }[]; title?: string }
  | { receipt: ReceiptRow[]; title?: string }
  | { steps: readonly string[]; done: number };

/** Fila del recibo: concepto a la izquierda, importe alineado a la derecha. `strong` = renglón de total. */
type ReceiptRow = { label: string; value: string; strong?: boolean };

/** Los mismos pasos que la página del pedido. */
const STEPS = ['Recibido', 'Pagado', 'Listo', 'Entregado'] as const;
const STEPS_DONE: Partial<Record<OrderStatus, number>> = {
  pending_payment: 1,
  confirmed: 2,
  ready: 3,
  completed: 4,
};

const C = {
  ink: '#13293d',
  muted: '#4a5a6a',
  cream: '#f6f2ea',
  paper: '#fffdf8',
  line: '#e3dccf',
  accent: '#b4501c',
};
const HELP = '¿Dudas con tu pedido? Responde a este correo y te contestamos.';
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
  if ('steps' in b) return `Avance: ${b.steps.map((s, i) => (i < b.done ? `${s} ✓` : s)).join(' · ')}`;
  if ('receipt' in b)
    return [...(b.title ? [b.title] : []), ...b.receipt.map((r) => `${r.label}: ${r.value}`)].join('\n');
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

const cardTitle = (title?: string) =>
  title
    ? `<p style="margin:0 0 6px;font-weight:700;color:${C.accent};text-transform:uppercase;letter-spacing:.06em;font-size:12px">${esc(title)}</p>`
    : '';
const boxed = (inner: string) =>
  `<div style="background:${C.cream};border:1px solid ${C.line};border-radius:14px;padding:14px 16px;margin:18px 0">${inner}</div>`;

function stepsHtml(steps: readonly string[], done: number): string {
  const cells = steps
    .map((s, i) => {
      const ok = i < done;
      const dot = ok
        ? `<div style="width:26px;height:26px;line-height:26px;border-radius:50%;background:${C.ink};color:${C.cream};font-size:14px;font-weight:700;margin:0 auto">✓</div>`
        : `<div style="width:22px;height:22px;border-radius:50%;border:2px solid ${C.line};background:${C.paper};margin:0 auto"></div>`;
      return `<td style="text-align:center;vertical-align:top;padding:0 2px;width:${Math.floor(100 / steps.length)}%">${dot}<p style="margin:6px 0 0;font-size:12px;${ok ? `color:${C.ink};font-weight:700` : `color:${C.muted}`}">${esc(s)}</p></td>`;
    })
    .join('');
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;margin:4px 0 20px">${`<tr>${cells}</tr>`}</table>`;
}

function receiptHtml(rows: ReceiptRow[], title?: string): string {
  let ruled = false;
  const body = rows
    .map((r) => {
      // Una raya antes del primer total separa los productos de las cuentas.
      const rule = r.strong && !ruled ? `border-top:1px solid ${C.line};` : '';
      if (r.strong) ruled = true;
      const weight = r.strong ? 'font-weight:700;font-size:16px' : 'font-size:15px';
      return `<tr><td style="${rule}padding:6px 12px 6px 0;vertical-align:top;${weight}">${esc(r.label)}</td><td style="${rule}padding:6px 0;text-align:right;white-space:nowrap;vertical-align:top;${weight}">${esc(r.value)}</td></tr>`;
    })
    .join('');
  return boxed(
    `${cardTitle(title)}<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%">${body}</table>`,
  );
}

function blockHtml(b: Block): string {
  if ('steps' in b) return stepsHtml(b.steps, b.done);
  if ('receipt' in b) return receiptHtml(b.receipt, b.title);
  if ('button' in b)
    return `<p style="margin:20px 0 14px">${link(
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
    return boxed(
      `${cardTitle(b.title)}<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%">${rows}</table>`,
    );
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
  const base = ctx.baseUrl?.replace(/\/+$/, '') ?? null;
  const privacy = base ? `${base}/privacidad` : null;
  const text = [
    title,
    ...blocks.map(blockText),
    '—',
    HELP,
    [
      settings.businessName,
      address,
      ...contacts.map((c) => `${c.label}: ${c.url}`),
      ...(privacy ? [`Aviso de privacidad: ${privacy}`] : []),
    ].join('\n'),
  ].join('\n\n');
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
<p style="margin:18px 8px 0;text-align:center;font-size:14px;color:${C.muted};line-height:1.5">${esc(HELP)}</p>
<div style="text-align:center;padding:18px 10px 8px;font-size:13px;color:${C.muted};line-height:1.6">${vaso}<strong style="color:${C.ink}">${esc(settings.businessName)}</strong><br>${link(mapsUrl(address), address, `color:${C.muted}`)}${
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
  }${privacy ? `<p style="margin:14px 0 0;font-size:12px">${link(privacy, 'Aviso de privacidad', `color:${C.muted}`)}</p>` : ''}</div>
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
function orderButton(r: OrderRow, ctx: MailContext, secondary = false): Block {
  return ctx.orderUrl
    ? { button: 'Ver mi pedido', url: ctx.orderUrl, secondary }
    : { text: `Para ver el detalle, abre la liga del correo «Tu pedido ${r.code} en Cuadrochico».` };
}

/** Avance del pedido, igual que en su página. */
function progress(r: OrderRow): Block[] {
  const done = STEPS_DONE[r.status];
  return done ? [{ steps: STEPS, done }] : [];
}

/**
 * Recibo con lo que pidió y sus importes. `payments`: agrega lo pagado y lo que falta;
 * `dueNow`: lo que hay que pagar para apartar (primer correo).
 */
function receipt(r: OrderRow, opts: { payments?: boolean; dueNow?: boolean } = {}): Block {
  const q = JSON.parse(r.quote_json) as Quote;
  const rows: ReceiptRow[] = q.lines.map((l) => {
    const extra = [l.variantLabel, ...l.options.map((o) => o.label)].filter(Boolean).join(', ');
    return { label: `${l.qty} × ${l.name}${extra ? ` (${extra})` : ''}`, value: formatMXN(l.lineTotalCents) };
  });
  if (q.discountCents > 0 || q.deliveryFeeCents > 0)
    rows.push({ label: 'Subtotal', value: formatMXN(q.subtotalCents), strong: true });
  if (q.discountCents > 0)
    rows.push({
      label: `Descuento por volumen (${q.discountPercent}\u00a0%)`,
      value: `−${formatMXN(q.discountCents)}`,
    });
  if (q.deliveryFeeCents > 0) rows.push({ label: 'Envío', value: formatMXN(q.deliveryFeeCents) });
  rows.push({ label: 'Total', value: formatMXN(r.total_cents), strong: true });
  if (opts.dueNow && r.due_now_cents < r.total_cents)
    rows.push({ label: 'Anticipo para apartar', value: formatMXN(r.due_now_cents) });
  if (opts.payments) {
    const owes = Math.max(0, r.total_cents - r.paid_cents);
    rows.push(
      { label: 'Pagado', value: formatMXN(r.paid_cents) },
      { label: 'Por pagar', value: owes > 0 ? formatMXN(owes) : 'Liquidado ✓' },
    );
  }
  return { title: 'Tu pedido', receipt: rows };
}

/** Primer correo: confirma lo que pidió, cómo pagar y la liga para seguir su pedido. */
export function orderCreatedMail(
  r: OrderRow,
  settings: Settings,
  ctx: MailContext,
  payment: PaymentInstructions | null,
): Mail {
  const blocks: Block[] = [
    ...progress(r),
    {
      text: `Hola, ${firstName(r.customer_name)}. Recibimos tu pedido ${r.code}; aquí va el resumen. ${
        r.status === 'pending_payment'
          ? 'Tu horario queda apartado en cuanto recibamos tu pago.'
          : 'Ya quedó confirmado.'
      }`,
    },
    orderCard(r, settings),
    receipt(r, { dueNow: r.status === 'pending_payment' }),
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

/** Qué pasa con lo pagado al cancelar: la misma regla que aplica el servidor (ver refundCentsFor). */
function refundBlocks(r: OrderRow, settings: Settings): Block[] {
  if (r.paid_cents <= 0) return [];
  const refund = refundCentsFor(r, settings);
  const card: Block = {
    title: 'Tu dinero',
    receipt: [
      { label: 'Pagado', value: formatMXN(r.paid_cents) },
      { label: 'Reembolso', value: refund ? formatMXN(refund) : 'No aplica', strong: true },
    ],
  };
  if (!refund)
    return [
      card,
      {
        text: `Según nuestra política de cancelación, no aplica reembolso: la cancelación fue con menos de ${settings.cancellationHours} horas de anticipación o el pedido se hizo con menos de ese tiempo. Si tienes dudas, escríbenos.`,
      },
    ];
  return [
    card,
    {
      text:
        r.payment_method === 'mercadopago'
          ? `Te devolvemos ${formatMXN(refund)} al mismo medio con el que pagaste en Mercado Pago. Según tu banco, puede tardar unos días hábiles en verse reflejado.`
          : `Te devolvemos ${formatMXN(refund)} por transferencia. Te escribimos para confirmar la cuenta a la que te lo depositamos.`,
    },
  ];
}

/** Botón para volver a pedir (si sabemos la dirección del sitio). */
const reorder = (ctx: MailContext, label: string, secondary = false): Block[] =>
  ctx.baseUrl ? [{ button: label, url: ctx.baseUrl, secondary }] : [];

/** Saldo pendiente explicado para el día de la entrega. */
const balanceText = (r: OrderRow): Block[] => {
  const owes = r.total_cents - r.paid_cents;
  return owes > 0
    ? [
        {
          text: `Te falta pagar ${formatMXN(owes)}; lo liquidas al ${r.fulfillment_type === 'delivery' ? 'recibirlo' : 'recogerlo'}.`,
        },
      ]
    : [];
};

/**
 * Recibo cuando el equipo registra un pago sin cambiar el estado (p. ej. el resto al recoger o una
 * transferencia extra). null si lo pagado no subió o el pedido ya no está activo.
 */
export function paymentMail(
  r: OrderRow,
  prevPaidCents: number,
  settings: Settings,
  ctx: MailContext,
): Mail | null {
  const received = r.paid_cents - prevPaidCents;
  if (received <= 0 || r.status === 'cancelled' || r.status === 'expired') return null;
  const settled = r.paid_cents >= r.total_cents;
  const blocks: Block[] = [
    ...progress(r),
    { text: `Hola, ${firstName(r.customer_name)}.` },
    {
      text: `Registramos tu pago de ${formatMXN(received)} para el pedido ${r.code}. ${
        settled ? 'Tu pedido quedó liquidado. ¡Gracias!' : '¡Gracias!'
      }`,
    },
    receipt(r, { payments: true }),
    orderCard(r, settings),
    orderButton(r, ctx),
  ];
  return {
    to: r.customer_email,
    subject: `${settled ? 'Pedido liquidado' : 'Recibimos tu pago'} · pedido ${r.code}`,
    ...render(settings, ctx, settled ? '¡Pedido liquidado!' : 'Recibimos tu pago', blocks),
  };
}

/** Recordatorio de la entrega (ver needsSlotReminder): cuándo, dónde y cuánto falta pagar. */
export function slotReminderMail(
  r: OrderRow,
  settings: Settings,
  ctx: MailContext,
  day: 'hoy' | 'mañana' | null,
): Mail {
  const place = placeOf(r, settings);
  const delivery = r.fulfillment_type === 'delivery';
  const blocks: Block[] = [
    ...progress(r),
    { text: `Hola, ${firstName(r.customer_name)}.` },
    {
      text: delivery
        ? `Te recordamos que llevamos tu pedido ${r.code} el ${formatSlot(r.slot_date, r.slot_time)}. Ten a alguien listo para recibirlo.`
        : `Te recordamos que tu pedido ${r.code} estará listo el ${formatSlot(r.slot_date, r.slot_time)}. Aquí van los datos para recogerlo.`,
    },
    orderCard(r, settings),
    ...balanceText(r),
    ...(delivery ? [] : [{ button: 'Cómo llegar', url: mapsUrl(place.address) }]),
    { text: 'Si algo cambió, avísanos lo antes posible respondiendo este correo.' },
    orderButton(r, ctx),
  ];
  const when = day ? `es ${day}` : 'se acerca';
  return {
    to: r.customer_email,
    subject: `Tu pedido ${r.code} ${when}`,
    ...render(settings, ctx, `Tu pedido ${when}`, blocks),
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
  let subject: string;
  let title: string;
  let blocks: Block[];
  switch (r.status) {
    case 'confirmed':
      // También si el equipo rescata un pedido vencido porque el pago llegó tarde.
      if (prev !== 'pending_payment' && prev !== 'expired') return null;
      subject = `Recibimos tu pago · pedido ${r.code}`;
      title = '¡Pedido confirmado!';
      blocks = [
        ...progress(r),
        hi,
        {
          text: `${r.payment_method === 'transfer' ? 'Revisamos tu comprobante y recibimos' : 'Recibimos'} tu pago de ${formatMXN(r.paid_cents)}. Tu pedido quedó confirmado y tu horario, apartado.`,
        },
        orderCard(r, settings),
        receipt(r, { payments: true }),
        ...balanceText(r),
        { text: 'Un día antes te mandamos un recordatorio.' },
      ];
      break;
    case 'ready': {
      subject = `Tu pedido ${r.code} está listo`;
      title = '¡Tu pedido está listo!';
      const place = placeOf(r, settings);
      blocks = [
        ...progress(r),
        hi,
        {
          text:
            r.fulfillment_type === 'delivery'
              ? `Tu pedido ${r.code} está listo y sale pronto a tu dirección.`
              : `Tu pedido ${r.code} está listo. Ya puedes pasar por él.`,
        },
        orderCard(r, settings),
        ...balanceText(r),
      ];
      if (r.fulfillment_type !== 'delivery')
        blocks.push({ button: 'Cómo llegar', url: mapsUrl(place.address), secondary: true });
      break;
    }
    case 'completed': {
      subject = `Pedido ${r.code} entregado · ¡gracias!`;
      title = '¡Gracias por tu pedido!';
      blocks = [
        ...progress(r),
        hi,
        {
          text: `Entregamos tu pedido ${r.code}. Gracias por elegir Cuadrochico; esperamos que lo disfruten mucho.`,
        },
        receipt(r, { payments: true }),
      ];
      const ig = settings.contact.instagram;
      if (ig)
        blocks.push({
          text: `Si te gustó, compártelo y etiquétanos en Instagram (@${ig}): nos encanta ver nuestro café en tus reuniones.`,
        });
      if (ctx.baseUrl)
        blocks.push(
          { text: '¿Otra reunión en puerta? Haz tu próximo pedido cuando quieras.' },
          ...reorder(ctx, 'Hacer otro pedido'),
        );
      break;
    }
    case 'cancelled':
      subject = `Pedido ${r.code} cancelado`;
      title = 'Pedido cancelado';
      blocks = [
        hi,
        {
          text: `Tu pedido ${r.code} del ${formatSlot(r.slot_date, r.slot_time)} quedó cancelado y liberamos el horario.`,
        },
        ...refundBlocks(r, settings),
        ...reorder(ctx, 'Hacer otro pedido', true),
      ];
      break;
    case 'expired':
      subject = `Pedido ${r.code} vencido`;
      title = 'Tu pedido venció';
      blocks = [
        hi,
        {
          text: `No recibimos ${r.payment_method === 'transfer' ? 'el comprobante de pago' : 'el pago'} de tu pedido ${r.code} a tiempo, así que liberamos el lugar. Si todavía lo quieres, haz un pedido nuevo; si ya pagaste, respóndenos este correo con tu comprobante y lo revisamos.`,
        },
        ...reorder(ctx, 'Hacer un pedido nuevo'),
      ];
      break;
    default:
      return null;
  }
  // Si el correo ya invita a volver a pedir, ese es el botón principal y el del pedido queda secundario.
  const reorders = blocks.some((b) => 'button' in b && b.url === ctx.baseUrl && !b.secondary);
  blocks.push(orderButton(r, ctx, reorders));
  return { to: r.customer_email, subject, ...render(settings, ctx, title, blocks) };
}
