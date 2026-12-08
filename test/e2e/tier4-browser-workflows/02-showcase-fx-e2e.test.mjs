// test/e2e/tier4-browser-workflows/02-showcase-fx-e2e.test.mjs
// Real-browser Playwright E2E for staged showcase motion, bullet-time, Lego VFX,
// random prop knock-over, minifig greeting, user interrupt, mute toggle, and SHOT isolation.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { REPO_ROOT } from '../helpers/cli.mjs';

const chromeExe = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find((p) => fs.existsSync(p));

const DIST_VIEWER = path.join(REPO_ROOT, 'dist/viewer.html');

async function launchBrowser() {
  return chromium.launch({
    executablePath: chromeExe,
    headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--allow-file-access-from-files'],
  });
}

test('T4-3: dist/viewer.html staged showcase entrance, bullet-time, prop knock, interrupt, and mute E2E', { skip: !chromeExe && 'Chrome/Edge required' }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 540 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));

    await page.goto(pathToFileURL(DIST_VIEWER).href);
    await page.waitForFunction(() =>
      document.body.dataset.boot === 'ready'
      && (window.brickkit?.state?.objs?.length > 0)
      && typeof window.brickkit?.motion?.replay === 'function',
    null, { timeout: 30000 });

    // 1) Click the real top-bar 3D Display tab (#btn-tab-inspect) and verify auto-classification + automatic entrance
    await page.click('#btn-tab-inspect');
    const entered = await page.evaluate(() => window.brickkit.motion.getState());
    assert.equal(entered.archetype, 'vehicle', 'default vehicle sample must classify as vehicle');
    assert.equal(entered.wheelGroups, 4);
    assert.equal(entered.props, 2);
    assert.equal(entered.hasMinifig, true);
    assert.equal(entered.phase, 'entrance', 'entering 3D display mode must auto-trigger entrance');

    // 2) Deterministic replay with forced cone knock: observe entrance -> bullet-time + tire smoke + knockedProp -> rest
    const observed = await page.evaluate(async () => {
      window.brickkit.motion.stop({ immediate: true });
      window.brickkit.motion.replay({ forceKnockProp: true });
      let sawRunning = false;
      let sawBulletTime = false;
      let sawParticles = false;
      let sawKnockedProp = false;
      let minTimeScale = 1;
      const start = performance.now();
      while (performance.now() - start < 25000) {
        const st = window.brickkit.motion.getState();
        if (st.running) sawRunning = true;
        if (st.bulletTimeActive) sawBulletTime = true;
        if (st.activeParticles > 0) sawParticles = true;
        if (st.knockedProp) sawKnockedProp = true;
        if (st.timeScale < minTimeScale) minTimeScale = st.timeScale;
        if (sawRunning && !st.running && st.phase === 'rest' && st.activeParticles === 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      return {
        sawRunning,
        sawBulletTime,
        sawParticles,
        sawKnockedProp,
        minTimeScale,
        finalState: window.brickkit.motion.getState(),
      };
    });

    assert.equal(observed.sawRunning, true, 'entrance should run after replay()');
    assert.equal(observed.sawBulletTime, true, '270-deg drift should enter bullet-time');
    assert.ok(observed.minTimeScale < 0.5, `bullet-time should drop timeScale < 0.5 (got ${observed.minTimeScale})`);
    assert.equal(observed.sawParticles, true, 'drift should spawn Lego tire smoke particles');
    assert.equal(observed.sawKnockedProp, true, 'forceKnockProp should knock a roadside cone');
    assert.equal(observed.finalState.phase, 'rest', 'showcase must settle cleanly into rest');
    assert.equal(observed.finalState.running, false, 'rest must not keep running continuously');

    // 3) User pointerdown on canvas immediately interrupts active showcase and settles cleanly to rest
    await page.evaluate(() => window.brickkit.motion.replay({ forceKnockProp: false }));
    await page.waitForFunction(() => window.brickkit.motion.getState().running === true, null, { timeout: 3000 });
    await page.mouse.click(400, 270);
    await page.waitForFunction(() => {
      const st = window.brickkit.motion.getState();
      return st.phase === 'rest' && st.running === false;
    }, null, { timeout: 2000 });

    // 4) Mute toggle button updates state and aria-pressed cleanly
    await page.click('#btn-motion-mute');
    const mutedState = await page.evaluate(() => ({
      muted: window.brickkit.motion.getState().muted,
      pressed: document.getElementById('btn-motion-mute')?.getAttribute('aria-pressed'),
    }));
    assert.equal(mutedState.muted, true);
    assert.equal(mutedState.pressed, 'true');

    // 5) Aircraft & Rocket forceArchetype smoke check (verifies wingtip trails & rocket VFX render with 0 errors)
    const fxCheck = await page.evaluate(async () => {
      window.brickkit.motion.replay({ forceArchetype: 'aircraft' });
      await new Promise((r) => setTimeout(r, 450));
      const airSt = window.brickkit.motion.getState();
      window.brickkit.motion.replay({ forceArchetype: 'rocket' });
      await new Promise((r) => setTimeout(r, 450));
      const rocketSt = window.brickkit.motion.getState();
      window.brickkit.motion.stop({ immediate: true });
      return { airSt, rocketSt };
    });
    assert.equal(fxCheck.airSt.archetype, 'aircraft');
    assert.equal(fxCheck.rocketSt.archetype, 'rocket');
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('; ')}`);
  } finally {
    await browser.close();
  }
});

test('T4-4: dist/viewer.html?shot=1 headless SHOT mode disables showcase FX with zero part offset', { skip: !chromeExe && 'Chrome/Edge required' }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 960, height: 640 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));

    await page.goto(`${pathToFileURL(DIST_VIEWER).href}?shot=1`);
    await page.waitForFunction(() =>
      document.body.dataset.boot === 'ready'
      && (window.brickkit?.state?.objs?.length > 0),
    null, { timeout: 30000 });

    await page.waitForTimeout(350);
    const shotState = await page.evaluate(() => {
      const st = window.brickkit.motion.getState();
      const anyMotionActive = window.brickkit.state.objs.some((o) => Boolean(o.motionActive));
      return { st, anyMotionActive };
    });

    assert.equal(shotState.st.running, false, 'SHOT mode must never run showcase animations');
    assert.equal(shotState.st.active, false, 'SHOT mode must keep showcase inactive');
    assert.equal(shotState.st.activeParticles, 0, 'SHOT mode must emit zero VFX particles');
    assert.equal(shotState.anyMotionActive, false, 'SHOT mode must leave every part at exact rest pose');
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('; ')}`);
  } finally {
    await browser.close();
  }
});
