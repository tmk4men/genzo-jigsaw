const puppeteer = require('puppeteer-core');
const fs = require('fs');
const path = require('path');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const URL = 'http://127.0.0.1:8765/index.html';
const OUT = path.join(__dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });

const logs = [];
const fails = [];
let bad = 0;

function ok(name, cond, extra) {
  const line = (cond ? 'PASS ' : 'FAIL ') + name + (extra !== undefined ? '  ' + extra : '');
  console.log(line);
  if (!cond) bad++;
  return cond;
}

function hook(page, tag) {
  page.on('console', m => {
    if (m.type() === 'error' || m.type() === 'warning') logs.push(`[${tag}][${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', e => logs.push(`[${tag}][pageerror] ${e.message}`));
  page.on('requestfailed', r => {
    const u = r.url();
    if (u.startsWith('data:')) return;
    fails.push(`[${tag}] ${u} :: ${r.failure() && r.failure().errorText}`);
  });
}

// canvas の中身が「何か描かれているか」を輝度の分散で判定
async function variance(page, rect) {
  return page.evaluate(r => {
    const cv = document.getElementById('stage');
    const t = document.createElement('canvas');
    t.width = 64; t.height = 64;
    const x = t.getContext('2d');
    const dpr = cv.width / cv.getBoundingClientRect().width;
    if (r) x.drawImage(cv, r.x * dpr, r.y * dpr, r.w * dpr, r.h * dpr, 0, 0, 64, 64);
    else x.drawImage(cv, 0, 0, 64, 64);
    const d = x.getImageData(0, 0, 64, 64).data;
    let s = 0, s2 = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) {
      const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      s += l; s2 += l * l; n++;
    }
    const m = s / n;
    return Math.round(Math.sqrt(s2 / n - m * m) * 10) / 10;
  }, rect);
}

async function state(page) {
  return page.evaluate(() => {
    const G = window.__genzo;
    return {
      mode: G.mode, left: G.left, solved: G.solved, hint: G.hint,
      view: { s: Math.round(G.view.s * 100) / 100, ox: Math.round(G.view.ox), oy: Math.round(G.view.oy) },
      pieces: G.grid.length, rows: G.rows, cols: G.cols,
      board: G.board, world: G.world, cellW: Math.round(G.cellW), cellH: Math.round(G.cellH),
      groups: G.groups.length,
      outOfView: G.grid.filter(p => p.x < -1 || p.x + G.cellW > G.world.w + 1 || p.y < G.topPad - 1 || p.y + G.cellH > G.world.h + 1).length,
      overlapHud: G.grid.filter(p => !p.group.locked && p.y + G.cellH < G.topPad).length,
      // ほぼ重なって取り出せないピースの組
      crowded: (() => {
        const l = G.grid.filter(p => !p.group.locked);
        let n = 0;
        for (let i = 0; i < l.length; i++)
          for (let j = i + 1; j < l.length; j++)
            if (Math.abs(l[i].x - l[j].x) < G.cellW * 0.45 && Math.abs(l[i].y - l[j].y) < G.cellH * 0.45) n++;
        return n;
      })(),
      // 盤面の上に乗って下絵を隠しているピース
      onBoard: G.grid.filter(p => {
        if (p.group.locked) return false;
        const cx = p.x + G.cellW / 2, cy = p.y + G.cellH / 2;
        return cx > G.board.x && cx < G.board.x + G.board.w && cy > G.board.y && cy < G.board.y + G.board.h;
      }).length
    };
  });
}

async function drag(page, from, to) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  const N = 6;
  for (let i = 1; i <= N; i++) {
    await page.mouse.move(from.x + (to.x - from.x) * i / N, from.y + (to.y - from.y) * i / N);
  }
  await page.mouse.up();
}

// 実際に掴めたピースを、その正解位置へ運ぶ。人の操作と同じ経路で検証する。
// 画面は拡大・移動できるので、world 座標は必ず view を通して画面座標に直す
async function playOne(page) {
  const target = await page.evaluate(() => {
    const G = window.__genzo, v = G.view;
    const sc = p => ({ x: (p.x + G.cellW / 2) * v.s + v.ox, y: (p.y + G.cellH / 2) * v.s + v.oy });
    const loose = G.grid.filter(p => !p.group.locked);
    if (!loose.length) return null;
    // 拡大中は見えているピースしか掴めない。人と同じ条件で選ぶ
    const visible = loose.filter(p => {
      const s = sc(p);
      return s.x > 8 && s.x < G.world.w - 8 && s.y > G.topPad + 8 && s.y < G.world.h - 8;
    });
    const p = (visible.length ? visible : loose)[0];
    const s = sc(p);
    return { cx: s.x, cy: s.y };
  });
  if (!target) return false;

  await page.mouse.move(target.cx, target.cy);
  await page.mouse.down();
  const grabbed = await page.evaluate(() => {
    const G = window.__genzo;
    if (!G.drag) return null;
    const l = G.drag.lead;
    return { dx: (l.tx - l.x) * G.view.s, dy: (l.ty - l.y) * G.view.s };
  });
  if (!grabbed) { await page.mouse.up(); return 'miss'; }

  const N = 5;
  for (let i = 1; i <= N; i++) {
    await page.mouse.move(target.cx + grabbed.dx * i / N, target.cy + grabbed.dy * i / N);
  }
  await page.mouse.up();
  return true;
}

async function solveByHand(page, maxSteps) {
  let steps = 0, miss = 0;
  for (;;) {
    const s = await state(page);
    if (s.left === 0) return { steps, miss };
    if (steps++ > maxSteps) return { steps, miss, stuck: s.left };
    const r = await playOne(page);
    if (r === 'miss') miss++;
    if (r === false) return { steps, miss };
  }
}

(async () => {
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    protocolTimeout: 60000,
    args: ['--allow-file-access-from-files', '--font-render-hinting=none']
  });

  // ---------- 1. デスクトップ ----------
  const page = await browser.newPage();
  hook(page, 'desktop');
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 2 });
  await page.goto(URL, { waitUntil: 'networkidle2' });
  await new Promise(r => setTimeout(r, 900));
  await page.screenshot({ path: path.join(OUT, '01-home-desktop.png') });

  const homeVar = await variance(page);
  ok('ホームの canvas に描画がある', homeVar > 1, 'sd=' + homeVar);

  // サンプル写真 → 難易度
  await page.click('#btnDemo');
  await new Promise(r => setTimeout(r, 500));
  await page.screenshot({ path: path.join(OUT, '02-setup-desktop.png') });
  const prevSize = await page.evaluate(() => {
    const c = document.getElementById('previewCv');
    return { w: c.width, h: c.height, css: c.style.width };
  });
  ok('プレビューが描かれている', prevSize.w > 100, JSON.stringify(prevSize));

  // 難易度ボタンには本当に切れる枚数が出ていること
  const labels = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.level')).map(b => ({
      target: +b.dataset.target, shown: +b.querySelector('b').textContent
    })));
  ok('難易度ボタンが実ピース数を出す',
    labels.every(l => Math.abs(l.shown - l.target) <= l.target * 0.15),
    JSON.stringify(labels));

  await page.click('#btnStart');
  await new Promise(r => setTimeout(r, 900));
  await page.screenshot({ path: path.join(OUT, '03-play-desktop.png') });

  let s = await state(page);
  ok('既定の枚数が60前後', Math.abs(s.pieces - 60) <= 9, `${s.rows}x${s.cols}=${s.pieces}`);
  ok('下絵は既定で出さない', s.hint === false);
  ok('はじめは等倍で全体が見える', s.view.s === 1 && s.view.ox === 0, JSON.stringify(s.view));
  ok('残ピース = 総数', s.left === s.pieces, s.left);
  ok('盤面が画面内', s.board.x >= 0 && s.board.y >= 0 && s.board.x + s.board.w <= s.world.w, JSON.stringify(s.board));
  ok('画面外に出たピースなし', s.outOfView === 0, s.outOfView);
  ok('HUDに隠れたピースなし', s.overlapHud === 0, s.overlapHud);

  const playVar = await variance(page);
  ok('盤面に写真が描かれている', playVar > 12, 'sd=' + playVar);
  ok('ピースが重なって団子にならない', s.crowded <= s.pieces * 0.1, `crowded=${s.crowded}`);
  ok('初期配置で盤面を隠さない', s.onBoard === 0, s.onBoard);

  // ---------- 1.5 落ちる先のハイライト ----------
  const hl = await page.evaluate(() => {
    const G = window.__genzo, p = G.grid.find(x => !x.group.locked);
    return { cx: p.x + G.cellW / 2, cy: p.y + G.cellH / 2, tx: p.tx, ty: p.ty, cw: G.cellW, ch: G.cellH };
  });
  // 正解マス全体の平均色。赤みが増えていれば落とし先が示されている
  const probe = () => page.evaluate(h => {
    const cv = document.getElementById('stage');
    const dpr = cv.width / cv.getBoundingClientRect().width;
    const t = document.createElement('canvas'); t.width = t.height = 16;
    const x = t.getContext('2d');
    // 正解マスの左上角だけ見る。中央はドラッグ中のピースに覆われて判定にならない
    x.drawImage(cv, (h.tx + 1) * dpr, (h.ty + 1) * dpr, 5 * dpr, 5 * dpr, 0, 0, 16, 16);
    const d = x.getImageData(0, 0, 16, 16).data;
    let r = 0, b = 0;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; b += d[i + 2]; }
    const n = d.length / 4;
    return [Math.round(r / n), Math.round(b / n)];
  }, hl);
  const px0 = await probe();
  await page.mouse.move(hl.cx, hl.cy);
  await page.mouse.down();
  const off = Math.min(hl.cw, hl.ch) * 0.13; // 吸着範囲の内側だが、ぴったりではない位置
  await page.mouse.move(hl.tx + hl.cw / 2 + off, hl.ty + hl.ch / 2 + off);
  await new Promise(r => setTimeout(r, 120));
  const during = await probe();
  await page.screenshot({ path: path.join(OUT, '03b-drop-hint.png') });
  // 吸着範囲の外へ出すとハイライトが消えること
  await page.mouse.move(hl.cx, hl.cy);
  await new Promise(r => setTimeout(r, 120));
  const away = await probe();
  await page.mouse.up();
  await new Promise(r => setTimeout(r, 200));
  ok('はまる位置で落とし先が赤く光る',
    during[0] - during[1] > px0[0] - px0[1] + 10,
    `before=${px0} during=${during}`);
  ok('離れたらハイライトが消える',
    away[0] - away[1] < during[0] - during[1] - 5,
    `away=${away}`);

  // 元に戻す（1枚はまってしまっているので作り直し）
  await page.click('#btnQuit');
  await new Promise(r => setTimeout(r, 250));
  await page.click('#btnDemo');
  await new Promise(r => setTimeout(r, 250));
  await page.click('#btnStart');
  await new Promise(r => setTimeout(r, 600));

  // ---------- 1.7 拡大と移動 ----------
  await page.mouse.move(640, 400);
  await page.mouse.wheel({ deltaY: -600 });
  await new Promise(r => setTimeout(r, 200));
  const z1 = await state(page);
  ok('ホイールで拡大できる', z1.view.s > 1.3, JSON.stringify(z1.view));
  await page.screenshot({ path: path.join(OUT, '03c-zoomed.png') });

  // 拡大したまま実際にピースをはめられるか（画面座標の変換が合っているか）
  const zl0 = (await state(page)).left;
  const rz = await playOne(page);
  await new Promise(r => setTimeout(r, 250));
  const zl1 = (await state(page)).left;
  ok('拡大したままピースをはめられる', rz === true && zl1 === zl0 - 1, `${zl0}->${zl1}`);

  // 何もない所をドラッグすると盤面が動く
  const pan0 = (await state(page)).view;
  const empty = await page.evaluate(() => {
    const G = window.__genzo, v = G.view;
    for (let sx = 20; sx < G.world.w - 20; sx += 17) {
      for (let sy = G.topPad + 20; sy < G.world.h - 20; sy += 17) {
        const wx = (sx - v.ox) / v.s, wy = (sy - v.oy) / v.s;
        const onBoard = wx > G.board.x - 8 && wx < G.board.x + G.board.w + 8 &&
                        wy > G.board.y - 8 && wy < G.board.y + G.board.h + 8;
        if (onBoard) continue;
        const hit = G.grid.some(p => !p.group.locked &&
          wx > p.x - G.pad && wx < p.x - G.pad + p.w && wy > p.y - G.pad && wy < p.y - G.pad + p.h);
        if (!hit) return { sx, sy };
      }
    }
    return null;
  });
  ok('ピースのない場所が見つかる', !!empty, JSON.stringify(empty));
  if (empty) {
    await drag(page, { x: empty.sx, y: empty.sy }, { x: empty.sx + 90, y: empty.sy + 40 });
    await new Promise(r => setTimeout(r, 200));
    const pan1 = (await state(page)).view;
    ok('空きをドラッグすると視点が動く', pan1.ox !== pan0.ox || pan1.oy !== pan0.oy,
      `${JSON.stringify(pan0)} -> ${JSON.stringify(pan1)}`);
    ok('視点が盤面の外へ流れない',
      pan1.ox <= 0 && pan1.oy <= 0 && pan1.s > 1, JSON.stringify(pan1));
  }

  // 二度叩きで等倍に戻る
  await page.mouse.click(640, 400);
  await page.mouse.click(640, 400, { delay: 30 });
  await new Promise(r => setTimeout(r, 250));
  const z2 = await state(page);
  ok('二度叩きで等倍に戻る', z2.view.s === 1, JSON.stringify(z2.view));

  // 解き直し
  await page.click('#btnQuit');
  await new Promise(r => setTimeout(r, 250));
  await page.click('#btnDemo');
  await new Promise(r => setTimeout(r, 250));
  await page.click('#btnStart');
  await new Promise(r => setTimeout(r, 700));
  s = await state(page);

  // ---------- 2. 実操作で最後まで解く ----------
  const t0 = Date.now();
  const res = await solveByHand(page, 900);
  s = await state(page);
  ok('全ピースが組み上がった', s.left === 0, JSON.stringify(res));
  ok('掴み損ね 0', res.miss === 0, 'miss=' + res.miss);
  console.log(`   実操作 ${res.steps} 手 / ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  await page.screenshot({ path: path.join(OUT, '04-solved-instant.png') });
  await new Promise(r => setTimeout(r, 1800));
  s = await state(page);
  ok('完成フラグが立つ', s.solved === true);
  ok('完成画面が出る', await page.evaluate(() => !document.getElementById('screenDone').hidden));
  await page.screenshot({ path: path.join(OUT, '05-done-desktop.png') });

  const doneTxt = await page.evaluate(() => ({
    time: document.getElementById('doneTime').textContent,
    pieces: document.getElementById('donePieces').textContent,
    best: document.getElementById('doneBest').textContent
  }));
  ok('タイムが 0:00 でない', doneTxt.time !== '0:00', JSON.stringify(doneTxt));
  ok('完成画面のピース数が実数と合う', +doneTxt.pieces === s.pieces, `${doneTxt.pieces} vs ${s.pieces}`);

  // ---------- 3. 継ぎ目の噛み合わせ（拡大） ----------
  await page.click('#btnAgain');
  await new Promise(r => setTimeout(r, 700));
  // 最後の1枚だけ残して盤面を埋める（solveFade が始まる前の継ぎ目を見る）
  await page.evaluate(() => {
    const G = window.__genzo;
    G.grid.forEach((p, i) => {
      if (i === G.grid.length - 1) return;
      p.x = p.tx; p.y = p.ty; p.group.locked = true; p.pop = 0;
    });
    G.hint = false;
  });
  await new Promise(r => setTimeout(r, 200));
  const bd = (await state(page)).board;
  await page.screenshot({
    path: path.join(OUT, '06-seams-zoom.png'),
    clip: { x: bd.x, y: bd.y, width: Math.min(bd.w, 420), height: Math.min(bd.h, 320) }
  });

  // ---------- 4. リサイズ（縦持ちへの回転相当） ----------
  await page.click('#btnQuit');
  await new Promise(r => setTimeout(r, 300));
  await page.click('#btnDemo');
  await new Promise(r => setTimeout(r, 300));
  await page.click('#btnStart');
  await new Promise(r => setTimeout(r, 600));
  // 数枚だけはめてからリサイズ
  for (let i = 0; i < 4; i++) await playOne(page);
  const before = await state(page);
  await page.setViewport({ width: 700, height: 1000, deviceScaleFactor: 2 });
  await new Promise(r => setTimeout(r, 900));
  const after = await state(page);
  ok('リサイズ後もピースが残る', after.pieces === before.pieces, `${before.pieces}->${after.pieces}`);
  ok('リサイズで進捗が消えない', after.left === before.left, `${before.left}->${after.left}`);
  ok('リサイズ後も画面内', after.outOfView === 0, after.outOfView);
  ok('リサイズ後の盤面が画面内',
    after.board.x >= 0 && after.board.y + after.board.h <= after.world.h, JSON.stringify(after.board));
  await page.screenshot({ path: path.join(OUT, '07-after-resize.png') });

  // アドレスバーの出入り相当（高さだけ少し変わる）では切り直さないこと
  const seedBefore = await page.evaluate(() => window.__genzo.seed);
  const posBefore = await page.evaluate(() => window.__genzo.grid.map(p => [Math.round(p.x), Math.round(p.y)]));
  await page.setViewport({ width: 700, height: 940, deviceScaleFactor: 2 });
  await new Promise(r => setTimeout(r, 700));
  const seedAfter = await page.evaluate(() => window.__genzo.seed);
  const posAfter = await page.evaluate(() => window.__genzo.grid.map(p => [Math.round(p.x), Math.round(p.y)]));
  const moved = posBefore.filter((p, i) => p[0] !== posAfter[i][0] || p[1] !== posAfter[i][1]).length;
  const bar = await state(page);
  ok('アドレスバー相当の高さ変化で切り直さない', seedAfter === seedBefore && moved <= bar.pieces * 0.5, `moved=${moved}`);
  ok('高さが縮んでも画面外に残らない', bar.outOfView === 0, bar.outOfView);

  // ---------- 5. モバイル・63ピース ----------
  const m = await browser.newPage();
  hook(m, 'mobile');
  await m.setViewport({ width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  await m.goto(URL, { waitUntil: 'networkidle2' });
  await new Promise(r => setTimeout(r, 900));
  await m.screenshot({ path: path.join(OUT, '08-home-mobile.png') });
  await m.click('#btnDemo');
  await new Promise(r => setTimeout(r, 400));
  await m.screenshot({ path: path.join(OUT, '09-setup-mobile.png') });
  await m.evaluate(() => document.querySelector('.level[data-target="120"]').click());
  await m.click('#btnStart');
  await new Promise(r => setTimeout(r, 1400));
  await m.screenshot({ path: path.join(OUT, '10-play-mobile-max.png') });
  const ms = await state(m);
  ok('モバイル最大難度が120前後', Math.abs(ms.pieces - 120) <= 18, `${ms.rows}x${ms.cols}=${ms.pieces}`);
  ok('モバイル: 画面外ピースなし', ms.outOfView === 0, ms.outOfView);
  ok('モバイル: HUD下に隠れない', ms.overlapHud === 0, ms.overlapHud);
  // 等倍だと小さいので、拡大したときに指で掴める大きさになること
  const zoomedCell = Math.min(ms.cellW, ms.cellH) * 2.2;
  ok('モバイル: 拡大すれば指で掴める', zoomedCell >= 34, `${ms.cellW}x${ms.cellH} → 拡大時 ${Math.round(zoomedCell)}px`);
  ok('モバイル: ピースが団子にならない', ms.crowded <= ms.pieces * 0.1, `crowded=${ms.crowded}`);
  ok('モバイル: 初期配置で盤面を隠さない', ms.onBoard === 0, ms.onBoard);
  const mVar = await variance(m);
  ok('モバイル: 描画あり', mVar > 12, 'sd=' + mVar);

  // モバイルでも実操作で数枚はめる
  let mok = 0;
  for (let i = 0; i < 6; i++) { const r = await playOne(m); if (r === true) mok++; }
  const ms2 = await state(m);
  ok('モバイルでピースがはまる', ms2.left < ms.left, `${ms.left}->${ms2.left}`);

  // ---------- 6. 極端なアスペクト比 ----------
  const w = await browser.newPage();
  hook(w, 'aspect');
  await w.setViewport({ width: 900, height: 700, deviceScaleFactor: 1 });
  await w.goto(URL, { waitUntil: 'networkidle2' });
  await new Promise(r => setTimeout(r, 700));
  for (const spec of [[2400, 400, 'panorama'], [300, 1800, 'tall'], [64, 64, 'tiny']]) {
    await w.evaluate((cw, ch) => {
      const c = document.createElement('canvas');
      c.width = cw; c.height = ch;
      const x = c.getContext('2d');
      const g = x.createLinearGradient(0, 0, cw, ch);
      g.addColorStop(0, '#c94'); g.addColorStop(0.5, '#2a6'); g.addColorStop(1, '#33c');
      x.fillStyle = g; x.fillRect(0, 0, cw, ch);
      x.fillStyle = '#fff';
      for (let i = 0; i < 40; i++) x.fillRect(Math.random() * cw, Math.random() * ch, cw / 30, ch / 30);
      window.__genzoApi.startWithPhoto(c, 30);
    }, spec[0], spec[1]);
    await new Promise(r => setTimeout(r, 700));
    const st = await state(w);
    ok(`${spec[2]}: 盤面が画面内`,
      st.board.x >= 0 && st.board.y >= 0 &&
      st.board.x + st.board.w <= st.world.w + 1 && st.board.y + st.board.h <= st.world.h + 1,
      JSON.stringify(st.board));
    ok(`${spec[2]}: 画面外ピースなし`, st.outOfView === 0, st.outOfView);
    ok(`${spec[2]}: 団子にならない`, st.crowded <= st.pieces * 0.1, `crowded=${st.crowded}`);
    const v = await variance(w);
    ok(`${spec[2]}: 描画あり`, v > 12, 'sd=' + v);
    await w.screenshot({ path: path.join(OUT, `11-aspect-${spec[2]}.png`) });
  }

  // ---------- 7. 一番やさしい難度を最後まで（別解像度） ----------
  await w.evaluate(() => {
    window.__genzoApi.startWithPhoto(window.__genzoApi.demoPhoto(), 24);
  });
  await new Promise(r => setTimeout(r, 600));
  const r24 = await solveByHand(w, 200);
  const s24 = await state(w);
  ok('やさしい難度も解ける', s24.left === 0, JSON.stringify(r24));

  // ---------- 8. fps ----------
  await page.bringToFront();
  await new Promise(r => setTimeout(r, 300));
  const fps = await page.evaluate(() => new Promise(res => {
    let n = 0; const t = performance.now();
    (function f() { n++; performance.now() - t < 2000 ? requestAnimationFrame(f) : res(Math.round(n / 2)); })();
  }));
  ok('fps 50以上', fps >= 50, fps + 'fps');

  // ---------- まとめ ----------
  console.log('\n--- console(error/warn) ---');
  console.log(logs.length ? logs.join('\n') : '(なし)');
  console.log('--- requestfailed ---');
  console.log(fails.length ? fails.join('\n') : '(なし)');
  ok('コンソールエラーなし', logs.filter(l => l.includes('error')).length === 0);
  ok('読み込み失敗なし', fails.length === 0);

  console.log('\n結果: ' + (bad === 0 ? 'すべて PASS' : bad + ' 件 FAIL'));
  await browser.close();
  process.exit(bad === 0 ? 0 : 1);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(2); });
