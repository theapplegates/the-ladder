#!/usr/bin/env node
/**
 * ladder CLI
 *
 *   ladder widths <image> [--max-width N] [--max-height N]   derive breakpoints & sizes from the image
 *   ladder encode <image> --widths 480,960,1440              encode those dimensions to JXL, AVIF, WebP
 *   ladder build [--config ladder.config.ts] [--force]       build every image in the site config
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { planImage } from './breakpoints.ts';
import { buildSite, encodeToFiles } from './build.ts';
import { normalizeWidths } from './breakpoints.ts';
import { watchSite } from './watch.ts';
import {
  DEFAULT_ENCODING,
  DEFAULT_LAYOUT,
  FORMATS,
  type EncodeSettings,
  type LayoutConfig,
  type SiteConfig,
} from './types.ts';

const HELP = `ladder — responsive images with image-derived breakpoints

Usage
  ladder widths <image> [--max-width N] [--max-height N] [--json]
      Measure the image, derive its breakpoints, candidate widths and sizes.

  ladder encode <image> --widths 480,960,1440 [--out dir] [--id name] [--force]
      Encode the given dimensions as JXL, AVIF and WebP.

  ladder build [--config ladder.config.ts] [--force]
      Build every image described by a site config and write its manifest.

  ladder watch [--config ladder.config.ts]
      Build once, then rebuild whenever a source image changes.

Options
  --max-width N     CSS px cap on rendered width (widths / encode)
  --max-height N    CSS px cap on rendered height (widths / encode)
  --widths LIST     Comma-separated target widths in px (encode)
  --out DIR         Output directory (encode; default public/encoded)
  --config FILE     Site config (build, widths, encode; default ladder.config.ts if present)
  --json            Machine-readable output (widths)
  --force           Re-encode files even if they already exist (build, encode)
  --quiet           Only print the final summary (build)
  -h, --help        Show this help
`;

const FORMAT_ORDER = FORMATS;

function fail(message: string): never {
  console.error(`\x1b[31merror\x1b[0m ${message}`);
  process.exit(1);
}

function kb(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${(bytes / 1024).toFixed(1)} KB`;
}

function parseIntArg(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) fail(`--${name} expects a positive number, got "${value}"`);
  return n;
}

async function loadSiteConfig(file: string, required: boolean): Promise<SiteConfig | undefined> {
  const abs = path.resolve(file);
  if (!existsSync(abs)) {
    if (required) fail(`Config file not found: ${file}`);
    return undefined;
  }
  const mod = await import(pathToFileURL(abs).href);
  const config = (mod.default ?? mod.config) as SiteConfig | undefined;
  if (!config || typeof config !== 'object') fail(`Config file ${file} has no default export`);
  return config;
}

async function commandWidths(args: string[], options: Record<string, string | boolean | undefined>): Promise<void> {
  const file = args[0];
  if (!file) fail('Usage: ladder widths <image> [--max-width N] [--max-height N]');
  if (!existsSync(file)) fail(`Image not found: ${file}`);

  const config = await loadSiteConfig(typeof options.config === 'string' ? options.config : 'ladder.config.ts', false);
  const layout: LayoutConfig = config?.layout ?? DEFAULT_LAYOUT;
  const maxWidth = parseIntArg('max-width', options['max-width'] as string | undefined);
  const maxHeight = parseIntArg('max-height', options['max-height'] as string | undefined);

  const { probeImage } = await import('./encode.ts');
  const intrinsic = await probeImage(await readFile(file));
  const slot = { ...(maxWidth !== undefined ? { maxWidth } : {}), ...(maxHeight !== undefined ? { maxHeight } : {}) };
  const plan = planImage(intrinsic, layout, slot);

  if (options.json) {
    console.log(JSON.stringify({ file, slot, ...plan }, null, 2));
    return;
  }

  const { width, height, aspectRatio } = plan.intrinsic;
  console.log(`\n${file}  ·  ${width}×${height}px  ·  aspect ${aspectRatio.toFixed(3)}`);
  console.log(`slot cap: ${plan.slotCap.toFixed(2)}px  (min of container ${layout.containerMax}px, maxWidth, maxHeight × aspect)`);
  console.log('\nBreakpoints (viewport px)');
  for (const bp of plan.breakpoints) {
    const label = bp.kind === 'image' ? 'image reaches slot cap' : bp.kind === 'gutter' ? 'page gutter changes' : 'design range edge';
    console.log(`  ${String(bp.viewport).padStart(8)}  ${bp.kind.padEnd(8)} ${label}`);
  }
  console.log('\nRendered width formulas');
  for (const iv of plan.intervals) {
    console.log(`  ${String(iv.from).padStart(8)} – ${String(iv.to).padEnd(8)} ${iv.cssWidth.padEnd(22)} ${iv.capped ? 'capped' : `fluid, gutter ${iv.gutter}px`}`);
  }
  console.log(`\nWidths (${plan.widths.length}), from ${plan.intrinsic.width}px source × DPR [${layout.densities.join(', ')}]:`);
  console.log(`  ${plan.widths.join(', ')}`);
  console.log(`\nsizes="${plan.sizes}"`);
  console.log('');
}

async function commandEncode(args: string[], options: Record<string, string | boolean | undefined>): Promise<void> {
  const file = args[0];
  if (!file) fail('Usage: ladder encode <image> --widths 480,960,1440');
  if (!existsSync(file)) fail(`Image not found: ${file}`);
  if (typeof options.widths !== 'string') {
    fail('Pass the dimensions to build, e.g. --widths 480,960,1440 (or run `ladder widths` to derive them)');
  }
  const widths = options.widths.split(/[,\s]+/).filter(Boolean).map(Number);
  if (widths.length === 0 || widths.some((w) => !Number.isInteger(w) || w <= 0)) {
    fail(`--widths expects positive integers separated by commas, got "${options.widths}"`);
  }

  const config = await loadSiteConfig(typeof options.config === 'string' ? options.config : 'ladder.config.ts', false);
  const encoding: EncodeSettings = config?.encoding ?? DEFAULT_ENCODING;
  const result = await encodeToFiles({
    source: file,
    widths,
    outDir: typeof options.out === 'string' ? options.out : 'public/encoded',
    id: typeof options.id === 'string' ? options.id : undefined,
    encoding,
    force: Boolean(options.force),
  });

  console.log(`\n${file}  ·  ${result.intrinsic.width}×${result.intrinsic.height}px  ·  widths: ${normalizeWidths(widths, result.intrinsic.width).join(', ')}`);
  for (const format of FORMAT_ORDER) {
    const files = result.files.filter((f) => f.format === format);
    const total = files.reduce((sum, f) => sum + f.bytes, 0);
    console.log(`\n${format.toUpperCase()} (${kb(total)})`);
    for (const f of files) {
      console.log(`  ${String(f.width).padStart(5)}×${String(f.height).padEnd(5)} ${kb(f.bytes).padStart(9)}  ${path.relative(process.cwd(), f.path)}${f.cached ? '  (cached)' : ''}`);
    }
  }
  console.log('');
}

async function commandBuild(options: Record<string, string | boolean | undefined>): Promise<void> {
  const configFile = typeof options.config === 'string' ? options.config : 'ladder.config.ts';
  const config = await loadSiteConfig(configFile, true);
  if (!config) return;

  const quiet = Boolean(options.quiet);
  const result = await buildSite({
    root: process.cwd(),
    config,
    force: Boolean(options.force),
    onImage: quiet ? undefined : (line) => console.log(`  ${line}`),
  });

  const { stats } = result.manifest;
  const total = Object.values(stats.bytes).reduce((a, b) => a + b, 0);
  console.log(
    `\n[ladder] ${stats.images} images · ${stats.variants} variants (${result.encoded} encoded, ${result.cached} cached) · ${kb(total)} total · ${(result.durationMs / 1000).toFixed(1)}s`,
  );
  for (const format of FORMAT_ORDER) {
    console.log(`         ${format.padEnd(4)} ${kb(stats.bytes[format]).padStart(9)}`);
  }
  console.log(`         manifest → ${path.relative(process.cwd(), result.manifestPath)}\n`);
}

async function commandWatch(options: Record<string, string | boolean | undefined>): Promise<void> {
  const configFile = typeof options.config === 'string' ? options.config : 'ladder.config.ts';
  const abs = path.resolve(configFile);
  if (!existsSync(abs)) fail(`Config file not found: ${configFile}`);
  const loadConfig = async (): Promise<SiteConfig> => {
    // Cache-busting query so generated configs (auto-discovered images) refresh.
    const mod = await import(`${pathToFileURL(abs).href}?t=${Date.now()}-${Math.random()}`);
    const config = (mod.default ?? mod.config) as SiteConfig | undefined;
    if (!config || typeof config !== 'object') throw new Error(`Config file ${configFile} has no default export`);
    return config;
  };

  const watcher = await watchSite({
    root: process.cwd(),
    loadConfig,
    onBuild: async (result) => {
      const { stats } = result.manifest;
      const total = Object.values(stats.bytes).reduce((a, b) => a + b, 0);
      console.log(
        `[ladder] ${stats.images} images · ${stats.variants} variants (${result.encoded} encoded, ${result.cached} cached) · ` +
          `${kb(total)} total · manifest → ${path.relative(process.cwd(), result.manifestPath)}`,
      );
    },
    onError: (error) => console.error(`[ladder] ${error.message}`),
  });
  await watcher.ready;
  console.log(`[ladder] watching ${watcher.dirs().length} director${watcher.dirs().length === 1 ? 'y' : 'ies'} for image changes (Ctrl-C to stop)`);
  const stop = async () => {
    await watcher.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      widths: { type: 'string' },
      'max-width': { type: 'string' },
      'max-height': { type: 'string' },
      out: { type: 'string' },
      id: { type: 'string' },
      config: { type: 'string' },
      json: { type: 'boolean' },
      force: { type: 'boolean' },
      quiet: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (values.help || positionals.length === 0) {
    console.log(HELP);
    return;
  }

  const [command, ...rest] = positionals;
  switch (command) {
    case 'widths':
      await commandWidths(rest, values);
      break;
    case 'encode':
      await commandEncode(rest, values);
      break;
    case 'build':
      await commandBuild(values);
      break;
    case 'watch':
      await commandWatch(values);
      break;
    default:
      fail(`Unknown command "${command}". Run with --help for usage.`);
  }
}

main().catch((error: unknown) => {
  fail(error instanceof Error ? error.message : String(error));
});
