# Noise Dashboard

Noise Generator(PC、[room_ac](https://github.com/ONSOOS/room_ac) の一部、非公開)で作ったダッシュボードを、
iPad・Android のタブレットやスマートフォンで鳴らすWebアプリ(PWA)です。

**開く:** https://onsoos.github.io/noise-dashboard/

## 使い方

1. PCの Noise Generator で、**Dashboard Setup** でダッシュボードを選び、**Export for Tablet** を押します。
   再生エリアのボタンと、その音(生成済みの波形)、色、画像、レベルが1つの `.ngweb` ファイルになります。
2. ファイルを端末に移します(ファイル、iCloud Drive、Google Drive、メールなど)。
3. このアプリの **Import Dashboard** でファイルを選びます。端末の中に保存され、オフラインで使えます。
4. ホーム画面に追加します。
   - iPad / iPhone(Safari): 共有 → ホーム画面に追加
   - Android(Chrome): メニュー → アプリをインストール(ホーム画面に追加)

## 画面

- ボタンを押すと鳴り、もう一度押すと止まります。別のボタンを押すと、クロスフェードで切り替わります。
- **VOLUME:** 全体の音量。**BUTTON LEVEL:** 最後に押したボタンのレベル。どちらも端末に保存され、
  **Saved Levels** で書き出したときの値に戻せます。
- ボタンごとの開始遅延、自動停止、断続、インターバル(OFFから開始)、繰り返し回数、フェードは、PCと同じ規則で動きます
  (PCの再生エンジンと同じ計算で、サンプル単位で一致することを確認しています)。

## 注意

- 音は PC と同じく 0dB = デジタルのフルスケールで作られています。実際の音の大きさは端末の音量で変わるので、
  音量を固定し、騒音計で合わせてください。ボタンどうしのレベル差は正確に保たれます。
- 測定には有線の出力(イヤホン端子、USBオーディオ)を使ってください。Bluetooth は遅れと音質の変化があります。
- 鳴っている間は画面が消えないようにしています。画面をロックすると止まることがあります。
- iPad では、消音スイッチやマナーモードでも鳴るように設定しています(iPadOS 17 以降)。
- M系列のノイズは、端末では同じスペクトルとレベルの30秒ループになります。
- ダッシュボードのデータは端末の中だけにあり、どこにも送りません。このリポジトリにも含まれません。
  Safari のタブで開いたまま長く使わないと、保存したデータが消されることがあるので、ホーム画面に追加して使ってください。

## ファイル

| ファイル | 内容 |
|---|---|
| `index.html`, `styles.css`, `app.js` | 画面、読み込み、端末への保存(IndexedDB) |
| `engine-worklet.js` | 再生エンジン(AudioWorklet)。Noise Generator の `noise_player.Engine` と同じ規則 |
| `sw.js`, `manifest.webmanifest`, `icons/` | オフライン動作、ホーム画面のアイコン |

`.ngweb` は無圧縮のzipで、`dashboard.json`(ボタン、配置、見た目、再生設定)、`sounds/*.pcm`(16bit PCM)、
`images/*` を含みます。形式は room_ac の `noise_web.py` が決めています。
