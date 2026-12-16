/**
 * Buzón del equipo (etapa 2): conteos, agotados, avisos, cierres de turno, peticiones de horario…
 * Cada celular manda entradas `{id, tipo, datos}` (el mismo formato que usaba el Google Form) y lee las
 * de todos. El id lo pone el celular, así que mandar dos veces la misma entrada no la duplica.
 */
import { z } from 'zod';
import { parseCsv } from './team';

const MAX_ENTRY_CHARS = 40_000;

export const InboxEntrySchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[\w.-]+$/, 'id no válido'),
    tipo: z.string().regex(/^[a-z]{2,20}$/, 'tipo no válido'),
    datos: z.looseObject({}),
  })
  .refine((e) => JSON.stringify(e.datos).length <= MAX_ENTRY_CHARS, 'entrada demasiado grande');
export type InboxEntryInput = z.infer<typeof InboxEntrySchema>;

export const InboxPostSchema = z.object({ entries: z.array(InboxEntrySchema).min(1).max(50) });

export interface InboxEntry {
  id: string;
  tipo: string;
  datos: Record<string, unknown>;
  /** Cuándo llegó al servidor (ISO UTC). */
  at: string;
  /** Quién la mandó según su sesión; en las que vienen del Form, el nombre que trae la entrada. */
  by: string;
}

export interface InboxResponse {
  entries: InboxEntry[];
  /** Número de la última entrada leída: la siguiente consulta pide `?desde=cursor`. */
  cursor: number;
}

export interface InboxPostResponse {
  /** ids guardados (nuevos o que ya estaban). */
  saved: string[];
}

// ---------- Conteos con cantidades

export type StockKind = 'insumo' | 'prep';

export interface StockItem {
  tipo: StockKind;
  id: string;
  area: string;
  valor: number;
  ml: number | null;
  ts: string;
  usuario: string;
}

export interface TeamInventoryResponse {
  /** Lo último que se contó de cada insumo y preparación, por área. */
  stock: StockItem[];
}

const isIsoDate = (s: unknown): s is string => typeof s === 'string' && !Number.isNaN(Date.parse(s));
const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/**
 * Cantidades de un conteo. La app las manda compactas en `datos.it`: `[t, id, valor, ml]`, con t = 'i'
 * (insumo) o 'p' (preparación). Las filas que no se entienden se ignoran; el conteo cuenta igual.
 */
export function stockFromCount(datos: Record<string, unknown>, fallbackTs: string, by: string): StockItem[] {
  const area = typeof datos.a === 'string' ? datos.a.trim() : '';
  if (!area || !Array.isArray(datos.it)) return [];
  const ts = isIsoDate(datos.ts) ? new Date(datos.ts).toISOString() : fallbackTs;
  const usuario = typeof datos.u === 'string' && datos.u.trim() ? datos.u.trim() : by;
  const out: StockItem[] = [];
  const seen = new Set<string>();
  for (const raw of datos.it) {
    if (!Array.isArray(raw)) continue;
    const [t, id, valor, ml] = raw as unknown[];
    if ((t !== 'i' && t !== 'p') || typeof id !== 'string' || !id.trim() || !finite(valor) || valor < 0)
      continue;
    const tipo: StockKind = t === 'i' ? 'insumo' : 'prep';
    const k = `${tipo}|${id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ tipo, id: id.trim(), area, valor, ml: finite(ml) ? ml : null, ts, usuario });
  }
  return out;
}

// ---------- Actividad

export interface InboxActivity {
  kind: 'inventory' | 'shift' | 'schedule';
  item: string;
  action: 'count' | 'soldout' | 'request' | 'notice' | 'close' | 'schedule' | 'season';
  detail: string;
}

const str = (x: unknown, max = 120) => (typeof x === 'string' ? x.trim().slice(0, max) : '');
const list = (x: unknown) =>
  Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string' && !!v.trim()) : [];
const joinNames = (names: string[], max = 4) =>
  names.slice(0, max).join(', ') + (names.length > max ? ` y ${names.length - max} más` : '');

/** Qué se anota en «Actividad» por cada entrada. `null`: no se anota (respuestas, confirmaciones…). */
export function describeEntry(tipo: string, d: Record<string, unknown>): InboxActivity | null {
  switch (tipo) {
    case 'conteo': {
      const area = str(d.a);
      if (!area) return null;
      const n = Array.isArray(d.it) ? d.it.length : finite(d.n) ? d.n : 0;
      // Las preparaciones se anotan sueltas (k = 'prep'), aparte del conteo semanal de inventario.
      if (d.k === 'prep')
        return {
          kind: 'inventory',
          item: `preparaciones de ${area}`,
          action: 'count',
          detail: n === 1 ? '1 preparación' : `${n} preparaciones`,
        };
      return {
        kind: 'inventory',
        item: area,
        action: 'count',
        detail: `${n} cantidades${d.p ? ' · conteo parcial' : ''}`,
      };
    }
    case 'agotado': {
      const n = list(d.n);
      if (!n.length) return null;
      return { kind: 'inventory', item: joinNames(n), action: 'soldout', detail: str(d.nota, 200) };
    }
    case 'extra': {
      const t = str(d.texto, 200);
      return t ? { kind: 'inventory', item: t, action: 'request', detail: str(d.urgencia, 40) } : null;
    }
    case 'aviso': {
      if (d.k) return null;
      const t = str(d.t, 200);
      return t ? { kind: 'shift', item: t, action: 'notice', detail: str(d.g, 40) } : null;
    }
    case 'cierre': {
      const k = Array.isArray(d.k) ? d.k.length : 0;
      return {
        kind: 'shift',
        item: [str(d.t), str(d.f)].filter(Boolean).join(' · ') || 'turno',
        action: 'close',
        detail: `${k} tareas`,
      };
    }
    case 'horario': {
      if (d.k !== 'sol') return null;
      const tipoPet = str(d.t) || 'petición';
      return {
        kind: 'schedule',
        item: [str(d.f), str(d.s)].filter(Boolean).join(' '),
        action: 'schedule',
        detail: tipoPet + (str(d.para) ? ` con ${str(d.para)}` : ''),
      };
    }
    case 'temporada': {
      const b = str(d.b);
      if (!b) return null;
      return {
        kind: 'inventory',
        item: b,
        action: 'season',
        detail: d.off ? 'la quitó del inventario' : str(d.t) || 'de temporada',
      };
    }
    default:
      return null;
  }
}

// ---------- Respuestas del Google Form (respaldo y celulares con la versión anterior)

const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase();

/** CSV publicado de las respuestas del Form: columnas id, tipo y datos (JSON). Ignora filas que no se entienden. */
export function parseInboxCsv(csv: string): InboxEntryInput[] {
  const rows = parseCsv(csv);
  if (!rows.length) return [];
  const head = (rows[0] ?? []).map(fold);
  const ci = head.indexOf('id');
  const ct = head.indexOf('tipo');
  const cd = head.indexOf('datos');
  if (ci < 0 || ct < 0 || cd < 0) throw new Error('El CSV del buzón no tiene las columnas id, tipo y datos.');
  const seen = new Set<string>();
  const out: InboxEntryInput[] = [];
  for (const r of rows.slice(1)) {
    let datos: unknown;
    try {
      datos = JSON.parse(r[cd] ?? '');
    } catch {
      continue;
    }
    const e = InboxEntrySchema.safeParse({ id: r[ci] ?? '', tipo: (r[ct] ?? '').trim(), datos });
    if (!e.success || seen.has(e.data.id)) continue;
    seen.add(e.data.id);
    out.push(e.data);
  }
  return out;
}
