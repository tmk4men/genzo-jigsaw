/* ジグソーの切り口をつくる。
   エッジは「隣り合う2枚が共有する1本の曲線」として定義し、
   一方のピースは正順、もう一方は逆順にたどる。こうしないと必ず隙間か重なりが出る。 */
(function (global) {
  'use strict';

  // xorshift。同じ写真・同じピース数なら同じ切り口になるように種を持たせる
  function makeRandom(seed) {
    var s = (seed >>> 0) || 0x9e3779b9;
    return function () {
      s ^= s << 13; s >>>= 0;
      s ^= s >>> 17;
      s ^= s << 5; s >>>= 0;
      return s / 4294967296;
    };
  }

  // 1本ぶんの揺らぎ。凸凹の向き・頭の位置・大きさを少しずつずらして手切り感を出す
  function makeEdge(rand) {
    return {
      dir: rand() < 0.5 ? -1 : 1,
      shift: (rand() - 0.5) * 0.07,
      hi: 0.90 + rand() * 0.24,
      wd: 0.92 + rand() * 0.18
    };
  }

  /* 端点 (x0,y0)→(x1,y1) を結ぶ曲線の制御点列を返す。
     戻り値は [始点, c1,c2,終点, c1,c2,終点, ...] の平坦な [x,y] 配列。
     edge が null なら外周＝直線。tab はタブの高さ(px)。 */
  function edgePoints(x0, y0, x1, y1, edge, tab) {
    var dx = x1 - x0, dy = y1 - y0;
    var L = Math.sqrt(dx * dx + dy * dy);
    var ux = dx / L, uy = dy / L;
    var nx = -uy, ny = ux;

    // 直線上の点
    function E(a) { return [x0 + ux * a * L, y0 + uy * a * L]; }

    if (!edge) {
      return [E(0), E(0.25), E(0.5), E(1)];
    }

    var s = edge.shift, w = edge.wd, h = edge.hi * edge.dir * tab;
    // タブ側の点。a は 0..1（辺に沿う）、b は 0..1（法線方向の張り出し）
    function T(a, b) {
      var aa = 0.5 + (a - 0.5) * w + s;
      return [x0 + ux * aa * L + nx * b * h, y0 + uy * aa * L + ny * b * h];
    }

    // 首を太めに、頭は高さと同じくらいの丸みに寄せる（細すぎると風船に見える）
    return [
      E(0),
      E(0.16), E(0.31), T(0.425, 0),
      T(0.385, 0.34), T(0.305, 0.94), T(0.50, 1.00),
      T(0.695, 0.94), T(0.615, 0.34), T(0.575, 0),
      E(0.69), E(0.84), E(1)
    ];
  }

  // 制御点列を Path2D に流す。first なら moveTo から始める
  function feed(path, pts, reversed, first) {
    var i;
    if (!reversed) {
      if (first) path.moveTo(pts[0][0], pts[0][1]);
      for (i = 1; i < pts.length; i += 3) {
        path.bezierCurveTo(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], pts[i + 2][0], pts[i + 2][1]);
      }
    } else {
      var n = pts.length - 1;
      if (first) path.moveTo(pts[n][0], pts[n][1]);
      for (i = n - 1; i > 0; i -= 3) {
        path.bezierCurveTo(pts[i][0], pts[i][1], pts[i - 1][0], pts[i - 1][1], pts[i - 2][0], pts[i - 2][1]);
      }
    }
  }

  /* 盤面ぜんぶの切り口をつくる。
     h[r][c] : 行 r（0..rows）の水平エッジ。左→右が正順
     v[r][c] : 列 c（0..cols）の垂直エッジ。上→下が正順
     外周は null（直線） */
  function makeCuts(rows, cols, seed) {
    var rand = makeRandom(seed);
    var h = [], v = [], r, c, row;
    for (r = 0; r <= rows; r++) {
      row = [];
      for (c = 0; c < cols; c++) row.push(r === 0 || r === rows ? null : makeEdge(rand));
      h.push(row);
    }
    for (r = 0; r < rows; r++) {
      row = [];
      for (c = 0; c <= cols; c++) row.push(c === 0 || c === cols ? null : makeEdge(rand));
      v.push(row);
    }
    return { h: h, v: v };
  }

  /* 1枚ぶんの輪郭。ox,oy はテクスチャ内でのセル左上の座標 */
  function piecePath(cuts, r, c, cw, ch, tab, ox, oy) {
    var p = new Path2D();
    var x0 = ox, y0 = oy, x1 = ox + cw, y1 = oy + ch;

    // 上：左→右（正順）
    feed(p, edgePoints(x0, y0, x1, y0, cuts.h[r][c], tab), false, true);
    // 右：上→下（正順）
    feed(p, edgePoints(x1, y0, x1, y1, cuts.v[r][c + 1], tab), false, false);
    // 下：右→左（＝下の行の上辺を逆順に）
    feed(p, edgePoints(x0, y1, x1, y1, cuts.h[r + 1][c], tab), true, false);
    // 左：下→上（＝左の列の右辺を逆順に）
    feed(p, edgePoints(x0, y0, x0, y1, cuts.v[r][c], tab), true, false);

    p.closePath();
    return p;
  }

  global.Jigsaw = {
    makeRandom: makeRandom,
    makeCuts: makeCuts,
    piecePath: piecePath
  };
})(window);
