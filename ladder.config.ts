import { defineSite } from './src/pipeline/index.ts';

/**
 * The single source of truth for the site's image pipeline.
 *
 * `layout` describes how wide images are allowed to get at each viewport.
 * It is mirrored into CSS by `layoutCss()` (see src/layouts/Base.astro), so the
 * stylesheet, the generated `sizes` attributes and the encoded widths all come
 * from the numbers below.
 */
export default defineSite({
  layout: {
    minViewport: 320,
    maxViewport: 1920,
    containerMax: 1120,
    gutters: [
      { minWidth: 0, px: 16 },
      { minWidth: 640, px: 24 },
      { minWidth: 960, px: 32 },
      { minWidth: 1280, px: 40 },
    ],
    densities: [1, 1.5, 2],
    tolerance: 0.04,
  },

  encoding: {
    jxl: { quality: 80, effort: 5 },
    avif: { quality: 60, effort: 5 },
    webp: { quality: 82, effort: 5 },
  },

  sourceDir: 'images',
  outDir: 'public/images',
  publicPath: '/images',
  manifestPath: 'src/generated/images.json',

  images: [
    // 2400×1600 (3:2). Capped by height: 600 × 1.5 = 900px.
    { id: 'hero', file: 'hero.jpg', slot: { maxHeight: 600 } },
    // 1200×1800 (2:3). Capped by height: 720 × 2/3 = 480px.
    { id: 'portrait', file: 'portrait.jpg', slot: { maxHeight: 720 } },
    // 2400×1000 (12:5). Full container width.
    { id: 'panorama', file: 'panorama.jpg', slot: { maxWidth: 1120 } },
    // 1400×1400. A small fixed-width thumbnail.
    { id: 'square', file: 'square.jpg', slot: { maxWidth: 160 } },
    // Art direction: three crops with their own slots. Each layer gets its own
    // media-scoped <source> group, crop-derived sizes and independently derived
    // width ladder.
    {
      id: 'coast',
      file: 'coast.jpg',
      artDirection: [
        // Phones: square crop, fixed 280 px card.
        { from: 0, aspect: 1, focus: { x: 0.5, y: 0.55 }, slot: { fixedWidth: 280 } },
        // Tablets: 4:3 crop in a half-width column with a 24 px gap.
        { from: 768, aspect: 4 / 3, slot: { fraction: 0.5, gap: 24 } },
        // Desktop: wide 16:9 crop at full container width.
        { from: 1024, aspect: 16 / 9, slot: { maxWidth: 1120 } },
      ],
    },
  ],
});
