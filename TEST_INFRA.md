# E2E Test Infra: BrickKit

## Test Philosophy
- **Opaque-Box & Requirement-Driven**: Tests derive strictly from user requirements in `ORIGINAL_REQUEST.md` and public interfaces in `PROJECT.md` (CLI entrypoints, standard input/output schemas, exit codes).
- **Zero Internal Hooking**: Tests treat BrickKit as an opaque system, verifying behaviors via `cli/brickkit.mjs` execution, JSON reports, and file generation.
- **Methodology**: 4-Tier Test Matrix combining Category-Partition, Boundary Value Analysis (BVA), Pairwise Combinatorial Testing, and Real-World Application Workloads.
- **Progressive Testability**: Verification mechanisms do not require features more complex than what they verify. Tier 1 gives clean pass/fail signals immediately.

---

## Feature Inventory & Test Coverage Mapping
Total Features: 23 (F01–F20, F22–F24).

| # | Feature | Source | Tier 1 (Coverage) | Tier 2 (Boundary) | Tier 3 (Pairwise) | Tier 4 (Workload) |
|---|---------|--------|:-----------------:|:-----------------:|:-----------------:|:-----------------:|
| 1 | F01: Assets Overrides Runtime Layer | R3 (P2) | ≥5 | ≥5 | ✓ (F01×F05) | ✓ (60239/Lantern) |
| 2 | F02: Localized Connector Exemption | R3 (P2) | ≥5 | ≥5 | ✓ (F02×F15) | ✓ (Mecha/Cottage) |
| 3 | F03: Pin Depth & Clip Opening Alignment | R3 (P2) | ≥5 | ≥5 | ✓ (F03×F14) | ✓ (Mecha/Cottage) |
| 4 | F04: High-Frequency Irregular Multi-Boxes | R3 (P2) | ≥5 | ≥5 | ✓ (F04×F08) | ✓ (Trex/60239) |
| 5 | F05: Visual Hull Scaffold Branch | R1 (P0) | ≥5 | ≥5 | ✓ (F05×F01) | ✓ (Lantern GT) |
| 6 | F06: Color Majority Voting & Palette | R1 (P0) | ≥5 | ≥5 | ✓ (F06×F16) | ✓ (Lantern GT) |
| 7 | F07: 4-Direction Slope Matching | R1 (P0) | ≥5 | ≥5 | ✓ (F07×F05) | ✓ (Cottage) |
| 8 | F08: Seam Bonding & Connectivity Repair | R1 (P0) | ≥5 | ≥5 | ✓ (F08×F15) | ✓ (Lantern GT) |
| 9 | F09: CPU Raster Metrics Alignment (`JOINT_W`) | R1 (P0) | ≥5 | ≥5 | ✓ (F09×F17) | ✓ (Lantern GT) |
| 10 | F10: 120+ Camera/Roll CPU Pre-filter | R1 (P0) | ≥5 | ≥5 | ✓ (F10×F17) | ✓ (Lantern GT) |
| 11 | F11: Headless CPU Fallback (`cpu-approx`) | R1 (P0) | ≥5 | ≥5 | ✓ (F11×F09) | ✓ (Cottage/Mecha) |
| 12 | F12: Mask PNG Client-Side Rehydration | R1 (P0) | ≥5 | ≥5 | ✓ (F12×F13) | ✓ (Photo Session) |
| 13 | F13: Mask Editor Undo & Advanced Tools | R1 (P0) | ≥5 | ≥5 | ✓ (F13×F12) | ✓ (Photo Session) |
| 14 | F14: Submodule-Isolated Auto-Revision | R2 (P1) | ≥5 | ≥5 | ✓ (F14×F02) | ✓ (60239/Mecha) |
| 15 | F15: Cantilever/Pillar Adjustment | R2 (P1) | ≥5 | ≥5 | ✓ (F15×F08) | ✓ (Lantern/Cottage) |
| 16 | F16: Diff Attribution Symmetry & Color | R2 (P1) | ≥5 | ≥5 | ✓ (F16×F06) | ✓ (Lantern GT) |
| 17 | F17: Default Calibrate in Photo-Loop | R2 (P1) | ≥5 | ≥5 | ✓ (F17×F10) | ✓ (Lantern GT) |
| 18 | F18: Anti-Anchor Poisoned Evidence Gate | R2 (P1) | ≥5 | ≥5 | ✓ (F18×F09) | ✓ (Lantern/Cottage) |
| 19 | F19: CLI Photo-Tiers & BOM Catalog Filter | R2 (P1) | ≥5 | ≥5 | ✓ (F19×F01) | ✓ (60239 BOM) |
| 20 | F20: Asymmetric & Mechanism Benchmarks | R2 (P1) | ≥5 | ≥5 | ✓ (F20×F02) | ✓ (Cottage/Mecha) |
| 21 | F22: Modular Decoupling of 6 Giant Files | R4 (P3) | ≥5 | ≥5 | ✓ (F22×F01) | ✓ (All Models) |
| 22 | F23: CLI `brickkit export` & Hybrid Baking | R4 (P3) | ≥5 | ≥5 | ✓ (F23×F01) | ✓ (Offline Viewer) |
| 23 | F24: Test Suite Baseline & Manifest Re-freeze | R4 (P3) | ≥5 | ≥5 | ✓ (F24×F20) | ✓ (All Benchmarks) |

---

## Test Architecture & Layout

```
test/e2e/
├── helpers/
│   ├── cli.mjs                  # Subprocess execution, stdio temp file redirection, JSON parsing
│   ├── fixtures.mjs             # Procedural model generation, temp directory isolation
│   └── assertions.mjs           # Strict domain assertion helpers
├── tier1-feature-coverage/      # 115 test cases (5 per feature across 8 suites)
│   ├── 01-catalog-and-assets.test.mjs
│   ├── 02-collision-and-connectors.test.mjs
│   ├── 03-visual-hull-and-color.test.mjs
│   ├── 04-cpu-raster-and-calibration.test.mjs
│   ├── 05-mask-workbench.test.mjs
│   ├── 06-auto-revision-and-cantilever.test.mjs
│   ├── 07-photo-loop-and-gates.test.mjs
│   └── 08-modular-and-export.test.mjs
├── tier2-boundary-corner/       # 115 boundary & edge test cases
│   ├── 01-empty-and-extreme-bounds.test.mjs
│   ├── 02-physics-boundaries.test.mjs
│   ├── 03-raster-and-camera-extremes.test.mjs
│   └── 04-revision-edge-cases.test.mjs
├── tier3-cross-feature/         # 24 pairwise cross-feature interaction cases
│   ├── 01-physics-x-visual-hull.test.mjs
│   ├── 02-raster-x-photo-loop.test.mjs
│   ├── 03-revision-x-physics.test.mjs
│   └── 04-export-x-all.test.mjs
└── tier4-application-scenarios/ # 12 realistic application workloads
    ├── 01-police-car-60239-e2e.test.mjs
    ├── 02-cottage-asymmetric-e2e.test.mjs
    ├── 03-mecha-mechanism-e2e.test.mjs
    ├── 04-lantern-reconstruction-e2e.test.mjs
    └── 05-trex-organic-e2e.test.mjs
```

---

## Test Runner & Execution
- **Command**: `node --test test/e2e/**/*.test.mjs`
- **Concurrency**: `--test-concurrency=2` (prevents memory & subprocess contention)
- **Exit Code**: `0` (all tests pass)
- **Format**: TAP / native Node.js test output

---

## Minimum Coverage Thresholds
- **Tier 1**: 5 × 23 = 115 test cases
- **Tier 2**: 5 × 23 = 115 test cases
- **Tier 3**: 24 pairwise combination test cases
- **Tier 4**: 12 real-world workload test cases
- **Total Minimum**: 266 test cases
