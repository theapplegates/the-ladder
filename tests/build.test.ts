import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { buildSite, pickFallbackWidth, variantFileName, variantSignature } from '../src/pipeline/build.ts';
import {
  defineSite,
  type EncodeSettings,
  type LayoutConfig,
  type ResponsiveManifest,
  type SiteConfig,
} from '../src/pipeline/types.ts';
import { makePhoto, makeTempDir, removeDir } from './helpers.ts';

/* A compact site layout: the same geometry rules as ladder.config.ts, scaled down. */
const LAYOUT: LayoutConfig = {
  minViewport: 320,
  maxViewport: 1000,
  containerMax: 600,
  gutters: [
    { minWidth: 0, px: 16 },
    { minWidth: 600, px: 24 },
    { minWidth: 800, px: 32 },
  ],
  densities: [1, 2],
  tolerance: 0.05,
};

/* Low effort keeps the tests fast; the encoders and code paths are identical. */
const ENCODING: EncodeSettings = {
  jxl: { quality: 80, effort: 3 },
  avif: { quality: 60, effort: 3 },
  webp: { quality: 80, effort: 3 },
};

function makeConfig(overrides: Partial<SiteConfig> = {}): SiteConfig {
  return defineSite({
    layout: LAYOUT,
    encoding: ENCODING,
    sourceDir: 'src-images',
    outDir: 'out/images',
    publicPath: '/img',
    manifestPath: 'gen/images.json',
    images: [
      // 800×500 (8:5), capped at 300px wide. Reaches the cap at 332px viewport.
      { id: 'wide', file: 'wide.jpg', slot: { maxWidth: 300 } },
      // 360×360, explicit widths (999 is clamped to the 360px source).
      { id: 'square', file: 'square.jpg', slot: { maxWidth: 120 }, widths: [120, 240, 999] },
    ],
    ...overrides,
  });
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function setupSite(): Promise<string> {
  const root = await makeTempDir('ladder-build-');
  await mkdir(path.join(root, 'src-images'), { recursive: true });
  await writeFile(path.join(root, 'src-images/wide.jpg'), await makePhoto(800, 500, 1));
  await writeFile(path.join(root, 'src-images/square.jpg'), await makePhoto(360, 360, 2));
  return root;
}

test('buildSite: full build, manifest shape, fallback order, stats and URLs', async () => {
  const root = await setupSite();
  try {
    const config = makeConfig();
    const imageLines: string[] = [];
    const result = await buildSite({ root, config, concurrency: 4, onImage: (line) => imageLines.push(line) });

    assert.equal(result.encoded, 15, '2 images × 5 widths × 3 formats encoded on a cold build');
    assert.equal(result.cached, 0);
    assert.equal(result.manifestPath, path.join(root, 'gen/images.json'));
    assert.equal(imageLines.length, 2);
    assert.match(imageLines[0], /^wide\s+800×500\s+cap\s+300px\s+2 widths\s+\[300, 600\]$/);
    assert.match(imageLines[1], /^square\s+360×360\s+cap\s+120px\s+3 widths\s+\[120, 240, 360\]$/);

    const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8')) as ResponsiveManifest;
    assert.deepEqual(manifest, result.manifest, 'returned manifest is what was written');

    // Format priority order is preserved in the serialized JSON, at both levels.
    assert.deepEqual(Object.keys(manifest), [
      'version',
      'generator',
      'publicPath',
      'layout',
      'encoding',
      'formats',
      'probes',
      'images',
      'stats',
    ]);
    assert.deepEqual(Object.keys(manifest.formats), ['jxl', 'avif', 'webp']);
    assert.deepEqual(manifest.formats, {
      jxl: { mime: 'image/jxl', label: 'JPEG XL' },
      avif: { mime: 'image/avif', label: 'AVIF' },
      webp: { mime: 'image/webp', label: 'WebP' },
    });
    for (const id of ['wide', 'square']) {
      assert.deepEqual(Object.keys(manifest.images[id].formats), ['jxl', 'avif', 'webp'], `${id} format order`);
    }
    assert.equal(manifest.version, 1);
    assert.match(manifest.generator, /^ladder \d+\.\d+\.\d+$/);
    assert.equal(manifest.publicPath, '/img');
    assert.deepEqual(manifest.layout, LAYOUT);
    assert.deepEqual(manifest.encoding, ENCODING);
    assert.deepEqual(Object.keys(manifest.probes), ['jxl', 'avif', 'webp']);
    assert.ok(manifest.probes.jxl.startsWith('data:image/jxl;base64,'));
    assert.ok(manifest.probes.avif.startsWith('data:image/avif;base64,'));
    assert.ok(manifest.probes.webp.startsWith('data:image/webp;base64,'));

    // ---- wide: derived breakpoints and widths ----
    const wide = manifest.images.wide;
    assert.equal(wide.id, 'wide');
    assert.equal(wide.source, 'src-images/wide.jpg');
    assert.deepEqual(wide.intrinsic, { width: 800, height: 500, aspectRatio: 1.6 });
    assert.deepEqual(wide.slot, { maxWidth: 300 });
    assert.equal(wide.plan.derivedFrom, 'image');
    assert.equal(wide.plan.slotCap, 300);
    assert.deepEqual(
      wide.plan.breakpoints.map((bp) => [bp.viewport, bp.kind]),
      [
        [320, 'viewport'],
        [332, 'image'],
        [600, 'gutter'],
        [800, 'gutter'],
        [1000, 'viewport'],
      ],
    );
    // 288 (fluid at 320px) and 300 (the cap at 332px) are within the 5% tolerance,
    // so they collapse into the larger 300. 600 covers 300 at 2×.
    assert.deepEqual(wide.widths, [300, 600]);
    assert.deepEqual(wide.plan.widths, [300, 600]);
    assert.equal(wide.sizes, '(min-width: 332px) 300px, calc(100vw - 32px)');
    assert.deepEqual(
      wide.plan.intervals.map((iv) => [iv.from, iv.to, iv.cssWidth, iv.capped]),
      [
        [320, 332, 'calc(100vw - 32px)', false],
        [332, 600, '300px', true],
        [600, 800, '300px', true],
        [800, 1000, '300px', true],
      ],
    );

    // ---- square: explicit widths, clamped to the source ----
    const square = manifest.images.square;
    assert.equal(square.plan.derivedFrom, 'explicit');
    assert.deepEqual(square.widths, [120, 240, 360]);
    assert.equal(square.sizes, '120px');
    assert.equal(square.plan.slotCap, 120);

    // ---- srcsets, files, bytes, fallbacks ----
    const allUrls = new Set<string>();
    const outDir = path.join(root, 'out/images');
    let totalBytes = 0;
    for (const [id, entry] of Object.entries(manifest.images)) {
      for (const format of ['jxl', 'avif', 'webp'] as const) {
        const fmt = entry.formats[format];
        assert.equal(fmt.mime, `image/${format}`);
        assert.deepEqual(
          Object.keys(fmt.bytes),
          entry.widths.map(String),
          `${id}/${format}: bytes keyed by width, ascending`,
        );

        const entries = fmt.srcset.split(', ');
        assert.equal(entries.length, entry.widths.length, `${id}/${format}: one srcset candidate per width`);
        entries.forEach((candidate, i) => {
          const width = entry.widths[i];
          const [url, descriptor] = candidate.split(' ');
          assert.equal(descriptor, `${width}w`);
          assert.match(
            url,
            new RegExp(`^/img/${id}/${id}-${width}-[0-9a-f]{8}\\.${format}$`),
            `${id}/${format}: content-hashed URL`,
          );
          assert.ok(!allUrls.has(url), `duplicate URL ${url}`);
          allUrls.add(url);
        });
        // Bytes on disk match the manifest exactly.
        for (const [width, bytes] of Object.entries(fmt.bytes)) {
          const match = fmt.srcset.match(new RegExp(`${id}-${width}-([0-9a-f]{8})\\.${format}`));
          assert.ok(match, `${id}/${format}@${width}: URL in srcset`);
          const file = path.join(outDir, id, `${id}-${width}-${match[1]}.${format}`);
          assert.ok(bytes > 0);
          assert.equal((await stat(file)).size, bytes, `${id}/${format}@${width}: manifest bytes = file size`);
          totalBytes += bytes;
        }
      }

      // Fallback: the smallest width covering the slot at 1×, repeated in <img>.
      const fallbackWidth = pickFallbackWidth(entry.widths, entry.plan.slotCap);
      for (const format of ['jxl', 'avif', 'webp'] as const) {
        const url = entry.formats[format].fallback;
        assert.ok(url.startsWith(`/img/${id}/${id}-${fallbackWidth}-`), `${id}/${format} fallback width`);
        assert.ok(url.endsWith(`.${format}`));
        assert.ok(entry.formats[format].srcset.includes(`${url} ${fallbackWidth}w`), 'fallback is a srcset candidate');
        assert.ok(await exists(path.join(outDir, id, path.basename(url))), 'fallback file exists');
      }
    }
    assert.equal(allUrls.size, 15);
    assert.equal(manifest.images.wide.formats.webp.fallback.includes('-300-'), true);
    assert.equal(manifest.images.square.formats.webp.fallback.includes('-120-'), true);
    assert.equal(pickFallbackWidth([288, 300, 600], 300), 300);
    assert.equal(pickFallbackWidth([288, 300, 600], 500), 600);
    assert.equal(pickFallbackWidth([288, 300, 600], 900), 600);

    // Stats agree with the per-format byte tables.
    assert.equal(manifest.stats.images, 2);
    assert.equal(manifest.stats.variants, 15);
    for (const format of ['jxl', 'avif', 'webp'] as const) {
      const sum = Object.values(manifest.images).reduce(
        (acc, entry) => acc + Object.values(entry.formats[format].bytes).reduce((a, b) => a + b, 0),
        0,
      );
      assert.equal(manifest.stats.bytes[format], sum, `stats.bytes.${format}`);
    }
    assert.equal(Object.values(manifest.stats.bytes).reduce((a, b) => a + b, 0), totalBytes);

    // On disk: exactly the 15 variants, no temp files, manifest is canonical JSON.
    assert.equal((await readdir(path.join(outDir, 'wide'))).length, 6);
    assert.equal((await readdir(path.join(outDir, 'square'))).length, 9);
    const json = await readFile(result.manifestPath, 'utf8');
    assert.equal(json, JSON.stringify(manifest, null, 2) + '\n');
    assert.equal(/\d{4}-\d{2}-\d{2}T/.test(json), false, 'manifest contains no timestamps');

    // Signatures are content-addressed: same inputs → same name, changed settings → new name.
    const config2 = makeConfig();
    const sourceBytes = await readFile(path.join(root, 'src-images/wide.jpg'));
    const hash = (await import('node:crypto')).createHash('sha256').update(sourceBytes).digest('hex');
    const sig = variantSignature(hash, 'webp', 300, config2.encoding);
    assert.equal(
      path.basename(manifest.images.wide.formats.webp.fallback),
      variantFileName('wide', 300, 'webp', sig),
      'URL signature is reproducible from source hash + format + width + settings',
    );
    const otherSig = variantSignature(hash, 'webp', 300, { ...ENCODING, webp: { ...ENCODING.webp, quality: 79 } });
    assert.notEqual(otherSig, sig);
    const avifSig = variantSignature(hash, 'avif', 300, config2.encoding);
    assert.notEqual(avifSig, sig);
  } finally {
    await removeDir(root);
  }
});

test('buildSite: incremental cache, source change, setting change, removal and force', async () => {
  const root = await setupSite();
  try {
    const manifestPath = path.join(root, 'gen/images.json');
    const outDir = path.join(root, 'out/images');

    /* 1. Cold build */
    const first = await buildSite({ root, config: makeConfig() });
    assert.equal(first.encoded, 15);
    assert.equal(first.cached, 0);
    const firstJson = await readFile(manifestPath, 'utf8');
    const mtimeAfterFirst = (await stat(manifestPath)).mtimeMs;
    const firstWideUrls = Object.values(first.manifest.images.wide.formats).flatMap((f) =>
      f.srcset.split(', ').map((c) => c.split(' ')[0]),
    );
    const firstSquareUrls = Object.values(first.manifest.images.square.formats).flatMap((f) =>
      f.srcset.split(', ').map((c) => c.split(' ')[0]),
    );

    await new Promise((resolve) => setTimeout(resolve, 20));

    /* 2. Nothing changed → every variant is a cache hit, manifest untouched */
    const second = await buildSite({ root, config: makeConfig() });
    assert.equal(second.encoded, 0);
    assert.equal(second.cached, 15);
    assert.equal(await readFile(manifestPath, 'utf8'), firstJson);
    assert.equal((await stat(manifestPath)).mtimeMs, mtimeAfterFirst, 'unchanged manifest is not rewritten');

    /* 3. Source pixels change → only that image's URLs and files change */
    await writeFile(path.join(root, 'src-images/wide.jpg'), await makePhoto(800, 500, 9));
    const third = await buildSite({ root, config: makeConfig() });
    assert.equal(third.encoded, 6, 'wide has 2 widths × 3 formats');
    assert.equal(third.cached, 9, 'square is still cached');
    const thirdWideUrls = Object.values(third.manifest.images.wide.formats).flatMap((f) =>
      f.srcset.split(', ').map((c) => c.split(' ')[0]),
    );
    const thirdSquareUrls = Object.values(third.manifest.images.square.formats).flatMap((f) =>
      f.srcset.split(', ').map((c) => c.split(' ')[0]),
    );
    for (const url of thirdWideUrls) assert.ok(!firstWideUrls.includes(url), `source change produced a new URL: ${url}`);
    assert.deepEqual(thirdSquareUrls, firstSquareUrls, 'untouched image keeps its URLs');
    for (const url of firstWideUrls) {
      assert.equal(await exists(path.join(outDir, path.relative('/img', url))), false, `stale file removed: ${url}`);
    }
    for (const url of thirdWideUrls) {
      assert.ok(await exists(path.join(outDir, path.relative('/img', url))), `new file exists: ${url}`);
    }
    assert.equal((await readdir(path.join(outDir, 'wide'))).length, 6, 'stale wide variants cleaned up');
    assert.equal((await readdir(path.join(outDir, 'square'))).length, 9);
    assert.notEqual(await readFile(manifestPath, 'utf8'), firstJson);

    /* 4. Only the WebP setting changes → only WebP variants are re-encoded */
    const tweaked = makeConfig({ encoding: { ...ENCODING, webp: { ...ENCODING.webp, quality: 60 } } });
    const fourth = await buildSite({ root, config: tweaked });
    assert.equal(fourth.encoded, 5, '2 + 3 widths of WebP only');
    assert.equal(fourth.cached, 10, 'JXL and AVIF stay cached');
    const fourthWide = fourth.manifest.images.wide.formats;
    const thirdWide = third.manifest.images.wide.formats;
    assert.equal(fourthWide.jxl.srcset, thirdWide.jxl.srcset, 'JXL URLs stable');
    assert.equal(fourthWide.avif.srcset, thirdWide.avif.srcset, 'AVIF URLs stable');
    assert.notEqual(fourthWide.webp.srcset, thirdWide.webp.srcset, 'WebP URLs changed');
    for (const url of thirdWide.webp.srcset.split(', ').map((c) => c.split(' ')[0])) {
      assert.equal(await exists(path.join(outDir, path.relative('/img', url))), false, 'old WebP file removed');
    }
    for (const format of ['jxl', 'avif'] as const) {
      for (const url of fourthWide[format].srcset.split(', ').map((c) => c.split(' ')[0])) {
        assert.ok(await exists(path.join(outDir, path.relative('/img', url))), `${format} file kept`);
      }
    }
    assert.equal((await readdir(path.join(outDir, 'wide'))).length, 6, 'old WebP variants pruned, 6 remain');
    assert.equal((await readdir(path.join(outDir, 'square'))).length, 9);

    /* 5. Image removed from config → its files and directory are pruned */
    const reduced = makeConfig({
      encoding: tweaked.encoding,
      images: [{ id: 'wide', file: 'wide.jpg', slot: { maxWidth: 300 } }],
    });
    const fifth = await buildSite({ root, config: reduced });
    assert.equal(fifth.encoded, 0);
    assert.equal(fifth.cached, 6);
    assert.deepEqual(Object.keys(fifth.manifest.images), ['wide']);
    assert.equal(fifth.manifest.stats.images, 1);
    assert.equal(fifth.manifest.stats.variants, 6);
    assert.equal(await exists(path.join(outDir, 'square')), false, 'removed image directory is pruned');
    assert.equal(await exists(path.join(outDir, 'wide')), true);
    for (const url of firstSquareUrls) {
      assert.equal(await exists(path.join(outDir, path.relative('/img', url))), false, 'removed image variants deleted');
    }

    /* 6. publicPath change rewrites URLs without re-encoding or deleting files */
    const moved = makeConfig({ ...reduced, publicPath: '/static/img' });
    const sixth = await buildSite({ root, config: moved });
    assert.equal(sixth.encoded, 0);
    assert.equal(sixth.cached, 6);
    assert.equal(sixth.manifest.publicPath, '/static/img');
    for (const format of ['jxl', 'avif', 'webp'] as const) {
      const srcset = sixth.manifest.images.wide.formats[format].srcset;
      const urls = srcset.split(', ').map((candidate) => candidate.split(' ')[0]);
      assert.deepEqual(urls.map((u) => u.split('/').slice(0, 4).join('/')), ['/static/img/wide', '/static/img/wide']);
      assert.ok(urls.every((u) => /^\/static\/img\/wide\/wide-(300|600)-[0-9a-f]{8}\.\w+$/.test(u)));
    }
    assert.equal((await readdir(path.join(outDir, 'wide'))).length, 6);

    /* 7. force ignores the cache but keeps identical content-addressed URLs */
    const forced = await buildSite({ root, config: moved, force: true });
    assert.equal(forced.encoded, 6);
    assert.equal(forced.cached, 0);
    assert.equal(forced.manifest.images.wide.formats.jxl.srcset, sixth.manifest.images.wide.formats.jxl.srcset);
    assert.equal(await readFile(manifestPath, 'utf8'), JSON.stringify(forced.manifest, null, 2) + '\n');
  } finally {
    await removeDir(root);
  }
});

test('buildSite: explicit widths work alongside derived ones and respect clamping', async () => {
  const root = await setupSite();
  try {
    const config = makeConfig({
      images: [
        { id: 'square', file: 'square.jpg', slot: { maxWidth: 120 }, widths: [360, 180, 180, 720] },
      ],
    });
    const result = await buildSite({ root, config });
    const entry = result.manifest.images.square;
    assert.equal(entry.plan.derivedFrom, 'explicit');
    assert.deepEqual(entry.widths, [180, 360], 'sorted, deduped, clamped to 360');
    assert.equal(entry.plan.slotCap, 120);
    assert.equal(entry.sizes, '120px', 'sizes still comes from the slot geometry');
    assert.equal(result.encoded, 6);
    assert.equal(result.manifest.stats.variants, 6);
    assert.deepEqual(Object.keys(entry.formats.webp.bytes), ['180', '360']);
    // Smallest width covering the 120px slot at 1× is 180.
    assert.equal(pickFallbackWidth(entry.widths, entry.plan.slotCap), 180);
    assert.ok(entry.formats.webp.fallback.includes('square-180-'));
  } finally {
    await removeDir(root);
  }
});

test('buildSite: empty image list is valid and yields an empty manifest', async () => {
  const root = await makeTempDir('ladder-empty-');
  try {
    const result = await buildSite({ root, config: makeConfig({ images: [] }) });
    assert.equal(result.encoded, 0);
    assert.equal(result.cached, 0);
    assert.deepEqual(result.manifest.images, {});
    assert.equal(result.manifest.stats.images, 0);
    assert.equal(result.manifest.stats.variants, 0);
    assert.deepEqual(result.manifest.stats.bytes, { jxl: 0, avif: 0, webp: 0 });
    assert.ok(result.manifest.probes.jxl.startsWith('data:image/jxl;base64,'));
    assert.ok(await exists(path.join(root, 'gen/images.json')));
  } finally {
    await removeDir(root);
  }
});

test('buildSite: config and source errors are reported clearly', async () => {
  const root = await setupSite();
  try {
    await assert.rejects(
      buildSite({ root, config: makeConfig({ images: [{ id: 'ghost', file: 'ghost.jpg' }] }) }),
      /Image "ghost": source file not found at src-images\/ghost\.jpg/,
    );
    await assert.rejects(
      buildSite({ root, config: makeConfig({ images: [{ id: 'a', file: 'wide.jpg' }, { id: 'a', file: 'square.jpg' }] }) }),
      /Duplicate image id "a"/,
    );
    await assert.rejects(
      buildSite({ root, config: makeConfig({ images: [{ id: 'bad id!', file: 'wide.jpg' }] }) }),
      /Invalid image id/,
    );
    await assert.rejects(
      buildSite({ root, config: makeConfig({ images: [{ id: 'x', file: 'wide.jpg', widths: [0] }] }) }),
      /positive integer/,
    );
    await assert.rejects(buildSite({ root, config: makeConfig({ publicPath: 'images' }) }), /publicPath must start with "\/"/);
    await assert.rejects(buildSite({ root, config: makeConfig({ outDir: '' }) }), /config\.outDir is required/);
    await assert.rejects(
      buildSite({ root, config: makeConfig({ encoding: { ...ENCODING, jxl: { quality: 80, effort: 42 } } }) }),
      /Invalid encoding\.jxl\.effort: 42/,
    );
  } finally {
    await removeDir(root);
  }
});

test('buildSite: stale outputs from a previously generated manifest are cleaned even if the source is gone', async () => {
  const root = await setupSite();
  try {
    const first = await buildSite({ root, config: makeConfig() });
    const orphan = path.join(root, 'out/images/wide', path.basename(first.manifest.images.wide.formats.webp.fallback));
    assert.ok(await exists(orphan));

    // Drop the wide image from the config entirely; its old files must disappear.
    const second = await buildSite({
      root,
      config: makeConfig({ images: [{ id: 'square', file: 'square.jpg', slot: { maxWidth: 120 }, widths: [120, 240, 999] }] }),
    });
    assert.equal(second.encoded, 0);
    assert.equal(second.cached, 9);
    assert.equal(await exists(orphan), false);
    assert.equal(await exists(path.join(root, 'out/images/wide')), false);
    assert.deepEqual(Object.keys(second.manifest.images), ['square']);
    assert.ok(await exists(path.join(root, 'out/images/square')));
  } finally {
    await removeDir(root);
  }
});

test('sharp is available with AVIF + WebP encoders (sanity check for the environment)', () => {
  assert.equal(sharp.format.webp.output.file, true);
  assert.equal(sharp.format.heif.output.file, true);
});
