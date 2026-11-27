# フレンドポーカー

フレンドとURLで集まって遊べるテキサスホールデム(Web版)です。
チップはゲーム内だけの点数です。現金や換金できるものと結びつけないでください(賭博罪になります)。

## できること
- 部屋を作り、招待コード/リンクでフレンドを呼ぶ(最大9人)
- テキサスホールデム一式(ブラインド、ベット・レイズ、オールイン、サイドポット、引き分けの山分け)
- 持ち時間30秒(時間切れはチェック、できなければフォールド)
- 回線が切れても、同じ端末・ブラウザで開き直せば同じ席に戻れる
- チップが0になったら補充できる
- スマホのブラウザでもPCでも遊べる

## ファイル
- `server.js` … サーバー本体(画面の配信と通信)
- `game.js` … ゲーム進行(配札・ベット・判定)。山札や他人の手札はサーバーから外に出ません
- `public/index.html` … 画面
- `test/test.js` … 自動テスト

## ネットに公開する(PCにNode.jsは不要)
1. GitHub アカウントを作り、新しいリポジトリにこのフォルダの中身をアップロード
   (GitHubの画面で「Add file → Upload files」にドラッグ&ドロップでOK。`node_modules` フォルダは入れない)
2. https://render.com にGitHubでログイン →「New +」→「Web Service」→ そのリポジトリを選ぶ
3. 設定
   - Runtime: Node
   - Build Command: `npm install`
   - Start Command: `npm start`
   - Instance Type: Free
4. 「Create Web Service」を押し、数分待つと `https://〇〇.onrender.com` のURLができます
5. そのURLを開いて部屋を作り、「招待」ボタンのリンクをフレンドに送るだけ

注意: Renderの無料プランは、しばらく誰もアクセスしないと休止し、次に開くとき起動に1分ほどかかります。
休止やサーバーの再起動で、遊んでいた部屋とチップは消えます(保存機能はまだありません)。

## 自分のPCで動かす(Node.jsを入れた場合)
```
npm install
npm start
```
ブラウザで http://localhost:3000 を開きます。テストは `npm test`。

## 設定の変更
- 持ち時間・次のハンドまでの待ち時間: `game.js` の `actionTimeoutMs` / `nextHandDelayMs`
- 初期チップとブラインドは部屋を作るときに画面で決められます
