// 公開URLをそのまま叩いて、実際に遊べる状態かを確認する
const puppeteer = require('puppeteer-core');
const { webkit } = require('playwright-core');
const path = require('path');
const fs = require('fs');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const WK = path.join(process.env.USERPROFILE, 'AppData/Local/ms-playwright/webkit-2336/Playwright.exe');
// 公開先は環境変数で渡す（例: set GENZO_URL=https://example.com/genzo-jigsaw/）
const URL = process.env.GENZO_URL;
if (!URL) {
  console.error('GENZO_URL に公開先を入れて実行してください');
  process.exit(2);
}
const OUT = path.join(__dirname, 'shots');

let bad = 0;
const errs = [];
function ok(n, c, x) { console.log((c ? 'PASS ' : 'FAIL ') + n + (x !== undefined ? '  ' + x : '')); if (!c) bad++; }

async function state(page) {
  return page.evaluate(() => {
    const G = window.__genzo;
    return { pieces: G.grid.length, left: G.left, mode: G.mode, hint: G.hint, s: G.view.s };
  });
}

async function playOne(page) {
  const t = await page.evaluate(() => {
    const G = window.__genzo, v = G.view, p = G.grid.find(x => !x.group.locked);
    if (!p) return null;
    return { cx: (p.x + G.cellW / 2) * v.s + v.ox, cy: (p.y + G.cellH / 2) * v.s + v.oy };
  });
  if (!t) return false;
  await page.mouse.move(t.cx, t.cy);
  await page.mouse.down();
  const g = await page.evaluate(() => {
    const G = window.__genzo;
    if (!G.drag) return null;
    const l = G.drag.lead;
    return { dx: (l.tx - l.x) * G.view.s, dy: (l.ty - l.y) * G.view.s };
  });
  if (!g) { await page.mouse.up(); return 'miss'; }
  for (let i = 1; i <= 5; i++) await page.mouse.move(t.cx + g.dx * i / 5, t.cy + g.dy * i / 5);
  await page.mouse.up();
  return true;
}

(async () => {
  // ---------- Chrome ----------
  const b = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 60000 });
  const p = await b.newPage();
  p.on('console', m => { if (m.type() === 'error') errs.push('[chrome] ' + m.text()); });
  p.on('pageerror', e => errs.push('[chrome][pageerror] ' + e.message));
  p.on('requestfailed', r => { if (!r.url().startsWith('data:')) errs.push('[chrome][reqfail] ' + r.url()); });
  await p.setViewport({ width: 1280, height: 800, deviceScaleFactor: 2 });

  const res = await p.goto(URL, { waitUntil: 'networkidle2' });
  ok('公開URLが200を返す', res.status() === 200, res.status());
  await new Promise(r => setTimeout(r, 1200));
  await p.screenshot({ path: path.join(OUT, 'live-01-home.png') });

  // 相対パスの資産が全部引けているか
  const assets = await p.evaluate(async () => {
    const urls = ['css/style.css', 'js/game.js', 'js/shape.js', 'og.jpg'];
    const out = {};
    for (const u of urls) { const r = await fetch(u, { cache: 'no-store' }); out[u] = r.status; }
    return out;
  });
  ok('資産がすべて引ける', Object.values(assets).every(s => s === 200), JSON.stringify(assets));

  await p.click('#btnDemo');
  await new Promise(r => setTimeout(r, 500));
  await p.click('#btnStart');
  await new Promise(r => setTimeout(r, 900));
  const s0 = await state(p);
  ok('公開URLでパズルが作れる', Math.abs(s0.pieces - 60) <= 9, JSON.stringify(s0));
  ok('公開版でも下絵は既定で出ない', s0.hint === false);

  // 拡大してもはめられる
  await p.mouse.move(640, 400);
  await p.mouse.wheel({ deltaY: -600 });
  await new Promise(r => setTimeout(r, 250));
  const z = await state(p);
  ok('公開版で拡大できる', z.s > 1.3, 's=' + z.s);
  await p.mouse.click(640, 400);
  await p.mouse.click(640, 400, { delay: 30 });
  await new Promise(r => setTimeout(r, 250));
  ok('二度叩きで等倍に戻る', (await state(p)).s === 1);

  let steps = 0;
  while ((await state(p)).left > 0 && steps++ < 400) await playOne(p);
  const s1 = await state(p);
  ok('公開URLで最後まで解ける', s1.left === 0, `steps=${steps}`);
  await new Promise(r => setTimeout(r, 1900));
  ok('完成画面が出る', await p.evaluate(() => !document.getElementById('screenDone').hidden));
  await p.screenshot({ path: path.join(OUT, 'live-02-done.png') });
  await b.close();

  // ---------- WebKit（iPhone 相当） ----------
  const wb = await webkit.launch({ executablePath: WK });
  const ctx = await wb.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
  });
  const wp = await ctx.newPage();
  wp.on('console', m => { if (m.type() === 'error') errs.push('[webkit] ' + m.text()); });
  wp.on('pageerror', e => errs.push('[webkit][pageerror] ' + e.message));
  await wp.goto(URL, { waitUntil: 'networkidle' });
  await wp.waitForTimeout(1400);
  await wp.screenshot({ path: path.join(OUT, 'live-03-home-iphone.png') });
  await wp.click('#btnDemo');
  await wp.waitForTimeout(400);
  // 一番難しい難度で確認する
  await wp.evaluate(() => document.querySelector('.level[data-target="120"]').click());
  await wp.click('#btnStart');
  await wp.waitForTimeout(1500);
  const ws = await state(wp);
  ok('iPhone相当で最大難度が作れる', Math.abs(ws.pieces - 120) <= 18, JSON.stringify(ws));
  await playOne(wp);
  await wp.waitForTimeout(300);
  const ws2 = await state(wp);
  ok('iPhone相当でピースがはまる', ws2.left === ws.left - 1, `${ws.left}->${ws2.left}`);
  await wp.screenshot({ path: path.join(OUT, 'live-04-play-iphone.png') });
  await wb.close();

  console.log('\n--- errors ---');
  console.log(errs.length ? errs.join('\n') : '(なし)');
  ok('公開版でエラーなし', errs.length === 0);
  console.log('\n結果: ' + (bad === 0 ? 'すべて PASS' : bad + ' 件 FAIL'));
  process.exit(bad === 0 ? 0 : 1);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(2); });
