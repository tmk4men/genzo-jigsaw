// iOS Safari 相当（WebKit）で崩れがないか見る。あわせて OGP 画像も焼く
const { webkit, chromium } = require('playwright-core');
const path = require('path');
const fs = require('fs');

const WK = path.join(process.env.USERPROFILE, 'AppData/Local/ms-playwright/webkit-2336/Playwright.exe');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const URL = 'http://127.0.0.1:8765/index.html';
const OUT = path.join(__dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });

const errs = [];
let bad = 0;
function ok(n, c, x) { console.log((c ? 'PASS ' : 'FAIL ') + n + (x !== undefined ? '  ' + x : '')); if (!c) bad++; }

function hook(page, tag) {
  page.on('console', m => { if (m.type() === 'error') errs.push(`[${tag}] ${m.text()}`); });
  page.on('pageerror', e => errs.push(`[${tag}][pageerror] ${e.message}`));
  page.on('requestfailed', r => { if (!r.url().startsWith('data:')) errs.push(`[${tag}][reqfail] ${r.url()}`); });
}

async function st(page) {
  return page.evaluate(() => {
    const G = window.__genzo;
    return {
      mode: G.mode, pieces: G.grid.length, left: G.left,
      board: G.board, world: G.world,
      outOfView: G.grid.filter(p => p.x < -1 || p.x + G.cellW > G.world.w + 1 || p.y < G.topPad - 1 || p.y + G.cellH > G.world.h + 1).length,
      crowded: (() => {
        const l = G.grid.filter(p => !p.group.locked); let n = 0;
        for (let i = 0; i < l.length; i++) for (let j = i + 1; j < l.length; j++)
          if (Math.abs(l[i].x - l[j].x) < G.cellW * 0.45 && Math.abs(l[i].y - l[j].y) < G.cellH * 0.45) n++;
        return n;
      })()
    };
  });
}

(async () => {
  // ---------- WebKit（iPhone 相当） ----------
  const b = await webkit.launch({ executablePath: WK });
  const ctx = await b.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
  });
  const p = await ctx.newPage();
  hook(p, 'webkit');
  await p.goto(URL, { waitUntil: 'networkidle' });
  await p.waitForTimeout(1200);
  await p.screenshot({ path: path.join(OUT, 'wk-01-home.png') });

  // ボタンが画面内に収まっているか（iOS の 100vh 問題の確認）
  const fits = await p.evaluate(() => {
    const b = document.getElementById('btnDemo').getBoundingClientRect();
    const n = document.querySelector('.note').getBoundingClientRect();
    return { btnBottom: Math.round(b.bottom), noteBottom: Math.round(n.bottom), h: window.innerHeight };
  });
  ok('WebKit: ホームの要素が画面内', fits.noteBottom <= fits.h, JSON.stringify(fits));

  await p.click('#btnDemo');
  await p.waitForTimeout(500);
  await p.screenshot({ path: path.join(OUT, 'wk-02-setup.png') });
  await p.click('#btnStart');
  await p.waitForTimeout(900);
  await p.screenshot({ path: path.join(OUT, 'wk-03-play.png') });

  const s = await st(p);
  ok('WebKit: ピースが生成される', Math.abs(s.pieces - 60) <= 9, `${s.pieces}`);
  ok('WebKit: 画面外ピースなし', s.outOfView === 0, s.outOfView);
  ok('WebKit: 団子にならない', s.crowded <= 3, `crowded=${s.crowded}`);

  // タッチでドラッグしてはめる（画面は拡大できるので view を通す）
  const tgt = await p.evaluate(() => {
    const G = window.__genzo, v = G.view, q = G.grid.find(x => !x.group.locked);
    return {
      cx: (q.x + G.cellW / 2) * v.s + v.ox, cy: (q.y + G.cellH / 2) * v.s + v.oy,
      tx: (q.tx + G.cellW / 2) * v.s + v.ox, ty: (q.ty + G.cellH / 2) * v.s + v.oy
    };
  });
  await p.mouse.move(tgt.cx, tgt.cy);
  await p.mouse.down();
  for (let i = 1; i <= 6; i++) {
    await p.mouse.move(tgt.cx + (tgt.tx - tgt.cx) * i / 6, tgt.cy + (tgt.ty - tgt.cy) * i / 6);
  }
  await p.mouse.up();
  await p.waitForTimeout(300);
  const s2 = await st(p);
  ok('WebKit: ドラッグではまる', s2.left === s.left - 1, `${s.left}->${s2.left}`);
  await p.screenshot({ path: path.join(OUT, 'wk-04-after-drop.png') });

  // カメラ権限なしのときの案内（許可ダイアログが出ない環境＝拒否相当）
  await p.click('#btnQuit');
  await p.waitForTimeout(300);
  await p.click('#btnCamera');
  await p.waitForTimeout(2200);
  const camMsg = await p.evaluate(() => {
    const e = document.getElementById('camMsg');
    return {
      hidden: e.hidden,
      text: document.getElementById('camMsgText').textContent.trim(),
      shootDisabled: document.getElementById('btnShoot').disabled,
      pickVisible: !!document.getElementById('btnCamPick').offsetParent
    };
  });
  ok('カメラ不可のとき案内が出る', !camMsg.hidden && camMsg.text.length > 5, JSON.stringify(camMsg));
  ok('カメラ不可ならシャッターを押させない', camMsg.shootDisabled === true);
  ok('カメラ不可でも写真を選べる導線がある', camMsg.pickVisible === true);
  await p.screenshot({ path: path.join(OUT, 'wk-05-camera-denied.png') });

  await b.close();

  // ---------- OGP 画像 ----------
  const cb = await chromium.launch({ executablePath: CHROME });
  const cp = await cb.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  await cp.goto(URL, { waitUntil: 'networkidle' });
  await cp.waitForTimeout(1500);
  const ogPath = 'C:\\Users\\tomok\\OneDrive\\デスクトップ\\ジグソーパズル\\og.jpg';
  await cp.screenshot({ path: ogPath, type: 'jpeg', quality: 82 });
  const kb = Math.round(fs.statSync(ogPath).size / 1024);
  ok('OGP画像を書き出した', fs.existsSync(ogPath), ogPath);
  ok('OGP画像が300KB未満', kb < 300, kb + 'KB');
  await cb.close();

  console.log('\n--- errors ---');
  console.log(errs.length ? errs.join('\n') : '(なし)');
  ok('WebKit でエラーなし', errs.length === 0);
  console.log('\n結果: ' + (bad === 0 ? 'すべて PASS' : bad + ' 件 FAIL'));
  process.exit(bad === 0 ? 0 : 1);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(2); });
