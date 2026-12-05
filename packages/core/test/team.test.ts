import { describe, expect, it } from 'vitest';
import {
  normalizeUnit,
  parseAmount,
  parseExcelPrices,
  planImport,
  type TeamIngredient,
  TeamIngredientSchema,
  TeamRecipeSchema,
  teamKey,
} from '../src';

const ing = (name: string, price: number, qty = 1, unit: TeamIngredient['unit'] = 'kg'): TeamIngredient => ({
  name,
  price,
  qty,
  unit,
  supplier: '',
});
const recipe = (nombre: string) =>
  TeamRecipeSchema.parse({ nombre, cat: 'Preparado', filas: [{ n: 'Azúcar' }] });

describe('nombres', () => {
  it('compara sin acentos, mayúsculas ni espacios de sobra', () => {
    expect(teamKey('  Azúcar   Morena ')).toBe('azucar morena');
    expect(teamKey('Plátano')).toBe(teamKey('platano'));
  });

  it('entiende las unidades como las escribe la gente', () => {
    expect(normalizeUnit('Gr')).toBe('g');
    expect(normalizeUnit('Litros')).toBe('l');
    expect(normalizeUnit('pz.')).toBe('pza');
    expect(normalizeUnit('tazas')).toBeNull();
    expect(TeamIngredientSchema.safeParse({ name: 'Sal', price: 10, qty: 1, unit: 'taza' }).success).toBe(
      false,
    );
  });
});

describe('agregar sin borrar', () => {
  const existing = {
    pricedKeys: new Set(['leche entera']),
    recipeKeys: new Set(['vanilla']),
    params: { fijo: 0, envases: { llevar_caliente: 4, llevar_frio: 0 } },
  };

  it('solo sube lo que el servidor no tiene', () => {
    const plan = planImport(existing, {
      ingredients: [ing('Leche Entera', 42), ing('Sal', 33), ing('Cacao', 0), ing('sal', 40)],
      recipes: [recipe('Vanilla'), recipe('Caramelo'), recipe('caramelo')],
      params: null,
    });
    expect(plan.ingredients.map((i) => i.name)).toEqual(['Sal']);
    expect(plan.recipes.map((r) => r.nombre)).toEqual(['Caramelo']);
    expect(plan.params).toBeNull();
  });

  it('llena ajustes vacíos sin tocar los que ya tienen valor', () => {
    const plan = planImport(existing, {
      ingredients: [],
      recipes: [],
      params: { fijo: 36.99, envases: { llevar_caliente: 3, llevar_frio: 9 } },
    });
    expect(plan.params).toEqual({ fijo: 36.99, envases: { llevar_caliente: 4, llevar_frio: 9 } });
    const none = planImport(
      { ...existing, params: { fijo: 1, envases: { llevar_caliente: 4, llevar_frio: 9 } } },
      { ingredients: [], recipes: [], params: { fijo: 2, envases: { llevar_frio: 5 } } },
    );
    expect(none.params).toBeNull();
  });
});

describe('precios del Excel', () => {
  it('lee montos con signo de pesos, comas de miles o coma decimal', () => {
    expect(parseAmount('$1,234.50')).toBe(1234.5);
    expect(parseAmount('1,500')).toBe(1500);
    expect(parseAmount('36,33')).toBe(36.33);
    expect(parseAmount(' 390 ')).toBe(390);
    expect(parseAmount('')).toBeNull();
    expect(parseAmount('#REF!')).toBeNull();
  });

  it('lee la pestaña App y reporta las filas con problemas', () => {
    const csv = [
      'Insumo,Precio,Cantidad,Unidad,Proveedor',
      'Café en grano para tolva,$390.00,1000,g,Avenamar',
      '"Leche entera, Alpura",36.33,1500,ml,',
      ',,,,',
      'Jarabe simple,#DIV/0!,2000,ml,',
      'Lata,4.5,0,pza,',
      'Sal,119,4,tazas,',
      'café en grano para tolva,400,1000,g,',
    ].join('\r\n');
    const r = parseExcelPrices(csv);
    expect(r.rows).toEqual([
      { name: 'Café en grano para tolva', price: 390, qty: 1000, unit: 'g', supplier: 'Avenamar' },
      { name: 'Leche entera, Alpura', price: 36.33, qty: 1500, unit: 'ml', supplier: '' },
    ]);
    expect(r.problems).toEqual([
      { line: 5, name: 'Jarabe simple', reason: 'precio vacío o con texto' },
      { line: 6, name: 'Lata', reason: 'cantidad vacía o en 0' },
      { line: 7, name: 'Sal', reason: 'unidad no válida' },
      { line: 8, name: 'café en grano para tolva', reason: 'nombre repetido; se usa la primera fila' },
    ]);
  });

  it('falla si la pestaña no tiene el encabezado esperado', () => {
    expect(() => parseExcelPrices('Concepto,Proveedor\nCafé,Avenamar')).toThrow(/encabezado/);
  });
});
