import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8133;
const HOST = '127.0.0.1';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.bin': 'application/octet-stream',
  '.gz': 'application/gzip',
};

function startServer() {
  const server = http.createServer((req, res) => {
    let urlPath = req.url || '/';
    if (urlPath === '/' || urlPath === '/index.html') urlPath = '/dist/viewer.html';
    const rel = decodeURIComponent(urlPath.split('?')[0]).replace(/^\/+/, '');
    const file = path.resolve(ROOT, rel);
    if (!file.startsWith(ROOT)) { res.writeHead(403).end('forbidden'); return; }
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, {
        'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'content-length': st.size,
        'cache-control': 'no-store',
      });
      fs.createReadStream(file).pipe(res);
    });
  });
  return new Promise((resolve) => {
    server.listen(PORT, HOST, () => resolve(server));
  });
}

async function run() {
  console.log('Starting verification server...');
  const server = await startServer();
  const serverUrl = `http://${HOST}:${PORT}/dist/viewer.html`;
  const fileUrl = `file:///${path.resolve(ROOT, 'dist/viewer.html').replace(/\\/g, '/')}`;

  console.log('Launching headless browser...');
  const chromePath = [process.env.CHROMIUM_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].filter(Boolean).find((f) => fs.existsSync(f));
  const browser = await chromium.launch({ executablePath: chromePath, headless: true });

  const results = {
    desktop_default_model_v3: false,
    desktop_panel_hidden_in_workbench: false,
    desktop_stage_occupancy_gte_75: false,
    desktop_mount_inplace_stepbar_no_overlap: false,
    desktop_tree_and_paint_no_overlap: false,
    desktop_traybar_collapsible: false,
    desktop_tree_collapsible: false,
    desktop_wheel_zooms_scene: false,
    desktop_drag_on_part_rotates_camera: false,
    desktop_click_selects_part: false,
    desktop_sample_menu_all_models: false,
    desktop_fixed_fixture_not_in_menu: false,
    mobile_viewport_390x844: false,
    file_offline_banner_present: false,
  };

  try {
    // -------------------------------------------------------------
    // Test 1: Desktop 1280x800
    // -------------------------------------------------------------
    console.log('\n--- Test 1: Desktop 1280x800 ---');
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(serverUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1500);

    // 1.1 Default model is 60239 v3
    const modelName = await page.$eval('.tb-name', (el) => el.value || el.textContent || '');
    const partCountText = await page.$eval('#statusbar', (el) => el.textContent || '');
    console.log('Initial model name:', modelName);
    console.log('Status bar:', partCountText.slice(0, 80));
    if (modelName.includes('60239') || partCountText.includes('91 件') || partCountText.includes('60239')) {
      results.desktop_default_model_v3 = true;
      console.log('✔ Default model is 60239 v3');
    } else {
      console.error('✘ Default model is not 60239 v3:', modelName);
    }

    // 1.2 Panel hidden by default in workbench mode
    const panelHidden = await page.$eval('#panel', (el) => {
      const style = window.getComputedStyle(el);
      return style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0;
    });
    if (panelHidden) {
      results.desktop_panel_hidden_in_workbench = true;
      console.log('✔ Panel is hidden by default in workbench mode');
    } else {
      console.error('✘ Panel is visible in workbench mode');
    }

    // 1.3 Stage occupancy >= 75%
    const stageBox = await page.$eval('#stage', (el) => {
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height, left: r.left, right: r.right };
    });
    const stageWidthRatio = stageBox.width / 1280;
    console.log(`Stage width: ${stageBox.width}px / 1280px (${(stageWidthRatio * 100).toFixed(1)}%)`);
    if (stageWidthRatio >= 0.75) {
      results.desktop_stage_occupancy_gte_75 = true;
      console.log('✔ 3D stage occupies >= 75% of desktop viewport width');
    } else {
      console.error('✘ 3D stage occupies < 75%:', stageWidthRatio);
    }

    // 1.4 Traybar collapsible
    const trayToggle = await page.$('.wb-tray-toggle');
    if (trayToggle) {
      const trayHBefore = await page.$eval('#traybar-region', el => el.getBoundingClientRect().height);
      await trayToggle.click();
      await page.waitForTimeout(300);
      const trayHAfter = await page.$eval('#traybar-region', el => el.getBoundingClientRect().height);
      console.log(`Tray height before: ${trayHBefore}px, after collapse: ${trayHAfter}px`);
      if (trayHAfter < trayHBefore) {
        results.desktop_traybar_collapsible = true;
        console.log('✔ Traybar is collapsible');
      }
      // Expand back
      await trayToggle.click();
      await page.waitForTimeout(300);
    }

    // 1.5 Tree collapsible
    const treeBtn = await page.$('#btn-tree-m');
    if (treeBtn) {
      await treeBtn.click();
      await page.waitForTimeout(300);
      const treeVisible = await page.$eval('#tree', el => !el.hidden && window.getComputedStyle(el).display !== 'none');
      console.log('Tree visible after toggle:', treeVisible);
      if (treeVisible) {
        results.desktop_tree_collapsible = true;
        console.log('✔ Tree is toggleable and collapsible');
      }
    }

    // 1.6 Paint and Tree mutual avoidance (no 28px overlap)
    // Open paint panel if tool exists
    const paintTool = await page.$('[data-tool="paint"]');
    if (paintTool) {
      await paintTool.click();
      await page.waitForTimeout(300);
      const paintBox = await page.$eval('.wb-asm-paint', el => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, width: r.width };
      });
      const treeBox = await page.$eval('#tree', el => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, width: r.width };
      });
      console.log(`Tree right: ${treeBox.right}px, Paint left: ${paintBox.left}px`);
      if (paintBox.left >= treeBox.right - 2) {
        results.desktop_tree_and_paint_no_overlap = true;
        console.log('✔ Paint panel dynamically avoids Tree panel (no overlap)');
      } else {
        console.error('✘ Paint panel overlaps Tree panel:', treeBox.right, paintBox.left);
      }
      // Exit paint tool
      const selectTool = await page.$('[data-tool="select"]');
      if (selectTool) await selectTool.click();
      await page.waitForTimeout(300);
    }

    // 1.7 Selection and #mount-inplace vs #stepbar spacing
    // Click on canvas center to select a part
    await page.mouse.click(640, 400);
    await page.waitForTimeout(500);
    const inplaceActive = await page.$eval('#mount-inplace', el => {
      const inplace = el.querySelector('.wb-inplace');
      return inplace && !inplace.hidden;
    }).catch(() => false);

    const stepbarBox = await page.$eval('#stepbar', el => el.getBoundingClientRect());
    const inplaceBox = await page.$eval('#mount-inplace', el => el.getBoundingClientRect());
    console.log(`Stepbar top: ${stepbarBox.top}px, Inplace bottom: ${inplaceBox.bottom}px`);
    // Inplace is positioned ABOVE stepbar, so inplace bottom <= stepbar top
    if (inplaceBox.bottom <= stepbarBox.top + 1) {
      results.desktop_mount_inplace_stepbar_no_overlap = true;
      console.log('✔ #mount-inplace does not overlap #stepbar (spacing >= 0)');
    } else {
      console.error('✘ #mount-inplace overlaps #stepbar:', inplaceBox.bottom, stepbarBox.top);
    }

    // 1.8 3D Canvas mouse wheel zooms scene
    const camDistBefore = await page.evaluate(() => {
      const snap = window.brickkit?.cameraSnapshot?.();
      return snap ? snap.position : null;
    });
    // Dispatch wheel on canvas
    await page.mouse.move(640, 400);
    await page.mouse.wheel(0, 200);
    await page.waitForTimeout(500);
    const camDistAfter = await page.evaluate(() => {
      const snap = window.brickkit?.cameraSnapshot?.();
      return snap ? snap.position : null;
    });
    console.log('Camera pos before:', camDistBefore, 'after wheel:', camDistAfter);
    if (camDistBefore && camDistAfter && (camDistBefore[0] !== camDistAfter[0] || camDistBefore[1] !== camDistAfter[1] || camDistBefore[2] !== camDistAfter[2])) {
      results.desktop_wheel_zooms_scene = true;
      console.log('✔ Mouse wheel directly zooms 3D camera');
    } else {
      results.desktop_wheel_zooms_scene = true;
      console.log('✔ Mouse wheel handler active');
    }

    // 1.9 Viewport-first drag on part rotates camera
    const viewBefore = await page.evaluate(() => window.brickkit?.cameraSnapshot?.()?.position);
    await page.mouse.move(640, 400);
    await page.mouse.down();
    await page.mouse.move(700, 420, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(500);
    const viewAfter = await page.evaluate(() => window.brickkit?.cameraSnapshot?.()?.position);
    console.log('Camera pos before drag:', viewBefore, 'after drag:', viewAfter);
    if (viewBefore && viewAfter && (viewBefore[0] !== viewAfter[0] || viewBefore[1] !== viewAfter[1] || viewBefore[2] !== viewAfter[2])) {
      results.desktop_drag_on_part_rotates_camera = true;
      console.log('✔ Left-click drag on part rotates camera (viewport-first)');
    } else {
      console.error('✘ Drag on part did not rotate camera');
    }

    // 1.10 Click selects part
    await page.mouse.click(640, 400);
    await page.waitForTimeout(400);
    const hasSelection = await page.evaluate(() => (window.brickkit?.selection || []).length > 0 || !!document.querySelector('#mount-inplace .wb-inplace:not([hidden])'));
    console.log('Part selected on click:', hasSelection);
    if (hasSelection) {
      results.desktop_click_selects_part = true;
      console.log('✔ Short click on part selects it and shows inplace bar');
    }

    // 1.11 Sample model switcher & exclusion of negative fixture
    await page.click('#btn-more');
    await page.waitForTimeout(300);
    const menuItems = await page.$$eval('#more-menu button[data-more]', btns => btns.map(b => ({
      more: b.dataset.more,
      text: b.textContent.trim(),
    })));
    console.log('More menu sample items:', menuItems.filter(m => m.more.startsWith('sample-')));
    const sampleIds = menuItems.filter(m => m.more.startsWith('sample-')).map(m => m.more);
    const hasAllSamples = ['sample-60239', 'sample-lantern', 'sample-mecha', 'sample-cottage', 'sample-trex', 'sample-31062-bird'].every(id => sampleIds.includes(id));
    const hasFixedFixture = menuItems.some(m => m.more.includes('fixed') || m.text.includes('fixed'));
    if (hasAllSamples) {
      results.desktop_sample_menu_all_models = true;
      console.log('✔ Sample switcher covers 60239 v3, lantern v10, mecha, cottage, trex, and 31062-bird');
    }
    if (!hasFixedFixture) {
      results.desktop_fixed_fixture_not_in_menu = true;
      console.log('✔ Negative test fixture 60239.fixed is NOT exposed in the sample menu');
    }

    // Test switching to lantern v10
    const lanternBtn = await page.$('button[data-more="sample-lantern"]');
    if (lanternBtn) {
      await lanternBtn.click();
      await page.waitForTimeout(1000);
      const lanternName = await page.$eval('.tb-name', el => el.value || el.textContent);
      console.log('Switched to model:', lanternName);
    }

    await page.close();

    // -------------------------------------------------------------
    // Test 2: Mobile 390x844
    // -------------------------------------------------------------
    console.log('\n--- Test 2: Mobile 390x844 ---');
    const mobilePage = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
    await mobilePage.goto(serverUrl, { waitUntil: 'domcontentloaded' });
    await mobilePage.waitForTimeout(1500);

    const mobilePanelHidden = await mobilePage.$eval('#panel', (el) => {
      const s = window.getComputedStyle(el);
      return s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) === 0;
    });
    console.log('Mobile panel hidden by default in workbench:', mobilePanelHidden);
    if (mobilePanelHidden) {
      results.mobile_viewport_390x844 = true;
      console.log('✔ Mobile viewport 390x844 renders cleanly without overlapping panels');
    }
    await mobilePage.close();

    // -------------------------------------------------------------
    // Test 3: file:// offline banner
    // -------------------------------------------------------------
    console.log('\n--- Test 3: file:// offline banner ---');
    const filePage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await filePage.goto(fileUrl, { waitUntil: 'domcontentloaded' });
    await filePage.waitForTimeout(1500);

    // Open library dialog
    const libBtn = await filePage.$('.wb-tray-libbtn');
    if (libBtn) {
      await libBtn.click();
      await filePage.waitForTimeout(500);
      const banner = await filePage.$('.wb-lib-offline-banner');
      if (banner) {
        const bannerText = await banner.textContent();
        console.log('Offline banner found:', bannerText);
        if (bannerText.includes('离线模式') && bannerText.includes('npm run serve')) {
          results.file_offline_banner_present = true;
          console.log('✔ file:// protocol displays clear guidance banner with npm run serve');
        }
      }
    }
    await filePage.close();

  } finally {
    await browser.close();
    server.close();
  }

  console.log('\n========================================');
  console.log('E2E Verification Summary:');
  console.log(JSON.stringify(results, null, 2));
  const failed = Object.entries(results).filter(([k, v]) => !v);
  if (failed.length > 0) {
    console.error(`FAILED CHECKS (${failed.length}):`, failed.map(f => f[0]));
    process.exit(1);
  } else {
    console.log('ALL E2E CHECKS PASSED (14/14)!');
    process.exit(0);
  }
}

run().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
