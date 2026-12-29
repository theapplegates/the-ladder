import raw from '../generated/images.json';
import type { FormatEntry, ImageEntry, PictureGroup, ResponsiveManifest } from '../pipeline/types.ts';

/** Manifest written by `ladder build` (run automatically by the Astro integration). */
export const manifest = raw as unknown as ResponsiveManifest;

export function image(id: string): ImageEntry {
  const entry = manifest.images[id];
  if (!entry) {
    const known = Object.keys(manifest.images).join(', ');
    throw new Error(`[ladder] Unknown image id "${id}". Add it to ladder.config.ts (known: ${known}).`);
  }
  return entry;
}

/**
 * Art-direction groups of an image, in ascending viewport order. Handles an
 * older manifest without `artDirection` by treating the whole image as one
 * unconditional group.
 */
export function imageGroups(entry: ImageEntry): PictureGroup[] {
  if (entry.artDirection && entry.artDirection.length > 0) return entry.artDirection;
  return [
    {
      from: 0,
      to: null,
      media: null,
      range: entry.plan.range ?? { from: 0, to: null },
      crop: null,
      intrinsic: entry.intrinsic,
      slot: entry.slot,
      plan: entry.plan,
      widths: entry.widths,
      sizes: entry.sizes,
      formats: entry.formats,
    },
  ];
}

/** The formats of an image's default (last, unconditional) group. */
export function defaultFormats(group: PictureGroup): Record<'jxl' | 'avif' | 'webp', FormatEntry> {
  return group.formats;
}

/** Format a byte count for display. */
export function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MB` : `${(bytes / 1024).toFixed(1)} KB`;
}
