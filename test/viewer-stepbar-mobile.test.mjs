import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const chrome = [process.env.CHROMIUM_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].filter(Boolean).find(f => fs.existsSync(f));

test('手机宽度下长装配标签与步骤标题保持在控制条内', { skip: !chrome && '缺少 Chrome/Edge' }, async () => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    await page.goto(pathToFileURL(path.resolve('dist/viewer.html')).href);
    await page.waitForFunction(() => window.brickkit?.state.model);
    await page.locator('#last').click();
    await page.setViewportSize({ width: 390, height: 844 });
    // Exercise the real assembly-label element with a supported long module label.
    await page.evaluate(() => {
      const badge = document.querySelector('#step-badge');
      badge.hidden = false;
      badge.textContent = '装配：顶部双斜肩与四色雷达塔子组件';
      document.querySelector('#step-title').textContent = '装上顶部双斜肩与四色雷达塔子组件';
    });
    const bounds = await page.evaluate(() => {
      const bar = document.querySelector('#stepbar').getBoundingClientRect();
      return ['.step-label', '.step-line', '#step-badge', '#step-title'].map(selector => {
        const r = document.querySelector(selector).getBoundingClientRect();
        return { selector, left: r.left, right: r.right, barLeft: bar.left, barRight: bar.right };
      });
    });
    for (const b of bounds) assert.ok(b.left >= b.barLeft && b.right <= b.barRight + 1, JSON.stringify(b));
  } finally { await browser.close(); }
});
