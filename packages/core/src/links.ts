/** Liga de Google Maps para una dirección (abre la app de mapas en el celular). */
export function mapsUrl(address: string): string {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address.trim())}`;
}
