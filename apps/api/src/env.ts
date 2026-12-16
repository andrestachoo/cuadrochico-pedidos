import { defaultSettings, type Settings } from '@cuadrochico/core';
import type { Actor } from './staff';

/** Bindings y secretos del Worker. Todos los secretos son opcionales: si faltan, su función se desactiva. */
export interface Env {
  DB: D1Database;
  /** Archivos de apps/web/dist. No existe en pruebas ni si no se compiló la web. */
  ASSETS?: Fetcher;
  ADMIN_TOKEN?: string;
  /** Huellas PBKDF2 de los PINs del equipo (JSON). Ver src/staff.ts. */
  STAFF_PINS?: string;
  MP_ACCESS_TOKEN?: string;
  MP_WEBHOOK_SECRET?: string;
  TRANSFER_BANK?: string;
  TRANSFER_BENEFICIARY?: string;
  TRANSFER_CLABE?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  /**
   * Correos al cliente. Con los tres GMAIL_* se mandan desde la cuenta de Gmail que dio el permiso (gratis,
   * mientras no haya dominio); si no, con Resend (RESEND_API_KEY + MAIL_FROM de un dominio verificado).
   * MAIL_FROM: remitente, p. ej. "Cuadrochico <cuadrochicocafe@gmail.com>" o "Cuadrochico <pedidos@dominio.mx>".
   */
  GMAIL_CLIENT_ID?: string;
  GMAIL_CLIENT_SECRET?: string;
  GMAIL_REFRESH_TOKEN?: string;
  RESEND_API_KEY?: string;
  MAIL_FROM?: string;
  /** Opcional: a dónde llegan las respuestas del cliente. */
  MAIL_REPLY_TO?: string;
  TURNSTILE_SECRET?: string;
  /** Pestaña App de cada Excel (Finanzas CC, Finanzas Cocina) publicada como CSV, separadas por espacio o coma. */
  EXCEL_PRICES_CSV_URL?: string;
  /** Respuestas del Google Form del buzón (CSV publicado). Mientras haya celulares con la versión anterior, el cron las importa. */
  TEAM_INBOX_FORM_CSV_URL?: string;
  GOOGLE_SERVICE_ACCOUNT_JSON?: string;
  /** Dirección pública del sitio (wrangler.jsonc). Para las ligas y el logo de los correos que manda el cron. */
  PUBLIC_URL?: string;
  GOOGLE_CALENDAR_ID?: string;
  /** Llave de API de PoloTab (de cuenta). Con ella, los precios de mayoreo se leen del POS. Ver src/polotab.ts. */
  POLOTAB_API_KEY?: string;
  /** Opcional: sucursal de PoloTab. Si falta, la de packages/core/data/polotab-map.json. */
  POLOTAB_RESTAURANT_ID?: string;
  /**
   * "on": los pedidos pagados entran solos al POS (src/polotabOrders.ts). Cualquier otro valor lo apaga.
   * Va en wrangler.jsonc, no es secreto.
   */
  POLOTAB_ORDERS?: string;
}

export type AppEnv = { Bindings: Env; Variables: { actor: Actor } };

/**
 * Configuración efectiva: la de core más los secretos. Los datos bancarios de settings.json son
 * marcadores ("POR CONFIGURAR"); los reales vienen de secretos. Sin ellos, el método se reporta desactivado.
 */
export function settingsFor(env: Env): Settings {
  const s = defaultSettings;
  const bank = env.TRANSFER_BANK?.trim();
  const beneficiary = env.TRANSFER_BENEFICIARY?.trim();
  const clabe = env.TRANSFER_CLABE?.trim();
  return {
    ...s,
    payments: {
      transfer: {
        enabled: s.payments.transfer.enabled && !!bank && !!beneficiary && !!clabe,
        bank: bank ?? '',
        beneficiary: beneficiary ?? '',
        clabe: clabe ?? '',
        proofLeadHours: s.payments.transfer.proofLeadHours,
      },
      mercadopago: {
        enabled: s.payments.mercadopago.enabled && !!env.MP_ACCESS_TOKEN && !!env.MP_WEBHOOK_SECRET,
      },
    },
  };
}
