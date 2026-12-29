import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { buildSite } from '../src/pipeline/build.ts';
import { decodeJxl } from '../src/pipeline/encode.ts';
import { cropRect, mediaQueryFor, normalizeArtDirection } from '../src/pipeline/art.ts';
import {
  evaluateSizes,
  planImage,
  renderedSlotWidth,
  slotCap,
  normalizeLayout,
} from '../src/pipeline/breakpoints.ts';
import {
  DEFAULT_LAYOUT,
  defineSite,
  type LayoutConfig,
  type ResponsiveManifest,
  type SiteConfig,
  type Slot,
} from '../src/pipeline/types.ts';
import { makePhoto, makeTempDir, removeDir } from './helpers.ts';

/* ------------------------------------------------------------------ */
/* Crops                                                               */
/* ------------------------------------------------------------------ */

test('cropRect keeps the largest rectangle of the requested aspect around the focus', () => {
  // 1600×900 (16:9) → 1:1 keeps full height, trims sides to 900×900.
  assert.deepEqual(cropRect(1600, 900, 1), { aspect: 1, left: 350, top: 0, width: 900, height: 900 });
  assert.deepEqual(cropRect(1600, 900, 1, { x: 0 }), { aspect: 1, left: 0, top: 0, width: 900, height: 900 });
  assert.deepEqual(cropRect(1600, 900, 1, { x: 1 }), { aspect: 1, left: 700, top: 0, width: 900, height: 900 });
  // 900×1600 portrait → 16:9 keeps full width, trims top/bottom.
  assert.deepEqual(cropRect(900, 1600, 16 / 9), { aspect: 16 / 9, left: 0, top: 547, width: 900, height: 506 });
  assert.deepEqual(cropRect(900, 1600, 16 / 9, { y: 0 }), { aspect: 16 / 9, left: 0, top: 0, width: 900, height: 506 });
  // Same aspect → no crop; no aspect → no crop.
  assert.equal(cropRect(1600, 900, 16 / 9), null);
  assert.equal(cropRect(1600, 900, undefined, { x: 0.2 }), null);
  // Focus is clamped and the rectangle never leaves the source.
  const wide = cropRect(1000, 500, 5, { x: 2, y: 2 })!;
  assert.deepEqual(wide, { aspect: 5, left: 0, top: 300, width: 1000, height: 200 });
});

test('normalizeArtDirection validates layers and computes contiguous ranges', () => {
  assert.deepEqual(normalizeArtDirection(), [{ from: 0, to: null, focus: { x: 0.5, y: 0.5 } }]);
  const layers = normalizeArtDirection([
    { aspect: 1, slot: { fixedWidth: 83 } },
    { from: 768, aspect: 4 / 3, focus: { x: 0.2 }, slot: { maxHeight: 121 } },
    { from: 1024 },
  ]);
  assert.deepEqual(
    layers.map((l) => [l.from, l.to]),
    [
      [0, 768],
      [768, 1024],
      [1024, null],
    ],
  );
  assert.deepEqual(layers[1].focus, { x: 0.2, y: 0.5 });

  assert.throws(() => normalizeArtDirection([]), /non-empty/);
  assert.throws(() => normalizeArtDirection([{ from: 400 }]), /artDirection\[0\]\.from must be 0/);
  assert.throws(() => normalizeArtDirection([{ from: 0 }, { aspect: 1 }]), /from is required/);
  assert.throws(() => normalizeArtDirection([{ from: 0 }, { from: 0 }]), /strictly ascending/);
  assert.throws(() => normalizeArtDirection([{ from: 0 }, { from: 400 }, { from: 300 }]), /strictly ascending/);
  assert.throws(() => normalizeArtDirection([{ aspect: 0 }]), /aspect must be a positive/);
  assert.throws(() => normalizeArtDirection([{ focus: { x: 2 } }]), /focus coordinates/);
  assert.throws(() => normalizeArtDirection([{ slot: { maxHeight: -1 } }]), /maxHeight must be a positive/);
  assert.throws(() => normalizeArtDirection([{ slot: { fraction: 2 } }]), /fraction must be in/);
});

test('mediaQueryFor emits cascading upper bounds with fractional-safe insets', () => {
  assert.equal(mediaQueryFor(null), null);
  assert.equal(mediaQueryFor(768), '(max-width: 767px)');
  assert.equal(mediaQueryFor(1000), '(max-width: 999px)');
  assert.equal(mediaQueryFor(640), '(max-width: 639px)');
});

/* ------------------------------------------------------------------ */
/* Slots: fractions, gaps, frames, fixed widths                        */
/* ------------------------------------------------------------------ */

const FRACTIONAL_LAYOUT: LayoutConfig = {
  minViewport: 320,
  maxViewport: 1440,
  containerMax: 600,
  gutters: [
    { minWidth: 0, px: 16 },
    { minWidth: 600, px: 24 },
    { minWidth: 800, px: 32 },
  ],
  densities: [1, 1.5, 2],
  tolerance: 0.04,
};

test('slotCap understands fraction, gap, inset and fixedWidth', () => {
  const layout = normalizeLayout(FRACTIONAL_LAYOUT);
  // (600 − 70) × 0.5 − 2 = 263
  assert.equal(slotCap({ fraction: 0.5, gap: 70, inset: 2 }, 3 / 2, layout), 263);
  // (600 − 30) / 2.05 = 278.05
  assert.ok(Math.abs(slotCap({ fraction: 1 / 2.05, gap: 30 }, 3 / 2, layout) - 570 / 2.05) < 1e-9);
  assert.equal(slotCap({ fixedWidth: 83 }, 1, layout), 83);
  // Fixed width still respects maxHeight × aspect.
  assert.ok(Math.abs(slotCap({ fixedWidth: 154, maxHeight: 121 }, 0.1, layout) - 12.1) < 1e-9);
  // A capped slot never exceeds its fluid maximum.
  assert.equal(slotCap({ maxWidth: 2000 }, 1.5, layout), 600);
});

test('fractional and fixed slots produce truthful sizes and cover every DPR', () => {
  const layout = normalizeLayout(FRACTIONAL_LAYOUT);
  const slots: Slot[] = [
    { fraction: 0.5, gap: 70, inset: 2 },
    { fraction: 1 / 2.05, gap: 30 },
    { fraction: 0.4, gap: 0, inset: 0, maxHeight: 300 },
    { fixedWidth: 83 },
    { fixedWidth: 154, maxHeight: 121 },
    { maxWidth: 620, fraction: 0.75, gap: 20 },
  ];
  const intrinsics = [
    { width: 1200, height: 900, aspectRatio: 1200 / 900 },
    { width: 900, height: 1600, aspectRatio: 900 / 1600 },
    { width: 400, height: 400, aspectRatio: 1 },
  ];
  for (const slot of slots) {
    for (const intrinsic of intrinsics) {
      const plan = planImage(intrinsic, layout, slot);
      const label = `${JSON.stringify(slot)} on ${intrinsic.width}×${intrinsic.height}`;
      assert.ok(plan.widths.length > 0, label);
      assert.ok(plan.widths.every((w) => w <= intrinsic.width), label);
      assert.ok(plan.slotCap > 0, label);
      // sizes matches the slot model across the whole designed range, including
      // every breakpoint from both sides.
      const probes = new Set<number>();
      for (let v = layout.minViewport; v <= layout.maxViewport; v++) probes.add(v);
      for (const bp of plan.breakpoints) {
        for (const d of [-0.001, 0, 0.001]) probes.add(bp.viewport + d);
      }
      for (const v of probes) {
        if (v < layout.minViewport || v > layout.maxViewport) continue;
        const rendered = renderedSlotWidth(layout, slot, intrinsic.aspectRatio, v);
        const reported = evaluateSizes(plan.sizes, v);
        assert.ok(Math.abs(reported - rendered) <= 0.02, `${label} @${v}: ${reported} vs ${rendered}`);
        for (const density of layout.densities) {
          const need = Math.min(intrinsic.width, Math.ceil(rendered * density - 1e-7));
          assert.ok(plan.widths.some((w) => w >= need), `${label} @${v} @${density}x needs ${need}px`);
        }
      }
    }
  }
});

test('a fixed-width slot is a single constant sizes entry', () => {
  const plan = planImage({ width: 1000, height: 1000, aspectRatio: 1 }, FRACTIONAL_LAYOUT, {
    fixedWidth: 83,
    maxHeight: 83,
  });
  assert.equal(plan.sizes, '83px');
  assert.deepEqual(plan.widths, [83, 125, 166]);
  assert.equal(plan.slotCap, 83);
});

test('art-direction layers plan independently over their own viewport ranges', () => {
  const intrinsic = { width: 1600, height: 900, aspectRatio: 16 / 9 };
  const mobileSlot: Slot = { fixedWidth: 200, maxHeight: 200 };
  const desktopSlot: Slot = { fraction: 0.5, gap: 40 };
  const mobile = planImage(intrinsic, FRACTIONAL_LAYOUT, mobileSlot, { from: 0, to: 640 });
  const desktop = planImage(intrinsic, FRACTIONAL_LAYOUT, desktopSlot, { from: 640 });
  assert.equal(mobile.sizes, '200px');
  assert.deepEqual(mobile.widths, [200, 300, 400]);
  assert.deepEqual(
    mobile.breakpoints.map((b) => b.viewport),
    [320, 600, 640],
  );
  assert.deepEqual(
    desktop.breakpoints.map((b) => b.viewport),
    [640, 648, 800, 1440],
  );
  // At 640px the desktop column is (640 − 48 − 40) / 2 = 276px.
  assert.equal(evaluateSizes(desktop.sizes, 640), 276);
  assert.equal(evaluateSizes(desktop.sizes, 1440), 280);
  // A layer that never applies in the designed range still yields a valid plan.
  const outside = planImage(intrinsic, FRACTIONAL_LAYOUT, mobileSlot, { from: 1500 });
  assert.equal(outside.sizes, '200px');
  assert.deepEqual(outside.intervals, []);
});

/* ------------------------------------------------------------------ */
/* buildSite: manifest, encoding, cache invalidation                   */
/* ------------------------------------------------------------------ */

const SITE_LAYOUT: LayoutConfig = {
  minViewport: 320,
  maxViewport: 1440,
  containerMax: 600,
  gutters: [{ minWidth: 0, px: 16 }],
  densities: [1, 2],
  tolerance: 0.05,
};

const SITE_ENCODING = {
  jxl: { quality: 80, effort: 2 },
  avif: { quality: 60, effort: 2 },
  webp: { quality: 80, effort: 2 },
} as const;

async function writeTwoTonePhoto(file: string): Promise<void> {
  // 800×400, left half red, right half blue, so crops can be told apart.
  const raw = Buffer.alloc(800 * 400 * 3);
  for (let y = 0; y < 400; y++) {
    for (let x = 0; x < 800; x++) {
      const i = (y * 800 + x) * 3;
      if (x < 400) {
        raw[i] = 230;
        raw[i + 1] = 20;
        raw[i + 2] = 20;
      } else {
        raw[i] = 20;
        raw[i + 1] = 30;
        raw[i + 2] = 230;
      }
    }
  }
  await sharp(raw, { raw: { width: 800, height: 400, channels: 3 } }).jpeg({ quality: 95 }).toFile(file);
}

function artConfig(): SiteConfig {
  return defineSite({
    layout: SITE_LAYOUT,
    encoding: SITE_ENCODING,
    sourceDir: 'src-images',
    outDir: 'out/images',
    publicPath: '/img',
    manifestPath: 'gen/images.json',
    images: [
      {
        id: 'art',
        file: 'two-tone.jpg',
        artDirection: [
          { from: 0, aspect: 1, focus: { x: 1 }, slot: { fixedWidth: 150 } },
          { from: 500, aspect: 3 / 2, slot: { fraction: 0.5, gap: 20 } },
          { from: 900, slot: { maxWidth: 420 } },
        ],
      },
    ],
  });
}

async function readManifest(root: string): Promise<ResponsiveManifest> {
  return JSON.parse(await readFile(path.join(root, 'gen/images.json'), 'utf8')) as ResponsiveManifest;
}

async function pixelAt(file: string, x: number, y: number): Promise<[number, number, number]> {
  const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * info.channels;
  return [data[i], data[i + 1], data[i + 2]];
}

test('buildSite emits art-direction groups with media queries, crops and independently planned ladders', async () => {
  const root = await makeTempDir('ladder-art-');
  try {
    await mkdir(path.join(root, 'src-images'), { recursive: true });
    await writeTwoTonePhoto(path.join(root, 'src-images/two-tone.jpg'));
    const result = await buildSite({ root, config: artConfig() });
    const entry = result.manifest.images.art;
    assert.deepEqual([entry.intrinsic.width, entry.intrinsic.height], [800, 400]);
    assert.equal(entry.artDirection.length, 3);

    const [mobile, tablet, desktop] = entry.artDirection;
    assert.deepEqual([mobile.from, mobile.to, mobile.media], [0, 500, '(max-width: 499px)']);
    assert.deepEqual([tablet.from, tablet.to, tablet.media], [500, 900, '(max-width: 899px)']);
    assert.deepEqual([desktop.from, desktop.to, desktop.media], [900, null, null]);
    // Top-level mirrors the default (last) group.
    assert.equal(entry.sizes, desktop.sizes);
    assert.deepEqual(entry.formats, desktop.formats);

    // Crop geometry: square from the right (focus x = 1), then a centred 3:2 crop, then uncropped.
    assert.deepEqual(mobile.crop, { aspect: 1, left: 400, top: 0, width: 400, height: 400 });
    assert.deepEqual([mobile.intrinsic.width, mobile.intrinsic.height], [400, 400]);
    assert.deepEqual(tablet.crop, { aspect: 1.5, left: 100, top: 0, width: 600, height: 400 });
    assert.deepEqual([tablet.intrinsic.width, tablet.intrinsic.height], [600, 400]);
    assert.equal(desktop.crop, null);
    assert.deepEqual(desktop.intrinsic, entry.intrinsic);

    assert.equal(mobile.sizes, '150px');
    assert.deepEqual(mobile.widths, [150, 300]);
    assert.ok(mobile.widths.every((w) => w <= 400));
    assert.ok(tablet.widths.every((w) => w <= 800));
    assert.ok(desktop.widths.every((w) => w <= 800));

    // Every listed file exists, is decodable and matches the advertised width.
    // Different crops never collide on disk even at the same width.
    const files = new Map<string, { width: number; height: number }>();
    for (const group of entry.artDirection) {
      for (const format of ['jxl', 'avif', 'webp'] as const) {
        const parts = group.formats[format].srcset.split(', ');
        assert.equal(parts.length, group.widths.length);
        for (const part of parts) {
          const [url, descriptor] = part.split(' ');
          const width = Number(descriptor.slice(0, -1));
          assert.equal(descriptor, `${width}w`);
          if (files.has(url)) continue;
          const buffer = await readFile(path.join(root, 'out/images', url.replace('/img/', '')));
          let actualWidth: number;
          let actualHeight: number;
          if (format === 'jxl') {
            const decoded = await decodeJxl(buffer);
            actualWidth = decoded.width;
            actualHeight = decoded.height;
          } else {
            const meta = await sharp(buffer).metadata();
            actualWidth = meta.width!;
            actualHeight = meta.height!;
          }
          assert.equal(actualWidth, width, url);
          // Height follows the cropped aspect ratio.
          const expectedHeight = Math.round((width * group.intrinsic.height) / group.intrinsic.width);
          assert.equal(actualHeight, expectedHeight, url);
          files.set(url, { width, height: actualHeight });
        }
        assert.ok(group.formats[format].srcset.includes(' /img/art/art-'));
        assert.match(
          group.formats[format].fallback,
          new RegExp(`^/img/art/art-\\d+-[0-9a-f]{8}\\.${format}$`),
        );
      }
    }
    const uniqueNames = new Set(files.keys());
    assert.equal(uniqueNames.size, files.size);
    // Mobile 150px and tablet/desktop 150px (if derived) must not share a file name across crops.
    const perGroupFirst = entry.artDirection.map((g) => g.formats.webp.srcset.split(', ')[0].split(' ')[0]);
    assert.equal(new Set(perGroupFirst).size, 3);

    // The mobile crop really kept the right (blue) half of the source.
    const mobileWebp = path.join(root, 'out/images', mobile.formats.webp.fallback!.replace('/img/', ''));
    const [r, , b] = await pixelAt(mobileWebp, 10, 10);
    assert.ok(b > r + 80, `expected blue right half, got rgb(${r},…,${b})`);

    // The default fallback is picked from the default group's widths.
    assert.ok(desktop.widths.includes(Number(desktop.formats.webp.fallback.match(/-(\d+)-/)?.[1])));
  } finally {
    await removeDir(root);
  }
});

test('changing an art-direction crop invalidates only that layer and cleans old files', async () => {
  const root = await makeTempDir('ladder-art-cache-');
  try {
    await mkdir(path.join(root, 'src-images'), { recursive: true });
    await writeTwoTonePhoto(path.join(root, 'src-images/two-tone.jpg'));
    const first = await buildSite({ root, config: artConfig() });
    const filesBefore = await readdir(path.join(root, 'out/images/art'));
    const cache = await buildSite({ root, config: artConfig() });
    assert.equal(cache.encoded, 0);
    assert.ok(cache.cached > 0);

    const changed = artConfig();
    changed.images[0].artDirection![1] = {
      from: 500,
      aspect: 1,
      slot: { fraction: 0.5, gap: 20 },
    };
    const second = await buildSite({ root, config: changed });
    assert.ok(second.encoded > 0);
    assert.ok(second.cached > 0, 'unchanged layers stay cached');
    const filesAfter = await readdir(path.join(root, 'out/images/art'));
    const oldTabletUrls = first.manifest.images.art.artDirection[1].formats.webp.srcset
      .split(', ')
      .map((p) => p.split(' ')[0].split('/').pop()!);
    for (const name of oldTabletUrls) assert.ok(!filesAfter.includes(name), `${name} should have been removed`);
    for (const name of filesAfter) assert.ok(filesBefore.includes(name) || !oldTabletUrls.includes(name));
    const manifest = await readManifest(root);
    assert.deepEqual(manifest.images.art.artDirection[1].crop, {
      aspect: 1,
      left: 200,
      top: 0,
      width: 400,
      height: 400,
    });
    // The centre square starts in the red left half.
    const webp = path.join(
      root,
      'out/images',
      manifest.images.art.artDirection[1].formats.webp.fallback!.replace('/img/', ''),
    );
    const [r, , b] = await pixelAt(webp, 5, 5);
    assert.ok(r > b + 80, `expected red left half, got rgb(${r},…,${b})`);
  } finally {
    await removeDir(root);
  }
});

test('removing art direction falls back to a single unconditional group and cleans crops', async () => {
  const root = await makeTempDir('ladder-art-remove-');
  try {
    await mkdir(path.join(root, 'src-images'), { recursive: true });
    await writeTwoTonePhoto(path.join(root, 'src-images/two-tone.jpg'));
    await buildSite({ root, config: artConfig() });
    const config = artConfig();
    delete config.images[0].artDirection;
    const plain = await buildSite({ root, config });
    const entry = plain.manifest.images.art;
    assert.equal(entry.artDirection.length, 1);
    assert.equal(entry.artDirection[0].media, null);
    assert.equal(entry.artDirection[0].crop, null);
    const files = await readdir(path.join(root, 'out/images/art'));
    assert.equal(
      files.length,
      entry.widths.length * 3,
      'only the unconditional ladder remains on disk',
    );
  } finally {
    await removeDir(root);
  }
});

test('art direction config errors are clear', async () => {
  const root = await makeTempDir('ladder-art-errors-');
  try {
    await mkdir(path.join(root, 'src-images'), { recursive: true });
    const config = artConfig();
    config.images[0].artDirection = [{ from: 100 }];
    await assert.rejects(() => buildSite({ root, config }), /Image "art": artDirection\[0\]\.from must be 0/);

    const config2 = artConfig();
    config2.images[0].widths = [100];
    await assert.rejects(() => buildSite({ root, config: config2 }), /use artDirection\[\]\.widths/);

    const config3 = artConfig();
    config3.images[0].artDirection = [{ from: 0 }, { from: 600 }, { from: 400 }];
    await assert.rejects(() => buildSite({ root, config: config3 }), /Image "art": .*strictly ascending/);
  } finally {
    await removeDir(root);
  }
});

test('per-layer explicit widths clamp to the cropped intrinsic width', async () => {
  const root = await makeTempDir('ladder-art-widths-');
  try {
    await mkdir(path.join(root, 'src-images'), { recursive: true });
    await writeTwoTonePhoto(path.join(root, 'src-images/two-tone.jpg'));
    const config = artConfig();
    config.images[0].artDirection = [
      { from: 0, aspect: 1, slot: { fixedWidth: 150 }, widths: [100, 200, 999] },
      { from: 700, widths: [300, 1200] },
    ];
    const { manifest } = await buildSite({ root, config });
    assert.deepEqual(manifest.images.art.artDirection[0].widths, [100, 200, 400]);
    assert.deepEqual(manifest.images.art.artDirection[1].widths, [300, 800]);
    assert.equal(manifest.images.art.artDirection[0].plan.derivedFrom, 'explicit');
  } finally {
    await removeDir(root);
  }
});
