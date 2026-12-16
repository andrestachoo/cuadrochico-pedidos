import { describe, expect, it } from 'vitest';
import {
  applyPolotabPrices,
  buildPolotabOrder,
  defaultMenu,
  defaultSettings,
  derivedUuid,
  extractPolotabPrices,
  menuPriceChanges,
  mergePolotabPrices,
  type PolotabOrderInput,
  type PolotabPrices,
  pickPolotabPrice,
  polotabMap,
  polotabPublishAt,
  polotabPublishDue,
  quote,
  readPosOrder,
  reflectPosOrder,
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
      modifierGroups: [
        ...ref.requiredDefaults.map((d) => ({
          id: d.modifierGroupId,
          name: d.group,
          modifierItems: [{ id: d.itemId, name: d.option, taxId: ref.taxId, prices: [price(0)] }],
        })),
        ...groups,
      ],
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
    expect(map.orderNote).toMatch(/sin hielo/i);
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

describe('elecciones obligatorias del POS', () => {
  it('se leen una vez con su precio e impuesto', () => {
    const r = ok(posMenu());
    const frio = map.items['matcha-latte']?.requiredDefaults[0];
    if (!frio) throw new Error('sin Frío');
    expect(r.prices.extras?.[`${frio.modifierGroupId}/${frio.itemId}`]).toMatchObject({ cents: 0 });
    expect(Object.keys(r.prices.extras ?? {})).toHaveLength(2);
  });

  it('si desaparecen del POS se explica una sola vez', () => {
    const raw = posMenu() as { items: { modifierGroups: { name: string }[] }[] }[];
    for (const m of raw)
      for (const it of m.items) it.modifierGroups = it.modifierGroups.filter((g) => g.name !== 'F/C');
    expect(ok(raw).problems).toEqual(['La elección «Frio» (F/C) ya no está en PoloTab o no tiene precio.']);
  });

  it('una lectura vieja sin elecciones conserva las de antes', () => {
    const before = ok(posMenu()).prices;
    const merged = mergePolotabPrices(before, { items: {}, options: {} }, map);
    expect(merged.extras).toEqual(before.extras);
  });
});

describe('derivedUuid', () => {
  it('es un UUID v4 estable y distinto por llave', () => {
    const seed = '11111111-1111-4111-8111-111111111111';
    const a = derivedUuid(seed, 'line:0');
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(derivedUuid(seed, 'line:0')).toBe(a);
    expect(derivedUuid(seed, 'line:1')).not.toBe(a);
    expect(derivedUuid('22222222-2222-4222-8222-222222222222', 'line:0')).not.toBe(a);
  });
});

describe('buildPolotabOrder', () => {
  const TZ = defaultSettings.timezone;
  const POS_ID = '11111111-1111-4111-8111-111111111111';

  function input(lines: Parameters<typeof quote>[0], over: Partial<PolotabOrderInput> = {}) {
    const menu = applyPolotabPrices(defaultMenu, ok(posMenu()).prices);
    const q = quote(lines, { menu, settings: defaultSettings, fulfillment: 'pickup', date: '2027-01-20' });
    if (!q.ok) throw new Error('cotización inválida');
    const base: PolotabOrderInput = {
      code: 'CC-ABC123',
      polotabId: POS_ID,
      customerName: 'Oficina Norte',
      customerPhone: '8112345678',
      notes: 'Sin popote',
      fulfillment: 'pickup',
      deliveryAddress: '',
      deliveryReferences: '',
      slot: { date: '2027-01-20', time: '09:00' },
      quote: q.value,
      paidCents: q.value.depositCents,
      paymentMethod: 'transfer',
      mpPaymentId: null,
    };
    return { ...base, ...over };
  }
  const build = (i: PolotabOrderInput, prices: PolotabPrices | null = ok(posMenu()).prices) =>
    buildPolotabOrder(i, prices, map, TZ);
  const built = (i: PolotabOrderInput, prices?: PolotabPrices | null) => {
    const r = build(i, prices);
    if (!r.ok) throw new Error(r.error);
    return r;
  };

  const mixed: Parameters<typeof quote>[0] = [
    { itemId: 'cinnamon-banana-latte', variantId: 'regular', qty: 6, options: { leche: 'avena' } },
    { itemId: 'cold-brew', variantId: 'regular', qty: 6, options: { jarabe: 'vainilla' } },
  ];

  it('arma un borrador para llevar con la hora de entrega en UTC y la nota de mayoreo', () => {
    const { body } = built(input(mixed));
    expect(body).toMatchObject({
      id: POS_ID,
      type: 'takeout',
      status: 'draft',
      customerName: 'Oficina Norte',
      customerCount: 1,
      externalOrderReference: 'CC-ABC123',
      estimatedPickupAt: '2027-01-20T15:00:00.000Z',
      finishedAt: null,
    });
    expect(body.notes).toContain('Mayoreo CC-ABC123 · 12 bebidas · Tel. 8112345678');
    expect(body.notes).toContain('Recoge en barra: miércoles, 20 de enero a las 09:00');
    expect(body.notes).toContain(map.orderNote);
    expect(body.notes).toContain('Nota del cliente: Sin popote');
  });

  it('cada línea lleva producto, precio, cantidad y sus opciones; el latte va frío, de tolva y con cold brew', () => {
    const { body } = built(input(mixed));
    const [latte, cb] = body.orderItems;
    const cbl = map.items['cinnamon-banana-latte'];
    expect(latte).toMatchObject({ itemId: cbl?.itemId, menuId: cbl?.menuId, quantity: 6, status: 'in_cart' });
    expect(latte?.note).toEqual({ content: 'Con cold brew en lugar de espresso.' });
    expect(latte?.orderItemModifiers.map((m) => m.itemId)).toEqual([
      ...(cbl?.requiredDefaults.map((d) => d.itemId) ?? []),
      map.modifierGroups.leche?.options.avena?.itemId,
    ]);
    expect(cb?.note).toBeNull();
    expect(cb?.orderItemModifiers).toHaveLength(1);
    expect(cb?.orderItemModifiers[0]).toMatchObject({
      itemId: map.modifierGroups.jarabe?.options.vainilla?.itemId,
      modifierGroupId: map.modifierGroups.jarabe?.modifierGroupId,
      taxId: map.items['cold-brew']?.taxId,
      quantity: 1,
    });
  });

  it('«sin jarabe» no se manda al POS', () => {
    const { body } = built(input([{ itemId: 'cold-brew', variantId: 'regular', qty: 12, options: {} }]));
    expect(body.orderItems[0]?.orderItemModifiers).toEqual([]);
  });

  it('el descuento por volumen va como monto fijo y el total cuadra al centavo', () => {
    const i = input(mixed);
    const r = built(i);
    // 6 × $85 + 6 × ($75 + $5) = $990; 10 % → $99.
    expect(r.posSubtotalCents).toBe(99000);
    expect(r.discountCents).toBe(9900);
    expect(r.posSubtotalCents - r.discountCents).toBe(i.quote.totalCents);
    expect(r.body.discounts).toEqual([
      {
        id: derivedUuid(POS_ID, 'discount'),
        type: 'fixed',
        amount: 99,
        description: 'Descuento mayoreo 10 %',
      },
    ]);
  });

  it('el anticipo por transferencia va como pago completado; Mercado Pago como «otro» con su id', () => {
    const t = built(input(mixed)).body.payments;
    expect(t).toEqual([
      {
        id: derivedUuid(POS_ID, 'payment'),
        paymentMethod: 'bank_transfer',
        status: 'completed',
        totalAmount: input(mixed).paidCents / 100,
        tipAmount: 0,
        changeAmount: 0,
        paymentAuthCode: 'CC-ABC123',
      },
    ]);
    const mp = built(input(mixed, { paymentMethod: 'mercadopago', mpPaymentId: '987' })).body.payments[0];
    expect(mp).toMatchObject({ paymentMethod: 'other', paymentAuthCode: '987' });
    expect(built(input(mixed, { paidCents: 0 })).body.payments).toEqual([]);
  });

  it('reintentar arma exactamente el mismo pedido (mismos ids)', () => {
    const prices = ok(posMenu()).prices;
    expect(built(input(mixed), prices).body).toEqual(built(input(mixed), prices).body);
  });

  it('si un precio subió en PoloTab, el cliente paga lo cotizado y la diferencia va al descuento', () => {
    const i = input([{ itemId: 'cold-brew', variantId: 'regular', qty: 12, options: {} }]);
    const r = built(i, ok(posMenu({ items: { 'cold-brew': 80 } })).prices);
    expect(r.posSubtotalCents - r.discountCents).toBe(i.quote.totalCents);
    expect(r.body.discounts[0]?.description).toBe('Descuento mayoreo 10 % y ajuste de precio');
  });

  it('no se manda si el POS cobraría menos, si falta un precio o si nunca se leyeron', () => {
    const i = input([{ itemId: 'cold-brew', variantId: 'regular', qty: 12, options: {} }]);
    const cheaper = build(i, ok(posMenu({ items: { 'cold-brew': 60 } })).prices);
    expect(cheaper).toMatchObject({ ok: false, error: expect.stringContaining('sumaría $720') });
    const prices = ok(posMenu()).prices;
    delete prices.items['cold-brew'];
    expect(build(i, prices)).toEqual({
      ok: false,
      error: '«Cold Brew» no tiene precio de PoloTab guardado.',
    });
    expect(build(i, null)).toEqual({ ok: false, error: 'Todavía no se han leído los precios de PoloTab.' });
  });

  it('a domicilio va como entrega con la dirección en la nota', () => {
    const { body } = built(
      input(mixed, {
        fulfillment: 'delivery',
        deliveryAddress: 'Av. Siempre Viva 742',
        deliveryReferences: 'Portón negro',
      }),
    );
    expect(body.type).toBe('delivery');
    expect(body.notes).toContain('Entrega a domicilio: miércoles, 20 de enero a las 09:00');
    expect(body.notes).toContain('Dirección: Av. Siempre Viva 742 (Portón negro)');
  });
});

describe('polotabPublishAt', () => {
  const S = defaultSettings; // lun–vie abre 8:00, sáb–dom 9:00; Monterrey es UTC−6.
  const order = (date: string, drinks: number, time = '15:00') => ({ slot: { date, time }, drinks });
  const at = (o: ReturnType<typeof order>, s = S) => polotabPublishAt(o, s).toISOString();

  it('hasta 24 bebidas: a la hora de apertura del día de la entrega', () => {
    expect(at(order('2027-01-20', 12))).toBe('2027-01-20T14:00:00.000Z'); // miércoles 8:00
    expect(at(order('2027-01-23', 24))).toBe('2027-01-23T15:00:00.000Z'); // sábado 9:00
  });

  it('más de 24 bebidas: a la apertura del día anterior, que es cuando se preparan', () => {
    expect(at(order('2027-01-20', 25))).toBe('2027-01-19T14:00:00.000Z'); // martes 8:00
    expect(at(order('2027-01-25', 30))).toBe('2027-01-24T15:00:00.000Z'); // lunes → domingo 9:00
  });

  it('una entrega en la primera hora después de abrir: también el día anterior', () => {
    expect(at(order('2027-01-20', 12, '08:00'))).toBe('2027-01-19T14:00:00.000Z'); // abre 8:00 → martes 8:00
    expect(at(order('2027-01-20', 12, '08:30'))).toBe('2027-01-19T14:00:00.000Z');
    expect(at(order('2027-01-20', 12, '09:00'))).toBe('2027-01-20T14:00:00.000Z'); // ya da tiempo: mismo día
    expect(at(order('2027-01-23', 12, '09:30'))).toBe('2027-01-22T14:00:00.000Z'); // sábado abre 9:00 → viernes
    expect(at(order('2027-01-23', 12, '10:00'))).toBe('2027-01-23T15:00:00.000Z');
  });

  it('si el día anterior se cierra, el último día abierto antes', () => {
    expect(at(order('2027-01-20', 30), { ...S, closedDates: ['2027-01-19'] })).toBe(
      '2027-01-18T14:00:00.000Z',
    );
    // Lunes 1 de febrero, Día de la Constitución: se prepara el domingo.
    expect(at(order('2027-02-02', 30))).toBe('2027-01-31T15:00:00.000Z');
  });

  it('ya toca publicar desde ese momento', () => {
    const o = order('2027-01-20', 12);
    expect(polotabPublishDue(o, new Date('2027-01-20T13:59:00Z'), S)).toBe(false); // 7:59, el POS sigue apagado
    expect(polotabPublishDue(o, new Date('2027-01-20T14:00:00Z'), S)).toBe(true);
  });
});

describe('reflejar el pedido del POS', () => {
  const pos = (over: Record<string, unknown> = {}) =>
    readPosOrder({
      id: 'x',
      status: 'in_progress',
      totalAmount: 891,
      finishedAt: null,
      payments: [{ status: 'completed', totalAmount: 446 }],
      ...over,
    });
  const ours = { status: 'confirmed', paidCents: 44600, totalCents: 89100 };

  it('lee lo pagado (sin reembolsos) y el total en centavos', () => {
    expect(
      pos({
        payments: [
          { status: 'completed', totalAmount: 446 },
          { status: 'refunded', totalAmount: 100 },
        ],
      }),
    ).toMatchObject({ paidCents: 44600, totalCents: 89100, closed: false });
    expect(readPosOrder({ auth: false })).toBeNull();
  });

  it('en preparación no cambia nada', () => {
    const p = pos();
    if (!p) throw new Error();
    expect(reflectPosOrder(p, ours)).toEqual({});
  });

  it('listo para recoger → listo; cerrado con el saldo cobrado → entregado y pagado', () => {
    const ready = pos({ status: 'waiting_for_pickup' });
    const done = pos({
      status: 'completed',
      finishedAt: '2027-01-20T16:00:00Z',
      payments: [
        { status: 'completed', totalAmount: 446 },
        { status: 'completed', totalAmount: 445 },
      ],
    });
    if (!ready || !done) throw new Error();
    expect(reflectPosOrder(ready, ours)).toEqual({ status: 'ready' });
    expect(reflectPosOrder(ready, { ...ours, status: 'ready' })).toEqual({});
    expect(reflectPosOrder(done, { ...ours, status: 'ready' })).toEqual({
      status: 'completed',
      paidCents: 89100,
    });
  });

  it('«completado» sin hora de cierre no es entregado; lo pagado nunca baja ni pasa del total', () => {
    const p = pos({ status: 'completed', payments: [{ status: 'completed', totalAmount: 2000 }] });
    if (!p) throw new Error();
    expect(reflectPosOrder(p, ours)).toEqual({ paidCents: 89100 });
    const less = pos({ payments: [] });
    if (!less) throw new Error();
    expect(reflectPosOrder(less, ours)).toEqual({});
  });

  it('anulado en el POS solo se avisa', () => {
    const p = pos({ status: 'void' });
    if (!p) throw new Error();
    expect(reflectPosOrder(p, ours)).toEqual({ voided: true });
  });
});
