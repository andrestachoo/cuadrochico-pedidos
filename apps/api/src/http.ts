/**
 * Límite para toda llamada a otro servicio (Mercado Pago, Google, Telegram, PoloTab…). Sin él, un servicio que
 * no contesta deja colgada la petición del cliente o el cron hasta que Cloudflare la corta.
 */
export const FETCH_TIMEOUT_MS = 10_000;

/** Señal de corte para `fetch`: `fetch(url, { signal: timeout() })`. */
export const timeout = (ms = FETCH_TIMEOUT_MS) => AbortSignal.timeout(ms);
