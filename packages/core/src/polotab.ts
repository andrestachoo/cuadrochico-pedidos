/**
 * PoloTab (el POS) es la fuente del precio de cada bebida y opción de mayoreo. Aquí, sin red ni D1:
 * - el mapa de equivalencias entre menu.json y el catálogo de PoloTab (`data/polotab-map.json`);
 * - leer los precios del menú expandido del canal POS (`GET /menus/v1/channels/{id}/menus`);
 * - conservar la última versión buena de lo que no se pudo leer;
 * - aplicar esos precios al menú de la tienda y describir qué cambió.
 * PoloTab maneja pesos con decimales; aquí todo sale en centavos enteros.
 */
import { z } from 'zod';
import { formatMXN, type Quote } from './pricing';
import { addDays, slotsFor, weekdayOf, zonedToUtc } from './schedule';
import type { Menu, PaymentMethod, Settings } from './schema';
import { dayLabel } from './summary';

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'UUID');

export const PolotabMapSchema = z.object({
  restaurantId: uuid,
  /** Canal de PoloTab del que se leen los precios (el del POS). */
  channelId: uuid,
  /** Nota que lleva todo pedido de mayoreo al mandarse a PoloTab. */
  orderNote: z.string().default(''),
  /** Por id de bebida de menu.json. */
  items: z.record(
    z.string(),
    z.object({
      name: z.string().min(1),
      itemId: uuid,
      menuId: uuid,
      taxId: uuid,
      /** Comentario en la línea del pedido en el POS (p. ej. «con cold brew en lugar de espresso»). */
      lineNote: z.string().default(''),
      /** Elecciones obligatorias en el POS que la tienda no pregunta (Frío/Caliente, Grano). */
      requiredDefaults: z
        .array(z.object({ group: z.string(), modifierGroupId: uuid, itemId: uuid, option: z.string() }))
        .default([]),
    }),
  ),
  /** Por id de grupo de menu.json. Una opción que no aparece aquí conserva su precio de menu.json. */
  modifierGroups: z.record(
    z.string(),
    z.object({
      name: z.string(),
      modifierGroupId: uuid,
      options: z.record(z.string(), z.object({ name: z.string(), itemId: uuid })),
    }),
  ),
});
export type PolotabMap = z.infer<typeof PolotabMapSchema>;

export interface PolotabPrice {
  cents: number;
  /** Id del precio en PoloTab: cambia cuando se edita el precio. Se usa al mandar pedidos. */
  priceId: string;
  /** Impuesto de la opción en PoloTab (las bebidas lo traen en el mapa). Lecturas viejas no lo tienen. */
  taxId?: string;
}

/** Precios vigentes por id de menu.json. */
export interface PolotabPrices {
  items: Record<string, PolotabPrice>;
  options: Record<string, Record<string, PolotabPrice>>;
  /** Elecciones obligatorias del POS (Frío, Tolva), por `extraKey`. Lecturas viejas no las tienen. */
  extras?: Record<string, PolotabPrice>;
}

/** Llave de una elección obligatoria del POS en `PolotabPrices.extras`. */
export const extraKey = (d: { modifierGroupId: string; itemId: string }) =>
  `${d.modifierGroupId}/${d.itemId}`;

// ---------- Lectura del menú expandido (solo los campos que usamos; el resto se ignora)

const PriceSchema = z.object({
  id: z.string(),
  amount: z.number(),
  ownerType: z.string().nullish(),
  channelId: z.string().nullish(),
  contextId: z.string().nullish(),
  deletedAt: z.string().nullish(),
});
type RawPrice = z.infer<typeof PriceSchema>;
const ModifierItemSchema = z.object({
  id: z.string(),
  taxId: z.string().nullish(),
  prices: z.array(PriceSchema).nullish(),
});
const GroupSchema = z.object({ id: z.string(), modifierItems: z.array(ModifierItemSchema).nullish() });
const ItemSchema = z.object({
  id: z.string(),
  prices: z.array(PriceSchema).nullish(),
  modifierGroups: z.array(GroupSchema).nullish(),
});
const ExpandedMenusSchema = z.array(
  z.object({
    id: z.string(),
    items: z.array(ItemSchema).nullish(),
    modifierGroups: z.array(GroupSchema).nullish(),
  }),
);

/**
 * El precio que aplica: sin borrar; del canal antes que el genérico; de la sucursal antes que el de la cadena;
 * y, para una opción, el de su grupo antes que el general.
 */
export function pickPolotabPrice(
  prices: readonly RawPrice[] | null | undefined,
  channelId: string,
  contextId: string | null = null,
): RawPrice | null {
  const live = (prices ?? []).filter((p) => !p.deletedAt && (!p.channelId || p.channelId === channelId));
  const score = (p: RawPrice) =>
    (p.channelId === channelId ? 4 : 0) +
    (p.ownerType === 'restaurant' ? 2 : 0) +
    (contextId && p.contextId === contextId ? 1 : 0) -
    (p.contextId && p.contextId !== contextId ? 8 : 0);
  const best = [...live].sort((a, b) => score(b) - score(a))[0];
  return best && score(best) >= 0 ? best : null;
}

const toCents = (amount: number) => Math.round(amount * 100);

export type PolotabExtract = { prices: PolotabPrices; problems: string[] } | { error: string };

/**
 * Lee del menú expandido el precio de cada bebida y opción del mapa. Lo que no se encuentra o llega sin
 * precio válido queda fuera de `prices` y se explica en `problems` (en español, para el equipo).
 */
export function extractPolotabPrices(raw: unknown, map: PolotabMap): PolotabExtract {
  const parsed = ExpandedMenusSchema.safeParse(raw);
  if (!parsed.success) return { error: 'PoloTab respondió algo que no es un menú.' };
  const menus = parsed.data;
  const items = menus.flatMap((m) => (m.items ?? []).map((it) => ({ menuId: m.id, it })));
  if (!items.length) return { error: 'El menú del canal de PoloTab llegó vacío.' };

  const groups = new Map<string, z.infer<typeof GroupSchema>>();
  const addGroup = (g: z.infer<typeof GroupSchema>) => {
    if ((g.modifierItems?.length ?? 0) > (groups.get(g.id)?.modifierItems?.length ?? 0)) groups.set(g.id, g);
  };
  for (const m of menus) for (const g of m.modifierGroups ?? []) addGroup(g);
  for (const { it } of items) for (const g of it.modifierGroups ?? []) addGroup(g);

  const extras: Record<string, PolotabPrice> = {};
  const prices: PolotabPrices = { items: {}, options: {}, extras };
  const problems: string[] = [];
  const triedExtras = new Set<string>();
  const priced = (p: RawPrice, taxId: string | null | undefined): PolotabPrice => ({
    cents: toCents(p.amount),
    priceId: p.id,
    ...(taxId ? { taxId } : {}),
  });

  for (const [key, ref] of Object.entries(map.items)) {
    const found =
      items.find((x) => x.it.id === ref.itemId && x.menuId === ref.menuId) ??
      items.find((x) => x.it.id === ref.itemId);
    if (!found) {
      problems.push(`«${ref.name}» ya no está en el menú del POS de PoloTab.`);
      continue;
    }
    const p = pickPolotabPrice(found.it.prices, map.channelId);
    if (!p || !Number.isFinite(p.amount) || p.amount <= 0) {
      problems.push(`«${ref.name}» no tiene un precio válido en PoloTab.`);
      continue;
    }
    prices.items[key] = { cents: toCents(p.amount), priceId: p.id };

    for (const d of ref.requiredDefaults) {
      const k = extraKey(d);
      if (triedExtras.has(k)) continue;
      triedExtras.add(k);
      const mi = groups.get(d.modifierGroupId)?.modifierItems?.find((x) => x.id === d.itemId);
      const dp = mi && pickPolotabPrice(mi.prices, map.channelId, d.modifierGroupId);
      if (!mi || !dp || !Number.isFinite(dp.amount) || dp.amount < 0) {
        problems.push(`La elección «${d.option}» (${d.group}) ya no está en PoloTab o no tiene precio.`);
        continue;
      }
      extras[k] = priced(dp, mi.taxId);
    }
  }

  for (const [groupKey, gref] of Object.entries(map.modifierGroups)) {
    const group = groups.get(gref.modifierGroupId);
    const out: Record<string, PolotabPrice> = {};
    for (const [optKey, oref] of Object.entries(gref.options)) {
      const mi = group?.modifierItems?.find((x) => x.id === oref.itemId);
      if (!mi) {
        problems.push(`La opción «${oref.name}» ya no está en el grupo «${gref.name}» de PoloTab.`);
        continue;
      }
      const p = pickPolotabPrice(mi.prices, map.channelId, gref.modifierGroupId);
      if (!p || !Number.isFinite(p.amount) || p.amount < 0) {
        problems.push(`La opción «${oref.name}» (${gref.name}) no tiene un precio válido en PoloTab.`);
        continue;
      }
      out[optKey] = priced(p, mi.taxId);
    }
    prices.options[groupKey] = out;
  }
  return { prices, problems };
}

/**
 * Lo recién leído manda; lo que esta vez no se pudo leer conserva el precio de la última lectura buena.
 * Solo se guarda lo que sigue en el mapa.
 */
export function mergePolotabPrices(
  prev: PolotabPrices | null,
  next: PolotabPrices,
  map: PolotabMap,
): PolotabPrices {
  const out: PolotabPrices = { items: {}, options: {} };
  for (const key of Object.keys(map.items)) {
    const p = next.items[key] ?? prev?.items[key];
    if (p) out.items[key] = p;
  }
  for (const [g, gref] of Object.entries(map.modifierGroups)) {
    const opts: Record<string, PolotabPrice> = {};
    for (const o of Object.keys(gref.options)) {
      const p = next.options[g]?.[o] ?? prev?.options[g]?.[o];
      if (p) opts[o] = p;
    }
    out.options[g] = opts;
  }
  const extras: Record<string, PolotabPrice> = {};
  for (const ref of Object.values(map.items))
    for (const d of ref.requiredDefaults) {
      const k = extraKey(d);
      const p = next.extras?.[k] ?? prev?.extras?.[k];
      if (p) extras[k] = p;
    }
  out.extras = extras;
  return out;
}

/**
 * El menú de la tienda con los precios de PoloTab. Sin precios (nunca se ha leído o PoloTab está apagado)
 * queda igual. Una bebida con más de una variante no se toca: el mapa es por bebida, no por variante.
 */
export function applyPolotabPrices(menu: Menu, prices: PolotabPrices | null): Menu {
  if (!prices) return menu;
  return {
    ...menu,
    items: menu.items.map((item) => {
      const p = prices.items[item.id];
      if (!p || item.variants.length !== 1) return item;
      return { ...item, variants: item.variants.map((v) => ({ ...v, priceCents: p.cents })) };
    }),
    modifierGroups: menu.modifierGroups.map((g) => {
      const opts = prices.options[g.id];
      if (!opts) return g;
      return {
        ...g,
        options: g.options.map((o) => {
          const p = opts[o.id];
          return p ? { ...o, priceCents: p.cents } : o;
        }),
      };
    }),
  };
}

/** Qué precios de la tienda cambiaron entre dos menús, en español («Matcha Latte: $85 → $90»). */
export function menuPriceChanges(before: Menu, after: Menu): string[] {
  const out: string[] = [];
  for (const item of after.items) {
    const old = before.items.find((i) => i.id === item.id);
    item.variants.forEach((v, i) => {
      const was = old?.variants.find((x) => x.id === v.id) ?? old?.variants[i];
      if (was && was.priceCents !== v.priceCents) {
        const name = item.variants.length > 1 ? `${item.name} (${v.label})` : item.name;
        out.push(`${name}: ${formatMXN(was.priceCents)} → ${formatMXN(v.priceCents)}`);
      }
    });
  }
  for (const g of after.modifierGroups) {
    const old = before.modifierGroups.find((x) => x.id === g.id);
    for (const o of g.options) {
      const was = old?.options.find((x) => x.id === o.id);
      if (was && was.priceCents !== o.priceCents)
        out.push(`${g.name} ${o.label}: ${formatMXN(was.priceCents)} → ${formatMXN(o.priceCents)}`);
    }
  }
  return out;
}

// ---------- Pedidos de mayoreo → PoloTab

/**
 * UUID v4 estable a partir de la semilla del pedido (un UUID al azar que se guarda una vez) y una llave
 * («line:0», «payment»…). Así cada reintento manda los mismos ids sin guardar uno por línea, y PoloTab
 * actualiza en vez de duplicar.
 */
export function derivedUuid(seed: string, key: string): string {
  const str = `${seed}|${key}`;
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let i = 0; i < str.length; i++) {
    const k = str.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;
  const hex = [h1, h2, h3, h4].map((h) => (h >>> 0).toString(16).padStart(8, '0')).join('');
  const variant = ((Number.parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Lo que hace falta de nuestro pedido para mandarlo al POS. */
export interface PolotabOrderInput {
  code: string;
  /** Id del pedido en PoloTab (UUID v4 que se genera una vez); también es la semilla de los demás ids. */
  polotabId: string;
  customerName: string;
  customerPhone: string;
  notes: string;
  fulfillment: 'pickup' | 'delivery';
  deliveryAddress: string;
  deliveryReferences: string;
  slot: { date: string; time: string };
  quote: Pick<Quote, 'lines' | 'drinks' | 'subtotalCents' | 'discountPercent' | 'totalCents'>;
  paidCents: number;
  paymentMethod: PaymentMethod;
  mpPaymentId: string | null;
}

interface PosModifier {
  id: string;
  itemId: string;
  priceId: string;
  taxId: string;
  modifierGroupId: string;
  quantity: number;
}

export interface PolotabOrderBody {
  id: string;
  type: 'takeout' | 'delivery';
  status: 'draft';
  customerName: string;
  customerCount: number;
  externalOrderReference: string;
  notes: string;
  estimatedPickupAt: string;
  finishedAt: null;
  metadata: { source: string; code: string };
  orderItems: {
    id: string;
    itemId: string;
    menuId: string;
    priceId: string;
    taxId: string;
    quantity: number;
    status: 'in_cart';
    note: { content: string } | null;
    orderItemModifiers: PosModifier[];
  }[];
  discounts: { id: string; type: 'fixed'; amount: number; description: string }[];
  payments: {
    id: string;
    paymentMethod: 'bank_transfer' | 'other';
    status: 'completed';
    totalAmount: number;
    tipAmount: number;
    changeAmount: number;
    paymentAuthCode: string;
  }[];
}

export type PolotabOrderBuild =
  | {
      ok: true;
      body: PolotabOrderBody;
      /** Lo que suman las líneas con los precios de PoloTab, antes del descuento. */
      posSubtotalCents: number;
      discountCents: number;
    }
  | { ok: false; error: string };

const toPesos = (cents: number) => cents / 100;

/**
 * Arma el pedido de PoloTab como borrador. Productos de mostrador con su precio de PoloTab, las elecciones
 * obligatorias del POS (Frío, Tolva), la nota de mayoreo y un descuento fijo para que el total sea
 * exactamente el nuestro (regla de cero discrepancias). Lo ya cobrado va como pago completado: transferencia →
 * `bank_transfer`; Mercado Pago → `other` con el id del pago.
 */
export function buildPolotabOrder(
  input: PolotabOrderInput,
  prices: PolotabPrices | null,
  map: PolotabMap,
  timeZone: string,
): PolotabOrderBuild {
  if (!prices) return { ok: false, error: 'Todavía no se han leído los precios de PoloTab.' };
  const seed = input.polotabId;
  const errors: string[] = [];
  let posSubtotalCents = 0;

  const orderItems = input.quote.lines.flatMap((line, i): PolotabOrderBody['orderItems'] => {
    const ref = map.items[line.itemId];
    const price = prices.items[line.itemId];
    if (!ref) {
      errors.push(`«${line.name}» no tiene equivalencia en PoloTab (polotab-map.json).`);
      return [];
    }
    if (!price) {
      errors.push(`«${line.name}» no tiene precio de PoloTab guardado.`);
      return [];
    }
    let unit = price.cents;
    const mods: Omit<PosModifier, 'id'>[] = [];
    for (const d of ref.requiredDefaults) {
      const p = prices.extras?.[extraKey(d)];
      if (!p) {
        errors.push(`Falta el precio de la elección «${d.option}» (${d.group}) para «${line.name}».`);
        continue;
      }
      unit += p.cents;
      mods.push({
        itemId: d.itemId,
        priceId: p.priceId,
        taxId: p.taxId ?? ref.taxId,
        modifierGroupId: d.modifierGroupId,
        quantity: 1,
      });
    }
    for (const o of line.options) {
      const gref = map.modifierGroups[o.groupId];
      const oref = gref?.options[o.optionId];
      if (!gref || !oref) {
        // «Sin jarabe» y similares: no existen en el POS. Solo se aceptan si no cuestan.
        if (o.priceCents > 0)
          errors.push(`La opción «${o.label}» de «${line.name}» no tiene equivalencia en PoloTab.`);
        continue;
      }
      const p = prices.options[o.groupId]?.[o.optionId];
      if (!p) {
        errors.push(`La opción «${o.label}» de «${line.name}» no tiene precio de PoloTab guardado.`);
        continue;
      }
      unit += p.cents;
      mods.push({
        itemId: oref.itemId,
        priceId: p.priceId,
        taxId: p.taxId ?? ref.taxId,
        modifierGroupId: gref.modifierGroupId,
        quantity: 1,
      });
    }
    posSubtotalCents += unit * line.qty;
    return [
      {
        id: derivedUuid(seed, `line:${i}`),
        itemId: ref.itemId,
        menuId: ref.menuId,
        priceId: price.priceId,
        taxId: ref.taxId,
        quantity: line.qty,
        status: 'in_cart',
        note: ref.lineNote ? { content: ref.lineNote } : null,
        orderItemModifiers: mods.map((m, j) => ({ id: derivedUuid(seed, `line:${i}:mod:${j}`), ...m })),
      },
    ];
  });
  if (errors.length) return { ok: false, error: errors.join(' ') };

  const total = input.quote.totalCents;
  const discountCents = posSubtotalCents - total;
  if (discountCents < 0)
    return {
      ok: false,
      error: `En PoloTab el pedido sumaría ${formatMXN(posSubtotalCents)} y en la tienda es de ${formatMXN(total)} (¿bajó un precio en PoloTab o hay costo de envío?).`,
    };

  const pct = input.quote.discountPercent;
  const when = `${dayLabel(input.slot.date)} a las ${input.slot.time}`;
  const notes = [
    `Mayoreo ${input.code} · ${input.quote.drinks} bebidas · Tel. ${input.customerPhone}`,
    input.fulfillment === 'delivery' ? `Entrega a domicilio: ${when}` : `Recoge en barra: ${when}`,
    input.fulfillment === 'delivery'
      ? `Dirección: ${input.deliveryAddress}${input.deliveryReferences ? ` (${input.deliveryReferences})` : ''}`
      : '',
    map.orderNote,
    input.notes ? `Nota del cliente: ${input.notes}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const body: PolotabOrderBody = {
    id: seed,
    type: input.fulfillment === 'delivery' ? 'delivery' : 'takeout',
    status: 'draft',
    customerName: input.customerName,
    customerCount: 1,
    externalOrderReference: input.code,
    notes,
    estimatedPickupAt: zonedToUtc(input.slot.date, input.slot.time, timeZone).toISOString(),
    finishedAt: null,
    metadata: { source: 'cuadrochico-mayoreo', code: input.code },
    orderItems,
    discounts:
      discountCents > 0
        ? [
            {
              id: derivedUuid(seed, 'discount'),
              type: 'fixed',
              amount: toPesos(discountCents),
              description: [
                pct > 0 ? `Descuento mayoreo ${pct} %` : '',
                // Cambió un precio en PoloTab desde que se hizo el pedido: el cliente paga lo que se le cotizó.
                posSubtotalCents !== input.quote.subtotalCents ? 'ajuste de precio' : '',
              ]
                .filter(Boolean)
                .join(' y ')
                .replace(/^./, (ch) => ch.toUpperCase()),
            },
          ]
        : [],
    payments:
      input.paidCents > 0
        ? [
            {
              id: derivedUuid(seed, 'payment'),
              paymentMethod: input.paymentMethod === 'mercadopago' ? 'other' : 'bank_transfer',
              status: 'completed',
              totalAmount: toPesos(input.paidCents),
              tipAmount: 0,
              changeAmount: 0,
              paymentAuthCode:
                input.paymentMethod === 'mercadopago' && input.mpPaymentId ? input.mpPaymentId : input.code,
            },
          ]
        : [],
  };
  return { ok: true, body, posSubtotalCents, discountCents };
}

/** Hasta estas bebidas la barra prepara el pedido el mismo día de la entrega; más, el día anterior. */
export const POLOTAB_SAME_DAY_MAX_DRINKS = 24;
/** Para prepararse el mismo día, la entrega tiene que ser al menos estas horas después de abrir; si no, va el día anterior. */
export const POLOTAB_SAME_DAY_MIN_PREP_HOURS = 1;

export interface PolotabPublishOrder {
  slot: { date: string; time: string };
  drinks: number;
}

/** Hora de apertura de un día (la primera ventana del horario); null si ese día no se abre. */
function openingTime(date: string, settings: Settings): string | null {
  if (!slotsFor(date, settings).length) return null;
  const starts = (settings.hours[weekdayOf(date)] ?? []).map(([open]) => open).sort();
  return starts[0] ?? null;
}

/**
 * Cuándo aparece el pedido en el POS: a la hora de apertura del día en que la barra lo prepara (antes el POS
 * está apagado). Hasta 24 bebidas se preparan el día de la entrega; más, o si la entrega es en la primera
 * hora después de abrir, el último día abierto antes de la entrega. Así un pedido para dentro de una semana
 * no estorba en la cola desde que se paga.
 */
export function polotabPublishAt(order: PolotabPublishOrder, settings: Settings): Date {
  const { date, time } = order.slot;
  const open = openingTime(date, settings);
  const early =
    open !== null &&
    zonedToUtc(date, time, settings.timezone).getTime() -
      zonedToUtc(date, open, settings.timezone).getTime() <
      POLOTAB_SAME_DAY_MIN_PREP_HOURS * 3600_000;
  if (order.drinks > POLOTAB_SAME_DAY_MAX_DRINKS || early)
    for (let back = 1; back <= 7; back++) {
      const prep = addDays(date, -back);
      const open = openingTime(prep, settings);
      if (open) return zonedToUtc(prep, open, settings.timezone);
    }
  // Mismo día: a la apertura, o a la hora de entrega si el horario de ese día ya no existe.
  return zonedToUtc(date, open ?? time, settings.timezone);
}

/** Ya toca publicar (ver `polotabPublishAt`). */
export function polotabPublishDue(order: PolotabPublishOrder, now: Date, settings: Settings): boolean {
  return now.getTime() >= polotabPublishAt(order, settings).getTime();
}

const PosOrderSchema = z.object({
  id: z.string(),
  status: z.string(),
  totalAmount: z.number().nullish(),
  finishedAt: z.string().nullish(),
  pickedUpAt: z.string().nullish(),
  payments: z.array(z.object({ status: z.string().nullish(), totalAmount: z.number().nullish() })).nullish(),
});

/** Lo que nos importa de un pedido de PoloTab. */
export interface PosOrder {
  id: string;
  status: string;
  totalCents: number | null;
  /** Suma de los pagos completados (los reembolsados no cuentan). */
  paidCents: number;
  /** Cerrado en el POS: completado con hora de cierre o de entrega. */
  closed: boolean;
}

export function readPosOrder(raw: unknown): PosOrder | null {
  const parsed = PosOrderSchema.safeParse(raw);
  if (!parsed.success) return null;
  const o = parsed.data;
  return {
    id: o.id,
    status: o.status,
    totalCents: typeof o.totalAmount === 'number' ? toCents(o.totalAmount) : null,
    paidCents: (o.payments ?? [])
      .filter((p) => p.status === 'completed')
      .reduce((s, p) => s + toCents(p.totalAmount ?? 0), 0),
    closed: o.status === 'completed' && !!(o.finishedAt || o.pickedUpAt),
  };
}

export interface PosReflection {
  /** Nuevo estado de nuestro pedido, si el POS lo avanzó. */
  status?: 'ready' | 'completed';
  /** Nuevo total pagado, si en el POS se cobró más. Nunca pasa del total del pedido. */
  paidCents?: number;
  /** Se anuló en el POS: no se cancela solo, se avisa al equipo (puede haber dinero de por medio). */
  voided?: boolean;
}

/**
 * Después de publicar, el POS manda y la tienda solo refleja: «listo para recoger» → `ready`; cerrado →
 * `completed`; lo cobrado en caja → `paid_cents` (sale el recibo). Nunca regresa un estado ni baja lo pagado.
 */
export function reflectPosOrder(
  pos: PosOrder,
  ours: { status: string; paidCents: number; totalCents: number },
): PosReflection {
  if (pos.status === 'void') return { voided: true };
  const out: PosReflection = {};
  const paid = Math.min(Math.max(ours.paidCents, pos.paidCents), ours.totalCents);
  if (paid > ours.paidCents) out.paidCents = paid;
  if (pos.closed && (ours.status === 'confirmed' || ours.status === 'ready')) out.status = 'completed';
  else if (pos.status === 'waiting_for_pickup' && ours.status === 'confirmed') out.status = 'ready';
  return out;
}
