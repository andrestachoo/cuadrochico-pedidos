import { describe, expect, it } from 'vitest';
import {
  catalogTabNeedsAlert,
  catalogTabProblem,
  catalogTabProblemMessage,
  catalogTabRows,
  catalogTabUrl,
  teamCatalogConfig,
} from '../src';

/** Pestaña de insumos como la publica Google: título, fila vacía y encabezado en la fila 4. */
const CSV_TEAM_CATALOG_SAMPLE = [
  'Catálogo de insumos,,',
  'Edita solo las columnas blancas,,',
  ',,',
  'INSUMO,Área,Proveedor',
  'Leche entera,Barra,Costco',
  'Leche de avena,Barra,Costco',
  '"Café, grano",Barra,Tostador',
  'Vasos 16 oz,Almacén,Mercado Libre',
  'Tapas,Almacén,Mercado Libre',
  'Popotes,Almacén,Mercado Libre',
  'Hielo,Cocina,OXXO',
  ',,',
].join('\n');

describe('configuración del catálogo del equipo', () => {
  it('trae las pestañas que lee la app, con gid único', () => {
    const keys = teamCatalogConfig.tabs.map((t) => t.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        'insumos',
        'preparaciones',
        'tareas',
        'relevo',
        'horario',
        'parametros',
        'costos',
        'temporada',
      ]),
    );
    const gids = teamCatalogConfig.tabs.map((t) => t.gid);
    expect(new Set(gids).size).toBe(gids.length);
    expect(catalogTabUrl(teamCatalogConfig, '123')).toMatch(/\/pub\?gid=123&single=true&output=csv$/);
  });
});

describe('última versión buena de una pestaña', () => {
  const insumos = { header: 'Insumo', minRows: 6 };

  it('cuenta las filas debajo del encabezado, aunque esté en la fila 4 y con acentos distintos', () => {
    expect(catalogTabRows(CSV_TEAM_CATALOG_SAMPLE, 'insumo')).toBe(7);
    expect(catalogTabRows('Título\n\nPreparacion,Envase\nCold brew,Garrafa\n,\n', 'Preparación')).toBe(1);
    expect(catalogTabRows('a,b\n1,2\n', 'Insumo')).toBeNull();
  });

  it('acepta una pestaña completa', () => {
    expect(catalogTabProblem(CSV_TEAM_CATALOG_SAMPLE, insumos)).toBeNull();
  });

  it('rechaza HTML, encabezado perdido o una hoja editada a medias', () => {
    expect(catalogTabProblem('<!DOCTYPE html><html>Inicia sesión</html>', insumos)).toBe('html');
    expect(catalogTabProblem('Nombre,Precio\nLeche,20\n', insumos)).toBe('no_header');
    expect(catalogTabProblem('Insumo,Área\nLeche,Barra\n', insumos)).toBe('too_few_rows');
    expect(catalogTabProblemMessage('no_header', insumos)).toContain('«Insumo»');
  });

  it('una pestaña que puede venir vacía (temporada) es buena si tiene encabezado', () => {
    expect(catalogTabProblem('Ingrediente,Precio\n', { header: 'Ingrediente', minRows: 0 })).toBeNull();
  });
});

describe('aviso de pestaña que dejó de leerse', () => {
  const now = new Date('2026-12-05T12:00:00Z');
  const h = (n: number) => new Date(now.getTime() - n * 3600_000).toISOString();

  it('avisa si lleva más de 24 h fallando, y luego una vez al día', () => {
    expect(catalogTabNeedsAlert({ error: 'HTTP 404', okAt: h(25), alertedAt: null }, now)).toBe(true);
    expect(catalogTabNeedsAlert({ error: 'HTTP 404', okAt: h(30), alertedAt: h(5) }, now)).toBe(false);
    expect(catalogTabNeedsAlert({ error: 'HTTP 404', okAt: h(60), alertedAt: h(24) }, now)).toBe(true);
  });

  it('no avisa si se leyó bien, si falla hace poco o si nunca se leyó', () => {
    expect(catalogTabNeedsAlert({ error: '', okAt: h(30), alertedAt: null }, now)).toBe(false);
    expect(catalogTabNeedsAlert({ error: 'HTTP 404', okAt: h(2), alertedAt: null }, now)).toBe(false);
    expect(catalogTabNeedsAlert({ error: 'HTTP 404', okAt: null, alertedAt: null }, now)).toBe(false);
  });
});
