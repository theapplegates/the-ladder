# Ladder

Responsive images for a static Astro site — where **every image derives its own breakpoints** from its intrinsic dimensions and aspect ratio, and the browser is offered **JXL → AVIF → WebP** in that order so it downloads only the smallest format it can decode, at the width the layout actually asks for.

This repository is the pipeline plus a small demo site that proves the point at runtime: a hero image, a live "what this browser picked" inspector, the full breakpoint plan for the hero, and three more images in different slots. It is not an image gallery.

```
hero.jpg 2400×1600, slot max-height 600px
  → cap 900px → image breakpoints at 948px and 964px
  → 7 widths: 288, 432, 608, 912, 1216, 1350, 1800
  → 21 files: JXL + AVIF + WebP at every width
  → <picture> offers image/jxl, then image/avif, then image/webp
```

---

## Quick start

Requires Node with native TypeScript type stripping (tested on Node 26.15; 22.18+ or 23.6+ should work) and npm.

```sh
npm install
npm run dev        # astro dev — the integration builds images before the first page load
npm run build      # astro build — static output in dist/
npm run preview    # serve dist/
npm test           # node --test tests/*.test.ts
```

The first `dev`, `build`, or `npm run images` encodes all variants (about 9 s on the demo machine); later runs hit the content-addressed cache in well under a second.

Other scripts:

```sh
npm run images        # node src/pipeline/cli.ts build   (same work the Astro integration does)
npm run images:force  # re-encode everything, ignoring the cache
```

> `public/images/` and `src/generated/images.json` are generated and git-ignored. They do not exist until the first build.

---

## How it works

```
images/*.jpg
    │  sharp metadata (EXIF orientation applied)         probeImage()
    ▼
intrinsic size + aspect ratio
    │  layout rules: gutters, container width, slot cap   planImage()
    ▼
breakpoints → rendered-width intervals → widths → sizes
    │  JXL via @jsquash/jxl (WASM), AVIF + WebP via sharp encodeVariant()
    ▼
public/images/<id>/<id>-<width>-<hash>.<format>   +   src/generated/images.json
    │
    ▼
<Picture id="hero" alt="…" />  →  <picture> with JXL, AVIF, WebP <source>s
```

The code lives in `src/pipeline/` and is plain TypeScript run directly by Node 26 — no bundler or transpiler step for the pipeline itself.

| File | Role |
| --- | --- |
| `src/pipeline/types.ts` | Config, plan and manifest types, defaults, format order (`['jxl', 'avif', 'webp']`). |
| `src/pipeline/breakpoints.ts` | Breakpoint derivation, candidate widths, `sizes` generation, self-check, `layoutCss()`. |
| `src/pipeline/encode.ts` | Intrinsic-size probing, JXL/AVIF/WebP encoders, tiny support probes. |
| `src/pipeline/build.ts` | Site build orchestration, manifest writing, content-addressed cache, stale cleanup, explicit-width encoding. |
| `src/pipeline/cli.ts` | `widths`, `encode` and `build` commands. |
| `src/integrations/ladder.ts` | Astro integration: runs `buildSite()` in `astro:config:setup`. |
| `src/components/Picture.astro` | Renders `<picture>` from the manifest. |
| `ladder.config.ts` | The single source of truth for layout, encoding and images. |

### 1. Measure the image

`probeImage()` reads the source with sharp and returns its real pixel dimensions and aspect ratio; EXIF orientation is applied first, so a rotated camera JPEG reports the size it is displayed at. None of the breakpoint math uses hard-coded image sizes — everything below is a function of the measured `width`, `height` and `aspectRatio = width / height`.

### 2. Derive breakpoints and widths

The layout contract is simple: the page has gutters, a maximum content width, and each image sits in a **slot** that may cap its height, its width, or nothing.

```
renderedCssWidth(v) = min(v − 2·gutter(v), slotCap)
slotCap             = min(containerMax, slot.maxWidth, slot.maxHeight × aspectRatio)
```

`gutter(v)` is a step function from the gutter rules (e.g. 16px up to 640, 24px up to 960, 32px up to 1280, 40px above). `v` is the viewport width in CSS px, restricted to the designed range `[minViewport, maxViewport]`.

**Boundaries.** These are the only viewports where anything changes:

| Kind | Where it comes from |
| --- | --- |
| `viewport` | `minViewport` and `maxViewport` (edges of the designed range). |
| `gutter` | Every gutter rule that changes `gutter(v)` inside the range — the site's layout breakpoints. |
| `image` | Where *this image* stops growing inside a constant-gutter interval: `v = slotCap + 2·gutter`. Computed separately per gutter interval, so the hero can hit its cap at 948, lose it when the gutter jumps at 960, and regain it at 964. |

**Intervals.** Between two consecutive boundaries, the rendered width is one formula: either `calc(100vw − 2·gutter)` (fluid) or the constant `slotCap` (capped).

**Candidate widths.** At every boundary, evaluate the rendered width from both sides (a gutter jump changes width instantly, so both the old and the new width matter), multiply by each planned DPR (`densities`, default `[1, 1.5, 2]`), round up, and clamp to the intrinsic width so the source is **never upscaled**. Sort, then collapse candidates that are within `tolerance` (default 4%) of the previous one, **keeping the larger** so the browser is never under-served.

**`sizes`.** Generated directly from the intervals: consecutive intervals with the same formula merge into one run, emitted right-to-left as `(min-width: …) <width>, …, <default>`. Before a plan is returned, `assertSizesMatchPlan()` simulates a browser evaluating that `sizes` string at every viewport in range and at both sides of every boundary, and throws if it ever disagrees with `renderedCssWidth()`. The stylesheet and the `sizes` attributes cannot drift apart.

### 3. Worked examples (the four demo images)

All four use the default layout: `minViewport 320`, `maxViewport 1920`, `containerMax 1120`, gutters `16 → 24 (640) → 32 (960) → 40 (1280)`, densities `[1, 1.5, 2]`, tolerance `0.04`.

| Image | Intrinsic | Slot | Slot cap | Image breakpoints | Widths | Derived widths |
| --- | --- | --- | --- | --- | --- | --- |
| `hero.jpg` | 2400×1600 (3:2) | max-height 600 | 900 px | **948, 964** | 7 | 288, 432, 608, 912, 1216, 1350, 1800 |
| `portrait.jpg` | 1200×1800 (2:3) | max-height 720 | 480 px | **512** | 6 | 288, 432, 480, 576, 720, 960 |
| `panorama.jpg` | 2400×1000 (12:5) | max-width 1120 | 1120 px | **1184** | 10 | 288, 432, 608, 912, 1120, 1216, 1368, 1680, 1824, 2240 |
| `square.jpg` | 1400×1400 (1:1) | max-width 160 | 160 px | none | 3 | 160, 240, 320 |

**Hero — why there are two image breakpoints.** The 3:2 shape turns the 600 px height cap into a 900 px width cap.

- Viewport 320–640: `sizes` is `calc(100vw - 32px)`; at 320 the image renders at 288 px, at 639 it renders at 607 px.
- At **948** (`900 + 2×24`) the image reaches 900 px and stops growing — `900px`.
- At **960** the gutter grows from 24 to 32, so `100vw - 64px` drops to 896 px and the image becomes fluid again for 4 px.
- At **964** (`900 + 2×32`) it is capped again, forever: `900px`.
- At 1280 the gutter grows again, but the image is already capped, so nothing changes for it.

```html
sizes="(min-width: 964px) 900px, (min-width: 960px) calc(100vw - 64px), (min-width: 948px) 900px, (min-width: 640px) calc(100vw - 48px), calc(100vw - 32px)"
```

Candidates:

| Sample | Rendered CSS px | ×1 | ×1.5 | ×2 |
| --- | --- | --- | --- | --- |
| v=320 (gutter 16) | 288 | 288 | 432 | 576 → merges |
| v=640⁻ (gutter 16) | 608 | 608 | 912 | 1216 |
| v=640⁺ (gutter 24) | 592 | 592 → merges | 888 → merges | 1184 → merges |
| v=948⁻ (capped) | 900 | 900 → merges | 1350 | 1800 |

Result: **288, 432, 608, 912, 1216, 1350, 1800** (the 4% tolerance folds near-duplicates into the larger width).

**Portrait — one image breakpoint.** A 720 px height cap at 2:3 becomes a 480 px width cap. It is reached at `480 + 2×16 = 512`, inside the first gutter interval, and stays capped after that (the gutter jumps at 640 only make the container wider than the cap). The whole ladder is six widths and a two-entry `sizes`:

```html
sizes="(min-width: 512px) 480px, calc(100vw - 32px)"
```

At desktop width on a 1×, 1.5× and 2× display the browser picks 480, 720 and 960 respectively.

**Panorama — container cap.** With `max-width: 1120` the cap is the container itself, reached at `1120 + 2×32 = 1184` (in the 960–1280 gutter interval). Because the candidate at 1184 does not exist when the container is narrower, the ladder spans 288 → 2240 (ten widths), and the largest one, 2240, is the 1120 px container at 2×.

**Square — no image breakpoint at all.** A 160 px thumbnail is narrower than the column at every viewport, so it is capped everywhere. Only the three densities matter: 160, 240, 320. `sizes="160px"`. Three widths × three formats = nine files.

Other images change the breakpoints automatically. For a 1200×500 image in a `max-width: 300` slot (cap 300), the cap is reached at 332; for a 300×200 image with no slot the source itself limits the widths to 300 px. The invariant test suite sweeps over a grid of image shapes, slots and fractional-gutter layouts to check this holds generally.

### 4. Encode JXL, AVIF and WebP

Every derived width is encoded in all three formats from the same oriented source pixels:

| Format | MIME | Encoder | Default settings |
| --- | --- | --- | --- |
| **JXL** | `image/jxl` | libjxl via `@jsquash/jxl` (WebAssembly, no native binary) | `quality: 80, effort: 5` |
| **AVIF** | `image/avif` | sharp (libvips) | `quality: 60, effort: 5` |
| **WebP** | `image/webp` | sharp (libvips) | `quality: 82, effort: 5` |

- sharp 0.35.6 can read but not write JPEG XL, so JXL encoding uses `@jsquash/jxl`. The encoder WASM module is compiled from disk (`jxl_enc.wasm`), initialised once per process; it expects RGBA pixels, so the source is converted with `ensureAlpha()` before encoding.
- Heights are always proportional to the source; the pipeline never crops or upscales. Widths passed explicitly that exceed the source are clamped.
- Output is **content-addressed**: `public/images/<id>/<id>-<width>-<signature8>.<format>`, where the signature hashes the pipeline version, toolchain versions (sharp, libvips, `@jsquash/jxl`), source file content hash, format, width and that format's settings.
- Existing files with the current signature are cache hits and are not re-encoded. Changing a source file, a width, or one format's settings changes only the affected signatures. Changing WebP quality re-encodes WebP only.
- Files referenced by the previous manifest but no longer produced are deleted (including an image's now-empty directory), and the manifest is written atomically only when its content changes. The manifest has no timestamps, so unchanged builds produce byte-identical output.

### 5. Serve the smallest decodable format, first

`<Picture id="hero" alt="…" />` reads the manifest and renders the `<source>` elements in priority order:

```html
<div class="ladder-frame" data-ladder-image="hero" style="--ladder-max-width: 900px">
  <picture class="ladder-picture">
    <source type="image/jxl"  srcset="/images/hero/hero-288-….jxl 288w, …, /images/hero/hero-1800-….jxl 1800w" sizes="…">
    <source type="image/avif" srcset="/images/hero/hero-288-….avif 288w, …, /images/hero/hero-1800-….avif 1800w" sizes="…">
    <source type="image/webp" srcset="/images/hero/hero-288-….webp 288w, …, /images/hero/hero-1800-….webp 1800w" sizes="…">
    <img src="/images/hero/hero-900-….webp" srcset="…webp…" sizes="…" width="2400" height="1600" alt="…" loading="eager" fetchpriority="high" decoding="async">
  </picture>
</div>
```

The browser walks the `<source>` elements top to bottom and uses the first `type` it can decode; unsupported formats are skipped without a request. Within the chosen format, it uses `sizes` plus the viewport's DPR to pick the smallest `srcset` candidate that is large enough, then loads it. The `<img>` repeats the WebP ladder so browsers that ignore `<source>` still get a responsive fallback. The fallback `src` is the smallest width that covers the slot at 1× (hero: 912, portrait: 480, panorama: 1120, square: 160).

**The layout contract in CSS.** The page CSS must render images at the same width the plan assumed. `layoutCss(manifest.layout)` emits `--page-max` and `--page-gutter` with the same media queries as the gutter rules; `src/layouts/Base.astro` inlines it, and `src/styles/global.css` uses those variables in `.container` and `.ladder-frame`. The page CSS, the `sizes` attributes and the encoded widths therefore all come from the numbers in `ladder.config.ts`.

### 6. What the demo page shows

- **Hero** with a live badge under it reading the actual `currentSrc` of the `<img>`: format, width and bytes.
- **"Your browser, right now" inspector**: viewport, DPR, which of `image/jxl`, `image/avif`, `image/webp` this browser can decode (tested by loading the tiny 2×2 probe images embedded in the manifest), the hero file this browser actually fetched, and how its bytes compare with the WebP file at the same width. It updates on resize, zoom and DPR changes.
- **Breakpoint plan for `hero.jpg`**: boundary chips by kind, a strip showing fluid vs capped viewports, the interval table, the widths passed to the encoders, the exact `sizes` string, and the emitted markup.
- **Byte-size comparison** for two hero widths the browser actually selects at 2× (912 on a phone-sized viewport, 1800 on desktop).
- **In the wild**: portrait (height-capped, one image breakpoint), panorama (container-capped), and the 160 px square thumbnail (no image breakpoint) — each rendered by the same component with a live badge.

Only the demo page's byte sizes are from this build; the actual selection is whatever the visiting browser does. The browser attached to the session that built this repo reported support for all three formats and fetched JXL; the same page served to a browser without JXL fetches AVIF, and one without AVIF fetches WebP (verified by removing `<source>` elements in the page at runtime — the chosen file changed from `.jxl` to `.avif` to `.webp` and only the chosen file was requested).

---

## CLI

Run the pipeline directly with Node (the `.ts` files run natively). All commands accept `--help`.

### `widths` — see the dimensions the image asks for

```sh
node src/pipeline/cli.ts widths images/hero.jpg --max-height 600
```

```text
images/hero.jpg  ·  2400×1600px  ·  aspect 1.500
slot cap: 900.00px  (min of container 1120px, maxWidth, maxHeight × aspect)

Breakpoints (viewport px)
       320  viewport design range edge
       640  gutter   page gutter changes
       948  image    image reaches slot cap
       960  gutter   page gutter changes
       964  image    image reaches slot cap
      1280  gutter   page gutter changes
      1920  viewport design range edge

Rendered width formulas
       320 – 640      calc(100vw - 32px)     fluid, gutter 16px
       640 – 948      calc(100vw - 48px)     fluid, gutter 24px
       948 – 960      900px                  capped
       960 – 964      calc(100vw - 64px)     fluid, gutter 32px
       964 – 1280     900px                  capped
      1280 – 1920     900px                  capped

Widths (7), from 2400px source × DPR [1, 1.5, 2]:
  288, 432, 608, 912, 1216, 1350, 1800

sizes="(min-width: 964px) 900px, (min-width: 960px) calc(100vw - 64px), (min-width: 948px) 900px, (min-width: 640px) calc(100vw - 48px), calc(100vw - 32px)"
```

`--max-width N` / `--max-height N` describe the slot. `--json` prints the full plan (`intrinsic`, `slotCap`, `breakpoints`, `intervals`, `widths`, `sizes`) as JSON. `--config FILE` uses that site config's layout instead of the default layout.

### `encode` — pass dimensions explicitly

```sh
node src/pipeline/cli.ts encode images/square.jpg --widths 100,200,9999 --out public/encoded --id sample
```

Encodes JXL, AVIF and WebP for each width, clamping anything wider than the source and de-duplicating widths. Output uses the same content-addressed naming and cache as the site build; `--out` defaults to `public/encoded`, `--id` overrides the base name taken from the file, and `--force` re-encodes. The library function `encodeToFiles()` accepts `publicPath` if you want URLs returned alongside the files.

```text
images/square.jpg  ·  1400×1400px  ·  widths: 100, 200, 1400

JXL (375.0 KB)
    100×100      2.9 KB  public/encoded/sample-100-ccefdb53.jxl
    200×200      9.7 KB  public/encoded/sample-200-71ceef01.jxl
   1400×1400   362.4 KB  public/encoded/sample-1400-18a56290.jxl
…
```

### `build` — run the whole site config

```sh
node src/pipeline/cli.ts build [--config ladder.config.ts] [--force] [--quiet]
```

```text
  hero       2400×1600  cap  900px   7 widths  [288, 432, 608, 912, 1216, 1350, 1800]
  portrait   1200×1800  cap  480px   6 widths  [288, 432, 480, 576, 720, 960]
  panorama   2400×1000  cap 1120px  10 widths  [288, 432, 608, 912, 1120, 1216, 1368, 1680, 1824, 2240]
  square     1400×1400  cap  160px   3 widths  [160, 240, 320]

[ladder] 4 images · 78 variants (78 encoded, 0 cached) · 4.5 MB total · 9.1s
         jxl     1.4 MB
         avif    1.3 MB
         webp    1.9 MB
         manifest → src/generated/images.json
```

---

## Adding or changing images

Everything is configured in `ladder.config.ts`:

```ts
import { defineSite } from './src/pipeline/index.ts';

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
    { id: 'hero', file: 'hero.jpg', slot: { maxHeight: 600 } },
    // explicit widths are also accepted (integers, px; clamped to the source):
    { id: 'logo', file: 'logo.png', widths: [80, 160] },
  ],
});
```

1. Put the source file in `images/` and add an entry with a unique `id` (letters, digits, `-`, `_`) and `file`.
2. Describe how the layout displays it:
   - no `slot` — the image is as wide as the container (capped at `containerMax`);
   - `slot.maxWidth` — the image never renders wider than this many CSS px (e.g. a column or thumbnail);
   - `slot.maxHeight` — the image never renders taller than this many CSS px; its aspect ratio converts that into a width cap;
   - both — the tighter cap wins;
   - `widths` — skip derivation and encode exactly these widths (clamped, sorted, de-duplicated). `sizes` and breakpoints are still computed from the layout, so make sure they describe how the image is actually displayed.
3. Render `<Picture id="logo" alt="…" />`. The component accepts `class`, `loading` (default `lazy`), `fetchpriority`, `decoding` (default `async`) and default slot content (used by the demo for live badges).
4. If you change `layout`, the page CSS follows automatically because it comes from `layoutCss()`. If you have other breakpoint-dependent CSS of your own, mirror the gutter rules there; and if an image is displayed in a grid that is narrower than the container, give it a matching `slot.maxWidth` so its `sizes` stays truthful.

To use this pipeline in another Astro project, copy `src/pipeline/`, `src/integrations/ladder.ts`, `src/components/Picture.astro` and `ladder.config.ts`, then wire it up:

```js
// astro.config.mjs
import { defineConfig } from 'astro/config';
import site from './ladder.config.ts';
import ladder from './src/integrations/ladder.ts';

export default defineConfig({
  integrations: [ladder(site)], // optional second argument: { force: true, quiet: true }
});
```

The integration runs `buildSite()` in `astro:config:setup`, before Vite loads any page, so the manifest and all image files exist by the time `Picture.astro` imports the manifest. It logs a one-line summary per build. Astro 7 does not use its built-in asset pipeline for these images; the component reads the generated manifest directly. The manifest import lives at `src/generated/images.json` (or `manifestPath` if you move both the output and the import in `src/components/Picture.astro` / `src/lib/manifest.ts`), and the JSON import is bundled into the client inspector script as well for the byte table and probe images.

In development, the integration runs when `astro dev` starts. Restart the dev server after changing `ladder.config.ts`, or run `npm run images` to rebuild the manifest and images while the server is running. Deleting an image from the config removes its files on the next run.

---

## Caching, invalidation and cleanup

- Each variant is named `<id>-<width>-<sig8>.<format>`. `sig8` is the first 8 hex characters of a SHA-256 over: pipeline version, `sharp` version, `libvips` version, `@jsquash/jxl` version, SHA-256 of the source file bytes, format, width, and that format's encoding settings.
- If a file with the current name already exists it is treated as a cache hit (the bytes on disk are used as-is). `--force` or `force: true` re-encodes.
- Re-running after only the JXL quality changed re-encodes JXL files; AVIF and WebP stay cached.
- After writing the new manifest, the pipeline reads the previous manifest, removes any files it referenced that the current build did not produce, and prunes now-empty image directories. Files from a previous build that are no longer referenced disappear even if the source image was deleted or removed from the config.
- The manifest is written atomically via a temp file + rename, and only when the serialized content changed.

---

## Deploying

`dist/` is a fully static site: `index.html`, `_astro/*`, `favicon.svg` and `images/<id>/*`. No server or image CDN is required.

**MIME types.** Serve `.jxl` as `image/jxl`, `.avif` as `image/avif`, `.webp` as `image/webp`. Modern hosts know AVIF and WebP; JPEG XL is newer, so check `.jxl`:

```nginx
# nginx
types {
  image/jxl  jxl;
  image/avif avif;
  image/webp webp;
}
```

```toml
# Netlify: public/_headers (copied into dist/)
/images/*.jxl
  Content-Type: image/jxl

/images/*
  Cache-Control: public, max-age=31536000, immutable
```

`astro preview` on Astro 7.5.4 serves `.jxl` with `Content-Type: image/jxl` out of the box. Because every filename contains a content hash, `/images/*` can be cached immutably; the HTML should not be cached long.

**A note on browser support.** AVIF is supported by current Chrome, Edge, Firefox and Safari; WebP by effectively everything; JPEG XL decoding is available in Safari 17+ (and in some Chromium builds/behind flags) but is not enabled by default in most Chrome and Firefox builds as of this writing. Ladder does not depend on guessing: all three formats are always generated, the browser decides which `<source>` to use, and the demo inspector reports the result for the visiting browser. Browsers without JXL pay nothing for its presence — the JXL file is never requested.

**A note on byte sizes.** On these demo photos with the default settings, AVIF is the smallest, JXL is close behind, and both are substantially smaller than WebP (whole build: AVIF 1.29 MB, JXL 1.42 MB, WebP 1.89 MB; hero at 1800 px: AVIF 115.5 KB, JXL 124.7 KB, WebP 156.6 KB; hero at 912 px: AVIF 35.5 KB, JXL 38.5 KB, WebP 47.0 KB). The priority order is JXL → AVIF → WebP as specified; tune `encoding` in `ladder.config.ts` to trade size against visual quality and encoding time.

---

## Tests

```sh
npm test
```

Three suites run with Node's built-in test runner (`node --test tests/*.test.ts`), no extra test framework:

- **`tests/breakpoints.test.ts`** — probes the real demo JPEGs and checks their derived breakpoints, widths and `sizes`; hand-verifies the hero plan; checks explicit widths and validation errors; simulates `sizes` against the layout at every viewport; and sweeps a grid of image shapes × slots × fractional-gutter layouts to prove: widths are ascending integers ≤ source, never closer than `tolerance`, `sizes` always matches the rendered width, the largest width covers the largest need, every viewport×DPR pair has a width large enough, and **every width is chosen by at least one real (viewport, DPR) sample** (no dead widths).
- **`tests/encode.test.ts`** — encodes synthetic images through `encodeToFiles`, verifies real container signatures (JXL codestream, AVIF `ftypavif`, WebP `RIFF…WEBP`), decodes every file back (JXL via the WASM decoder, AVIF/WebP via sharp) to confirm dimensions, checks height rounding, cache hits, `--force`, per-format invalidation, no upscaling, custom ids/public paths, EXIF orientation, settings validation, and that the support probes are real 2×2 decodable images.
- **`tests/build.test.ts`** — builds a small site in a temp directory and checks the manifest shape and key order (formats `jxl, avif, webp`), derived and explicit widths, `srcset`/fallback/bytes consistency with files on disk, stats, canonical deterministic JSON, incremental cache behavior, source-change re-encoding and stale-file cleanup, per-format setting changes, image removal, `publicPath` changes, `--force`, empty image lists and error messages.

---

## Project layout

```
ladder.config.ts              site layout, encoding settings and image list
astro.config.mjs              Astro config: integrations: [ladder(site)]
images/                       source photos (4 demo images)
public/favicon.svg
src/
  pipeline/                   the pipeline (types, breakpoints, encode, build, cli, index)
  integrations/ladder.ts      Astro integration
  components/Picture.astro    responsive <picture> renderer
  layouts/Base.astro          document shell; inlines layoutCss()
  lib/manifest.ts             typed manifest import + helpers
  pages/index.astro           the demo page
  scripts/inspector.ts        live browser inspector (client-side)
  styles/global.css           demo page styles (uses the --page-* variables)
  generated/images.json       generated manifest (git-ignored)
public/images/                generated variants (git-ignored)
tests/                        breakpoints / encode / build tests + helpers
dist/                         static build output (git-ignored)
```

## Limitations

- The slot model is for images that span their slot's width and are capped in width and/or height, with the aspect ratio preserved. Art direction (different crops per breakpoint) is not modelled; there is a single source and a single aspect ratio per image.
- `sizes` describes the width the image occupies; the page CSS must place the image in a slot that matches its config (the demo's `layoutCss()` + `.ladder-frame`/`.container` do this). If a CSS grid renders an image narrower than its configured cap, give the image a matching `slot.maxWidth` so the browser does not over-fetch.
- The plan targets the designed viewport range `[minViewport, maxViewport]`. Wider screens are assumed to keep the capped width (the last `sizes` entry is the cap for images that reach it); narrower screens fall back to the fluid entry.
- Quality and effort defaults are a starting point measured on these photos, not a universal optimum; AVIF is smaller than JXL here, but the requested format priority is JXL → AVIF → WebP.
- Encoding runs during `astro dev` startup and `astro build` (about 9 s cold, well under a second warm, on the machine this was built on). There is no watch mode for source files; restart or re-run the CLI after editing `ladder.config.ts`.
- JPEG XL encoding needs `@jsquash/jxl`'s WASM encoder, which is synchronous CPU work inside the Node process; the build pools other encodes around it.

## Photo credits

The four demo photographs in `images/` are from [Unsplash](https://unsplash.com), re-encoded by the pipeline for this demo:

- `hero.jpg` — Unsplash photo `1506905925346-21bda4d32df4` (alpine peaks above the clouds)
- `portrait.jpg` — Unsplash photo `1501785888041-af3ef285b470` (boat on a mountain lake)
- `panorama.jpg` — Unsplash photo `1507525428034-b723cf961d3e` (sunrise over a turquoise sea)
- `square.jpg` — Unsplash photo `1441974231531-c6227db76b6e` (path through a forest)
