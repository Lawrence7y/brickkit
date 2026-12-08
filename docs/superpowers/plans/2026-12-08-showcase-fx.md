# 3D 展示态阶段动画与乐高积木 VFX Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade the 3D showcase viewer from continuous driving/turntable animation into a staged, cinematic showcase motion and pure Lego-brick VFX system with automatic model classification, bullet-time slow motion, minifig greetings, random prop knock-over events, and zero interference with headless `render`/`diff` captures.

**Architecture:** Refactor `src/editor/showcase-motion.js` into a thin facade orchestrating four modular files under `src/editor/showcase/`: `classifier.js` (dual-layer JSON override + zero-hardcoded geometry/part classifier and anchor extractor), `director.js` (staged state machine, 12s idle scheduler, quintic Hermite bullet-time integrator, smooth interrupt), `choreography.js` (procedural kinematics for `vehicle` 270° drift, `aircraft` flyby roll + low landing, `rocket` retro-landing + liftoff, `creature`, `architecture`, plus cross-cutting minifig greeting and prop knock physics), and `lego-vfx.js` (pooled pure Lego-brick Three.js VFX meshes and dual wingtip ribbons). Keep `src/viewer/main.js` wiring under +25 net lines to respect the F22 `<= 6300` line budget, and enforce zero model-name/set-number conditionals in `src/`.

**Tech Stack:** ES Modules (Node 22.22.2), Three.js (`three`), esbuild (`node build.mjs` → `dist/viewer.html`), Node built-in test runner (`node --test`), Playwright (headless Chrome/Edge E2E).

---

## File Structure

- Create: `src/editor/showcase/classifier.js` — Pure JS dual-layer classifier (`vehicle | aircraft | rocket | creature | architecture | none`), part role grouping (`wheelGroups`, `frontWheels`, `rearWheels`, `bodyObjs`, `propClusters`, `lightObjs`, `minifigGroups`, `canopyObjs`), and anchor extraction (`nozzleAnchors`, `wingtipAnchors`, `thrusterAnchors`).
- Create: `src/editor/showcase/director.js` — Pure JS phase state machine (`idle | entrance | rest | idle_cue | returning`), 12s idle timer, quintic Hermite bullet-time `timeScale` / `simDt` integrator, smooth return/interrupt, and mute/reduceMotion gating.
- Create: `src/editor/showcase/choreography.js` — Pure kinematic choreography generators for all 5 archetypes + cross-cutting minifig greeting + random prop knock-over projectile/bounce physics + VFX emitter commands.
- Create: `src/editor/showcase/lego-vfx.js` — Three.js pooled Lego-brick VFX renderer (1×1 round-plate/stud tire smoke, flame cone/cylinder exhaust, radial landing smoke ring, dual wingtip ribbon trails, lightbar emissive pulse, clean `dispose()`).
- Modify: `src/editor/showcase-motion.js` — Replace monolithic continuous treadmill/wind implementation with thin facade connecting `classifier`, `director`, `choreography`, and `lego-vfx` while preserving existing public API and adding `playEntrance`, `playIdleCue`, `replay`, `interrupt`, `setMuted`, `dispose`.
- Modify: `src/viewer/main.js` — Minimal wiring (≤ 25 net lines): pass camera/front-alignment callbacks, auto-trigger entrance on display 3D boot, smooth interrupt on pointer/wheel/keydown, 12s idle trigger via `playIdleCue()`, upgrade `#btn-motion` + `#btn-motion-mute` and `window.brickkit.motion`.
- Modify: `src/viewer/template.html:304-307` — Update `#btn-motion` title/label and add compact `#btn-motion-mute` toggle button.
- Modify: `src/viewer/style-v3-override.css:1928-1944,2090-2096` — Apply matching hide-in-book & pressed styling to `#btn-motion-mute`.
- Modify: `docs/数据格式.md` — Document optional top-level `showcase` field.
- Create: `test/showcase-fx.test.mjs` — Pure Node unit tests for classifier, director/bullet-time, all 5 choreographies, minifig greeting, prop knock physics, and VFX pool lifecycle.
- Create: `test/e2e/tier4-browser-workflows/02-showcase-fx-e2e.test.mjs` — Playwright E2E tests verifying entrance + bullet-time + rest, pointer interrupt, deterministic `forceKnockProp` + minifig wave + clean reset, mute toggle, and `SHOT` zero-offset isolation.

---

### Task 1: Dual-Layer Classifier & Anchor Extractor (`src/editor/showcase/classifier.js`)

**Files:**
- Create: `src/editor/showcase/classifier.js`
- Create: `test/showcase-fx.test.mjs`

- [ ] **Step 1: Write failing unit tests for `classifyShowcaseModel`**

Create `test/showcase-fx.test.mjs` with tests covering:
1. `examples/60239.brick.json` → `archetype: 'vehicle'`, 4 wheel groups (`frontWheels.length === 2`, `rearWheels.length === 2`), `propClusters.length === 2`, `minifigGroups.length === 1` (with `canopyObjs.length >= 1`), `lightObjs.length >= 1`, `hasEmergencyLightbar === true`.
2. Synthetic fixed-wing jet model (wedge wings `41769`/`41770` + rear cone nozzles `4589`) → `archetype: 'aircraft'`, `nozzleAnchors.length >= 1`, `wingtipAnchors.length === 2` with opposite lateral signs.
3. Synthetic tall cylindrical/conical rocket (tall narrow stack + bottom cones `4589`) → `archetype: 'rocket'`, `thrusterAnchors.length >= 1`.
4. `examples/mecha.brick.json` & `examples/31062-bird.brick.json` → `archetype: 'creature'`.
5. `examples/cottage.brick.json` & `examples/lantern.reconstructed.v10.brick.json` → `archetype: 'architecture'`.
6. Explicit `model.showcase = { archetype: 'rocket', anchors: { thrusters: [[1, 0, 2]] } }` overrides heuristic detection; `model.showcase = { archetype: 'none' }` returns `archetype: 'none'`.
7. Degenerate/empty model (`objs: []`) returns `archetype: 'none'` safely without throwing.

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyShowcaseModel, frontVector3 } from '../src/editor/showcase/classifier.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG = JSON.parse(fs.readFileSync(path.join(REPO, 'catalog/parts.json'), 'utf8'));

function makeMockObjs(model, catalog = CATALOG) {
  const PLATE = 0.4;
  return (model.parts || []).map((p, idx) => {
    const def = catalog.parts?.[p.part] || { size: [1, 1], h: 3, kind: 'brick' };
    const [sx, sz] = def.size || [1, 1];
    const h = (def.h || 3) * PLATE;
    const rot = ((p.rot || 0) % 360 + 360) % 360;
    const dx = (rot === 90 || rot === 270) ? sz : sx;
    const dz = (rot === 90 || rot === 270) ? sx : sz;
    const [ax, ay, az] = p.at || [0, 0, 0];
    const y0 = ay * PLATE;
    return {
      p,
      idx,
      def,
      box: {
        min: { x: ax, y: y0, z: az },
        max: { x: ax + dx, y: y0 + h, z: az + dz },
      },
    };
  });
}

test('classifier: classifies wheeled vehicle with front/rear wheels, cones, minifig+canopy, and lightbar', () => {
  const model = JSON.parse(fs.readFileSync(path.join(REPO, 'examples/60239.brick.json'), 'utf8'));
  const res = classifyShowcaseModel({ objs: makeMockObjs(model), model, catalog: CATALOG });
  assert.equal(res.archetype, 'vehicle');
  assert.equal(res.wheelGroups.length, 4);
  assert.equal(res.frontWheels.length, 2);
  assert.equal(res.rearWheels.length, 2);
  assert.equal(res.propClusters.length, 2);
  assert.equal(res.minifigGroups.length, 1);
  assert.ok(res.minifigGroups[0].canopyObjs.length >= 1, 'should detect removable cockpit roof above minifig');
  assert.ok(res.lightObjs.length >= 1, 'should detect translucent light parts');
  assert.equal(res.hasEmergencyLightbar, true);
});

test('classifier: classifies synthetic jet aircraft with nozzle and 2 wingtip anchors', () => {
  const jet = {
    meta: { front: '+z' },
    parts: [
      { id: 'f1', part: '3001', color: 71, at: [4, 0, 2] },
      { id: 'f2', part: '3001', color: 71, at: [4, 0, 6] },
      { id: 'f3', part: '3001', color: 71, at: [4, 0, 10] },
      { id: 'wL', part: '41769', color: 71, at: [0, 1, 5] },
      { id: 'wR', part: '41770', color: 71, at: [6, 1, 5] },
      { id: 'tipL', part: '3024', color: 4, at: [-2, 1, 6] },
      { id: 'tipR', part: '3024', color: 4, at: [10, 1, 6] },
      { id: 'noz1', part: '4589', color: 72, at: [4, 1, 0] },
    ],
  };
  const res = classifyShowcaseModel({ objs: makeMockObjs(jet), model: jet, catalog: CATALOG });
  assert.equal(res.archetype, 'aircraft');
  assert.ok(res.nozzleAnchors.length >= 1);
  assert.equal(res.wingtipAnchors.length, 2);
  const [a, b] = res.wingtipAnchors;
  assert.ok(Math.abs(a.x - b.x) >= 10, 'wingtips should span opposite sides');
});

test('classifier: classifies synthetic rocket with bottom thruster anchor', () => {
  const parts = [];
  for (let i = 0; i < 12; i++) {
    parts.push({ id: `body${i}`, part: '3941', color: 15, at: [0, i * 3 + 3, 0] });
  }
  parts.push({ id: 'nose', part: '3942c', color: 4, at: [0, 39, 0] });
  parts.push({ id: 'eng', part: '4589', color: 72, at: [0, 0, 0] });
  const rocket = { meta: { front: '+z' }, parts };
  const res = classifyShowcaseModel({ objs: makeMockObjs(rocket), model: rocket, catalog: CATALOG });
  assert.equal(res.archetype, 'rocket');
  assert.ok(res.thrusterAnchors.length >= 1);
});

test('classifier: classifies creature/mecha and architecture examples + supports JSON showcase override', () => {
  for (const file of ['examples/mecha.brick.json', 'examples/31062-bird.brick.json']) {
    const model = JSON.parse(fs.readFileSync(path.join(REPO, file), 'utf8'));
    const res = classifyShowcaseModel({ objs: makeMockObjs(model), model, catalog: CATALOG });
    assert.equal(res.archetype, 'creature', `${file} should classify as creature`);
  }
  for (const file of ['examples/cottage.brick.json', 'examples/lantern.reconstructed.v10.brick.json']) {
    const model = JSON.parse(fs.readFileSync(path.join(REPO, file), 'utf8'));
    const res = classifyShowcaseModel({ objs: makeMockObjs(model), model, catalog: CATALOG });
    assert.equal(res.archetype, 'architecture', `${file} should classify as architecture`);
  }
  const overridden = {
    meta: { front: '+z' },
    showcase: { archetype: 'rocket', anchors: { thrusters: [[1, 0, 2]] } },
    parts: [{ id: 'b1', part: '3001', color: 15, at: [0, 0, 0] }],
  };
  const rOver = classifyShowcaseModel({ objs: makeMockObjs(overridden), model: overridden, catalog: CATALOG });
  assert.equal(rOver.archetype, 'rocket');
  assert.deepEqual(rOver.thrusterAnchors[0], { x: 1, y: 0, z: 2 });

  const disabled = { meta: { front: '+z' }, showcase: { archetype: 'none' }, parts: overridden.parts };
  assert.equal(classifyShowcaseModel({ objs: makeMockObjs(disabled), model: disabled, catalog: CATALOG }).archetype, 'none');
  assert.equal(classifyShowcaseModel({ objs: [], model: { meta: {}, parts: [] }, catalog: CATALOG }).archetype, 'none');
  assert.deepEqual(frontVector3('-x'), { x: -1, y: 0, z: 0 });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/showcase-fx.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../src/editor/showcase/classifier.js`.

- [ ] **Step 3: Implement `src/editor/showcase/classifier.js`**

Write `src/editor/showcase/classifier.js` with pure JS geometry helpers (no WebGL/Three dependency so it runs identically in Node and browser). Ensure:
- Zero references to any set name/number (clean against `test/phase7-hygiene-and-ceilings.test.mjs`).
- Strict handling of `model.showcase` override (`archetype`, `bulletTime`, `events`, `anchors`).
- Wheel detection (`WHEEL_PART_IDS`, `def.kind === 'wheel'`, `def.wheel`, regex with exclude list), coaxial clustering (`hypot < 1.35 && dy < 1.2`), front/rear split along `fwd`, connectivity split into `bodyObjs` vs `propClusters` (each disconnected component grouped into a single cluster with combined bbox + groundY).
- Minifig detection (`def.kind === 'minifig'` or `MINIFIG_PART_IDS`), clustering into `{ legs, torso, head, hat, allObjs, center, box, canopyObjs }`, detecting overhead canopy/roof + attached upper lights within minifig XZ footprint.
- Light detection (translucent colors `33, 36, 38, 40, 41, 42, 43, 44, 46, 47, 57`) and emergency lightbar detection (upper elevation `>= min.y + 0.78 * height`).
- Aircraft detection (wedge wings or wide-span shallow fuselage) + `nozzleAnchors` + symmetric `wingtipAnchors` (2 tips).
- Rocket detection (tall slender `h / max(w, d) >= 1.9` + round/cone/cylinder ratio or top taper) + `thrusterAnchors`.
- Creature vs architecture distinction (hinged limbs/wings mechanisms or non-boxy tall bipedal proportions vs buildings/doors/lanterns).

- [ ] **Step 4: Run tests to verify Task 1 passes**

Run: `node --test test/showcase-fx.test.mjs test/phase7-hygiene-and-ceilings.test.mjs`
Expected: All classifier tests PASS, hygiene tripwire PASS.

- [ ] **Step 5: Commit Task 1**

```bash
git add src/editor/showcase/classifier.js test/showcase-fx.test.mjs
git commit -m "feat(showcase): add dual-layer model classifier and anchor extractor"
```

---

### Task 2: Staged Director & Bullet-Time Engine (`src/editor/showcase/director.js`)

**Files:**
- Create: `src/editor/showcase/director.js`
- Modify: `test/showcase-fx.test.mjs`

- [ ] **Step 1: Add failing tests for `createShowcaseDirector` & `computeBulletTimeScale`**

Append tests to `test/showcase-fx.test.mjs` verifying:
1. Quintic Hermite `computeBulletTimeScale(simT, window)` returns `1.0` outside `[simStart, simEnd]`, `minScale` (`0.20`) at window center, smooth symmetric values on entry/exit ramps, and monotonically decreases/increases without overshoot.
2. Full lifecycle: `idle` → `playEntrance()` → advances through `entrance` with `bulletTimeActive: true` inside window and real duration stretched by `~0.49s` → settles into `rest` (`running === false`, `update()` returns `false`).
3. 12s idle scheduler: calling `tickIdle(nowMs)` before `12000ms` stays in `rest`; at `>= 12000ms` transitions to `idle_cue`; when `muted === true`, never auto-triggers; `markActivity(nowMs)` resets the countdown.
4. Interrupt & smooth return: calling `interrupt()` during `entrance` enters `returning`, decays `returnAlpha` from `1 → 0` over `0.28s`, then returns to `rest`; `stop({ immediate: true })` snaps immediately to `rest` (`returnAlpha = 0`).
5. `reduceMotion: true` or `archetype === 'none'` blocks playback and returns `false` on `update()`.
6. Background tab clamp: passing `dt = 5.0` clamps `realDt <= 0.05`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/showcase-fx.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../src/editor/showcase/director.js`.

- [ ] **Step 3: Implement `src/editor/showcase/director.js`**

Export:
- `smootherstep(t)`: `t*t*t*(t*(t*6 - 15) + 10)` clamped to `[0, 1]`.
- `computeBulletTimeScale(simT, btWindow)`: exact formula from Spec §4.2 (`rampFrac = 0.25`, `minScale = 0.20`).
- `createShowcaseDirector({ idleDelayMs = 12000, returnDuration = 0.28 } = {})`:
  - Methods: `configure({ archetype, entranceDuration, idleDuration, entranceBt, idleBt })`, `playEntrance(opts)`, `playIdleCue(opts)`, `interrupt()`, `stop({ immediate })`, `setMuted(flag)`, `markActivity(nowMs)`, `shouldTriggerIdle(nowMs, canAutoPlay)`, `step(dt, { reduceMotion })`, `getState()`.
  - `step(dt, { reduceMotion })` returns `{ changed, phase, simT, simDt, realDt, timeScale, btIntensity, bulletTimeActive, returnAlpha, finished, runOptions }`.

- [ ] **Step 4: Run test to verify Task 2 passes**

Run: `node --test test/showcase-fx.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit Task 2**

```bash
git add src/editor/showcase/director.js test/showcase-fx.test.mjs
git commit -m "feat(showcase): add staged director state machine and bullet-time engine"
```

---

### Task 3: Procedural Choreographies, Minifig Wave & Random Prop Knock (`src/editor/showcase/choreography.js`)

**Files:**
- Create: `src/editor/showcase/choreography.js`
- Modify: `test/showcase-fx.test.mjs`

- [ ] **Step 1: Add failing tests for all 5 choreographies + cross-cutting actors**

Append tests to `test/showcase-fx.test.mjs` verifying:
1. **Vehicle entrance**:
   - At `simT = 0.0`: car position is on screen-left (`dot(pos, screenRight) < -1.5 * scale`), heading points right (`+screenRight`), yaw delta relative to target end heading is `-270°` (`-1.5 * Math.PI`).
   - During drift peak (`simT = 1.02`): slip angle is large (`> 0.3 rad`), rear wheel smoke emissions > 0, lightbar pulse > 0, chassis roll ≠ 0.
   - At `simT = 1.72` (post-brake): position is `(0, 0, 0)`, yaw reaches exact target facing user (`0` when camera faces `meta.front`), total swept yaw from start = `270° ± 1°`.
   - With `forceKnockProp: true` and 2 cones: exactly 1 cone cluster gets hit during drift (`simT ≈ 0.90`), lifts (`y > 0`) and tumbles (`rotAngle > 0.5`), bounces on ground without sinking below `groundY - 1e-4`, and settles.
   - With `minifigGroups.length >= 1` during `simT ∈ [1.72, 2.25]`: canopy lifts (`pitch > 0.1`), minifig head/hat/torso lift & wave, and at `simT = 2.25` all transforms return to exact identity (`|err| < 1e-4`).
2. **Vehicle idle cue**: starts at origin, revs (`simT < 0.45`), drifts off-screen (`|pos| > 1.5 * scale`), pauses, then performs 270° drift return ending at origin.
3. **Aircraft entrance & idle**:
   - Flyby segment (`simT = 0.62`): high altitude (`pos.y > 0.6 * scale`), roll toward user (`|roll| >= 0.85 rad` ≈ 50°+), nozzle flame/smoke emissions > 0, 2 wingtip trail active flags true.
   - Low landing segment (`simT = 1.90`): strictly lower altitude than flyby (`landingY < flybyY * 0.55`).
   - End (`simT = 2.60`): pos = `(0,0,0)`, roll/pitch/yaw = 0, trail emitting = false.
4. **Rocket entrance & idle**:
   - Starts high (`pos.y > 1.8 * scale`), emits flame exhaust downward, emits radial ground smoke ring when `pos.y < 0.45 * scale`, ends cleanly at `(0,0,0)` with zero tilt.
5. **Creature & Architecture**: smooth drop-in/settle + mechanism offset pulses (without mutating source model) and exact identity return at completion.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/showcase-fx.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../src/editor/showcase/choreography.js`.

- [ ] **Step 3: Implement `src/editor/showcase/choreography.js`**

Implement clean, pure mathematical trajectory evaluators + stateful per-run prop-physics & minifig evaluators returning structured frame descriptors:
- `getChoreographySpec(classification)`: returns `{ entranceDuration, idleDuration, entranceBt, idleBt }`.
- `createChoreographyRunner(classification)`:
  - `beginRun({ kind: 'entrance' | 'idle_cue', basis, rng, forceKnockProp })`: locks screen basis `(toUser, screenRight, up)`, selects whether random prop knock triggers (prob `events.knockProp ?? 0.45`, or forced), picks closest prop cluster to drift arc, resets prop rigid-body state.
  - `evaluate({ kind, simT, simDt, btIntensity })`: returns `{ bodyPose, wheelSpinDelta, propPoses[], minifigPose, canopyPose, mechOffsets[], lightPulse, vfxCommands[], cameraNudge }`.
  - Exact 270° drift curve for vehicle: parametric piecewise C1-continuous path from screen-left → rear-side flick → 270° counter-clockwise drift arc around origin → crisp brake settle with damped roll/pitch bounce.
  - Exact aircraft 2-pass choreography: right→left high flyby with 55° bank toward user + active wingtip trail emission + nozzle flames/smoke, off-screen turnaround beat, left→center lower-altitude flare & touchdown with damped bounce.
  - Exact rocket retro-landing & idle liftoff-reland choreography with flame column + radial ground smoke ring triggers.
  - Exact creature & architecture choreographies.

- [ ] **Step 4: Run test to verify Task 3 passes**

Run: `node --test test/showcase-fx.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit Task 3**

```bash
git add src/editor/showcase/choreography.js test/showcase-fx.test.mjs
git commit -m "feat(showcase): add vehicle/aircraft/rocket/auto choreographies, minifig wave and prop knock physics"
```

---

### Task 4: Pooled Lego-Brick VFX Renderer (`src/editor/showcase/lego-vfx.js`)

**Files:**
- Create: `src/editor/showcase/lego-vfx.js`
- Modify: `test/showcase-fx.test.mjs`

- [ ] **Step 1: Add unit test for `createLegoVfxSystem` pool limits, step/fade, clear & dispose**

Append tests to `test/showcase-fx.test.mjs` (using Three.js `Group` directly in Node — `three` is already a dependency and runs cleanly headless in Node!) verifying:
- Spawning tire smoke, jet flame, smoke ring, and wingtip trail points activates pooled meshes without exceeding pool caps (`<= 48` smoke, `<= 36` flames, `<= 64` rings, `2` trails).
- Advancing `update(simDt)` scales, drifts, and expires particles back to `visible = false` (`activeCount === 0` after lifetime).
- `clear()` hides all particles & resets wingtip ribbons immediately.
- `dispose()` removes group from parent and disposes shared geometries/materials without throwing.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/showcase-fx.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../src/editor/showcase/lego-vfx.js`.

- [ ] **Step 3: Implement `src/editor/showcase/lego-vfx.js`**

Implement `createLegoVfxSystem({ parent })`:
- Shared low-poly Lego primitives:
  - 1×1 round plate + top stud (`BufferGeometry` merged or small parent+stud geometry) for **tire smoke** & **rocket landing smoke rings**;
  - 1×1 cone + inner bright cylinder for **jet/rocket exhaust flames**;
  - 2 pre-allocated dynamic `BufferGeometry` ribbon meshes (`28` segments × 2 vertices per side) with vertex alpha/width taper for **aircraft dual wingtip condensation trails**;
  - All meshes set `mesh.raycast = () => {}`, `mesh.frustumCulled = false`, `mesh.renderOrder = 3`.
- Methods: `emit(commands)`, `update(simDt)`, `clear()`, `getActiveCount()`, `dispose()`.

- [ ] **Step 4: Run test to verify Task 4 passes**

Run: `node --test test/showcase-fx.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit Task 4**

```bash
git add src/editor/showcase/lego-vfx.js test/showcase-fx.test.mjs
git commit -m "feat(showcase): add pooled pure Lego-brick VFX renderer and dual wingtip trails"
```

---

### Task 5: Upgrade `showcase-motion.js` Facade, Wire `main.js` / UI & Document Format

**Files:**
- Modify: `src/editor/showcase-motion.js`
- Modify: `src/viewer/main.js` (keep net delta ≤ 25 lines, strictly `< 6300` total)
- Modify: `src/viewer/template.html:304-307`
- Modify: `src/viewer/style-v3-override.css:1928-1944,2090-2096`
- Modify: `docs/数据格式.md`

- [ ] **Step 1: Rewrite `src/editor/showcase-motion.js` as clean orchestrator facade**

Compose `classifyShowcaseModel`, `createShowcaseDirector`, `createChoreographyRunner`, and `createLegoVfxSystem`:
- Accept `{ root, triGrid, getCameraBasis, onAlignFrontView, onDirty }` (all optional except `root`, keeping backward compatibility).
- `rebuild(modelScene, cat)`: clears VFX, computes rest world boxes for all `objs`, classifies model, configures director & choreography runner, clears any lightbar override materials.
- Apply per-frame matrices to `o.motionActive = true; o.motionMat.copy(...)` for:
  - `bodyObjs` (body rigid transform + suspension roll/pitch/bounce)
  - `wheelGroups` (wheel coaxial spin composed with body rigid transform!)
  - `canopyObjs` (cockpit roof hinge tilt composed with body transform)
  - `minifigGroups` (legs/torso/head/hat playful greeting composed with body transform)
  - `propClusters` (rigid-body knock-over tumble & bounce in world space)
  - `lightObjs` (temporary emissive pulse during active showcase, restored cleanly to original material emissive/intensity on rest/stop)
  - `mechanisms` temporary display offset (restored cleanly on rest/stop without touching `model.mechanisms[].pose`)
- Smooth return (`phase === 'returning'`): lerps all active `motionMat` transforms back to Identity over `0.28s` and fades VFX; on completion calls `resetPartTransforms()` cleanly.
- Expose full API: `rebuild`, `update`, `playEntrance`, `playIdleCue`, `replay`, `interrupt`, `start`, `stop`, `toggle`, `setMuted`, `markActivity`, `shouldTriggerIdle`, `getState`, `dispose`.

- [ ] **Step 2: Minimal wiring in `src/viewer/main.js`, `template.html`, `style-v3-override.css`, and `docs/数据格式.md`**

1. `src/viewer/template.html:305`:
   - Update `#btn-motion` text to `演示` and title to `重播入场或停止当前展示动作`.
   - Add `<button id="btn-motion-mute" class="btn small" aria-pressed="false" title="关闭或开启 12 秒无操作自动演示">自动</button>` right beside `#btn-motion`.
2. `src/viewer/style-v3-override.css`: include `#btn-motion-mute` alongside `#btn-motion` in hide-in-book & pressed rules.
3. `src/viewer/main.js` (strictly keeping total lines `<= 6280`, well under `6300`):
   - Pass `getCameraBasis` (returns `{ toUser, screenRight, up }` on XZ plane from `camera.position - controls.target`) and `onAlignFrontView(frontAz)` (only aligns view when `!SHOT && !userMoved.v && !params.has('az') && !params.has('el')`) into `createShowcaseMotion`.
   - Update `syncMotionBtn()` to sync both `#btn-motion` (`停止` / `演示`) and `#btn-motion-mute` (`静音` / `自动`).
   - On `controls.addEventListener('start', ...)` and display-mode pointerdown/wheel/keydown: call `markDisplayActivity()` and if `showcaseMotion.getState().running`, call `showcaseMotion.interrupt()`.
   - After boot finishes (`renderGate = false; requestRender();`, line ~5200): if `!SHOT && !reduceMotion() && document.body.dataset.view === 'display' && display.mode === '3d'`, call `showcaseMotion.playEntrance()` + `syncMotionBtn()`.
   - In animation loop (line ~5505): replace `showcaseMotion.start()` after 12s idle with `if (showcaseMotion.shouldTriggerIdle(performance.now(), canAutoShowcase)) { showcaseMotion.playIdleCue(); syncMotionBtn(); }`.
   - Wire `#btn-motion` click (`running ? stop() : replay()`) and `#btn-motion-mute` click (`setMuted(!muted)`).
   - Expose `replay`, `playIdleCue`, `interrupt`, `setMuted` on `window.brickkit.motion`.
4. `docs/数据格式.md`: append concise documentation of the optional top-level `showcase` object.

- [ ] **Step 3: Check F22 budget, hygiene tripwire, unit tests, and rebuild `dist/viewer.html`**

Run:
```bash
npm run build
node --test test/showcase-fx.test.mjs test/m4-optimizations.test.mjs test/phase7-hygiene-and-ceilings.test.mjs
```
Expected: Build succeeds cleanly, `src/viewer/main.js` is `<= 6300` lines, hygiene tripwire PASS, all unit tests PASS.

- [ ] **Step 4: Commit Task 5**

```bash
git add src/editor/showcase-motion.js src/viewer/main.js src/viewer/template.html src/viewer/style-v3-override.css docs/数据格式.md dist/viewer.html
git commit -m "feat(viewer): wire staged showcase choreography, bullet-time, and Lego VFX controls"
```

---

### Task 6: Playwright Real-Browser E2E Tests (`test/e2e/tier4-browser-workflows/02-showcase-fx-e2e.test.mjs`)

**Files:**
- Create: `test/e2e/tier4-browser-workflows/02-showcase-fx-e2e.test.mjs`

- [ ] **Step 1: Write Playwright E2E tests covering real `dist/viewer.html` showcase lifecycle**

Cover 5 scenarios against `file:///.../dist/viewer.html`:
1. **Auto entrance → bullet-time → rest**: Boot default model (`60239`), observe `motion.getState()` enters `entrance` with `archetype === 'vehicle'`, observes `activeParticles > 0` and `timeScale < 0.5` during drift, and finishes cleanly in `rest` (`running === false`, `activeParticles === 0`).
2. **Deterministic random prop knock + minifig wave + clean reset**: Trigger `window.brickkit.motion.replay({ forceKnockProp: true })`, verify `knockedProp === true`, wait until `rest`, verify all part matrices return cleanly and `pageErrors.length === 0`.
3. **Instant user interrupt**: Trigger `replay()`, mid-entrance dispatch mouse drag on canvas (`pointerdown`/`pointermove`), verify phase immediately leaves `entrance` (`returning` or `rest`) and settles to `rest` within `700ms`.
4. **Mute toggle**: Call `setMuted(true)` / click `#btn-motion-mute`, verify `muted === true` and `aria-pressed === 'true'`.
5. **Headless `SHOT` zero-interference**: Load `dist/viewer.html?shot=1`, verify `motion.getState().phase === 'idle'` and `running === false` and zero part offsets.

- [ ] **Step 2: Run the new E2E test**

Run: `node --test test/e2e/tier4-browser-workflows/02-showcase-fx-e2e.test.mjs`
Expected: PASS (zero `pageerror`, all 5 scenarios green).

- [ ] **Step 3: Commit Task 6**

```bash
git add test/e2e/tier4-browser-workflows/02-showcase-fx-e2e.test.mjs
git commit -m "test(e2e): add browser E2E suite for staged showcase FX and SHOT isolation"
```

---

### Task 7: Full Verification Sweep

**Files:**
- Verify only (no planned code edits unless a regression is found)

- [ ] **Step 1: Run targeted core suites + E2E suite + full test suite**

Run:
```bash
node --test test/showcase-fx.test.mjs test/m4-optimizations.test.mjs test/phase7-hygiene-and-ceilings.test.mjs test/docs-spec-consistency.test.mjs
npm run test:e2e
npm test
```
Expected: All unit tests, F22 budget checks, hygiene tripwire, docs consistency, and Playwright E2E suites PASS with 0 failures.

- [ ] **Step 2: Verify clean `git status` and review diff summary**

Run: `git status --short && git log --oneline -8`
Expected: Clean working tree, cohesive commits per task.
