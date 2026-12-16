import { describe, expect, it } from 'vitest';
import { describeEntry, InboxEntrySchema, parseInboxCsv, stockFromCount } from '../src';

describe('entradas del buzón', () => {
  it('acepta el formato que ya usa la app y rechaza ids o tipos raros', () => {
    const ok = { id: 'conteo-lx3k9a1b2c', tipo: 'conteo', datos: { v: 1, a: 'Cocina' } };
    expect(InboxEntrySchema.safeParse(ok).success).toBe(true);
    expect(InboxEntrySchema.safeParse({ ...ok, id: 'a b' }).success).toBe(false);
    expect(InboxEntrySchema.safeParse({ ...ok, tipo: 'DROP TABLE' }).success).toBe(false);
    expect(InboxEntrySchema.safeParse({ ...ok, datos: 'texto' }).success).toBe(false);
    expect(InboxEntrySchema.safeParse({ ...ok, datos: { x: 'a'.repeat(40_001) } }).success).toBe(false);
  });
});

describe('cantidades de un conteo', () => {
  const ts = '2026-12-05T15:00:00.000Z';

  it('toma insumos y preparaciones con su área, hora y quién contó', () => {
    const s = stockFromCount(
      {
        a: 'Cocina',
        u: 'Sofi',
        ts,
        it: [
          ['i', 'leche-entera', 3, null],
          ['p', 'jarabe-vainilla', 2, 1500],
        ],
      },
      '2026-12-05T16:00:00.000Z',
      'Sofía',
    );
    expect(s).toEqual([
      { tipo: 'insumo', id: 'leche-entera', area: 'Cocina', valor: 3, ml: null, ts, usuario: 'Sofi' },
      { tipo: 'prep', id: 'jarabe-vainilla', area: 'Cocina', valor: 2, ml: 1500, ts, usuario: 'Sofi' },
    ]);
  });

  it('ignora filas que no se entienden y repetidas; sin área no hay nada', () => {
    const s = stockFromCount(
      {
        a: 'Cafetería',
        ts: 'ayer',
        it: [
          ['x', 'a', 1],
          ['i', '', 1],
          ['i', 'cafe', -2],
          ['i', 'cafe', 'dos'],
          ['i', 'cafe', 4],
          ['i', 'cafe', 9],
          'basura',
        ],
      },
      ts,
      'Rudy',
    );
    expect(s).toEqual([
      { tipo: 'insumo', id: 'cafe', area: 'Cafetería', valor: 4, ml: null, ts, usuario: 'Rudy' },
    ]);
    expect(stockFromCount({ it: [['i', 'cafe', 1]] }, ts, 'Rudy')).toEqual([]);
    expect(stockFromCount({ a: 'Cocina', n: 80 }, ts, 'Rudy')).toEqual([]);
  });
});

describe('actividad', () => {
  it('describe conteos, agotados y avisos; las respuestas no se anotan', () => {
    expect(describeEntry('conteo', { a: 'Cocina', p: 1, it: [[], []] })).toEqual({
      kind: 'inventory',
      item: 'Cocina',
      action: 'count',
      detail: '2 cantidades · conteo parcial',
    });
    expect(
      describeEntry('conteo', { a: 'Cafetería', k: 'prep', p: 0, it: [['p', 'Vanilla', 900, 900]] }),
    ).toEqual({
      kind: 'inventory',
      item: 'preparaciones de Cafetería',
      action: 'count',
      detail: '1 preparación',
    });
    expect(describeEntry('conteo', { a: 'Cocina', k: 'prep', it: [[], [], []] })?.detail).toBe(
      '3 preparaciones',
    );
    expect(
      describeEntry('agotado', { n: ['Avena', 'Matcha', 'Chai', 'Oolong', 'Sensei'], nota: 'urge' }),
    ).toEqual({
      kind: 'inventory',
      item: 'Avena, Matcha, Chai, Oolong y 1 más',
      action: 'soldout',
      detail: 'urge',
    });
    expect(describeEntry('aviso', { t: 'Llega el proveedor a las 10', g: 'Alta' })?.action).toBe('notice');
    expect(describeEntry('aviso', { k: 'listo', ref: 'aviso-1' })).toBeNull();
    expect(describeEntry('horario', { k: 'acepta', ref: 'horario-1' })).toBeNull();
    expect(
      describeEntry('horario', { k: 'sol', t: 'cambio', f: '2026-12-08', s: 'Mañana', para: 'Paulina' }),
    ).toEqual({
      kind: 'schedule',
      item: '2026-12-08 Mañana',
      action: 'schedule',
      detail: 'cambio con Paulina',
    });
    expect(describeEntry('desconocido', {})).toBeNull();
  });
});

describe('CSV del Google Form', () => {
  it('lee id, tipo y datos sin importar el orden ni la marca temporal', () => {
    const csv = [
      'Marca temporal,Tipo,ID,Datos',
      '05/12/2026 9:00:00,conteo,conteo-a1,"{""a"":""Cocina"",""n"":3}"',
      '05/12/2026 9:01:00,conteo,conteo-a1,"{""a"":""Cocina"",""n"":3}"',
      '05/12/2026 9:02:00,aviso,aviso-b2,no es json',
      '05/12/2026 9:03:00,agotado,agotado-c3,"{""n"":[""Avena""]}"',
    ].join('\n');
    expect(parseInboxCsv(csv)).toEqual([
      { id: 'conteo-a1', tipo: 'conteo', datos: { a: 'Cocina', n: 3 } },
      { id: 'agotado-c3', tipo: 'agotado', datos: { n: ['Avena'] } },
    ]);
    expect(() => parseInboxCsv('a,b\n1,2')).toThrow(/columnas/);
  });
});
