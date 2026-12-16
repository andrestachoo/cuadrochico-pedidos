/**
 * PoloTab (el POS) es la fuente del precio de cada bebida y opción de mayoreo. Aquí, sin red ni D1:
 * - el mapa de equivalencias entre menu.json y el catálogo de PoloTab (`data/polotab-map.json`);
 * - leer los precios del menú expandido del canal POS (`GET /menus/v1/channels/{id}/menus`);
 * - conservar la última versión buena de lo que no se pudo leer;
 * - aplicar esos precios al menú de la tienda y describir qué cambió.
 * PoloTab maneja pesos con decimales; aquí todo sale en centavos enteros.
 */
import { z } from 'zod';
import { formatMXN } from './pricing';
import type { Menu } from './schema';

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
}

/** Precios vigentes por id de menu.json. */
export interface PolotabPrices {
  items: Record<string, PolotabPrice>;
  options: Record<string, Record<string, PolotabPrice>>;
}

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
const ModifierItemSchema = z.object({ id: z.string(), prices: z.array(PriceSchema).nullish() });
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

  const prices: PolotabPrices = { items: {}, options: {} };
  const problems: string[] = [];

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
      out[optKey] = { cents: toCents(p.amount), priceId: p.id };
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
