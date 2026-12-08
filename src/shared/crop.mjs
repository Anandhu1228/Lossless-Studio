/** Crop amounts are pixels. Even numbers keep the colour planes aligned, so nothing is resampled. */

export function evenPx(n) {
  const v = Math.round(Number(n) || 0);
  return Math.max(0, v - (v & 1));
}

/**
 * crop = { mode?: 'remove'|'fit'|'fill', top, bottom, left, right, color? }
 * Returns null when the crop removes nothing, or { error } when it leaves no picture.
 */
export function normalizeCrop(crop, width, height) {
  if (!crop || !width || !height) return null;
  const top = evenPx(crop.top);
  const bottom = evenPx(crop.bottom);
  const left = evenPx(crop.left);
  const right = evenPx(crop.right);
  if (top + bottom + left + right === 0) return null;
  const w = width - left - right;
  const h = height - top - bottom;
  if (w < 2 || h < 2) return { error: `Crop is too large for ${width}×${height}.` };
  const mode = crop.mode === 'fit' || crop.mode === 'fill' ? crop.mode : 'remove';
  const color = /^#[0-9a-fA-F]{6}$/.test(crop.color || '') ? crop.color.toLowerCase() : '#000000';
  return { mode, top, bottom, left, right, width: w, height: h, color };
}

export function sameCrop(a, b) {
  return !!a && !!b && !a.error && !b.error
    && a.mode === b.mode && a.top === b.top && a.bottom === b.bottom && a.left === b.left && a.right === b.right;
}
