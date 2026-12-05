# Project: BrickKit P0-P3 Production Hardening & Architectural Modularization

## Architecture
- **Layer 1: Core Physics & Asset Truth (`src/core/collision/`, `src/core/connectors/`, `catalog/assets-v1/overrides/`)**:
  Runtime asset override loader for multi-box proxy definitions and connector truth; localized connector envelope exemption eliminating false-negative interpenetration; pin/axle depth and clip direction obstruction validation.
- **Layer 2: Visual Hull & CPU Rasterization Pipeline (`src/core/visual-hull.js`, `src/core/cpu-raster.js`, `src/core/diff.js`)**:
  Voxel carving and mesh-to-part fitting with majority color voting, 4-direction slope matching, and post-tiling seam bond validation; CPU rasterizer with `silhouetteIoURaw` and lightweight `structureSim` aligned monotonically to `diff.js` (`JOINT_W`); 120+ camera/roll pre-filtering before Playwright Top-K; headless sandbox fallback with `cpu-approx` provenance.
- **Layer 3: Interactive Mask Editor & Session Workbench (`src/viewer/main.js`, `src/viewer/photo-workbench.js`, `src/core/session-server.js`)**:
  Bidirectional `/masks/<name>.png` rehydration restoring `maskData` and `maskReviewed` on photo switch and session reload; interactive mask editor with undo/redo stack, polygon lasso, magic wand, offscreen render cache, and multi-background clustering.
- **Layer 4: Automated Revision & Photo-Loop Pipeline (`src/core/photo-revise.js`, `tools/photo-loop.mjs`, `tools/photo-loop-executors.mjs`)**:
  Submodule-isolated revision unblocking pure `+y` stack shell/base modules; cantilever/pillar adjustment (`1xN <-> 1x(N±1)`) with running bond joint stagger verification; visual diff attribution binding for color correction and symmetry completion; automated camera roll calibration executor; `obs-poisoned-evidence` export/delivery gates; CLI `--preset` and `--bom` filter.
- **Layer 5: Modular Facade Architecture & Asset Export (`src/core/`, `src/viewer/`, `cli/brickkit.mjs`)**:
  Clean decomposition of 6 giant monoliths into single-responsibility ES modules with 100% backward-compatible facade re-exports; `brickkit export` subcommand bundling full BOM real meshes (`catalog/ldraw` + `catalog/geom/<id>.bin.gz`) to prevent parametric box fallbacks under `file://` offline viewing.

---

## Feature Inventory
| # | Feature | Description | Milestone | Source |
|---|---------|-------------|-----------|--------|
| 1 | F01: Assets Overrides Runtime Layer | Load & merge `catalog/assets-v1/overrides/` at runtime in `mergeCatalogParts`, converting LDU boxes to core grid boxes | M1 | R3 (P2) |
| 2 | F02: Localized Connector Collision Exemption | Replace whole-part collision exemption in `partsCollide` with local connector envelope exemption | M1 | R3 (P2) |
| 3 | F03: Pin Depth & Clip Opening Obstruction | Verify pin length against cavity depth and enforce clip opening direction (`clip.dir`) alignment | M1 | R3 (P2) |
| 4 | F04: High-Frequency Irregular Part Multi-Boxes | Add multi-box proxy definitions and collision test fixtures for brackets, arches, and hinges | M1 | R3 (P2) |
| 5 | F05: Visual Hull Scaffold Branch | Add visual hull strategy branch in `generateScaffoldCode` emitting voxel-carved builder code with layered fallback | M2 | R1 (P0) |
| 6 | F06: Color Majority Voting & Palette Mapping | In `fitHullToParts`, query `grid.getColor(...)` with LDraw palette mapping and single-noise color change suppression | M2 | R1 (P0) |
| 7 | F07: 4-Direction Slope & Curved Slope Matching | Support 1x2, 2x2, and curved slopes across 4 cardinal rotations (`rot: 0, 90, 180, 270`) in `fitHullToParts` | M2 | R1 (P0) |
| 8 | F08: Seam Bonding & Connectivity Repair | Post-tiling seam graph validation and repair in Visual Hull ensuring 0 `seam-disconnected` and 0 `vertical-through-seam` | M2 | R1 (P0) |
| 9 | F09: CPU Raster Metrics Alignment (`JOINT_W`) | Add `silhouetteIoURaw` & lightweight `structureSim` in `cpu-raster.js`, aligning score ranking monotonically with `diff.js` | M2 | R1 (P0) |
| 10 | F10: 120+ Camera/Roll CPU Pre-filtering | Pre-filter 120+ camera/roll combinations in CPU raster before passing Top-K to Playwright in `calibratePhoto` | M2 | R1 (P0) |
| 11 | F11: Headless CPU Fallback (`cpu-approx`) | Provide `--no-browser` and sandbox EPERM fallback with `cpu-approx` provenance record in `diff.js` | M2 | R1 (P0) |
| 12 | F12: Mask PNG Client-Side Rehydration | In `selectPhoto` & session reload, fetch `/masks/<file>.png`, decode into `maskData`, set `maskReviewed`, redraw canvas & badge | M2 | R1 (P0) |
| 13 | F13: Mask Editor Undo & Advanced Tools | Implement undo/redo stack, polygon lasso, magic wand, offscreen canvas cache, and multi-bg clustering in mask editor | M2 | R1 (P0) |
| 14 | F14: Submodule-Isolated Auto-Revision | Revise pure `+y` stack shell/base submodules without global rejection due to SNOT or articulation mechanisms | M3 | R2 (P1) |
| 15 | F15: Cantilever/Pillar Adjustment (`1xN <-> 1x(N±1)`) | Adjust horizontal brick spans with local running bond joint stagger verification (`seamAudit`) | M3 | R2 (P1) |
| 16 | F16: Diff Attribution Symmetry & Color Correction | Ingest `colorMismatchParts` for color correction and `missingAdjacentParts` for symmetric part completion | M3 | R2 (P1) |
| 17 | F17: Default Calibrate Executor in Photo-Loop | Provide dynamic default `calibrate` executor in `createPhotoLoopExecutors` for headless camera roll tuning | M3 | R2 (P1) |
| 18 | F18: Anti-Anchor Poisoned Evidence Gate | Integrate `checkObservations` into `evaluateExportGate` and `evaluateDeliveryGate`, rejecting `obs-poisoned-evidence` | M3 | R2 (P1) |
| 19 | F19: CLI Photo-Tiers & BOM Catalog Filter | Add `--preset` and `--bom` flags to CLI `check-photos` wiring `checkPhotoTier` and `filterCatalogByBom` | M3 | R2 (P1) |
| 20 | F20: Asymmetric & Mechanism Benchmarks | Add frozen benchmark manifests for `cottage` (asymmetric) and `mecha` (articulated mechanism) | M3 | R2 (P1) |
| 21 | F22: Modular Decoupling of 6 Giant Files | Decompose `main.js`, `core.js`, `photo-convert.js`, `diff.js`, `builder.js`, `photo-loop.mjs` into submodules with facade re-exports | M4 | R4 (P3) |
| 22 | F23: CLI `brickkit export` & Hybrid Mesh Baking | Add `brickkit export` subcommand with `bakeForBOM` (LDraw + `catalog/geom/<id>.bin.gz`) eliminating `file://` box fallbacks | M4 | R4 (P3) |
| 23 | F24: Test Suite Baseline & Manifest Re-freeze | Maintain 100% passing tests and update benchmark manifest freeze hashes upon final build | M4 | R4 (P3) |
| 24 | F25: 100% E2E Test Suite Pass (Tiers 1-4) | Pass all opaque-box E2E tests covering every inventoried feature | M5 | Final |
| 25 | F26: Tier 5 Adversarial Coverage Hardening | Run Challenger adversarial test generation and white-box gap closure | M5 | Final |

---

## Milestones
| # | Name | Scope | Dependencies | Status |
|---|---|---|---|---|
| M1 | P2 Physics Engine Truth & C2 Asset Overrides | F01, F02, F03, F04 | none | COMPLETED |
| M2 | P0 Main Track: Visual Hull, CPU Raster & Mask Editor | F05, F06, F07, F08, F09, F10, F11, F12, F13 | M1 | COMPLETED |
| M3 | P1 Auto-Revision & Photo-Loop Gate Hardening | F14, F15, F16, F17, F18, F19, F20 | M1, M2 | COMPLETED |
| M4 | P3 Modular Decoupling & BOM Real Mesh Offline Export | F22, F23, F24 | M1, M2, M3 | COMPLETED |
| M5 | Final Milestone: 100% E2E Pass & Adversarial Hardening | F25, F26 | M1, M2, M3, M4, TEST_READY | COMPLETED |

*(Dual Track E2E Testing Track: COMPLETED — Tier 1–5 E2E 140/140 PASS (2026-11-30 实测), verified in `TEST_READY.md`)*

---

## Interface Contracts

### 1. Asset Overrides Runtime Contract (`catalog/assets-v1/overrides/` ↔ `core.js`)
- `mergeCatalogParts(ext, curated, opts)` must automatically load JSON files from `catalog/assets-v1/overrides/`.
- Overrides with `units === 'ldu'` must be converted to core grid coordinates via `lduBoxesToCoreGridBoxes(boxesLdu, size)`.
- If an override specifies `boxes`, it replaces or augments `def.boxes`, and marks `needsExactBoxCheck(def) === true`.

### 2. Tightened Collision Contract (`partsCollide` in `core.js`)
- Signature: `partsCollide(a, defA, boxesA, b, defB, boxesB, opts)`
- When two parts form a physical connection (`partsConnected(a, defA, b, defB) === true`), only the bounding boxes designated as the connector interface (pin envelope, hole cavity, tyre rim) are excluded.
- All non-connector bounding boxes must undergo standard AABB collision testing via `boxesCollide`. Return colliding box pair or `null`.

### 3. Visual Hull Scaffold Contract (`photo-convert.js` ↔ `visual-hull.js`)
- `generateScaffoldCode(diagnosis, opts)`:
  - If `diagnosis.visualHull?.parts?.length > 0`, emit executable builder code placing voxel-fitted parts course by course.
  - Voxel fitting must assign colors by majority vote over `grid.getColor(x,y,z)` mapped to nearest LDraw palette color.
  - Generated code must pass `validate(model, catalog, { seamAudit: true })` with 0 errors and 0 warnings (`seam-disconnected`, `vertical-through-seam`, `cantilever-single-stud`).

### 4. CPU Raster & Pose Calibration Contract (`cpu-raster.js` ↔ `diff.js`)
- `scoreCpuProjection` must return `{ silhouetteIoU, silhouetteIoURaw, bboxAspectSim, colorSim, structureSim, positionSim, peripheralIoU, score, jointScore }`.
- `jointScore` formula must strictly match `diff.js`: `0.45 * silhouetteIoU + 0.18 * silhouetteIoURaw + 0.22 * structureSim + 0.10 * bboxAspectSim + 0.05 * colorSim`.
- `calibratePhoto(model, cat, photoFile, opts)` must run a 480-combination CPU sweep, rank by CPU `jointScore`, and select Top-K for Playwright refinement.
- If `--no-browser` is specified or Chromium spawn throws, return Top-1 CPU candidate with provenance `render.method = 'cpu-approx'`.

### 5. Mask PNG Rehydration Contract (`main.js` ↔ `session-server.js`)
- In `selectPhoto(indexOrId)`, if `photo.maskData` is missing but `maskFile` or `maskReviewed` is true, perform asynchronous fetch to `photo.maskFile` (or `/masks/<photoId>.png`), decode image data into `photo.maskData` (`Uint8Array`), set `photo.maskReviewed = true`, and trigger `#photo-mask-canvas` redraw and status badge update.

### 6. Submodule-Isolated Revision Contract (`photo-revise.js`)
- `compilePrescriptionsToActions(model, diagnosis, opts)`:
  - Partition parts by module: identify stack modules (all parts have `up: '+y'`, `snot: 0`, and no mechanism joints) vs sensitive modules (SNOT, hinges, subassemblies).
  - Apply prescriptions and emit actions exclusively for parts in stack modules.
  - Return `{ ok: true, actions, skipped }` without global model rejection.

### 7. Hybrid Geometry Provider Contract (`brickkit export`)
- Command: `brickkit export <model.brick.json> -o <model.viewer.html> [--geom ldraw]`
- Bundler traverses all unique `(part, color, pose)` across `model.parts` AND `model.submodels[*].parts`.
- For each unique part, resolve from `catalog/ldraw/` (.dat). If missing, decompress `catalog/geom/<partId>.bin.gz` via `zlib.gunzipSync` and decode via `decodeGeomAsset`.
- Inject compiled geometries into `window.__LDRAW_GEOM__`.

---

## Code Layout
- Core Engine & Decomposition:
  - `src/core/core.js` (Facade)
  - `src/core/geom/transforms.js`
  - `src/core/collision/boxes.js`
  - `src/core/connectors/matching.js`
  - `src/core/assembly/mounts.js`
  - `src/core/audit/structure-audit.js`
  - `src/core/audit/assembly-audit.js`
  - `src/core/validate.js`
  - `src/core/export/ldraw.js`
  - `src/core/catalog/merge.js`
- Visual Hull & Raster Pipeline:
  - `src/core/visual-hull.js`
  - `src/core/cpu-raster.js`
  - `src/core/diff.js`
- Interactive Viewer & Workbench:
  - `src/viewer/main.js`
  - `src/viewer/photo-workbench.js`
  - `src/viewer/session.js`
- Auto-Revision & Photo Loop:
  - `src/core/photo-revise.js`
  - `tools/photo-loop.mjs`
  - `tools/photo-loop-executors.mjs`
  - `src/core/photo-tiers.js`
- CLI Entrypoint:
  - `cli/brickkit.mjs`
- Tests:
  - `test/`
  - `test/e2e/` (New comprehensive E2E test suite)
