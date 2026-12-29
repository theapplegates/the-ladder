import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { encodeToFiles } from '../src/pipeline/build.ts';
import {
  buildSupportProbes,
  decodeJxl,
  encodeVariant,
  ensureEncodersReady,
  probeImage,
  validateEncodingSettings,
} from '../src/pipeline/encode.ts';
import { DEFAULT_ENCODING, type EncodeSettings, type Format } from '../src/pipeline/types.ts';
import { makePhoto, makeTempDir, removeDir } from './helpers.ts';

test.before(async () => {
  await ensureEncodersReady();
});

/** Verify the real container bytes of an encoded file and return its dimensions. */
async function inspectFormat(file: Buffer, format: Format): Promise<{ width: number; height: number }> {
  const head = file.subarray(0, 16);
  if (format === 'jxl') {
    // JPEG XL codestream signature: 0xFF 0x0A.
    assert.equal(head[0], 0xff, 'JXL signature byte 0');
    assert.equal(head[1], 0x0a, 'JXL signature byte 1');
    const decoded = await decodeJxl(file);
    assert.ok(decoded.data.length >= decoded.width * decoded.height * 4, 'JXL decodes to RGBA pixels');
    return { width: decoded.width, height: decoded.height };
  }
  if (format === 'avif') {
    // ISO-BMFF: [size]["ftyp"]["avif"|"avis"]...
    assert.equal(head.subarray(4, 8).toString('latin1'), 'ftyp');
    assert.match(head.subarray(8, 12).toString('latin1'), /^avi[fs]$/);
    const meta = await sharp(file).metadata();
    assert.equal(meta.format, 'heif');
    return { width: meta.width!, height: meta.height! };
  }
  // RIFF....WEBP
  assert.equal(head.subarray(0, 4).toString('latin1'), 'RIFF');
  assert.equal(head.subarray(8, 12).toString('latin1'), 'WEBP');
  const meta = await sharp(file).metadata();
  assert.equal(meta.format, 'webp');
  return { width: meta.width!, height: meta.height! };
}

test('encodeToFiles turns explicit widths into real JXL, AVIF and WebP files', async () => {
  const dir = await makeTempDir();
  try {
    const source = path.join(dir, 'photo.jpg');
    await sharp(await makePhoto(960, 640, 3)).jpeg({ quality: 92 }).toFile(source);
    const outDir = path.join(dir, 'out');

    // 1280 exceeds the source's 960px: it is clamped, never upscaled.
    const result = await encodeToFiles({
      source,
      widths: [320, 640, 1280],
      outDir,
      encoding: DEFAULT_ENCODING,
      concurrency: 3,
    });

    assert.equal(result.id, 'photo');
    assert.deepEqual([result.intrinsic.width, result.intrinsic.height], [960, 640]);
    assert.deepEqual(result.widths, [320, 640, 960]);
    assert.equal(result.files.length, 9);

    // Format priority order in the result, widths ascending inside each format.
    assert.deepEqual(
      result.files.map((f) => `${f.format}:${f.width}`),
      [
        'jxl:320', 'jxl:640', 'jxl:960',
        'avif:320', 'avif:640', 'avif:960',
        'webp:320', 'webp:640', 'webp:960',
      ],
    );

    const seenUrls = new Set<string>();
    for (const file of result.files) {
      assert.equal(file.cached, false);
      assert.match(path.basename(file.path), new RegExp(`^photo-${file.width}-[0-9a-f]{8}\\.${file.format}$`));
      assert.equal(path.extname(file.path), `.${file.format}`);
      assert.equal(file.url, undefined, 'no publicPath → no URL');

      const bytes = await readFile(file.path);
      assert.equal(bytes.byteLength, file.bytes);
      assert.equal((await stat(file.path)).size, file.bytes);
      assert.equal((await readFile(file.path)).equals(bytes), true);
      assert.ok(file.bytes > 0);

      const dims = await inspectFormat(bytes, file.format);
      assert.equal(dims.width, file.width, `${file.format} width`);
      // Height is the exact source aspect rounded: 640/960 = 2/3.
      assert.equal(file.height, Math.round((640 * file.width) / 960), 'reported height');
      assert.equal(dims.height, file.height, `${file.format} height`);
      seenUrls.add(path.basename(file.path));
    }
    assert.equal(seenUrls.size, 9, 'every variant has its own file name');

    // Magic bytes differ per format even at the same dimensions.
    assert.ok(result.files.every((f) => f.bytes > 100));

    // Re-running with the same inputs is a pure cache hit.
    const cached = await encodeToFiles({ source, widths: [320, 640, 1280], outDir, encoding: DEFAULT_ENCODING });
    assert.equal(cached.files.length, 9);
    assert.ok(cached.files.every((f) => f.cached), 'second run uses the content-addressed cache');
    assert.deepEqual(cached.files.map((f) => f.path), result.files.map((f) => f.path));
    assert.deepEqual(cached.files.map((f) => f.bytes), result.files.map((f) => f.bytes));

    // force re-encodes to the same URLs.
    const forced = await encodeToFiles({
      source,
      widths: [320, 640, 1280],
      outDir,
      encoding: DEFAULT_ENCODING,
      force: true,
    });
    assert.ok(forced.files.every((f) => !f.cached));
    assert.deepEqual(forced.files.map((f) => f.path), result.files.map((f) => f.path));

    // Changing only the WebP setting only invalidates WebP files.
    const tweaked: EncodeSettings = {
      ...DEFAULT_ENCODING,
      webp: { ...DEFAULT_ENCODING.webp, quality: 55 },
    };
    const after = await encodeToFiles({ source, widths: [320, 640, 1280], outDir, encoding: tweaked });
    assert.equal(after.files.length, 9);
    for (const file of after.files) {
      const before = result.files.find((f) => f.format === file.format && f.width === file.width)!;
      if (file.format === 'webp') {
        assert.equal(file.cached, false, 'webp re-encoded after quality change');
        assert.notEqual(file.path, before.path, 'webp filename carries a new signature');
        assert.ok((await readFile(file.path)).byteLength > 0);
      } else {
        assert.equal(file.cached, true, `${file.format} stays cached when only webp changes`);
        assert.equal(file.path, before.path);
      }
    }
    const webpBytes = (files: typeof result.files) =>
      files.filter((f) => f.format === 'webp').reduce((sum, f) => sum + f.bytes, 0);
    assert.ok(webpBytes(after.files) < webpBytes(result.files), 'lower WebP quality produces smaller files');

    // Custom id + publicPath shape the URLs, default id comes from the file name.
    const renamed = await encodeToFiles({
      source,
      widths: [480],
      outDir,
      id: 'hero-shot',
      publicPath: '/static/enc/',
      encoding: DEFAULT_ENCODING,
    });
    assert.equal(renamed.files.length, 3);
    for (const file of renamed.files) {
      assert.match(path.basename(file.path), new RegExp(`^hero-shot-480-[0-9a-f]{8}\\.${file.format}$`));
      assert.equal(file.url, `/static/enc/${path.basename(file.path)}`);
    }
    assert.deepEqual(renamed.files.map((f) => f.format), ['jxl', 'avif', 'webp']);
  } finally {
    await removeDir(dir);
  }
});

test('explicit widths wider than the source never upscale it', async () => {
  const dir = await makeTempDir();
  try {
    const source = path.join(dir, 'small.jpg');
    await sharp(await makePhoto(480, 320, 1)).jpeg().toFile(source);
    const result = await encodeToFiles({ source, widths: [2000, 100], outDir: path.join(dir, 'out') });
    assert.deepEqual(result.widths, [100, 480]);
    assert.equal(result.files.length, 6);
    for (const file of result.files) {
      const dims = await inspectFormat(await readFile(file.path), file.format);
      assert.equal(dims.width, file.width);
      assert.ok(dims.width <= 480);
    }
  } finally {
    await removeDir(dir);
  }
});

test('encodeToFiles rejects bad dimensions', async () => {
  const dir = await makeTempDir();
  try {
    const source = path.join(dir, 'photo.jpg');
    await sharp(await makePhoto(64, 64)).jpeg().toFile(source);
    await assert.rejects(encodeToFiles({ source, widths: [], outDir: dir }), /non-empty/);
    await assert.rejects(encodeToFiles({ source, widths: [0], outDir: dir }), /positive integer/);
    await assert.rejects(encodeToFiles({ source, widths: [12.5], outDir: dir }), /positive integer/);
  } finally {
    await removeDir(dir);
  }
});

test('probeImage reads intrinsic dimensions from the pixels; EXIF orientation is applied', async () => {
  const jpeg = await makePhoto(320, 200, 2);
  const fromJpeg = await probeImage(jpeg);
  assert.equal(fromJpeg.width, 320);
  assert.equal(fromJpeg.height, 200);
  assert.equal(fromJpeg.aspectRatio, 320 / 200);

  const png = await makePhoto(123, 456, 2, 'png');
  const fromPng = await probeImage(png);
  assert.equal(fromPng.width, 123);
  assert.equal(fromPng.height, 456);

  // Orientation 6 = rotate 90° clockwise on display: a 300×200 sensor becomes 200×300.
  const rotated = await sharp(await makePhoto(300, 200, 4)).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  assert.equal((await sharp(rotated).metadata()).orientation, 6);
  const intrinsic = await probeImage(rotated);
  assert.deepEqual([intrinsic.width, intrinsic.height], [200, 300]);
  assert.equal(intrinsic.aspectRatio, 200 / 300);

  // Encoders start from the same oriented pixels as the probe.
  const variant = await encodeVariant(rotated, 'webp', 100, DEFAULT_ENCODING);
  assert.deepEqual([variant.width, variant.height], [100, 150]);
  const meta = await sharp(variant.data).metadata();
  assert.deepEqual([meta.width, meta.height], [100, 150]);

  await assert.rejects(probeImage(Buffer.from('not an image')), /Input buffer/);
});

test('encodeVariant validates widths', async () => {
  const photo = await makePhoto(80, 60);
  await assert.rejects(encodeVariant(photo, 'jxl', 0, DEFAULT_ENCODING), /Invalid target width/);
  await assert.rejects(encodeVariant(photo, 'avif', -10, DEFAULT_ENCODING), /Invalid target width/);
  await assert.rejects(encodeVariant(photo, 'webp', 1.5, DEFAULT_ENCODING), /Invalid target width/);
});

test('validateEncodingSettings rejects out-of-range quality and effort', () => {
  assert.doesNotThrow(() => validateEncodingSettings(DEFAULT_ENCODING));
  const bad = (patch: Partial<Record<Format, Partial<EncodeSettings[Format]>>>) =>
    validateEncodingSettings({
      jxl: { ...DEFAULT_ENCODING.jxl, ...patch.jxl },
      avif: { ...DEFAULT_ENCODING.avif, ...patch.avif },
      webp: { ...DEFAULT_ENCODING.webp, ...patch.webp },
    });
  assert.throws(() => bad({ jxl: { quality: 101 } }), /Invalid encoding\.jxl\.quality: 101 \(expected 0–100\)/);
  assert.throws(() => bad({ avif: { quality: -1 } }), /Invalid encoding\.avif\.quality/);
  assert.throws(() => bad({ webp: { quality: Number.NaN } }), /Invalid encoding\.webp\.quality/);
  assert.throws(() => bad({ jxl: { effort: 0 } }), /Invalid encoding\.jxl\.effort: 0 \(expected 1–9\)/);
  assert.throws(() => bad({ jxl: { effort: 10 } }), /Invalid encoding\.jxl\.effort/);
  assert.throws(() => bad({ avif: { effort: 10 } }), /Invalid encoding\.avif\.effort/);
  assert.throws(() => bad({ webp: { effort: 7 } }), /Invalid encoding\.webp\.effort: 7 \(expected 0–6\)/);
  assert.doesNotThrow(() => bad({ avif: { effort: 0 }, webp: { effort: 6 }, jxl: { effort: 1 } }));
});

test('buildSupportProbes returns tiny real images in priority order (jxl, avif, webp)', async () => {
  const probes = await buildSupportProbes(DEFAULT_ENCODING);
  assert.deepEqual(Object.keys(probes), ['jxl', 'avif', 'webp']);
  for (const format of ['jxl', 'avif', 'webp'] as const) {
    assert.ok(probes[format].startsWith(`data:image/${format};base64,`), `${format} probe MIME`);
    const bytes = Buffer.from(probes[format].split(',')[1], 'base64');
    assert.ok(bytes.byteLength > 0 && bytes.byteLength < 2000, `${format} probe is tiny (${bytes.byteLength} B)`);
    if (format === 'jxl') {
      const decoded = await decodeJxl(bytes);
      assert.deepEqual([decoded.width, decoded.height], [2, 2]);
    } else {
      const meta = await sharp(bytes).metadata();
      assert.deepEqual([meta.width, meta.height], [2, 2]);
    }
  }
  assert.equal(new Set(Object.values(probes)).size, 3);
});
