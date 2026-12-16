/**
 * Estado de la configuración para el admin: qué funciones están listas según los secretos cargados y
 * qué pasó la última vez que se usaron. Nunca regresa el valor de un secreto.
 */
import type { ConfigCheck, TeamCatalogResponse, TeamExcelStatus } from '@cuadrochico/core';
import { calendarEnabled } from './calendar';
import { readCatalog } from './catalog';
import type { Env } from './env';
import { polotabEnabled, polotabStatus } from './polotab';
import { polotabOrdersEnabled, polotabOrdersStatus } from './polotabOrders';
import { staffList } from './staff';

const has = (v: string | undefined) => !!v?.trim();

const when = (iso: string) =>
  new Intl.DateTimeFormat('es-MX', {
    timeZone: 'America/Monterrey',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(iso));

function need(names: [string, string | undefined][]): string[] {
  return names.filter(([, v]) => !has(v)).map(([n]) => n);
}

async function lastEvent(db: D1Database, types: string[]) {
  return db
    .prepare(
      `SELECT type, detail, at FROM order_events WHERE type IN (${types.map(() => '?').join(', ')})
       ORDER BY id DESC LIMIT 1`,
    )
    .bind(...types)
    .first<{ type: string; detail: string; at: string }>();
}

export async function configChecks(env: Env): Promise<ConfigCheck[]> {
  const checks: ConfigCheck[] = [];
  const add = (c: ConfigCheck) => checks.push(c);

  const staff = staffList(env).length;
  add({
    key: 'staff',
    label: 'PINs del equipo',
    status: staff ? 'ok' : 'off',
    detail: staff ? `${staff} personas pueden entrar.` : 'Falta STAFF_PINS: nadie puede entrar con PIN.',
  });

  const transfer = need([
    ['TRANSFER_BANK', env.TRANSFER_BANK],
    ['TRANSFER_BENEFICIARY', env.TRANSFER_BENEFICIARY],
    ['TRANSFER_CLABE', env.TRANSFER_CLABE],
  ]);
  const clabeOk = /^\d{18}$/.test(env.TRANSFER_CLABE?.trim() ?? '');
  add({
    key: 'transfer',
    label: 'Transferencia',
    status: transfer.length ? 'off' : clabeOk ? 'ok' : 'warn',
    detail: transfer.length
      ? `No se ofrece. Falta: ${transfer.join(', ')}.`
      : clabeOk
        ? 'Se ofrece a los clientes.'
        : 'La CLABE no tiene 18 dígitos: revísala.',
  });

  const mp = need([
    ['MP_ACCESS_TOKEN', env.MP_ACCESS_TOKEN],
    ['MP_WEBHOOK_SECRET', env.MP_WEBHOOK_SECRET],
  ]);
  add({
    key: 'mercadopago',
    label: 'Mercado Pago',
    status: mp.length ? 'off' : 'ok',
    detail: mp.length ? `No se ofrece. Falta: ${mp.join(', ')}.` : 'Se ofrece a los clientes.',
  });

  const gmail = need([
    ['GMAIL_CLIENT_ID', env.GMAIL_CLIENT_ID],
    ['GMAIL_CLIENT_SECRET', env.GMAIL_CLIENT_SECRET],
    ['GMAIL_REFRESH_TOKEN', env.GMAIL_REFRESH_TOKEN],
  ]);
  const resend = has(env.RESEND_API_KEY) && has(env.MAIL_FROM);
  const last = await lastEvent(env.DB, ['email_sent', 'email_error']);
  const lastText = last
    ? last.type === 'email_sent'
      ? ` Último correo enviado: ${when(last.at)}.`
      : ` ⚠️ El último correo falló (${when(last.at)}): ${last.detail}`
    : '';
  if (!gmail.length)
    add({
      key: 'email',
      label: 'Correos a clientes',
      status: last?.type === 'email_error' ? 'warn' : has(env.MAIL_FROM) ? 'ok' : 'warn',
      detail: `Desde Gmail.${has(env.MAIL_FROM) ? '' : ' Falta MAIL_FROM (el nombre del remitente).'}${lastText}`,
    });
  else if (resend)
    add({
      key: 'email',
      label: 'Correos a clientes',
      status: last?.type === 'email_error' ? 'warn' : 'ok',
      detail: `Desde Resend.${lastText}`,
    });
  else
    add({
      key: 'email',
      label: 'Correos a clientes',
      status: 'off',
      detail:
        gmail.length < 3
          ? `No se mandan. Para Gmail falta: ${gmail.join(', ')}.`
          : 'No se mandan. Configura Gmail (GMAIL_*) o Resend (RESEND_API_KEY y MAIL_FROM).',
    });

  const tg = need([
    ['TELEGRAM_BOT_TOKEN', env.TELEGRAM_BOT_TOKEN],
    ['TELEGRAM_CHAT_ID', env.TELEGRAM_CHAT_ID],
  ]);
  add({
    key: 'telegram',
    label: 'Avisos al equipo (Telegram)',
    status: tg.length ? 'off' : 'ok',
    detail: tg.length
      ? `No llegan avisos. Falta: ${tg.join(', ')}.`
      : 'Llegan avisos de pedidos, pagos y comprobantes.',
  });

  const cal = await lastEvent(env.DB, ['calendar_synced', 'calendar_error']);
  add({
    key: 'calendar',
    label: 'Google Calendar',
    status: !calendarEnabled(env) ? 'off' : cal?.type === 'calendar_error' ? 'warn' : 'ok',
    detail: !calendarEnabled(env)
      ? 'Los pedidos no se agregan al calendario (falta GOOGLE_SERVICE_ACCOUNT_JSON o GOOGLE_CALENDAR_ID).'
      : cal?.type === 'calendar_error'
        ? `⚠️ El último intento falló (${when(cal.at)}): ${cal.detail}`
        : 'Los pedidos pagados se agregan al calendario.',
  });

  add({
    key: 'turnstile',
    label: 'Protección anti-robots',
    status: has(env.TURNSTILE_SECRET) ? 'ok' : 'warn',
    detail: has(env.TURNSTILE_SECRET)
      ? 'Activa en el formulario de pedido.'
      : 'Sin TURNSTILE_SECRET: cualquiera puede mandar pedidos automáticos.',
  });

  const excelRow = await env.DB.prepare("SELECT value_json FROM team_settings WHERE key = 'excel'").first<{
    value_json: string;
  }>();
  const excel = excelRow ? (JSON.parse(excelRow.value_json) as TeamExcelStatus) : null;
  add({
    key: 'excel',
    label: 'Precios de los Excel de Finanzas',
    status: !has(env.EXCEL_PRICES_CSV_URL) ? 'off' : !excel ? 'warn' : excel.problems.length ? 'warn' : 'ok',
    detail: !has(env.EXCEL_PRICES_CSV_URL)
      ? 'Falta EXCEL_PRICES_CSV_URL: los precios se editan a mano en la app.'
      : !excel
        ? 'Configurado, pero todavía no se ha leído (espera 15 minutos).'
        : `${excel.rows} precios leídos ${when(excel.lastSync)}${excel.problems.length ? `; ${excel.problems.length} filas con problemas (ver Costos → Precios del Excel)` : ''}.`,
  });

  const catalog: TeamCatalogResponse = await readCatalog(env.DB);
  const tabs = Object.values(catalog.tabs);
  const failing = tabs.filter((t) => t.error);
  add({
    key: 'catalog',
    label: 'Catálogo de la app del equipo (hoja)',
    status: !tabs.length ? 'warn' : failing.length ? 'warn' : 'ok',
    detail: !tabs.length
      ? 'Todavía no se ha leído (espera 15 minutos).'
      : failing.length
        ? `${failing.length} de ${tabs.length} pestañas fallan: ${failing.map((t) => `${t.key} (${t.error})`).join('; ')}.`
        : `${tabs.length} pestañas al día.`,
  });

  const pt = polotabEnabled(env) ? await polotabStatus(env.DB) : null;
  add({
    key: 'polotab',
    label: 'Precios de PoloTab',
    status: !polotabEnabled(env) ? 'off' : !pt?.okAt || pt.error || pt.problems.length ? 'warn' : 'ok',
    detail: !polotabEnabled(env)
      ? 'Falta POLOTAB_API_KEY: la tienda cobra los precios de menu.json.'
      : !pt
        ? 'Configurado, pero todavía no se ha leído (espera 15 minutos).'
        : !pt.okAt
          ? `Todavía no se ha podido leer: ${pt.error} La tienda cobra los precios de menu.json.`
          : pt.error
            ? `⚠️ La última lectura falló (${when(pt.triedAt ?? pt.okAt)}): ${pt.error} Sigue la lectura buena del ${when(pt.okAt)}.`
            : `Leídos del POS ${when(pt.okAt)}.${pt.problems.length ? ` ⚠️ Sin leer (sigue el precio anterior): ${pt.problems.join(' ')}` : ''}`,
  });

  const po = polotabOrdersEnabled(env) ? await polotabOrdersStatus(env.DB) : null;
  add({
    key: 'polotab_orders',
    label: 'Pedidos al POS',
    status: !po ? 'off' : po.errors.length ? 'warn' : 'ok',
    detail: !polotabEnabled(env)
      ? 'Falta POLOTAB_API_KEY.'
      : !po
        ? 'Apagado: los pedidos pagados no entran solos a PoloTab. Para prenderlo, POLOTAB_ORDERS = "on" en wrangler.jsonc.'
        : po.errors.length
          ? `⚠️ ${po.errors.map((e) => `${e.code}: ${e.error}`).join(' ')}`
          : `Prendido: ${po.sent} pedido(s) por entregar ya están en PoloTab. Entran como borrador y aparecen en el POS a la hora de apertura del día en que se preparan: el de la entrega, o el día anterior si son más de 24 bebidas o la entrega es en la primera hora después de abrir.`,
  });

  return checks;
}
