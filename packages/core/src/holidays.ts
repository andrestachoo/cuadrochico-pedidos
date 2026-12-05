/**
 * Días de descanso obligatorio en México (Ley Federal del Trabajo, art. 74). Se calculan por año, así que no
 * hay que actualizar ninguna lista. Los que no son oficiales (Jueves y Viernes Santo, 2 de noviembre,
 * 12 de diciembre…) se cierran a mano con `closedDates` en settings.json.
 */

const pad = (n: number) => String(n).padStart(2, '0');

/** N-ésimo lunes (1 = primero) de un mes, como YYYY-MM-DD. */
function nthMonday(year: number, month: number, n: number): string {
  const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const firstMonday = 1 + ((8 - firstDow) % 7);
  return `${year}-${pad(month)}-${pad(firstMonday + (n - 1) * 7)}`;
}

export interface Holiday {
  date: string;
  name: string;
}

/** Feriados oficiales de un año, en orden. */
export function mexicanHolidays(year: number): Holiday[] {
  const out: Holiday[] = [
    { date: `${year}-01-01`, name: 'Año Nuevo' },
    { date: nthMonday(year, 2, 1), name: 'Día de la Constitución' },
    { date: nthMonday(year, 3, 3), name: 'Natalicio de Benito Juárez' },
    { date: `${year}-05-01`, name: 'Día del Trabajo' },
    { date: `${year}-09-16`, name: 'Día de la Independencia' },
    { date: nthMonday(year, 11, 3), name: 'Día de la Revolución' },
    { date: `${year}-12-25`, name: 'Navidad' },
  ];
  // Cada seis años, el día que toma posesión la presidencia (2024, 2030, …).
  if (year >= 2024 && (year - 2024) % 6 === 0)
    out.splice(5, 0, { date: `${year}-10-01`, name: 'Transmisión del Poder Ejecutivo' });
  return out;
}

/** Nombre del feriado en esa fecha (YYYY-MM-DD), o `null` si es día normal. */
export function holidayOn(date: string): string | null {
  const year = Number(date.slice(0, 4));
  return mexicanHolidays(year).find((h) => h.date === date)?.name ?? null;
}
