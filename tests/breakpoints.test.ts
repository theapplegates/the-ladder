import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import site from '../ladder.config.ts';
import {
  evaluateSizes,
  gutterAt,
  layoutCss,
  normalizeLayout,
  normalizeWidths,
  planImage,
  renderedCssWidth,
  slotCap,
} from '../src/pipeline/breakpoints.ts';
import { probeImage } from '../src/pipeline/encode.ts';
import { DEFAULT_LAYOUT, type ImagePlan, type LayoutConfig, type Slot } from '../src/pipeline/types.ts';

const HERO = { width: 2400, height: 1600, aspectRatio: 1.5 };
const PORTRAIT = { width: 1200, height: 1800, aspectRatio: 1200 / 1800 };
const PANO = { width: 2400, height: 1000, aspectRatio: 2.4 };
const SQUARE = { width: 1400, height: 1400, aspectRatio: 1 };

/* ------------------------------------------------------------------ */
/* Layout primitives                                                   */
/* ------------------------------------------------------------------ */

test('gutterAt switches at each minWidth, inclusive', () => {
  assert.equal(gutterAt(DEFAULT_LAYOUT, 0), 16);
  assert.equal(gutterAt(DEFAULT_LAYOUT, 639.99), 16);
  assert.equal(gutterAt(DEFAULT_LAYOUT, 640), 24);
  assert.equal(gutterAt(DEFAULT_LAYOUT, 959.99), 24);
  assert.equal(gutterAt(DEFAULT_LAYOUT, 960), 32);
  assert.equal(gutterAt(DEFAULT_LAYOUT, 1280), 40);
  assert.equal(gutterAt(DEFAULT_LAYOUT, 5000), 40);
});

test('slotCap is the tightest of container, maxWidth and maxHeight × aspect', () => {
  assert.equal(slotCap({}, 1.5, DEFAULT_LAYOUT), 1120);
  assert.equal(slotCap({ maxHeight: 600 }, 1.5, DEFAULT_LAYOUT), 900);
  assert.equal(slotCap({ maxHeight: 720 }, 2 / 3, DEFAULT_LAYOUT), 480);
  assert.equal(slotCap({ maxWidth: 160 }, 1.5, DEFAULT_LAYOUT), 160);
  assert.equal(slotCap({ maxWidth: 900, maxHeight: 300 }, 1.5, DEFAULT_LAYOUT), 450);
  assert.equal(slotCap({ maxWidth: 5000, maxHeight: 5000 }, 1, DEFAULT_LAYOUT), 1120);
});

test('renderedCssWidth follows min(viewport - 2·gutter, cap)', () => {
  const cap = 900;
  assert.equal(renderedCssWidth(DEFAULT_LAYOUT, cap, 320), 288);
  assert.equal(renderedCssWidth(DEFAULT_LAYOUT, cap, 639), 607);
  assert.equal(renderedCssWidth(DEFAULT_LAYOUT, cap, 640), 592); // gutter jump: width dips
  assert.equal(renderedCssWidth(DEFAULT_LAYOUT, cap, 948), 900);
  assert.equal(renderedCssWidth(DEFAULT_LAYOUT, cap, 960), 896); // fluid again for 4px
  assert.equal(renderedCssWidth(DEFAULT_LAYOUT, cap, 964), 900);
  assert.equal(renderedCssWidth(DEFAULT_LAYOUT, cap, 1920), 900);
});

/* ------------------------------------------------------------------ */
/* The demo images: image-derived breakpoints & widths                 */
/* ------------------------------------------------------------------ */

const EXPECTED = [
  {
    id: 'hero',
    dims: [2400, 1600],
    slot: { maxHeight: 600 },
    cap: 900,
    widths: [288, 432, 608, 912, 1216, 1350, 1800],
    sizes:
      '(min-width: 964px) 900px, (min-width: 960px) calc(100vw - 64px), (min-width: 948px) 900px, (min-width: 640px) calc(100vw - 48px), calc(100vw - 32px)',
    imageBreakpoints: [948, 964],
  },
  {
    id: 'portrait',
    dims: [1200, 1800],
    slot: { maxHeight: 720 },
    cap: 480,
    widths: [288, 432, 480, 576, 720, 960],
    sizes: '(min-width: 512px) 480px, calc(100vw - 32px)',
    imageBreakpoints: [512],
  },
  {
    id: 'panorama',
    dims: [2400, 1000],
    slot: { maxWidth: 1120 },
    cap: 1120,
    widths: [288, 432, 608, 912, 1120, 1216, 1368, 1680, 1824, 2240],
    sizes:
      '(min-width: 1184px) 1120px, (min-width: 960px) calc(100vw - 64px), (min-width: 640px) calc(100vw - 48px), calc(100vw - 32px)',
    imageBreakpoints: [1184],
  },
  {
    id: 'square',
    dims: [1400, 1400],
    slot: { maxWidth: 160 },
    cap: 160,
    widths: [160, 240, 320],
    sizes: '160px',
    imageBreakpoints: [],
  },
] as const;

for (const expected of EXPECTED) {
  test(`demo image "${expected.id}": actual pixels → breakpoints → widths → sizes`, async () => {
    // Measure the real photo from its actual bytes, exactly as the pipeline does.
    const bytes = await readFile(new URL(`../images/${expected.id}.jpg`, import.meta.url));
    const intrinsic = await probeImage(bytes);
    assert.deepEqual([intrinsic.width, intrinsic.height], expected.dims);

    const definition = site.images.find((image) => image.id === expected.id);
    assert.ok(definition, `ladder.config.ts should define "${expected.id}"`);
    assert.deepEqual(definition.slot, expected.slot);

    const plan = planImage(intrinsic, site.layout, definition.slot);
    assert.equal(plan.derivedFrom, 'image');
    assert.equal(Math.round(plan.slotCap * 100) / 100, expected.cap);
    assert.deepEqual(plan.widths, expected.widths);
    assert.equal(plan.sizes, expected.sizes);
    assert.deepEqual(
      plan.breakpoints.filter((bp) => bp.kind === 'image').map((bp) => bp.viewport),
      expected.imageBreakpoints,
    );
    // Every interval is contiguous and spans the designed viewport range.
    assert.equal(plan.intervals[0].from, site.layout.minViewport);
    assert.equal(plan.intervals.at(-1)!.to, site.layout.maxViewport);
    for (let i = 1; i < plan.intervals.length; i++) {
      assert.equal(plan.intervals[i].from, plan.intervals[i - 1].to);
    }
  });
}

test('hero.jpg works the example by hand: cap 900 is reached at 948px, lost at 960px, regained at 964px', () => {
  const plan = planImage(HERO, DEFAULT_LAYOUT, { maxHeight: 600 });
  assert.deepEqual(
    plan.breakpoints.map((bp) => [bp.viewport, bp.kind]),
    [
      [320, 'viewport'],
      [640, 'gutter'],
      [948, 'image'],
      [960, 'gutter'],
      [964, 'image'],
      [1280, 'gutter'],
      [1920, 'viewport'],
    ],
  );
  assert.deepEqual(
    plan.intervals.map((iv) => [iv.from, iv.to, iv.cssWidth, iv.capped, iv.gutter]),
    [
      [320, 640, 'calc(100vw - 32px)', false, 16],
      [640, 948, 'calc(100vw - 48px)', false, 24],
      [948, 960, '900px', true, 24],
      [960, 964, 'calc(100vw - 64px)', false, 32],
      [964, 1280, '900px', true, 32],
      [1280, 1920, '900px', true, 40],
    ],
  );
  // 288/432 = 288px × [1, 1.5] at a 320px viewport.
  // 608/912/1216 = the 608px width just before the gutter grows at 640px,
  //                × [1, 1.5, 2]. (The 900px cap × 1 collapses into 912px,
  //                and the right-hand side's 592/888/1184 fold into their
  //                larger neighbours within the 4% tolerance.)
  // 1350/1800 = the 900px cap × [1.5, 2].
  assert.deepEqual(plan.widths, [288, 432, 608, 912, 1216, 1350, 1800]);
});

test('no slot means the container width caps the image at 1120px', () => {
  const plan = planImage(HERO, DEFAULT_LAYOUT, {});
  assert.equal(plan.slotCap, 1120);
  assert.deepEqual(plan.widths, [288, 432, 608, 912, 1120, 1216, 1368, 1680, 1824, 2240]);
  assert.deepEqual(
    plan.breakpoints.filter((bp) => bp.kind === 'image').map((bp) => bp.viewport),
    [1184],
  );
});

test('a narrow portrait reaches its cap earlier than a wide image — the breakpoint is image-specific', () => {
  const plan = planImage(PORTRAIT, DEFAULT_LAYOUT, { maxHeight: 720 });
  assert.equal(plan.slotCap, 480);
  // 480 + 2·16 = 512, inside the first gutter interval [320, 640).
  const imageBp = plan.breakpoints.find((bp) => bp.kind === 'image');
  assert.deepEqual(imageBp, { viewport: 512, kind: 'image' });
  // Capped from 512px on; `sizes` is one media condition plus a fluid default.
  assert.equal(plan.sizes, '(min-width: 512px) 480px, calc(100vw - 32px)');
});

test('image smaller than the cap is never upscaled', () => {
  const plan = planImage({ width: 300, height: 200, aspectRatio: 1.5 }, DEFAULT_LAYOUT, {});
  assert.equal(plan.slotCap, 1120);
  assert.equal(Math.max(...plan.widths), 300);
  assert.ok(plan.widths.every((w) => w <= 300));
  // Capped by the source itself below the container width.
  assert.ok(plan.widths.includes(300));
});

/* ------------------------------------------------------------------ */
/* Invariants across a grid of image sizes, slots and layouts          */
/* ------------------------------------------------------------------ */

const LAYOUTS: LayoutConfig[] = [
  DEFAULT_LAYOUT,
  {
    // Odd fractional gutters and a 1.5× design range exercise rounding.
    minViewport: 360,
    maxViewport: 1500,
    containerMax: 1000,
    gutters: [
      { minWidth: 0, px: 12.5 },
      { minWidth: 600, px: 20.25 },
      { minWidth: 1100, px: 30 },
    ],
    densities: [1, 1.5, 2],
    tolerance: 0.04,
  },
  {
    // Single density, no gutter changes beyond the base rule.
    minViewport: 300,
    maxViewport: 1000,
    containerMax: 700,
    gutters: [{ minWidth: 0, px: 10 }],
    densities: [2],
    tolerance: 0.08,
  },
];

const IMAGES = [
  { width: 1200, height: 1800, aspectRatio: 1200 / 1800 },
  { width: 2400, height: 1000, aspectRatio: 2.4 },
  { width: 1400, height: 1400, aspectRatio: 1 },
  { width: 640, height: 480, aspectRatio: 640 / 480 },
  { width: 500, height: 2000, aspectRatio: 500 / 2000 },
  { width: 301, height: 173, aspectRatio: 301 / 173 },
];

const SLOTS: Slot[] = [
  {},
  { maxWidth: 160 },
  { maxWidth: 333 },
  { maxHeight: 300 },
  { maxHeight: 480 },
  { maxWidth: 420, maxHeight: 250 },
  { maxWidth: 2000, maxHeight: 5000 },
];

function sampleViewports(layout: LayoutConfig, plan: ImagePlan): number[] {
  const set = new Set<number>();
  for (let v = Math.ceil(layout.minViewport); v <= Math.floor(layout.maxViewport); v++) set.add(v);
  for (const bp of plan.breakpoints) {
    for (const delta of [-0.001, 0, 0.001]) {
      const v = Math.round((bp.viewport + delta) * 1000) / 1000;
      if (v >= layout.minViewport && v <= layout.maxViewport) set.add(v);
    }
  }
  return [...set].sort((a, b) => a - b);
}

/** Width the browser needs for `renderedCss` at `density`, clamped to the source. */
function neededWidth(plan: ImagePlan, renderedCss: number, density: number): number {
  return Math.min(plan.intrinsic.width, Math.max(1, Math.ceil(renderedCss * density - 1e-7)));
}

test('invariants: sizes matches the layout at every viewport, widths cover every DPR, never upscale, no dead widths', () => {
  let checked = 0;
  for (const rawLayout of LAYOUTS) {
    const layout = normalizeLayout(rawLayout);
    const maxDensity = Math.max(...layout.densities);
    for (const image of IMAGES) {
      for (const slot of SLOTS) {
        const plan = planImage(image, layout, slot);
        const label = `${image.width}×${image.height} ${JSON.stringify(slot)} cap=${plan.slotCap}`;
        checked++;

        // 1. Widths are strictly ascending integers and never exceed the source.
        assert.ok(plan.widths.length > 0, label);
        for (let i = 0; i < plan.widths.length; i++) {
          const w = plan.widths[i];
          assert.ok(Number.isInteger(w) && w >= 1, `${label}: width ${w} is a positive integer`);
          assert.ok(w <= image.width, `${label}: ${w} must not upscale past ${image.width}`);
          if (i > 0) {
            assert.ok(w > plan.widths[i - 1], `${label}: widths must strictly ascend`);
            assert.ok(
              w / plan.widths[i - 1] >= 1 + layout.tolerance - 1e-9,
              `${label}: ${plan.widths[i - 1]} and ${w} are closer than tolerance`,
            );
          }
        }
        // The largest width is the largest possible need, clamped to the source.
        const maxRendered = Math.max(...plan.breakpoints.flatMap((bp) => [bp.viewport, bp.viewport - 0.001])
          .filter((v) => v >= layout.minViewport && v <= layout.maxViewport)
          .map((v) => renderedCssWidth(layout, plan.slotCap, v)));
        assert.equal(plan.widths.at(-1), neededWidth(plan, maxRendered, maxDensity), `${label}: top width`);

        // 2. The browser always asks for exactly what the layout renders.
        for (const bp of plan.breakpoints) {
          for (const delta of [-0.001, 0, 0.001]) {
            const v = bp.viewport + delta;
            if (v < layout.minViewport || v > layout.maxViewport) continue;
            const rendered = renderedCssWidth(layout, plan.slotCap, v);
            const reported = evaluateSizes(plan.sizes, v);
            assert.ok(Math.abs(reported - rendered) <= 0.02, `${label} @${v}: sizes ${reported} vs layout ${rendered}`);
          }
        }

        // 3. For every (viewport, density) pair there is a width large enough.
        // 4. Every width is needed: without it, the previous width would under-serve
        //    some real (viewport, density) pair. No dead weights in the srcset.
        const samples = sampleViewports(layout, plan);
        const witnesses = new Map<number, { viewport: number; density: number }>();
        for (const v of samples) {
          const rendered = renderedCssWidth(layout, plan.slotCap, v);
          for (const density of layout.densities) {
            const need = neededWidth(plan, rendered, density);
            const chosen = plan.widths.find((w) => w >= need);
            assert.ok(chosen !== undefined, `${label}: no width covers ${need}px needed at ${v}px @${density}x`);
            // Smallest usable width is chosen: the previous width would have been too small.
            const index = plan.widths.indexOf(chosen);
            assert.ok(index === 0 || plan.widths[index - 1] < need, `${label}: ${chosen} is not the smallest usable width for ${need}px`);
            if (!witnesses.has(chosen)) witnesses.set(chosen, { viewport: v, density });
          }
        }
        for (const w of plan.widths) {
          assert.ok(witnesses.has(w), `${label}: width ${w} is never selected — remove it`);
        }
      }
    }
  }
  assert.ok(checked > 100, `expected a broad sweep, checked ${checked} plans`);
});

test('1.5× DPR picks the 1.5× width, 2× picks the 2× width (portrait, desktop)', () => {
  const plan = planImage(PORTRAIT, DEFAULT_LAYOUT, { maxHeight: 720 });
  const pick = (density: number) => plan.widths.find((w) => w >= neededWidth(plan, 480, density));
  assert.equal(pick(1), 480);
  assert.equal(pick(1.5), 720);
  assert.equal(pick(2), 960);
  // ...and at 2× the 1× width would clearly have been too small.
  assert.ok(480 < 960);
});

/* ------------------------------------------------------------------ */
/* sizes evaluation                                                    */
/* ------------------------------------------------------------------ */

test('evaluateSizes resolves media conditions right-to-left, last entry is the default', () => {
  const sizes = planImage(HERO, DEFAULT_LAYOUT, { maxHeight: 600 }).sizes;
  assert.equal(evaluateSizes(sizes, 320), 288);
  assert.equal(evaluateSizes(sizes, 639), 607);
  assert.equal(evaluateSizes(sizes, 640), 592);
  assert.equal(evaluateSizes(sizes, 947), 899);
  assert.equal(evaluateSizes(sizes, 948), 900);
  assert.equal(evaluateSizes(sizes, 959), 900);
  assert.equal(evaluateSizes(sizes, 960), 896);
  assert.equal(evaluateSizes(sizes, 963), 899);
  assert.equal(evaluateSizes(sizes, 964), 900);
  assert.equal(evaluateSizes(sizes, 1280), 900);
  assert.equal(evaluateSizes('160px', 2000), 160);
  assert.throws(() => evaluateSizes('(max-width: 100px) 50vw, 10px', 50), /Unsupported sizes entry/);
  assert.throws(() => evaluateSizes('(min-width: 100px) 50vw', 200), /Unsupported sizes expression/);
});

/* ------------------------------------------------------------------ */
/* Explicit widths                                                     */
/* ------------------------------------------------------------------ */

test('normalizeWidths clamps to the source, sorts and dedupes', () => {
  assert.deepEqual(normalizeWidths([800, 400, 400, 9999], 2400), [400, 800, 2400]);
  assert.deepEqual(normalizeWidths([9999, 480], 600), [480, 600]);
  assert.deepEqual(normalizeWidths([1, 2, 3], 2), [1, 2]);
  assert.throws(() => normalizeWidths([], 100), /non-empty/);
  assert.throws(() => normalizeWidths([0], 100), /positive integer/);
  assert.throws(() => normalizeWidths([-5], 100), /positive integer/);
  assert.throws(() => normalizeWidths([12.5], 100), /positive integer/);
  assert.throws(() => normalizeWidths([Number.NaN], 100), /positive integer/);
});

test('explicit widths are honoured verbatim (clamped), while sizes still describes the layout', () => {
  const plan = planImage(HERO, DEFAULT_LAYOUT, { maxHeight: 600 }, { widths: [480, 960, 1440] });
  assert.equal(plan.derivedFrom, 'explicit');
  assert.deepEqual(plan.widths, [480, 960, 1440]);
  assert.equal(plan.sizes, planImage(HERO, DEFAULT_LAYOUT, { maxHeight: 600 }).sizes);
  const clamped = planImage(HERO, DEFAULT_LAYOUT, {}, { widths: [480, 5000] });
  assert.deepEqual(clamped.widths, [480, 2400]);
});

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

test('invalid layouts are rejected with a clear message', () => {
  assert.throws(() => normalizeLayout({ ...DEFAULT_LAYOUT, minViewport: 0 }), /minViewport must be > 0/);
  assert.throws(() => normalizeLayout({ ...DEFAULT_LAYOUT, maxViewport: 320 }), /maxViewport must be greater/);
  assert.throws(() => normalizeLayout({ ...DEFAULT_LAYOUT, containerMax: 0 }), /containerMax must be > 0/);
  assert.throws(() => normalizeLayout({ ...DEFAULT_LAYOUT, densities: [] }), /densities must not be empty/);
  assert.throws(() => normalizeLayout({ ...DEFAULT_LAYOUT, densities: [1, 0] }), /density 0 must be a positive number/);
  assert.throws(() => normalizeLayout({ ...DEFAULT_LAYOUT, tolerance: 1 }), /tolerance must be in/);
  assert.throws(() => normalizeLayout({ ...DEFAULT_LAYOUT, tolerance: -0.1 }), /tolerance must be in/);
  assert.throws(() => normalizeLayout({ ...DEFAULT_LAYOUT, gutters: [] }), /gutters must not be empty/);
  assert.throws(
    () => normalizeLayout({ ...DEFAULT_LAYOUT, gutters: [{ minWidth: 400, px: 16 }] }),
    /gutters must start at or before minViewport/,
  );
  assert.throws(
    () =>
      normalizeLayout({
        ...DEFAULT_LAYOUT,
        gutters: [
          { minWidth: 0, px: 16 },
          { minWidth: 640, px: 20 },
          { minWidth: 640, px: 24 },
        ],
      }),
    /duplicate gutter minWidth 640/,
  );
  assert.throws(
    () => normalizeLayout({ ...DEFAULT_LAYOUT, gutters: [{ minWidth: 0, px: 200 }] }),
    /gutters leave no room for content/,
  );
  assert.throws(
    () => normalizeLayout({ ...DEFAULT_LAYOUT, gutters: [{ minWidth: 0, px: -1 }] }),
    /gutter px -1 is invalid/,
  );
});

test('unsorted gutters are normalised rather than misread', () => {
  const layout = normalizeLayout({
    ...DEFAULT_LAYOUT,
    gutters: [
      { minWidth: 1280, px: 40 },
      { minWidth: 0, px: 16 },
      { minWidth: 640, px: 24 },
      { minWidth: 960, px: 32 },
    ],
  });
  assert.deepEqual(layout.gutters.map((g) => g.minWidth), [0, 640, 960, 1280]);
  const plan = planImage(HERO, layout, { maxHeight: 600 });
  assert.deepEqual(plan.widths, [288, 432, 608, 912, 1216, 1350, 1800]);
});

test('invalid slots and intrinsic sizes are rejected', () => {
  assert.throws(() => planImage(HERO, DEFAULT_LAYOUT, { maxWidth: 0 }), /maxWidth must be a positive number/);
  assert.throws(() => planImage(HERO, DEFAULT_LAYOUT, { maxHeight: -10 }), /maxHeight must be a positive number/);
  assert.throws(() => planImage(HERO, DEFAULT_LAYOUT, { maxHeight: Number.NaN }), /maxHeight must be a positive number/);
  assert.throws(
    () => planImage({ width: 0, height: 100, aspectRatio: 0 }, DEFAULT_LAYOUT, {}),
    /Invalid intrinsic size/,
  );
  assert.throws(
    () => planImage({ width: 10.5, height: 100, aspectRatio: 0.105 }, DEFAULT_LAYOUT, {}),
    /Invalid intrinsic size/,
  );
});

/* ------------------------------------------------------------------ */
/* layoutCss: one source of truth for the stylesheet                   */
/* ------------------------------------------------------------------ */

test('layoutCss mirrors the layout contract as CSS variables and media queries', () => {
  const css = layoutCss(DEFAULT_LAYOUT);
  assert.match(css, /--page-max:\s*1120px/);
  assert.match(css, /--page-gutter:\s*16px/);
  assert.match(css, /@media \(min-width: 640px\)\s*{\s*:root\s*{\s*--page-gutter:\s*24px/);
  assert.match(css, /@media \(min-width: 960px\)\s*{\s*:root\s*{\s*--page-gutter:\s*32px/);
  assert.match(css, /@media \(min-width: 1280px\)\s*{\s*:root\s*{\s*--page-gutter:\s*40px/);

  // The gutter breakpoints in the CSS are exactly the ones the plan used.
  const mediaWidths = [...css.matchAll(/@media \(min-width: ([\d.]+)px\)/g)].map((m) => Number(m[1]));
  assert.deepEqual(mediaWidths, [640, 960, 1280]);
  const plan = planImage(HERO, DEFAULT_LAYOUT, { maxHeight: 600 });
  assert.deepEqual(
    plan.breakpoints.filter((bp) => bp.kind === 'gutter').map((bp) => bp.viewport),
    mediaWidths,
  );
});
