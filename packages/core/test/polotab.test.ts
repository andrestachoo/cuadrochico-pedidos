import { describe, expect, it } from 'vitest';
import {
  applyPolotabPrices,
  defaultMenu,
  defaultSettings,
  extractPolotabPrices,
  menuPriceChanges,
  mergePolotabPrices,
  type PolotabPrices,
  pickPolotabPrice,
  polotabMap,
  quote,
} from '../src';

const map = polotabMap;
const CH = map.channelId;
const OTHER_CH = '56c981ac-757b-4cd3-9d79-7fdff85d9733';

let n = 0;
const price = (amount: number, over: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  ownerType: 'chain',
  channelId: null,
  contextType: null,
  contextId: null,
  amount,
  deletedAt: null,
  ...over,
});

/** Menú expandido como lo regresa PoloTab para el canal POS, con los precios de mostrador. */
function posMenu(over: { items?: Record<string, number>; options?: Record<string, number> } = {}) {
  const amounts: Record<string, number> = {
    'cinnamon-banana-latte': 85,
    'matcha-latte': 85,
    'chai-latte': 80,
    'cold-brew': 75,
    'cold-brew-latte': 78,
    'cold-brew-jamaica': 82,
    'cold-brew-tonic': 78,
    'cold-brew-lemonade': 82,
    ...over.items,
  };
  const groups = Object.entries(map.modifierGroups).map(([g, ref]) => ({
    id: ref.modifierGroupId,
    name: ref.name,
    modifierItems: Object.entries(ref.options).map(([o, opt]) => ({
      id: opt.itemId,
      name: opt.name,
      prices: [price(over.options?.[`${g}/${o}`] ?? (g === 'jarabe' ? 5 : 0))],
    })),
  }));
  const byMenu = new Map<string, unknown[]>();
  for (const [key, ref] of Object.entries(map.items)) {
    const list = byMenu.get(ref.menuId) ?? [];
    list.push({
      id: ref.itemId,
      name: ref.name,
      taxId: ref.taxId,
      prices: [price(amounts[key] ?? 0)],
      modifierGroups: groups,
    });
    byMenu.set(ref.menuId, list);
  }
  return [...byMenu].map(([id, items]) => ({ id, name: 'Menú', type: 'drinks', items, modifierGroups: [] }));
}

const ok = (raw: unknown) => {
  const r = extractPolotabPrices(raw, map);
  if ('error' in r) throw new Error(r.error);
  return r;
};

describe('mapa de PoloTab', () => {
  it('cada bebida y opción del mapa existe en menu.json', () => {
    for (const key of Object.keys(map.items)) expect(defaultMenu.items.map((i) => i.id)).toContain(key);
    for (const [g, ref] of Object.entries(map.modifierGroups)) {
      const group = defaultMenu.modifierGroups.find((x) => x.id === g);
      expect(group).toBeDefined();
      for (const o of Object.keys(ref.options)) expect(group?.options.map((x) => x.id)).toContain(o);
    }
  });

  it('cubre todas las bebidas de mayoreo', () => {
    expect(Object.keys(map.items).sort()).toEqual(defaultMenu.items.map((i) => i.id).sort());
  });

  it('los lattes con café llevan la nota de cold brew y el pedido la nota general', () => {
    expect(map.items['cinnamon-banana-latte']?.lineNote).toMatch(/cold brew/i);
    expect(map.orderNote).toMatch(/cold brew/i);
  });

  it('las elecciones obligatorias del POS van siempre en frío y con el grano de la tolva', () => {
    const defaults = Object.values(map.items).flatMap((i) => i.requiredDefaults.map((d) => d.option));
    expect(new Set(defaults)).toEqual(new Set(['Frio', 'Tolva']));
  });
});

describe('pickPolotabPrice', () => {
  it('prefiere el precio del canal, luego el de la sucursal, y descarta los borrados y los de otro canal', () => {
    const chain = price(80);
    const branch = price(82, { ownerType: 'restaurant' });
    const channel = price(84, { channelId: CH });
    expect(pickPolotabPrice([chain, branch, channel], CH)?.amount).toBe(84);
    expect(pickPolotabPrice([chain, branch], CH)?.amount).toBe(82);
    expect(pickPolotabPrice([price(90, { channelId: OTHER_CH }), chain], CH)?.amount).toBe(80);
    expect(pickPolotabPrice([price(90, { deletedAt: '2026-01-01T00:00:00Z' })], CH)).toBeNull();
  });

  it('para una opción, usa el precio de su grupo y no el de otro grupo', () => {
    const own = price(5, { contextType: 'modifier_group', contextId: 'grupo-a' });
    const other = price(9, { contextType: 'modifier_group', contextId: 'grupo-b' });
    expect(pickPolotabPrice([other, own], CH, 'grupo-a')?.amount).toBe(5);
    expect(pickPolotabPrice([other], CH, 'grupo-a')).toBeNull();
    expect(pickPolotabPrice([price(7)], CH, 'grupo-a')?.amount).toBe(7);
  });
});

describe('extractPolotabPrices', () => {
  it('lee el precio de cada bebida y opción en centavos', () => {
    const r = ok(posMenu());
    expect(r.problems).toEqual([]);
    expect(r.prices.items['matcha-latte']?.cents).toBe(8500);
    expect(r.prices.items['cold-brew']?.cents).toBe(7500);
    expect(r.prices.options.jarabe?.vainilla?.cents).toBe(500);
    expect(r.prices.options.leche?.avena?.cents).toBe(0);
    expect(r.prices.items['matcha-latte']?.priceId).toMatch(/^0{8}-/);
  });

  it('convierte pesos con centavos sin errores de redondeo', () => {
    expect(ok(posMenu({ items: { 'chai-latte': 80.1 } })).prices.items['chai-latte']?.cents).toBe(8010);
  });

  it('una bebida que desaparece o llega sin precio queda fuera y se explica', () => {
    const raw = posMenu({ items: { 'chai-latte': 0 } }) as { items: { id: string }[] }[];
    const lemonade = map.items['cold-brew-lemonade']?.itemId;
    for (const m of raw) m.items = m.items.filter((i) => i.id !== lemonade);
    const r = ok(raw);
    expect(r.prices.items['chai-latte']).toBeUndefined();
    expect(r.prices.items['cold-brew-lemonade']).toBeUndefined();
    expect(r.prices.items['matcha-latte']?.cents).toBe(8500);
    expect([...r.problems].sort()).toEqual([
      '«Chai Latte» no tiene un precio válido en PoloTab.',
      '«Cold Brew Lemonade» ya no está en el menú del POS de PoloTab.',
    ]);
  });

  it('una respuesta que no es un menú es un error, no un menú sin precios', () => {
    expect(extractPolotabPrices({ auth: false, message: 'Failed' }, map)).toEqual({
      error: 'PoloTab respondió algo que no es un menú.',
    });
    expect(extractPolotabPrices([], map)).toEqual({ error: 'El menú del canal de PoloTab llegó vacío.' });
  });
});

describe('mergePolotabPrices', () => {
  it('lo que esta vez no se leyó conserva el precio anterior', () => {
    const before = ok(posMenu()).prices;
    const now = ok(posMenu({ items: { 'chai-latte': 0, 'matcha-latte': 90 } })).prices;
    const merged = mergePolotabPrices(before, now, map);
    expect(merged.items['chai-latte']?.cents).toBe(8000);
    expect(merged.items['matcha-latte']?.cents).toBe(9000);
  });

  it('sin lectura anterior, lo que falta simplemente no está', () => {
    const now = ok(posMenu({ items: { 'chai-latte': 0 } })).prices;
    expect(mergePolotabPrices(null, now, map).items['chai-latte']).toBeUndefined();
  });
});

describe('applyPolotabPrices', () => {
  it('sin precios de PoloTab, el menú queda igual', () => {
    expect(applyPolotabPrices(defaultMenu, null)).toBe(defaultMenu);
  });

  it('pone los precios de PoloTab y deja los de menu.json en lo que no está en el mapa', () => {
    const prices: PolotabPrices = {
      items: { 'matcha-latte': { cents: 9000, priceId: 'p1' } },
      options: { jarabe: { vainilla: { cents: 700, priceId: 'p2' } } },
    };
    const menu = applyPolotabPrices(defaultMenu, prices);
    const item = (id: string) => menu.items.find((i) => i.id === id)?.variants[0]?.priceCents;
    const jarabe = (id: string) =>
      menu.modifierGroups.find((g) => g.id === 'jarabe')?.options.find((o) => o.id === id)?.priceCents;
    expect(item('matcha-latte')).toBe(9000);
    expect(item('chai-latte')).toBe(8000);
    expect(jarabe('vainilla')).toBe(700);
    expect(jarabe('sin-jarabe')).toBe(0);
    expect(defaultMenu.items.find((i) => i.id === 'matcha-latte')?.variants[0]?.priceCents).toBe(8500);
  });

  it('la cotización usa el precio de PoloTab (descuento y anticipo incluidos)', () => {
    const prices = ok(posMenu({ items: { 'cold-brew': 80 } })).prices;
    const menu = applyPolotabPrices(defaultMenu, prices);
    const q = quote([{ itemId: 'cold-brew', variantId: 'regular', qty: 12, options: {} }], {
      menu,
      settings: defaultSettings,
      fulfillment: 'pickup',
      date: '2027-01-20',
    });
    if (!q.ok) throw new Error('cotización inválida');
    expect(q.value.subtotalCents).toBe(12 * 8000);
  });
});

describe('menuPriceChanges', () => {
  it('describe qué cambió, en pesos', () => {
    const prices = ok(posMenu({ items: { 'matcha-latte': 90 }, options: { 'jarabe/vainilla': 7 } })).prices;
    expect(menuPriceChanges(defaultMenu, applyPolotabPrices(defaultMenu, prices))).toEqual([
      'Matcha Latte: $85 → $90',
      'Jarabe Vainilla: $5 → $7',
    ]);
  });

  it('sin cambios, nada que avisar', () => {
    expect(menuPriceChanges(defaultMenu, applyPolotabPrices(defaultMenu, ok(posMenu()).prices))).toEqual([]);
  });
});
