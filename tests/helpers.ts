import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

/** Create a throwaway directory for a test and return its path. */
export async function makeTempDir(prefix = 'ladder-test-'): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

/**
 * Deterministic, photo-like synthetic image (gradient + waves) so tests never
 * depend on binary fixtures. `seed` changes the pixels, and therefore the
 * content hash.
 */
export async function makePhoto(width: number, height: number, seed = 0, format: 'jpeg' | 'png' = 'jpeg'): Promise<Buffer> {
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const band = Math.sin((x + seed * 37) / 23) * 50 + Math.cos((y + seed * 17) / 19) * 40;
      data[i] = clamp((x / width) * 200 + band + 28);
      data[i + 1] = clamp((y / height) * 180 + ((seed * 24) % 90) + 20);
      data[i + 2] = clamp(140 + Math.sin((x + y + seed * 100) / 31) * 60 - (y / height) * 60);
    }
  }
  const image = sharp(data, { raw: { width, height, channels: 3 } });
  return format === 'png' ? image.png().toBuffer() : image.jpeg({ quality: 90 }).toBuffer();
}

function clamp(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}
