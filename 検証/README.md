# 検証

報告の前に自分で壊すための一式。スクリーンショットだけでは気づけない失敗
（ピースが重なって取り出せない、拡大中に座標がずれる、写真が描かれていない）を
数値で捕まえる。

## 使い方

依存はこの2つだけ。どこか作業用のフォルダで入れて、そこから実行する。

```
npm i puppeteer-core playwright-core
```

Chrome は `C:\Program Files\Google\Chrome\Application\chrome.exe` を直接使う。
WebKit（iOS Safari 相当）は Playwright が入れたブラウザ本体を使う。
`%USERPROFILE%\AppData\Local\ms-playwright\` にある `webkit-****` の版番号を
`webkit.js` の `WK` に合わせること。

ローカルで動かすときは、まずこのプロジェクトの直上でサーバーを立てる。

```
python -m http.server 8765 --bind 127.0.0.1
```

| ファイル | 見るもの |
|---|---|
| `verify.js` | Chrome。実操作で最後まで解く通し、盤面の配置、拡大と移動、リサイズ、極端な縦横比、fps |
| `webkit.js` | WebKit。iPhone 相当の崩れ、タッチのドラッグ、カメラ不可時の逃げ道。OGP画像も焼く |
| `live.js` | 公開先をそのまま叩く。`GENZO_URL` に URL を入れて実行する |
| `review-prompt.md` | 別のモデルにUIを批評させるときの依頼文（制約を必ず書く） |

## 引っかかった所

- 後から開いたページがアクティブになると、前のページの `requestAnimationFrame` が
  止まる。fps を測る前に `bringToFront()` を呼ぶ
- ドラッグ中のハイライトを画素で確かめるときは、掴んでいるピースに覆われない場所を測る
- 拡大できるようになってからは、world 座標を必ず `view` を通して画面座標に直す
