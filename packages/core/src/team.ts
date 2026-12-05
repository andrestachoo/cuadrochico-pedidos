/**
 * App del equipo: precios de ingredientes, recetas y ajustes de costeo compartidos entre todos.
 * Reglas puras: nombres que se comparan sin acentos ni mayúsculas, validación, «agregar sin borrar»
 * y lectura de la pestaña de precios del Excel (CSV publicado).
 */
import { z } from 'zod';

/** Clave de un nombre: sin acentos, sin mayúsculas y sin espacios de sobra. Igual que `Logic.fold` de la app. */
export function teamKey(name: string): string {
  return name.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export const TEAM_UNITS = ['g', 'kg', 'ml', 'l', 'pza'] as const;
export type TeamUnit = (typeof TEAM_UNITS)[number];

const UNIT_ALIASES: Record<string, TeamUnit> = {
  g: 'g',
  gr: 'g',
  grs: 'g',
  gramo: 'g',
  gramos: 'g',
  kg: 'kg',
  kilo: 'kg',
  kilos: 'kg',
  ml: 'ml',
  mililitro: 'ml',
  mililitros: 'ml',
  l: 'l',
  lt: 'l',
  lts: 'l',
  litro: 'l',
  litros: 'l',
  pza: 'pza',
  pz: 'pza',
  pzas: 'pza',
  pieza: 'pza',
  piezas: 'pza',
};

export function normalizeUnit(u: string): TeamUnit | null {
  return UNIT_ALIASES[teamKey(u).replace(/\.$/, '')] ?? null;
}

const name = z.string().trim().min(1, 'falta el nombre').max(120, 'nombre demasiado largo');

/** Precio de compra de un ingrediente: `price` pesos por `qty` `unit` (p. ej. $390 por 1000 g). */
export const TeamIngredientSchema = z.object({
  name,
  price: z.number().nonnegative().max(1_000_000),
  qty: z.number().positive().max(10_000_000),
  unit: z.string().transform((u, ctx) => {
    const n = normalizeUnit(u);
    if (!n) ctx.addIssue({ code: 'custom', message: 'unidad no válida' });
    return n ?? 'g';
  }),
  supplier: z.string().trim().max(120).default(''),
});
export type TeamIngredient = z.output<typeof TeamIngredientSchema>;

const MAX_JSON = 60_000;
const smallJson = (v: unknown) => JSON.stringify(v).length <= MAX_JSON;

/**
 * Receta o preparado tal como lo guarda la app (nombre, categoría, filas, rinde…). El servidor solo
 * revisa lo mínimo; el resto viaja tal cual para no romper la app cuando le agreguemos campos.
 */
export const TeamRecipeSchema = z
  .looseObject({
    nombre: name,
    cat: z.string().max(40).default(''),
    filas: z.array(z.looseObject({ n: z.string().max(120).default('') })).max(150),
  })
  .refine(smallJson, 'receta demasiado grande');
export type TeamRecipe = z.output<typeof TeamRecipeSchema>;

export const isPrepRecipe = (r: { cat?: unknown }) => r.cat === 'Preparado';

/** Ajustes de costeo (envases, costo fijo…). Objeto libre y chico. */
export const TeamParamsSchema = z
  .record(z.string(), z.unknown())
  .refine(smallJson, 'ajustes demasiado grandes');

// ---------- «Agregar sin borrar lo mío»

export interface ImportPlan {
  ingredients: TeamIngredient[];
  recipes: TeamRecipe[];
  params: Record<string, unknown> | null;
}

const filled = (v: unknown) => typeof v === 'number' && v > 0;

/**
 * Lo que un celular sube la primera vez: solo entra lo que el servidor no tiene.
 * - Un precio entra si no existe ese ingrediente con precio.
 * - Una receta entra si no existe una con ese nombre.
 * - Un ajuste numérico entra si en el servidor está vacío o en 0 (los envases, uno por uno).
 */
export function planImport(
  existing: { pricedKeys: Set<string>; recipeKeys: Set<string>; params: Record<string, unknown> | null },
  incoming: { ingredients: TeamIngredient[]; recipes: TeamRecipe[]; params: Record<string, unknown> | null },
): ImportPlan {
  const seen = new Set<string>();
  const ingredients = incoming.ingredients.filter((i) => {
    const k = teamKey(i.name);
    if (i.price <= 0 || existing.pricedKeys.has(k) || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const seenR = new Set<string>();
  const recipes = incoming.recipes.filter((r) => {
    const k = teamKey(r.nombre);
    if (existing.recipeKeys.has(k) || seenR.has(k)) return false;
    seenR.add(k);
    return true;
  });

  let params: Record<string, unknown> | null = null;
  if (incoming.params) {
    const cur = existing.params ?? {};
    const next: Record<string, unknown> = { ...cur };
    let changed = false;
    for (const [k, v] of Object.entries(incoming.params)) {
      if (k === 'envases' && v && typeof v === 'object') {
        const env = { ...((cur.envases as Record<string, unknown>) ?? {}) };
        for (const [ek, ev] of Object.entries(v as Record<string, unknown>))
          if (filled(ev) && !filled(env[ek])) {
            env[ek] = ev;
            changed = true;
          }
        next.envases = env;
      } else if (filled(v) && !filled(cur[k])) {
        next[k] = v;
        changed = true;
      }
    }
    if (changed) params = next;
  }
  return { ingredients, recipes, params };
}

// ---------- Excel: pestaña «App» publicada como CSV

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = false;
      } else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cur);
      cur = '';
    } else if (c === '\n') {
      row.push(cur);
      rows.push(row);
      row = [];
      cur = '';
    } else if (c !== '\r') cur += c;
  }
  if (cur !== '' || row.length) {
    row.push(cur);
    rows.push(row);
  }
  return rows;
}

/** "$1,234.50", "1234,5", " 390 " → número. Vacío o texto → null. */
export function parseAmount(s: string): number | null {
  let t = s.replace(/[$\s]/g, '');
  if (!t) return null;
  if (t.includes(',') && t.includes('.')) t = t.replace(/,/g, '');
  else if (/^\d{1,3}(,\d{3})+$/.test(t)) t = t.replace(/,/g, '');
  else t = t.replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
  return Number(t);
}

export interface ExcelPrices {
  rows: TeamIngredient[];
  /** Filas que no se pudieron leer, con el número de fila del Excel y el motivo. */
  problems: { line: number; name: string; reason: string }[];
}

const HEADER = ['insumo', 'precio', 'cantidad', 'unidad'];

/**
 * Pestaña «App» del Excel: columnas Insumo | Precio | Cantidad | Unidad | Proveedor (opcional).
 * La primera fila es el encabezado. Las filas vacías se ignoran; un nombre repetido usa la primera.
 */
export function parseExcelPrices(csv: string): ExcelPrices {
  const all = parseCsv(csv);
  const head = (all[0] ?? []).map(teamKey);
  if (HEADER.some((h, i) => head[i] !== h))
    throw new Error('La pestaña no tiene el encabezado Insumo | Precio | Cantidad | Unidad | Proveedor');
  const rows: TeamIngredient[] = [];
  const problems: ExcelPrices['problems'] = [];
  const seen = new Set<string>();
  all.slice(1).forEach((cells, i) => {
    const [n = '', p = '', q = '', u = '', s = ''] = cells.map((c) => c.trim());
    if (!n && !p && !q) return;
    const line = i + 2;
    const price = parseAmount(p);
    const qty = parseAmount(q);
    const r = TeamIngredientSchema.safeParse({
      name: n,
      price: price ?? -1,
      qty: qty ?? 0,
      unit: u,
      supplier: s,
    });
    if (!r.success) {
      const reason =
        price === null
          ? 'precio vacío o con texto'
          : qty === null || qty <= 0
            ? 'cantidad vacía o en 0'
            : (r.error.issues[0]?.message ?? 'fila no válida');
      problems.push({ line, name: n, reason });
      return;
    }
    const k = teamKey(r.data.name);
    if (seen.has(k)) {
      problems.push({ line, name: n, reason: 'nombre repetido; se usa la primera fila' });
      return;
    }
    seen.add(k);
    rows.push(r.data);
  });
  return { rows, problems };
}

// ---------- API /api/equipo

export interface TeamIngredientRow {
  key: string;
  name: string;
  price: number;
  qty: number;
  unit: TeamUnit;
  supplier: string;
  source: 'app' | 'excel';
  deleted: boolean;
  updatedBy: string;
  updatedAt: string;
}

export interface TeamRecipeRow {
  key: string;
  name: string;
  kind: 'drink' | 'prep';
  data: TeamRecipe;
  deleted: boolean;
  createdBy: string;
  updatedBy: string;
  updatedAt: string;
}

export interface TeamExcelStatus {
  lastSync: string;
  rows: number;
  problems: ExcelPrices['problems'];
}

// GET /api/equipo/costos?desde=ISO
export interface TeamCostsResponse {
  ingredients: TeamIngredientRow[];
  recipes: TeamRecipeRow[];
  params: { value: Record<string, unknown>; updatedBy: string; updatedAt: string } | null;
  excel: TeamExcelStatus | null;
  /** Mandar como `desde` en la siguiente consulta: trae solo lo que cambió (con un margen de unos segundos). */
  cursor: string;
}

export const TeamOpSchema = z.union([
  z.object({ type: z.literal('ingredient'), action: z.literal('put'), data: TeamIngredientSchema }),
  z.object({ type: z.literal('ingredient'), action: z.literal('delete'), name }),
  z.object({ type: z.literal('recipe'), action: z.literal('put'), data: TeamRecipeSchema }),
  z.object({ type: z.literal('recipe'), action: z.literal('delete'), name }),
  z.object({ type: z.literal('params'), action: z.literal('put'), data: TeamParamsSchema }),
]);
export type TeamOp = z.input<typeof TeamOpSchema>;

// POST /api/equipo/costos/cambios
export const TeamChangesSchema = z.object({ ops: z.array(TeamOpSchema).min(1).max(300) });
export type TeamOpResult = { ok: true } | { ok: false; reason: 'excel' | 'forbidden'; message: string };
export interface TeamChangesResponse {
  results: TeamOpResult[];
}

// POST /api/equipo/costos/importar
export const TeamImportSchema = z.object({
  ing: z.array(z.unknown()).max(2000).default([]),
  bebidas: z.array(z.unknown()).max(1000).default([]),
  params: TeamParamsSchema.nullable().default(null),
});
export interface TeamImportResponse {
  added: { ingredients: number; recipes: number; params: boolean };
  /** Filas que no se pudieron leer (nombre o motivo). */
  skipped: number;
}

export interface TeamActivity {
  at: string;
  actor: string;
  kind: 'ingredient' | 'recipe' | 'params' | 'excel' | 'inventory' | 'shift' | 'schedule';
  item: string;
  action: string;
  detail: string;
}
export interface TeamActivityResponse {
  activity: TeamActivity[];
}
