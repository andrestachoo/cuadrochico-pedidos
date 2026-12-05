import { PROOF_MAX_BYTES, PROOF_TYPES } from '@cuadrochico/core';

/** Lado mayor de la foto del comprobante: suficiente para leer montos y claves de rastreo. */
const MAX_SIDE = 1600;

/**
 * Prepara el comprobante para subirlo: las fotos se reducen y se pasan a JPEG (una captura de
 * pantalla de 4 MB queda en ~300 KB); los PDF van tal cual. Lanza un Error con el mensaje para el
 * cliente si el archivo no sirve.
 */
export async function prepareProof(file: File): Promise<Blob> {
  if (file.type === 'application/pdf') {
    if (file.size > PROOF_MAX_BYTES)
      throw new Error('El PDF pesa más de 1.5 MB. Sube una captura de pantalla.');
    return file;
  }
  if (!file.type.startsWith('image/') && file.type !== '')
    throw new Error('Sube una foto o captura de pantalla, o un PDF.');
  try {
    const jpeg = await shrink(file);
    if (jpeg.size <= PROOF_MAX_BYTES) return jpeg;
  } catch {
    // El navegador no pudo leer la imagen (p. ej. HEIC fuera de Safari): se intenta tal cual.
  }
  if ((PROOF_TYPES as readonly string[]).includes(file.type) && file.size <= PROOF_MAX_BYTES) return file;
  throw new Error('No pudimos leer esa imagen. Sube una captura de pantalla (JPG o PNG) o un PDF.');
}

async function shrink(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('sin canvas');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('sin blob'))), 'image/jpeg', 0.82),
  );
}
