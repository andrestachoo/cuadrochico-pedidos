import { describe, expect, it } from 'vitest';
import { mapsUrl } from '../src';

describe('liga de mapas', () => {
  it('abre la dirección en Google Maps', () => {
    const url = new URL(mapsUrl(' Av. Fundadores 5296, Monterrey, N.L. '));
    expect(url.origin + url.pathname).toBe('https://www.google.com/maps/search/');
    expect(url.searchParams.get('api')).toBe('1');
    expect(url.searchParams.get('query')).toBe('Av. Fundadores 5296, Monterrey, N.L.');
  });
});
