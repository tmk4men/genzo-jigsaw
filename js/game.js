/* げんぞう — 撮った写真をジグソーパズルにする
   画面はぜんぶ 1 枚の canvas に描く。ワールド座標 = CSS ピクセル。
   時間で進むものは必ず 60Hz 固定ステップの update() の中で進める（draw() では進めない）。 */
(function () {
  'use strict';

  var DPR = Math.min(window.devicePixelRatio || 1, 2.5);
  var STEP = 1000 / 60;
  var REDUCE = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  var $ = function (id) { return document.getElementById(id); };

  var cv = $('stage');
  var ctx = cv.getContext('2d');
  var hitCv = document.createElement('canvas');
  var hitCtx = hitCv.getContext('2d');

  var el = {
    hud: $('hud'), statTime: $('statTime'), statLeft: $('statLeft'),
    btnQuit: $('btnQuit'), btnHint: $('btnHint'), btnTidy: $('btnTidy'), btnSound: $('btnSound'),
    home: $('screenHome'), setup: $('screenSetup'), cam: $('screenCam'), done: $('screenDone'),
    btnCamera: $('btnCamera'), btnPick: $('btnPick'), btnDemo: $('btnDemo'), filePick: $('filePick'),
    camMsgText: $('camMsgText'), btnCamPick: $('btnCamPick'),
    previewCv: $('previewCv'), btnRedo: $('btnRedo'), levels: $('levels'), btnStart: $('btnStart'),
    video: $('cam'), btnShoot: $('btnShoot'), btnCamClose: $('btnCamClose'), btnCamFlip: $('btnCamFlip'), camMsg: $('camMsg'),
    doneTime: $('doneTime'), donePieces: $('donePieces'), doneBest: $('doneBest'), doneNew: $('doneNew'),
    btnAgain: $('btnAgain'), btnOther: $('btnOther'),
    toast: $('toast')
  };

  var G = {
    mode: 'home',
    photo: null,          // 元画像（Image / ImageBitmap / Canvas）
    target: 60,
    rows: 0, cols: 0, cuts: null, seed: 1,
    grid: [],             // 行優先の固定配列（隣接を引くのはこっち）
    pieces: [], groups: [],   // pieces は描画順。並べ替わるので添字で位置を引かないこと
    board: { x: 0, y: 0, w: 0, h: 0 },
    cellW: 0, cellH: 0, tab: 0, pad: 0, texScale: 2,
    src: null,            // 盤面解像度に焼いた写真
    world: { w: 0, h: 0 },
    view: { s: 1, ox: 0, oy: 0 },
    topPad: 60,
    drag: null,
    t0: 0, elapsed: 0, running: false, solved: false, solveFade: 0,
    // 下絵は既定で出さない。出したままだと位置が丸見えでパズルにならない
    hint: false, sound: true,
    confetti: [], ambient: [], flash: 0,
    palette: ['#D9532E', '#EAE6DC', '#7FA08A'],
    bg: null,
    left: 0
  };

  /* ============================ 汎用 ============================ */

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  function fmtTime(sec) {
    sec = Math.max(0, Math.floor(sec));
    var m = Math.floor(sec / 60), s = sec % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  var toastTimer = 0;
  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.toast.hidden = true; }, 3200);
  }

  function newCanvas(w, h) {
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  }

  // 中央合わせで cover 描画（写真と盤面のアスペクトが違うぶんを切り落とす）
  function drawCover(c, img, dw, dh) {
    var iw = img.width || img.videoWidth, ih = img.height || img.videoHeight;
    var s = Math.max(dw / iw, dh / ih);
    var sw = dw / s, sh = dh / s;
    c.drawImage(img, (iw - sw) / 2, (ih - sh) / 2, sw, sh, 0, 0, dw, dh);
  }

  /* ============================ 音 ============================ */

  var actx = null;
  function audio() {
    if (!G.sound) return null;
    if (!actx) {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      actx = new AC();
    }
    if (actx.state === 'suspended') actx.resume();
    return actx;
  }

  function blip(freq, dur, gain, type) {
    var a = audio();
    if (!a) return;
    var o = a.createOscillator(), g = a.createGain();
    o.type = type || 'triangle';
    o.frequency.setValueAtTime(freq, a.currentTime);
    o.frequency.exponentialRampToValueAtTime(freq * 0.6, a.currentTime + dur);
    g.gain.setValueAtTime(0.0001, a.currentTime);
    g.gain.exponentialRampToValueAtTime(gain, a.currentTime + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, a.currentTime + dur);
    o.connect(g); g.connect(a.destination);
    o.start(); o.stop(a.currentTime + dur + 0.02);
  }

  function sndJoin() { blip(360, 0.13, 0.16, 'triangle'); }
  function sndLock() { blip(560, 0.16, 0.18, 'triangle'); }
  function sndClear() {
    [523, 659, 784, 1046].forEach(function (f, i) {
      setTimeout(function () { blip(f, 0.34, 0.16, 'sine'); }, i * 110);
    });
  }

  /* ============================ 画面切り替え ============================ */

  function showScreen(name) {
    G.mode = name;
    el.home.hidden = name !== 'home';
    el.setup.hidden = name !== 'setup';
    el.cam.hidden = name !== 'cam';
    el.done.hidden = name !== 'done';
    el.hud.hidden = name !== 'play';
    if (name !== 'cam') stopCamera();
  }

  /* ============================ 写真の取り込み ============================ */

  var MAX_EDGE = 1600;

  function normalizePhoto(img) {
    var iw = img.width || img.videoWidth, ih = img.height || img.videoHeight;
    if (!iw || !ih) return null;
    var s = Math.min(1, MAX_EDGE / Math.max(iw, ih));
    var c = newCanvas(iw * s, ih * s);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c;
  }

  function loadFile(file) {
    if (!file) return;
    if (!/^image\//.test(file.type)) { toast('画像ファイルを選んでください'); return; }

    var done = function (img) {
      var c = normalizePhoto(img);
      if (!c) { toast('この画像は読み込めませんでした'); return; }
      G.photo = c;
      openSetup();
    };

    if (window.createImageBitmap) {
      createImageBitmap(file, { imageOrientation: 'from-image' })
        .then(done)
        .catch(function () { loadViaImg(file, done); });
    } else {
      loadViaImg(file, done);
    }
  }

  function loadViaImg(file, done) {
    var url = URL.createObjectURL(file);
    var img = new Image();
    img.onload = function () { done(img); URL.revokeObjectURL(url); };
    img.onerror = function () { toast('この画像は読み込めませんでした'); URL.revokeObjectURL(url); };
    img.src = url;
  }

  /* ============================ カメラ ============================ */

  var stream = null, facing = 'environment';

  function openCamera() {
    showScreen('cam');
    el.camMsg.hidden = true;
    startCamera();
  }

  function startCamera() {
    stopCamera();
    el.camMsg.hidden = true;
    el.btnShoot.disabled = false;
    el.btnCamFlip.disabled = false;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      camFail('この端末ではカメラを使えません。「写真を選ぶ」から選んでください。');
      return;
    }
    navigator.mediaDevices.getUserMedia({
      video: { facingMode: facing, width: { ideal: 1920 }, height: { ideal: 1440 } },
      audio: false
    }).then(function (s) {
      stream = s;
      el.video.srcObject = s;
      var p = el.video.play();
      if (p && p.catch) p.catch(function () {});
    }).catch(function (e) {
      var msg = (e && e.name === 'NotAllowedError')
        ? 'カメラの使用が許可されていません。ブラウザの設定で許可するか、「写真を選ぶ」から選んでください。'
        : 'カメラを起動できませんでした。「写真を選ぶ」から選んでください。';
      camFail(msg);
    });
  }

  function camFail(msg) {
    el.camMsgText.textContent = msg;
    el.camMsg.hidden = false;
    el.btnShoot.disabled = true;
    el.btnCamFlip.disabled = true;
  }

  function stopCamera() {
    if (stream) {
      stream.getTracks().forEach(function (t) { t.stop(); });
      stream = null;
    }
    el.video.srcObject = null;
  }

  function shoot() {
    var v = el.video;
    if (!v.videoWidth) { toast('カメラの準備ができていません'); return; }
    // 画面は cover 表示なので、見えている範囲だけを切り出す
    var vw = v.videoWidth, vh = v.videoHeight;
    var rw = v.clientWidth || vw, rh = v.clientHeight || vh;
    var s = Math.max(rw / vw, rh / vh);
    var sw = rw / s, sh = rh / s;
    var scale = Math.min(1, MAX_EDGE / Math.max(sw, sh));
    var c = newCanvas(sw * scale, sh * scale);
    c.getContext('2d').drawImage(v, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, c.width, c.height);
    G.photo = c;
    stopCamera();
    openSetup();
  }

  /* ============================ サンプル画像 ============================ */

  function makeDemoPhoto() {
    var w = 1200, h = 900;
    var c = newCanvas(w, h), x = c.getContext('2d');
    var sky = x.createLinearGradient(0, 0, 0, h * 0.72);
    sky.addColorStop(0, '#1B2A46');
    sky.addColorStop(0.45, '#7A5570');
    sky.addColorStop(0.78, '#D98A56');
    sky.addColorStop(1, '#F2C577');
    x.fillStyle = sky; x.fillRect(0, 0, w, h);

    var sunY = h * 0.60, sunX = w * 0.66;
    var glow = x.createRadialGradient(sunX, sunY, 0, sunX, sunY, w * 0.34);
    glow.addColorStop(0, 'rgba(255,229,170,.95)');
    glow.addColorStop(0.35, 'rgba(247,183,110,.45)');
    glow.addColorStop(1, 'rgba(247,183,110,0)');
    x.fillStyle = glow; x.fillRect(0, 0, w, h);
    x.fillStyle = '#FFEBB8';
    x.beginPath(); x.arc(sunX, sunY, w * 0.052, 0, Math.PI * 2); x.fill();

    // 雲
    x.globalAlpha = 0.20; x.fillStyle = '#F6E2C8';
    [[0.14, 0.20, 0.20, 0.028], [0.52, 0.14, 0.26, 0.020], [0.78, 0.28, 0.17, 0.024]].forEach(function (q) {
      x.beginPath();
      x.ellipse(w * q[0], h * q[1], w * q[2], h * q[3], 0, 0, Math.PI * 2);
      x.fill();
    });
    x.globalAlpha = 1;

    // 遠景の山
    function ridge(baseY, amp, seedv, color) {
      var rnd = Jigsaw.makeRandom(seedv);
      x.fillStyle = color;
      x.beginPath(); x.moveTo(0, h);
      var y = baseY;
      for (var px = 0; px <= w; px += 24) {
        y += (rnd() - 0.5) * amp;
        y = clamp(y, baseY - amp * 3, baseY + amp * 3);
        x.lineTo(px, y);
      }
      x.lineTo(w, h); x.closePath(); x.fill();
    }
    ridge(h * 0.58, 26, 7, '#6B4A63');
    ridge(h * 0.66, 20, 21, '#463349');
    ridge(h * 0.73, 14, 55, '#2B2136');

    // 湖と反射
    x.fillStyle = '#1D1A2B'; x.fillRect(0, h * 0.76, w, h * 0.24);
    var ref = x.createLinearGradient(sunX, h * 0.76, sunX, h);
    ref.addColorStop(0, 'rgba(255,215,150,.55)');
    ref.addColorStop(1, 'rgba(255,215,150,0)');
    x.fillStyle = ref;
    x.fillRect(sunX - w * 0.075, h * 0.76, w * 0.15, h * 0.24);
    x.strokeStyle = 'rgba(255,232,190,.22)'; x.lineWidth = 2;
    for (var i = 0; i < 22; i++) {
      var ry = h * 0.775 + i * (h * 0.21 / 22);
      var rw2 = w * (0.03 + Math.random() * 0.10);
      x.beginPath(); x.moveTo(sunX - rw2, ry); x.lineTo(sunX + rw2, ry); x.stroke();
    }

    // 鳥
    x.strokeStyle = 'rgba(30,24,36,.75)'; x.lineWidth = 3; x.lineCap = 'round';
    [[0.22, 0.26, 16], [0.29, 0.22, 12], [0.35, 0.30, 10]].forEach(function (b) {
      var bx = w * b[0], by = h * b[1], r = b[2];
      x.beginPath();
      x.moveTo(bx - r, by); x.quadraticCurveTo(bx - r * 0.5, by - r * 0.6, bx, by);
      x.quadraticCurveTo(bx + r * 0.5, by - r * 0.6, bx + r, by);
      x.stroke();
    });
    return c;
  }

  /* ============================ 難易度画面 ============================ */

  function openSetup() {
    showScreen('setup');
    drawPreview();
    labelLevels();
  }

  // 実際に切れる枚数は写真の縦横比で決まる。目安ではなく本当の数を出す
  function labelLevels() {
    if (!G.photo) return;
    var aspect = clamp(G.photo.width / G.photo.height, 0.5, 2.0);
    Array.prototype.forEach.call(el.levels.children, function (b) {
      var g = gridFor(parseInt(b.dataset.target, 10), aspect);
      b.querySelector('b').textContent = String(g.rows * g.cols);
    });
  }

  function drawPreview() {
    if (!G.photo) return;
    var maxW = Math.min(560, window.innerWidth - 48);
    var maxH = Math.min(420, window.innerHeight * 0.44);
    var a = G.photo.width / G.photo.height;
    var w = maxW, h = w / a;
    if (h > maxH) { h = maxH; w = h * a; }
    var c = el.previewCv;
    c.width = Math.round(w * DPR); c.height = Math.round(h * DPR);
    c.style.width = Math.round(w) + 'px';
    c.style.height = Math.round(h) + 'px';
    var x = c.getContext('2d');
    x.drawImage(G.photo, 0, 0, c.width, c.height);
  }

  /* ============================ 盤面の組み立て ============================ */

  function gridFor(target, aspect) {
    var cols = Math.max(2, Math.round(Math.sqrt(target * aspect)));
    var rows = Math.max(2, Math.round(target / cols));
    return { rows: rows, cols: cols };
  }

  function resizeCanvas() {
    var W = Math.round(window.innerWidth), H = Math.round(window.innerHeight);
    G.world.w = W; G.world.h = H;
    cv.width = Math.round(W * DPR);
    cv.height = Math.round(H * DPR);
    cv.style.width = W + 'px';
    cv.style.height = H + 'px';
    G.bg = null;
  }

  function computeBoard(aspect) {
    var W = G.world.w, H = G.world.h;
    if (!el.hud.hidden) G.topPad = el.hud.offsetHeight + 6;
    var availH = H - G.topPad;
    var maxW = W * (W < 560 ? 0.66 : 0.56);
    var maxH = availH * 0.56;
    var bw = Math.min(maxW, maxH * aspect);
    var bh = bw / aspect;
    // 縦持ちでは盤面をやや上に。ピースが親指の届く下側に多く集まる
    var bias = H > W * 1.25 ? 0.42 : 0.5;
    G.board = {
      x: Math.round((W - bw) / 2),
      y: Math.round(G.topPad + (availH - bh) * bias),
      w: Math.round(bw),
      h: Math.round(bh)
    };
  }

  function buildPuzzle(keepSeed) {
    if (!G.photo) return;
    var aspect = clamp(G.photo.width / G.photo.height, 0.5, 2.0);
    computeBoard(aspect);

    var g = gridFor(G.target, aspect);
    G.rows = g.rows; G.cols = g.cols;
    G.cellW = G.board.w / G.cols;
    G.cellH = G.board.h / G.rows;
    G.tab = 0.29 * Math.min(G.cellW, G.cellH);
    G.pad = Math.ceil(G.tab * 1.25 + 8);
    if (!keepSeed) G.seed = (Math.random() * 0xffffffff) >>> 0;
    G.cuts = Jigsaw.makeCuts(G.rows, G.cols, G.seed);

    // ピースが小さいほど拡大して遊ぶので、そのぶん解像度を余分に持たせる
    G.texScale = Math.min(3, DPR * (Math.min(G.cellW, G.cellH) < 40 ? 1.6 : 1));

    // 盤面解像度の写真を焼く
    G.src = newCanvas(G.board.w * G.texScale, G.board.h * G.texScale);
    drawCover(G.src.getContext('2d'), G.photo, G.src.width, G.src.height);
    G.palette = pickPalette(G.src);

    bakePieces();
  }

  function bakePieces() {
    var pw = G.cellW + G.pad * 2, ph = G.cellH + G.pad * 2;
    G.grid = [];
    for (var r = 0; r < G.rows; r++) {
      for (var c = 0; c < G.cols; c++) {
        var path = Jigsaw.piecePath(G.cuts, r, c, G.cellW, G.cellH, G.tab, G.pad, G.pad);

        var tmp = newCanvas(pw * G.texScale, ph * G.texScale);
        var t = tmp.getContext('2d');
        t.scale(G.texScale, G.texScale);
        t.save();
        t.clip(path);
        t.drawImage(G.src, G.pad - c * G.cellW, G.pad - r * G.cellH, G.board.w, G.board.h);
        // 溝の落ち影 → 断面の照り の順。白を強くすると写真の上に太い線が乗って絵が読めなくなる
        t.lineWidth = 5; t.strokeStyle = 'rgba(0,0,0,.20)'; t.stroke(path);
        t.lineWidth = 1.6; t.strokeStyle = 'rgba(255,255,255,.22)'; t.stroke(path);
        t.restore();

        // 影を焼き込む（毎フレーム shadowBlur を掛けないため）
        var tex = newCanvas(pw * G.texScale, ph * G.texScale);
        var o = tex.getContext('2d');
        o.shadowColor = 'rgba(0,0,0,.42)';
        o.shadowBlur = 5 * G.texScale;
        o.shadowOffsetY = 2.4 * G.texScale;
        o.drawImage(tmp, 0, 0);

        G.grid.push({
          row: r, col: c,
          idx: r * G.cols + c,
          x: 0, y: 0,
          tx: G.board.x + c * G.cellW,
          ty: G.board.y + r * G.cellH,
          tex: tex, path: path,
          w: pw, h: ph,
          group: null, pop: 0
        });
      }
    }
    G.pieces = G.grid.slice();
    // 1枚1グループから始める
    G.groups = G.grid.map(function (p) {
      var grp = { pieces: [p], locked: false };
      p.group = grp;
      return grp;
    });
    G.left = G.grid.length;
  }

  function pieceAt(r, c) {
    if (r < 0 || c < 0 || r >= G.rows || c >= G.cols) return null;
    return G.grid[r * G.cols + c];
  }

  function pickPalette(src) {
    var s = newCanvas(6, 4);
    var x = s.getContext('2d');
    x.drawImage(src, 0, 0, 6, 4);
    var d = x.getImageData(0, 0, 6, 4).data;
    var out = [];
    for (var i = 0; i < d.length; i += 4) {
      out.push('rgb(' + d[i] + ',' + d[i + 1] + ',' + d[i + 2] + ')');
    }
    out.push('#EAE6DC', '#D9532E');
    return out;
  }

  /* ============================ ピースを散らす ============================ */

  /* 盤面のまわりの余白に、count 枚ぶんの置き場をつくる。
     間隔はピースの大きさではなく「余白の面積 ÷ 枚数」から決める。
     固定の間隔にすると、枚数が多い盤面や小さい画面で置き場が足りず、
     ピースが数枚単位で重なって取れなくなる。 */
  function scatterSlots(count) {
    var W = G.world.w, H = G.world.h, B = G.board;
    var m = G.tab * 0.8 + 6;
    var top = G.topPad;
    // 画面の縁にもタブぶんの逃げをとる。ぎりぎりに置くとタブが切れて見える
    var edge = G.tab * 1.4 + Math.min(G.cellW, G.cellH) * 0.10;
    var L = edge, R = W - edge, T = top + edge, Bo = H - edge;
    var zones = [
      { x0: L, y0: T, x1: R, y1: B.y - m },
      { x0: L, y0: B.y + B.h + m, x1: R, y1: Bo },
      { x0: L, y0: Math.max(T, B.y - m), x1: B.x - m, y1: Math.min(Bo, B.y + B.h + m) },
      { x0: B.x + B.w + m, y0: Math.max(T, B.y - m), x1: R, y1: Math.min(Bo, B.y + B.h + m) }
    ];

    var area = 0;
    zones.forEach(function (z) {
      area += Math.max(0, z.x1 - z.x0) * Math.max(0, z.y1 - z.y0);
    });
    var ar = Math.sqrt(G.cellW / G.cellH);
    var maxX = G.cellW + G.tab * 1.5, maxY = G.cellH + G.tab * 1.5;
    var minX = G.cellW * 0.66, minY = G.cellH * 0.66;
    var unit = Math.sqrt(Math.max(1, area) / Math.max(1, count) * 0.80);

    var buckets = [];
    for (var pass = 0; pass < 4; pass++) {
      var k = Math.pow(0.88, pass);
      var stepX = clamp(unit * ar * k, minX * k, maxX);
      var stepY = clamp(unit / ar * k, minY * k, maxY);
      buckets = [];
      var total = 0;
      zones.forEach(function (z) {
        var zw = z.x1 - z.x0, zh = z.y1 - z.y0;
        var nx = Math.floor(zw / stepX), ny = Math.floor(zh / stepY);
        if (nx < 1 || ny < 1) return;
        var offX = z.x0 + (zw - nx * stepX) / 2;
        var offY = z.y0 + (zh - ny * stepY) / 2;
        var b = [];
        for (var j = 0; j < ny; j++) {
          for (var i = 0; i < nx; i++) {
            b.push({ x: offX + (i + 0.5) * stepX, y: offY + (j + 0.5) * stepY });
          }
        }
        total += b.length;
        buckets.push(shuffled(b));
      });
      if (total >= count) break;
    }

    if (!buckets.length) {
      // 余白がまったく取れない画面。盤面の上に重ねて置く
      return [{ x: W / 2, y: (top + H) / 2 }];
    }
    // 帯を順ぐりに取る。まとめてシャッフルすると一部の帯だけ空になる
    var slots = [], more = true;
    for (var k = 0; more; k++) {
      more = false;
      for (var z2 = 0; z2 < buckets.length; z2++) {
        if (k < buckets[z2].length) { slots.push(buckets[z2][k]); more = true; }
      }
    }
    return slots;
  }

  function shuffled(arr, rand) {
    var a = arr.slice();
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor((rand ? rand() : Math.random()) * (i + 1));
      var t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  }

  function scatter(pieces) {
    var slots = scatterSlots(pieces.length);
    var jit = Math.min(G.cellW, G.cellH) * 0.10;
    pieces.forEach(function (p, i) {
      var s = slots[i % slots.length];
      var ring = Math.floor(i / slots.length);
      var ox = (Math.random() - 0.5) * jit * 2 + ring * jit * 1.4;
      var oy = (Math.random() - 0.5) * jit * 2 + ring * jit * 1.1;
      p.x = s.x + ox - G.cellW / 2;
      p.y = s.y + oy - G.cellH / 2;
      clampPiece(p);
    });
  }

  // ピースが画面の縁で切れないところまで戻す（タブのぶんも見えるように）
  function clampPiece(p) {
    var m = G.tab * 1.2;
    p.x = clamp(p.x, m, Math.max(m, G.world.w - G.cellW - m));
    p.y = clamp(p.y, G.topPad + m, Math.max(G.topPad + m, G.world.h - G.cellH - m));
  }

  // つながったピースはひとかたまりのまま戻す。1枚ずつ寄せるとグループが崩れる
  function clampGroup(grp) {
    if (grp.locked) return;
    var m = G.tab * 1.2;
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    grp.pieces.forEach(function (p) {
      minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + G.cellW); maxY = Math.max(maxY, p.y + G.cellH);
    });
    var dx = 0, dy = 0;
    if (minX < m) dx = m - minX;
    else if (maxX > G.world.w - m) dx = Math.max(G.world.w - m - maxX, m - minX);
    if (minY < G.topPad + m) dy = G.topPad + m - minY;
    else if (maxY > G.world.h - m) dy = Math.max(G.world.h - m - maxY, G.topPad + m - minY);
    if (dx || dy) moveGroup(grp, dx, dy);
  }

  /* ============================ 結合・スナップ ============================ */

  function moveGroup(grp, dx, dy) {
    for (var i = 0; i < grp.pieces.length; i++) {
      grp.pieces[i].x += dx;
      grp.pieces[i].y += dy;
    }
  }

  function bringToFront(grp) {
    var set = grp.pieces;
    G.pieces = G.pieces.filter(function (p) { return set.indexOf(p) < 0; }).concat(set);
  }

  function sendToBack(grp) {
    var set = grp.pieces;
    G.pieces = set.concat(G.pieces.filter(function (p) { return set.indexOf(p) < 0; }));
  }

  function tolerance() { return Math.min(G.cellW, G.cellH) * 0.20; }

  // 動かした側 grp を、隣り合う別グループに吸着させる。くっついたら true
  function tryMerge(grp) {
    var tol = tolerance();
    var dirs = [[-1, 0], [1, 0], [0, -1], [0, 1]];
    var joined = false;
    for (var i = 0; i < grp.pieces.length; i++) {
      var p = grp.pieces[i];
      for (var d = 0; d < 4; d++) {
        var q = pieceAt(p.row + dirs[d][0], p.col + dirs[d][1]);
        if (!q || q.group === p.group) continue;
        var wantX = p.x + dirs[d][1] * G.cellW;
        var wantY = p.y + dirs[d][0] * G.cellH;
        if (Math.hypot(q.x - wantX, q.y - wantY) > tol) continue;

        var a = p.group, b = q.group;
        if (b.locked && !a.locked) {
          moveGroup(a, (q.x + dirs[d][1] * -G.cellW) - p.x, (q.y + dirs[d][0] * -G.cellH) - p.y);
        } else {
          moveGroup(b, wantX - q.x, wantY - q.y);
        }
        absorb(a, b);
        joined = true;
        grp = p.group;
        i = -1; // 併合後は最初から見直す
        break;
      }
    }
    return joined;
  }

  function absorb(a, b) {
    if (a === b) return;
    var locked = a.locked || b.locked;
    b.pieces.forEach(function (p) { p.group = a; a.pieces.push(p); });
    b.pieces = [];
    a.locked = locked;
    G.groups = G.groups.filter(function (g) { return g.pieces.length > 0; });
    if (locked) lockGroup(a);
  }

  function lockGroup(grp) {
    grp.locked = true;
    grp.pieces.forEach(function (p) {
      p.x = p.tx; p.y = p.ty;
      if (p.pop <= 0) p.pop = 1;
    });
    sendToBack(grp);
  }

  // 正しい位置の近くに置かれたら盤面に固定
  function trySnapToBoard(grp) {
    if (grp.locked) return false;
    var tol = tolerance();
    for (var i = 0; i < grp.pieces.length; i++) {
      var p = grp.pieces[i];
      if (Math.hypot(p.x - p.tx, p.y - p.ty) <= tol) {
        moveGroup(grp, p.tx - p.x, p.ty - p.y);
        lockGroup(grp);
        return true;
      }
    }
    return false;
  }

  function settle(grp) {
    var lockedNow = trySnapToBoard(grp);
    var joined = false;
    var guard = 0;
    while (tryMerge(grp.pieces[0].group) && guard++ < 40) joined = true;
    grp = grp.pieces[0].group;
    if (!grp.locked && trySnapToBoard(grp)) lockedNow = true;
    while (tryMerge(grp.pieces[0].group) && guard++ < 60) joined = true;

    if (lockedNow) sndLock();
    else if (joined) sndJoin();

    if (joined || lockedNow) {
      grp.pieces[0].group.pieces.forEach(function (p) { if (p.pop <= 0) p.pop = 1; });
    }

    updateLeft();
    checkSolved();
  }

  function updateLeft() {
    var n = 0;
    for (var i = 0; i < G.pieces.length; i++) if (!G.pieces[i].group.locked) n++;
    G.left = n;
    el.statLeft.textContent = String(n);
  }

  function checkSolved() {
    if (G.solved || G.left > 0) return;
    G.solved = true;
    G.running = false;
    G.flash = 1;
    burst();
    sndClear();
    setTimeout(showDone, 1500);
  }

  /* ============================ 見え方（拡大と移動） ============================
     ピース数を増やすと1枚が小さくなって指で掴めない。盤面を広げるのではなく
     見る側を拡大する。world 座標はそのままで、描画と入力だけを変換する。 */

  var MIN_S = 1, MAX_S = 3.4;

  function clampView() {
    var v = G.view;
    v.s = clamp(v.s, MIN_S, MAX_S);
    v.ox = clamp(v.ox, G.world.w - G.world.w * v.s, 0);
    v.oy = clamp(v.oy, G.world.h - G.world.h * v.s, 0);
  }

  // 画面上の (sx,sy) を動かさないまま倍率を変える
  function zoomAt(sx, sy, ns) {
    var v = G.view;
    ns = clamp(ns, MIN_S, MAX_S);
    var wx = (sx - v.ox) / v.s, wy = (sy - v.oy) / v.s;
    v.s = ns;
    v.ox = sx - wx * ns;
    v.oy = sy - wy * ns;
    clampView();
  }

  function resetView() { G.view.s = 1; G.view.ox = 0; G.view.oy = 0; }

  /* ============================ 入力 ============================ */

  var pointers = {};
  var activeId = null, panId = null, panFrom = null, pinch = null;
  var lastTapAt = 0, lastTapPt = null;

  function screenPt(ev) {
    var r = cv.getBoundingClientRect();
    return { x: ev.clientX - r.left, y: ev.clientY - r.top };
  }

  function worldOf(sp) {
    return { x: (sp.x - G.view.ox) / G.view.s, y: (sp.y - G.view.oy) / G.view.s };
  }

  function pointerIds() { return Object.keys(pointers); }

  function hitPiece(wx, wy) {
    for (var i = G.pieces.length - 1; i >= 0; i--) {
      var p = G.pieces[i];
      if (p.group.locked) continue;
      var lx = wx - (p.x - G.pad), ly = wy - (p.y - G.pad);
      if (lx < 0 || ly < 0 || lx > p.w || ly > p.h) continue;
      if (hitCtx.isPointInPath(p.path, lx, ly)) return p;
    }
    return null;
  }

  function startPinch() {
    var ids = pointerIds();
    if (ids.length < 2) return;
    var a = pointers[ids[0]], b = pointers[ids[1]];
    pinch = {
      d0: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      s0: G.view.s,
      cx: (a.x + b.x) / 2,
      cy: (a.y + b.y) / 2,
      ox0: G.view.ox,
      oy0: G.view.oy
    };
  }

  function updatePinch() {
    var ids = pointerIds();
    if (ids.length < 2 || !pinch) return;
    var a = pointers[ids[0]], b = pointers[ids[1]];
    var d = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
    var cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
    // 2本指の移動ぶんだけ先にずらしてから、中心を保ったまま拡大する
    G.view.ox = pinch.ox0 + (cx - pinch.cx);
    G.view.oy = pinch.oy0 + (cy - pinch.cy);
    G.view.s = pinch.s0;
    zoomAt(cx, cy, pinch.s0 * (d / pinch.d0));
  }

  function dragTo(sp) {
    if (!G.drag) return;
    var w = worldOf(sp);
    var lead = G.drag.lead;
    moveGroup(G.drag.grp, (w.x - G.drag.ox) - lead.x, (w.y - G.drag.oy) - lead.y);
  }

  function endDrag(doSettle) {
    activeId = null;
    if (!G.drag) return;
    var grp = G.drag.grp;
    G.drag = null;
    clampGroup(grp);
    if (doSettle) settle(grp);
  }

  // 拡大中に画面の端までピースを持っていくと、盤面の方が寄ってくる
  function edgePan() {
    if (!G.drag || activeId === null || G.view.s <= 1.001) return;
    var sp = pointers[activeId];
    if (!sp) return;
    var m = 64, spd = 10, dx = 0, dy = 0;
    if (sp.x < m) dx = (m - sp.x) / m * spd;
    else if (sp.x > G.world.w - m) dx = -(sp.x - (G.world.w - m)) / m * spd;
    if (sp.y < G.topPad + m) dy = ((G.topPad + m) - sp.y) / m * spd;
    else if (sp.y > G.world.h - m) dy = -(sp.y - (G.world.h - m)) / m * spd;
    if (!dx && !dy) return;
    var ox0 = G.view.ox, oy0 = G.view.oy;
    G.view.ox += dx; G.view.oy += dy;
    clampView();
    if (G.view.ox !== ox0 || G.view.oy !== oy0) dragTo(sp);
  }

  function onDown(ev) {
    if (G.mode !== 'play' || G.solved) return;
    var sp = screenPt(ev);
    pointers[ev.pointerId] = sp;
    if (cv.setPointerCapture) { try { cv.setPointerCapture(ev.pointerId); } catch (e) {} }

    var ids = pointerIds();
    if (ids.length === 2) {
      endDrag(false);           // 2本目が来たら拡大に切り替える
      panId = null;
      startPinch();
      ev.preventDefault();
      return;
    }
    if (ids.length > 2) { ev.preventDefault(); return; }

    var w = worldOf(sp);
    var p = hitPiece(w.x, w.y);
    if (p) {
      activeId = ev.pointerId;
      G.drag = { grp: p.group, ox: w.x - p.x, oy: w.y - p.y, lead: p, moved: false };
      bringToFront(p.group);
      if (!G.running && !G.solved) { G.running = true; G.t0 = performance.now() - G.elapsed; }
    } else {
      panId = ev.pointerId;
      panFrom = { x: sp.x, y: sp.y, ox: G.view.ox, oy: G.view.oy };
    }
    audio();
    ev.preventDefault();
  }

  function onMove(ev) {
    if (!(ev.pointerId in pointers)) return;
    var sp = screenPt(ev);
    pointers[ev.pointerId] = sp;

    if (pinch) { updatePinch(); ev.preventDefault(); return; }

    if (ev.pointerId === activeId && G.drag) {
      dragTo(sp);
      G.drag.moved = true;
    } else if (ev.pointerId === panId && panFrom) {
      G.view.ox = panFrom.ox + (sp.x - panFrom.x);
      G.view.oy = panFrom.oy + (sp.y - panFrom.y);
      clampView();
    }
    ev.preventDefault();
  }

  function onUp(ev) {
    var sp = pointers[ev.pointerId];
    delete pointers[ev.pointerId];
    if (pinch && pointerIds().length < 2) { pinch = null; panId = null; }

    if (ev.pointerId === activeId) {
      var wasDrag = G.drag && G.drag.moved;
      endDrag(true);
      if (!wasDrag && sp) tapped(sp);
    } else if (ev.pointerId === panId) {
      panId = null;
      var far = panFrom && Math.hypot(sp.x - panFrom.x, sp.y - panFrom.y) > 10;
      if (!far && sp) tapped(sp);
    }
  }

  // 二度叩きで拡大／等倍に戻す
  function tapped(sp) {
    var now = performance.now();
    if (lastTapPt && now - lastTapAt < 330 && Math.hypot(sp.x - lastTapPt.x, sp.y - lastTapPt.y) < 32) {
      zoomAt(sp.x, sp.y, G.view.s > 1.4 ? 1 : 2.2);
      lastTapAt = 0; lastTapPt = null;
      return;
    }
    lastTapAt = now; lastTapPt = sp;
  }

  cv.addEventListener('pointerdown', onDown);
  cv.addEventListener('pointermove', onMove);
  cv.addEventListener('pointerup', onUp);
  cv.addEventListener('pointercancel', onUp);
  cv.addEventListener('wheel', function (e) {
    if (G.mode !== 'play') return;
    e.preventDefault();
    var sp = screenPt(e);
    zoomAt(sp.x, sp.y, G.view.s * Math.exp(-e.deltaY * 0.0016));
  }, { passive: false });
  window.addEventListener('contextmenu', function (e) {
    if (G.mode === 'play') e.preventDefault();
  });

  /* ============================ 演出 ============================ */

  function burst() {
    if (REDUCE) return;
    var B = G.board;
    for (var i = 0; i < 130; i++) {
      G.confetti.push({
        x: B.x + Math.random() * B.w,
        y: B.y + B.h * 0.5 + (Math.random() - 0.5) * B.h * 0.3,
        vx: (Math.random() - 0.5) * 11,
        vy: -6 - Math.random() * 9,
        w: 5 + Math.random() * 7,
        h: 3 + Math.random() * 5,
        rot: Math.random() * Math.PI,
        vr: (Math.random() - 0.5) * 0.3,
        c: G.palette[(Math.random() * G.palette.length) | 0],
        life: 150 + Math.random() * 70
      });
    }
  }

  function makeAmbient() {
    G.ambient = [];
    var rand = Jigsaw.makeRandom(20260809);
    var cuts = Jigsaw.makeCuts(2, 2, 4242);
    // 3x3 の枠に散らす。完全な乱数だと片側に寄って背景が空く
    var cells = [];
    for (var gy = 0; gy < 3; gy++) for (var gx = 0; gx < 3; gx++) {
      if (gx === 1 && gy === 1) continue; // 中央はロゴとボタンの場所なので空けておく
      cells.push([gx, gy]);
    }
    cells = shuffled(cells, rand).slice(0, 7);
    for (var i = 0; i < cells.length; i++) {
      var s = 70 + rand() * 120;
      G.ambient.push({
        path: Jigsaw.piecePath(cuts, rand() < 0.5 ? 0 : 1, rand() < 0.5 ? 0 : 1, s, s, s * 0.29, 0, 0),
        s: s,
        x: (cells[i][0] + 0.15 + rand() * 0.7) * G.world.w / 3,
        y: (cells[i][1] + 0.15 + rand() * 0.7) * G.world.h / 3,
        vx: (rand() - 0.5) * 0.22,
        vy: (rand() - 0.5) * 0.18,
        rot: rand() * Math.PI * 2,
        vr: (rand() - 0.5) * 0.0022,
        a: 0.05 + rand() * 0.05
      });
    }
  }

  /* ============================ ループ ============================ */

  var acc = 0, last = 0, tick = 0;

  function update() {
    tick++;
    var i, p;

    edgePan();

    for (i = 0; i < G.pieces.length; i++) {
      p = G.pieces[i];
      if (p.pop > 0) p.pop = Math.max(0, p.pop - 0.055);
    }

    if (G.flash > 0) G.flash = Math.max(0, G.flash - 0.035);
    if (G.solved && G.solveFade < 1) G.solveFade = Math.min(1, G.solveFade + 0.012);

    for (i = G.confetti.length - 1; i >= 0; i--) {
      var f = G.confetti[i];
      f.vy += 0.34;
      f.vx *= 0.994;
      f.x += f.vx; f.y += f.vy; f.rot += f.vr;
      f.life--;
      if (f.life <= 0 || f.y > G.world.h + 60) G.confetti.splice(i, 1);
    }

    if (G.mode === 'home' && !REDUCE) {
      for (i = 0; i < G.ambient.length; i++) {
        var a = G.ambient[i];
        a.x += a.vx; a.y += a.vy; a.rot += a.vr;
        if (a.x < -a.s * 1.5) a.x = G.world.w + a.s;
        if (a.x > G.world.w + a.s * 1.5) a.x = -a.s;
        if (a.y < -a.s * 1.5) a.y = G.world.h + a.s;
        if (a.y > G.world.h + a.s * 1.5) a.y = -a.s;
      }
    }

    if (G.running && tick % 30 === 0) {
      G.elapsed = performance.now() - G.t0;
      el.statTime.textContent = fmtTime(G.elapsed / 1000);
    }
  }

  function buildBg() {
    var W = G.world.w, H = G.world.h;
    var c = newCanvas(W * DPR, H * DPR);
    var x = c.getContext('2d');
    x.scale(DPR, DPR);

    var g = x.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, '#18221E');
    g.addColorStop(0.55, '#141D1A');
    g.addColorStop(1, '#0F1613');
    x.fillStyle = g; x.fillRect(0, 0, W, H);

    // フェルトの粒
    var n = newCanvas(160, 160);
    var nx = n.getContext('2d');
    var d = nx.createImageData(160, 160);
    for (var i = 0; i < d.data.length; i += 4) {
      var v = 200 + Math.random() * 55;
      d.data[i] = d.data[i + 1] = d.data[i + 2] = v;
      d.data[i + 3] = Math.random() * 22;
    }
    nx.putImageData(d, 0, 0);
    x.globalAlpha = 0.55;
    x.fillStyle = x.createPattern(n, 'repeat');
    x.fillRect(0, 0, W, H);
    x.globalAlpha = 1;

    var vig = x.createRadialGradient(W / 2, H * 0.45, Math.min(W, H) * 0.2, W / 2, H * 0.5, Math.max(W, H) * 0.78);
    vig.addColorStop(0, 'rgba(0,0,0,0)');
    vig.addColorStop(1, 'rgba(0,0,0,.40)');
    x.fillStyle = vig; x.fillRect(0, 0, W, H);

    G.bg = c;
  }

  function draw() {
    var W = G.world.w, H = G.world.h;
    if (!G.bg) buildBg();

    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(G.bg, 0, 0, W, H);

    if (G.mode === 'home') {
      ctx.save();
      ctx.strokeStyle = '#EAE6DC';
      ctx.lineWidth = 1.2;
      for (var i = 0; i < G.ambient.length; i++) {
        var a = G.ambient[i];
        ctx.globalAlpha = a.a;
        ctx.save();
        ctx.translate(a.x, a.y);
        ctx.rotate(a.rot);
        ctx.translate(-a.s / 2, -a.s / 2);
        ctx.stroke(a.path);
        ctx.restore();
      }
      ctx.restore();
      return;
    }

    if (!G.pieces.length) return;
    var B = G.board;

    // ここから先は拡大・移動した座標系で描く（背景は画面に貼りついたまま）
    var v = G.view;
    ctx.setTransform(DPR * v.s, 0, 0, DPR * v.s, DPR * v.ox, DPR * v.oy);

    // 完成したら下から出る成績パネルに写真が隠れないよう、盤面を上へ寄せる
    var shift = 0;
    if (G.solveFade > 0) {
      var e = 1 - Math.pow(1 - G.solveFade, 3);
      shift = e * Math.min(140, G.world.h * 0.15);
      ctx.save();
      ctx.translate(0, -shift);
    }

    /* 盤面。下絵を出さないぶん、ただの黒い穴に見えないよう
       掘り込んだ台として見せる（内側に落ち影、縁に薄い照り、四隅に印） */
    ctx.save();
    ctx.fillStyle = 'rgba(0,0,0,.34)';
    ctx.fillRect(B.x, B.y, B.w, B.h);
    if (G.hint && !G.solved) {
      ctx.globalAlpha = 0.26;
      ctx.drawImage(G.src, B.x, B.y, B.w, B.h);
      ctx.globalAlpha = 1;
    }
    ctx.beginPath();
    ctx.rect(B.x, B.y, B.w, B.h);
    ctx.clip();
    ctx.lineWidth = 16;
    ctx.strokeStyle = 'rgba(0,0,0,.30)';
    ctx.strokeRect(B.x, B.y, B.w, B.h);
    ctx.lineWidth = 5;
    ctx.strokeStyle = 'rgba(0,0,0,.24)';
    ctx.strokeRect(B.x, B.y, B.w, B.h);
    ctx.restore();

    ctx.save();
    ctx.strokeStyle = 'rgba(234,230,220,.20)';
    ctx.lineWidth = 1;
    ctx.strokeRect(B.x + 0.5, B.y + 0.5, B.w - 1, B.h - 1);
    if (!G.solved) {
      var mk = Math.min(22, Math.min(B.w, B.h) * 0.07);
      ctx.strokeStyle = 'rgba(234,230,220,.34)';
      ctx.lineWidth = 1.5;
      var q = 7;
      [[B.x + q, B.y + q, 1, 1], [B.x + B.w - q, B.y + q, -1, 1],
       [B.x + q, B.y + B.h - q, 1, -1], [B.x + B.w - q, B.y + B.h - q, -1, -1]]
        .forEach(function (k) {
          ctx.beginPath();
          ctx.moveTo(k[0] + k[2] * mk, k[1]);
          ctx.lineTo(k[0], k[1]);
          ctx.lineTo(k[0], k[1] + k[3] * mk);
          ctx.stroke();
        });
    }
    ctx.restore();

    var dragGrp = G.drag ? G.drag.grp : null;

    // 手を離せばはまる位置に来たか
    var willDrop = false;
    if (dragGrp && !dragGrp.locked) {
      var tol = tolerance();
      for (var n = 0; n < dragGrp.pieces.length; n++) {
        var np = dragGrp.pieces[n];
        if (Math.hypot(np.x - np.tx, np.y - np.ty) <= tol) { willDrop = true; break; }
      }
    }
    // 落ちる先の塗りはピースの下に敷く
    if (willDrop) {
      ctx.save();
      ctx.fillStyle = 'rgba(217,83,46,.24)';
      for (var t2 = 0; t2 < dragGrp.pieces.length; t2++) {
        ctx.fillRect(dragGrp.pieces[t2].tx, dragGrp.pieces[t2].ty, G.cellW, G.cellH);
      }
      ctx.restore();
    }

    for (var k = 0; k < G.pieces.length; k++) {
      var p = G.pieces[k];
      if (dragGrp && p.group === dragGrp) continue;
      drawPiece(p, 1);
    }

    if (dragGrp) {
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,.5)';
      ctx.shadowBlur = 16;
      ctx.shadowOffsetY = 10;
      for (var j = 0; j < dragGrp.pieces.length; j++) drawPiece(dragGrp.pieces[j], 1.02);
      ctx.restore();
    }

    // 枠はピースの上。位置がぴったり重なっていても「はまる」と分かるように
    if (willDrop) {
      ctx.save();
      ctx.strokeStyle = 'rgba(232,120,80,.9)';
      ctx.lineWidth = 2;
      for (var t3 = 0; t3 < dragGrp.pieces.length; t3++) {
        var wp = dragGrp.pieces[t3];
        ctx.strokeRect(wp.tx + 1, wp.ty + 1, G.cellW - 2, G.cellH - 2);
      }
      ctx.restore();
    }

    // 完成したら継ぎ目を消して1枚の写真に戻す
    if (G.solveFade > 0) {
      ctx.save();
      ctx.globalAlpha = G.solveFade;
      ctx.drawImage(G.src, B.x, B.y, B.w, B.h);
      ctx.restore();
      ctx.restore(); // 盤面の持ち上げを戻す
    }

    if (G.confetti.length) {
      for (var f = 0; f < G.confetti.length; f++) {
        var q = G.confetti[f];
        ctx.save();
        ctx.translate(q.x, q.y);
        ctx.rotate(q.rot);
        ctx.fillStyle = q.c;
        ctx.globalAlpha = Math.min(1, q.life / 45);
        ctx.fillRect(-q.w / 2, -q.h / 2, q.w, q.h);
        ctx.restore();
      }
    }

    // 閃光は画面いっぱいに出したいので変換を戻す
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);

    // 完成の閃光。全面ベタ塗りだと写真が白飛びするので盤面から広がる光にする
    if (G.flash > 0) {
      var cx = (B.x + B.w / 2) * v.s + v.ox;
      var cy = (B.y + B.h / 2 - shift) * v.s + v.oy;
      var rr = Math.max(B.w, B.h) * v.s * (0.5 + (1 - G.flash) * 0.9);
      var gr = ctx.createRadialGradient(cx, cy, 0, cx, cy, rr);
      gr.addColorStop(0, 'rgba(255,243,220,' + (G.flash * 0.34).toFixed(3) + ')');
      gr.addColorStop(0.6, 'rgba(255,231,190,' + (G.flash * 0.16).toFixed(3) + ')');
      gr.addColorStop(1, 'rgba(255,231,190,0)');
      ctx.save();
      ctx.fillStyle = gr;
      ctx.fillRect(0, 0, W, H);
      ctx.restore();
    }
  }

  function drawPiece(p, scale) {
    var w = p.w, h = p.h;
    var dx = p.x - G.pad, dy = p.y - G.pad;
    if (scale !== 1) {
      var cx = p.x + G.cellW / 2, cy = p.y + G.cellH / 2;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(scale, scale);
      ctx.translate(-cx, -cy);
      ctx.drawImage(p.tex, dx, dy, w, h);
      ctx.restore();
    } else {
      ctx.drawImage(p.tex, dx, dy, w, h);
    }
    if (p.pop > 0) {
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = p.pop * 0.42;
      ctx.drawImage(p.tex, dx, dy, w, h);
      ctx.restore();
    }
  }

  function loop(now) {
    requestAnimationFrame(loop);
    if (!last) last = now;
    var dt = now - last;
    last = now;
    if (dt > 250) dt = 250;
    acc += dt;
    var guard = 0;
    while (acc >= STEP && guard++ < 8) { update(); acc -= STEP; }
    if (acc > STEP * 8) acc = 0;
    draw();
  }

  /* ============================ ゲーム進行 ============================ */

  function startGame(keepSeed) {
    showScreen('play');
    resizeCanvas();
    resetView();
    pointers = {}; activeId = null; panId = null; pinch = null; G.drag = null;
    buildPuzzle(keepSeed);
    scatter(G.pieces);
    G.elapsed = 0; G.t0 = performance.now(); G.running = false;
    G.solved = false; G.solveFade = 0; G.confetti.length = 0; G.flash = 0;
    el.statTime.textContent = '0:00';
    updateLeft();
    hintZoomOnce();
  }

  // 拡大できることに気づかないと細かいピースが掴めない。最初の一度だけ知らせる
  function hintZoomOnce() {
    if (G.grid.length < 40) return;
    var k = 'genzo.zoomTold';
    try {
      if (localStorage.getItem(k)) return;
      localStorage.setItem(k, '1');
    } catch (e) {}
    var touch = ('ontouchstart' in window) || navigator.maxTouchPoints > 0;
    toast(touch ? '二本指を広げるか、二度叩くと拡大できます'
                : 'ホイールか、二度押しで拡大できます');
  }

  function bestKey() { return 'genzo.best.' + G.grid.length; }

  function showDone() {
    var sec = G.elapsed / 1000;
    el.doneTime.textContent = fmtTime(sec);
    el.donePieces.textContent = String(G.grid.length);
    var prev = 0;
    try { prev = parseFloat(localStorage.getItem(bestKey()) || '0') || 0; } catch (e) {}
    var isNew = !prev || sec < prev;
    if (isNew) {
      try { localStorage.setItem(bestKey(), String(Math.round(sec))); } catch (e) {}
    }
    el.doneBest.textContent = fmtTime(isNew ? sec : prev);
    // 初回は同じ数字が2つ並ぶだけなので出さない
    $('doneBestWrap').hidden = !prev;
    el.doneNew.hidden = !isNew || !prev;
    showScreen('done');
  }

  /* ============================ 画面リサイズ ============================ */

  function snapshot() {
    var B = G.board;
    return G.groups.map(function (g) {
      var rep = g.pieces[0];
      return {
        locked: g.locked,
        members: g.pieces.map(function (p) { return p.row * G.cols + p.col; }),
        rep: rep.row * G.cols + rep.col,
        nx: (rep.x - B.x) / B.w,
        ny: (rep.y - B.y) / B.h
      };
    });
  }

  function restore(snap) {
    var B = G.board;
    G.groups = [];
    snap.forEach(function (s) {
      var grp = { pieces: [], locked: s.locked };
      s.members.forEach(function (idx) {
        var p = G.grid[idx];
        p.group = grp;
        grp.pieces.push(p);
      });
      var rep = G.grid[s.rep];
      var rx = B.x + s.nx * B.w, ry = B.y + s.ny * B.h;
      grp.pieces.forEach(function (p) {
        p.x = rx + (p.col - rep.col) * G.cellW;
        p.y = ry + (p.row - rep.row) * G.cellH;
      });
      if (grp.locked) {
        grp.pieces.forEach(function (p) { p.x = p.tx; p.y = p.ty; });
      } else {
        clampGroup(grp);
      }
      G.groups.push(grp);
    });
    G.groups.forEach(function (g) { if (g.locked) sendToBack(g); });
    updateLeft();
  }

  var resizeTimer = 0;
  function onResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      var W = Math.round(window.innerWidth), H = Math.round(window.innerHeight);
      if (W === G.world.w && H === G.world.h) return;

      /* スマホのアドレスバーの出入りでも resize は飛んでくる。
         そのたびに切り直すとピースが動いて游びが途切れるので、
         高さのわずかな変化ではキャンバスの寸法だけ合わせる。 */
      var minor = W === G.world.w && Math.abs(H - G.world.h) < G.world.h * 0.14;
      if (minor && G.pieces.length) {
        resizeCanvas();
        clampView();
        G.groups.forEach(clampGroup); // 縮んだぶんで隠れたピースだけ戻す
        return;
      }

      if (G.mode === 'play' || G.mode === 'done') {
        var snap = snapshot();
        pointers = {}; activeId = null; panId = null; pinch = null; G.drag = null;
        resizeCanvas();
        resetView();
        buildPuzzle(true);
        restore(snap);
      } else {
        resizeCanvas();
        makeAmbient();
      }
      if (G.mode === 'setup') drawPreview();
    }, 220);
  }
  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', onResize);

  /* ============================ UI 配線 ============================ */

  el.btnCamera.addEventListener('click', function () { audio(); openCamera(); });
  el.btnPick.addEventListener('click', function () { audio(); el.filePick.click(); });
  el.filePick.addEventListener('change', function (e) {
    var f = e.target.files && e.target.files[0];
    loadFile(f);
    e.target.value = '';
  });
  el.btnDemo.addEventListener('click', function () {
    audio();
    G.photo = makeDemoPhoto();
    openSetup();
  });

  el.btnCamClose.addEventListener('click', function () { showScreen('home'); });
  el.btnCamPick.addEventListener('click', function () { el.filePick.click(); });
  el.btnShoot.addEventListener('click', shoot);
  el.btnCamFlip.addEventListener('click', function () {
    facing = facing === 'environment' ? 'user' : 'environment';
    startCamera();
  });

  el.levels.addEventListener('click', function (e) {
    var b = e.target.closest('.level');
    if (!b) return;
    Array.prototype.forEach.call(el.levels.children, function (c) { c.classList.toggle('is-on', c === b); });
    G.target = parseInt(b.dataset.target, 10) || 30;
  });
  el.btnRedo.addEventListener('click', function () { showScreen('home'); });
  el.btnStart.addEventListener('click', function () { startGame(false); });

  el.btnQuit.addEventListener('click', function () {
    G.running = false;
    G.pieces = []; G.grid = []; G.groups = [];
    pointers = {}; activeId = null; panId = null; pinch = null; G.drag = null;
    resetView();
    showScreen('home');
  });
  el.btnHint.addEventListener('click', function () {
    G.hint = !G.hint;
    el.btnHint.setAttribute('aria-pressed', String(G.hint));
  });
  el.btnSound.addEventListener('click', function () {
    G.sound = !G.sound;
    el.btnSound.setAttribute('aria-pressed', String(G.sound));
    if (G.sound) audio();
  });
  el.btnTidy.addEventListener('click', function () {
    if (G.mode !== 'play') return;
    var loose = G.pieces.filter(function (p) { return !p.group.locked && p.group.pieces.length === 1; });
    scatter(shuffled(loose));
  });

  el.btnAgain.addEventListener('click', function () { startGame(false); });
  el.btnOther.addEventListener('click', function () {
    G.pieces = []; G.grid = []; G.groups = [];
    showScreen('home');
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && G.mode === 'play') el.btnQuit.click();
  });

  /* ============================ 起動 ============================ */

  resizeCanvas();
  makeAmbient();
  showScreen('home');
  requestAnimationFrame(loop);

  // 検証用（外部から状態を覗く）
  window.__genzo = G;
  window.__genzoApi = {
    startWithPhoto: function (canvasOrImg, target) {
      G.photo = canvasOrImg;
      G.target = target || 30;
      startGame(false);
    },
    demoPhoto: makeDemoPhoto,
    solveAll: function () {
      G.groups.forEach(function (g) { g.locked = false; });
      G.pieces.forEach(function (p) { p.x = p.tx; p.y = p.ty; });
      var first = G.pieces[0].group;
      G.pieces.forEach(function (p) { if (p.group !== first) absorb(first, p.group); });
      lockGroup(first);
      updateLeft();
      checkSolved();
    }
  };
})();
