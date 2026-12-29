import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { watchSite } from '../src/pipeline/watch.ts';
import type { BuildSiteResult } from '../src/pipeline/build.ts';
import { defineSite, type SiteConfig, type SiteConfig as Config, type ResponsiveManifest } from '../src/pipeline/types.ts';
import { makePhoto, makeTempDir, removeDir } from './helpers.ts';

async function waitFor(check: () => boolean, timeoutMs = 8000, label = 'condition'): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('watchSite rebuilds when a source changes, picks up added auto-discovered images, and cleans removed ones', async () => {
  const root = await makeTempDir('ladder-watch-');
  const watcherRef: { close?: () => Promise<void> } = {};
  try {
    const sourceDir = path.join(root, 'src-images');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(path.join(sourceDir, 'a.jpg'), await makePhoto(600, 400, 1));

    // A generated config that auto-discovers every .jpg in src-images.
    const loadConfig = async (): Promise<SiteConfig> => {
      const files = (await readdir(sourceDir)).filter((f) => /\.jpe?g$/i.test(f)).sort();
      return defineSite({
        layout: {
          minViewport: 320,
          maxViewport: 1000,
          containerMax: 560,
          gutters: [{ minWidth: 0, px: 16 }],
          densities: [1, 2],
          tolerance: 0.05,
        },
        encoding: {
          jxl: { quality: 70, effort: 1 },
          avif: { quality: 50, effort: 1 },
          webp: { quality: 70, effort: 1 },
        },
        sourceDir: 'src-images',
        outDir: 'out/images',
        publicPath: '/img',
        manifestPath: 'gen/images.json',
        watchDirs: ['src-images'],
        images: files.map((file) => ({ id: path.parse(file).name, file, slot: { maxWidth: 300 } })),
      });
    };

    const builds: BuildSiteResult[] = [];
    const errors: Error[] = [];
    const watcher = await watchSite({
      root,
      loadConfig,
      debounceMs: 60,
      quiet: true,
      log: () => {},
      onBuild: (result) => {
        builds.push(result);
      },
      onError: (error) => errors.push(error),
    });
    watcherRef.close = watcher.close;
    await watcher.ready;
    assert.equal(builds.length, 1);
    assert.deepEqual(Object.keys(builds[0].manifest.images), ['a']);
    assert.ok(watcher.dirs().includes(sourceDir));

    // 1. Change the source pixels: the next build re-encodes every variant.
    const firstManifest = await readFile(path.join(root, 'gen/images.json'), 'utf8');
    await writeFile(path.join(sourceDir, 'a.jpg'), await makePhoto(600, 400, 7));
    await waitFor(() => builds.length >= 2, 8000, 'source-change rebuild');
    assert.equal(builds[1].encoded, builds[1].manifest.stats.variants);
    assert.notEqual(await readFile(path.join(root, 'gen/images.json'), 'utf8'), firstManifest);
    assert.equal((JSON.parse(firstManifest) as ResponsiveManifest).images.a.widths.join(','), builds[1].manifest.images.a.widths.join(','));

    // 2. Add a new auto-discovered image: the reloaded config includes it.
    await writeFile(path.join(sourceDir, 'b.jpg'), await makePhoto(500, 500, 3));
    await waitFor(() => builds.length >= 3, 8000, 'added-file rebuild');
    assert.deepEqual(Object.keys(builds[2].manifest.images).sort(), ['a', 'b']);
    assert.ok(builds[2].encoded > 0);

    // 3. Remove it: the manifest drops it and stale variants are deleted.
    const oldB = Object.values(builds[2].manifest.images.b.formats.webp.bytes);
    assert.ok(oldB.length > 0);
    const bWebp = builds[2].manifest.images.b.formats.webp.srcset.split(', ').map((p) => p.split(' ')[0].split('/').pop()!);
    await rm(path.join(sourceDir, 'b.jpg'));
    await waitFor(() => builds.length >= 4, 8000, 'removed-file rebuild');
    assert.deepEqual(Object.keys(builds[3].manifest.images), ['a']);
    const files = await readdir(path.join(root, 'out/images'));
    assert.ok(!files.includes('b'), 'removed image folder is pruned');
    assert.ok(!(await readdir(path.join(root, 'out/images/a'))).some((f) => bWebp.includes(f)));

    // 4. An explicit rebuild() request also works (debounced into the queue).
    const before = builds.length;
    await watcher.rebuild();
    assert.equal(builds.length, before + 1);
    assert.equal(builds[builds.length - 1].encoded, 0, 'nothing changed on disk → all cached');

    assert.deepEqual(errors, []);
    await watcher.close();
    watcherRef.close = undefined;
  } finally {
    await watcherRef.close?.();
    await removeDir(root);
  }
});

test('watchSite stops watching after close and reports build errors without dying', async () => {
  const root = await makeTempDir('ladder-watch-close-');
  try {
    const sourceDir = path.join(root, 'src-images');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(path.join(sourceDir, 'a.jpg'), await makePhoto(600, 400, 1));
    const errors: Error[] = [];
    let builds = 0;

    const configWith = (file: string): Config =>
      defineSite({
        layout: {
          minViewport: 320,
          maxViewport: 800,
          containerMax: 400,
          gutters: [{ minWidth: 0, px: 16 }],
          densities: [1],
          tolerance: 0.05,
        },
        encoding: {
          jxl: { quality: 70, effort: 1 },
          avif: { quality: 50, effort: 1 },
          webp: { quality: 70, effort: 1 },
        },
        sourceDir: 'src-images',
        outDir: 'out/images',
        publicPath: '/img',
        manifestPath: 'gen/images.json',
        images: [{ id: 'a', file, slot: { maxWidth: 200 } }],
      });

    const watcher = await watchSite({
      root,
      loadConfig: () => configWith('a.jpg'),
      debounceMs: 40,
      quiet: true,
      log: () => {},
      onBuild: () => {
        builds++;
      },
      onError: (error) => errors.push(error),
    });
    await watcher.ready;
    assert.equal(builds, 1);

    // Deleting the source while the config still names it produces a clean error.
    await rm(path.join(sourceDir, 'a.jpg'));
    await waitFor(() => errors.length >= 1, 8000, 'error report');
    assert.match(errors[0].message, /source file not found/);

    // After close no further rebuilds happen.
    await watcher.close();
    const buildsAtClose = builds;
    await writeFile(path.join(sourceDir, 'a.jpg'), await makePhoto(600, 400, 5));
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(builds, buildsAtClose);
  } finally {
    await removeDir(root);
  }
});
