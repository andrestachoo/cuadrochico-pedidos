import { alertError } from './alerts';
import { app, expireOverdue, remindMissingProofs, remindUpcomingOrders } from './app';
import { syncCatalog } from './catalog';
import type { Env } from './env';
import { syncExcelPrices } from './excel';
import { importFormEntries } from './inbox';
import { syncPolotabPrices } from './polotab';
import { syncPolotabOrders } from './polotabOrders';
import { DAILY_SUMMARY_CRON, sendDailySummary } from './summary';

export default {
  fetch: app.fetch,
  async scheduled(controller, env, ctx) {
    if (controller.cron === DAILY_SUMMARY_CRON) {
      ctx.waitUntil(
        sendDailySummary(env).then(
          () => undefined,
          async (err) => {
            console.error('resumen', err);
            await alertError(env, 'resumen diario', err);
          },
        ),
      );
      return;
    }
    ctx.waitUntil(
      expireOverdue(env)
        .then(() => remindMissingProofs(env))
        .then(() => remindUpcomingOrders(env))
        .then(
          () => undefined,
          async (err) => {
            console.error('cron', err);
            await alertError(env, 'cron de pedidos vencidos', err);
          },
        ),
    );
    // Independiente de lo anterior: si el Excel falla, los pedidos vencidos se procesan igual.
    ctx.waitUntil(
      syncExcelPrices(env).then(
        () => undefined,
        async (err) => {
          console.error('excel', err);
          await alertError(env, 'lectura del Excel de precios', err);
        },
      ),
    );
    // Una pestaña que falla no se avisa: conserva su última versión buena y la app muestra el motivo.
    ctx.waitUntil(
      syncCatalog(env).then(
        () => undefined,
        async (err) => {
          console.error('catalogo', err);
          await alertError(env, 'lectura del catálogo del equipo', err);
        },
      ),
    );
    // Si PoloTab no responde, la tienda sigue con la última lectura buena; el aviso sale a las 24 h.
    // Después, los pedidos al POS (los borradores se arman con la lectura más reciente).
    ctx.waitUntil(
      syncPolotabPrices(env)
        .then(
          () => undefined,
          async (err) => {
            console.error('polotab', err);
            await alertError(env, 'lectura de precios de PoloTab', err);
          },
        )
        .then(() => syncPolotabOrders(env))
        .then(
          () => undefined,
          async (err) => {
            console.error('polotab pedidos', err);
            await alertError(env, 'pedidos al POS de PoloTab', err);
          },
        ),
    );
    ctx.waitUntil(
      importFormEntries(env).then(
        () => undefined,
        async (err) => {
          console.error('buzon', err);
          await alertError(env, 'lectura del buzón del Google Form', err);
        },
      ),
    );
  },
} satisfies ExportedHandler<Env>;
