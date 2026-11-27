// 動作確認用テスト: node test/test.js
const assert = require("assert");
const { Table } = require("../game");
const { createServer } = require("../server");
const { io: ioc } = require("socket.io-client");

function mkTable(n, stack = 1000) {
  const t = new Table({ stack, sb: 10, bb: 20, actionTimeoutMs: 0, nextHandDelayMs: 1e9 });
  for (let i = 0; i < n; i++) t.sit("p" + i, "P" + i);
  return t;
}
const total = (t) => t.seats.reduce((s, p) => s + (p ? p.chips + (t.isBetting() ? p.totalBet : 0) : 0), 0);

// 1. ランダム対戦を大量に回して、チップ総量が変わらないこと・止まらないことを確認
function randomSim() {
  let hands = 0;
  for (let game = 0; game < 300; game++) {
    const n = 2 + (game % 8);
    const t = mkTable(n, 200 + (game % 5) * 300);
    const expected = total(t);
    for (let h = 0; h < 40; h++) {
      if (!t.startHand()) break;
      hands++;
      let guard = 0;
      while (t.isBetting()) {
        assert(++guard < 500, "無限ループ");
        const i = t.toAct;
        const L = t.legalActions(i);
        assert(L, `手番の人が行動できない stage=${t.stage}`);
        const r = Math.random();
        const id = t.seats[i].id;
        if (r < 0.15) t.act(id, { type: "fold" });
        else if (r < 0.55) t.act(id, { type: L.canCheck ? "check" : "call" });
        else if (r < 0.9 && L.canRaise) {
          const to = L.minRaiseTo + Math.floor(Math.random() * (L.maxRaiseTo - L.minRaiseTo + 1));
          t.act(id, { type: "raise", amount: to });
        } else if (L.canRaise) t.act(id, { type: "allin" });
        else t.act(id, { type: L.canCheck ? "check" : "call" });
        assert.strictEqual(total(t), expected, "途中でチップ総量が変わった");
      }
      assert.strictEqual(total(t), expected, "ハンド後にチップ総量が変わった");
      assert(t.seats.every((p) => !p || p.chips >= 0), "マイナスのチップ");
      if (t.stage === "showdown" && t.lastResult.handName !== undefined) {}
      assert(t.board.length === 0 || t.board.length === 3 || t.board.length === 4 || t.board.length === 5);
    }
    t.destroy();
  }
  console.log(`✓ ランダム対戦 ${hands} ハンド: チップ総量は常に一定`);
}

// 2. サイドポットの分配
function sidePot() {
  const t = mkTable(3);
  t.seats[0].chips = 100; t.seats[1].chips = 300; t.seats[2].chips = 300;
  t.startHand();
  // 全員オールインさせる
  while (t.isBetting()) {
    const i = t.toAct;
    t.act(t.seats[i].id, { type: "allin" });
  }
  // 結果は配られたカード次第なので、カードを差し替えて判定だけやり直す
  const t2 = mkTable(3);
  t2.seats[0].chips = 0; t2.seats[1].chips = 0; t2.seats[2].chips = 0;
  for (const p of t2.seats.filter(Boolean)) Object.assign(p, { inHand: true, folded: false });
  t2.seats[0].totalBet = 100; t2.seats[1].totalBet = 300; t2.seats[2].totalBet = 300;
  t2.board = ["2c", "7d", "9h", "Js", "3c"];
  t2.seats[0].hand = ["Ah", "Ad"]; // 一番強い (AA)
  t2.seats[1].hand = ["Kh", "Kd"]; // 2番目 (KK)
  t2.seats[2].hand = ["4h", "5d"]; // 一番弱い
  t2.dealer = 0;
  t2.stage = "river";
  t2.showdown();
  assert.deepStrictEqual(t2.seats.filter(Boolean).map((p) => p.chips), [300, 400, 0]);
  // 引き分けは山分け
  const t3 = mkTable(2);
  for (const p of t3.seats.filter(Boolean)) Object.assign(p, { inHand: true, folded: false, chips: 0, totalBet: 150 });
  t3.board = ["As", "Ks", "Qs", "Js", "Ts"]; // 場がロイヤルフラッシュ
  t3.seats[0].hand = ["2c", "3c"]; t3.seats[1].hand = ["4d", "5d"];
  t3.dealer = 0; t3.stage = "river"; t3.showdown();
  assert.deepStrictEqual(t3.seats.filter(Boolean).map((p) => p.chips), [150, 150]);
  [t, t2, t3].forEach((x) => x.destroy());
  console.log("✓ サイドポットと引き分けの分配");
}

// 3. ヘッズアップのブラインドと手番
function headsUp() {
  const t = mkTable(2);
  t.startHand();
  const d = t.dealer;
  assert.strictEqual(t.seats[d].bet, 10, "ヘッズアップはディーラーがSB");
  assert.strictEqual(t.toAct, d, "プリフロップはSBから");
  t.act(t.seats[d].id, { type: "call" });
  const other = 1 - d;
  assert.strictEqual(t.toAct, other, "BBにチェックの機会がある");
  t.act(t.seats[other].id, { type: "check" });
  assert.strictEqual(t.stage, "flop");
  assert.strictEqual(t.toAct, other, "フロップ以降はBBから");
  assert.throws(() => t.act(t.seats[d].id, { type: "check" }), /番ではありません/);
  t.destroy();
  console.log("✓ ヘッズアップの手番");
}

// 4. 他人の手札が見えないこと
function privacy() {
  const t = mkTable(3);
  t.startHand();
  const v = t.viewFor("p0");
  assert.strictEqual(v.seats[0].cards.length, 2);
  assert.strictEqual(v.seats[1].cards, null);
  assert.strictEqual(v.seats[2].cards, null);
  assert(!JSON.stringify(v).includes(t.seats[1].hand[0]) || t.board.includes(t.seats[1].hand[0]) || t.seats[0].hand.includes(t.seats[1].hand[0]));
  assert(!("deck" in v));
  t.destroy();
  console.log("✓ 他人の手札と山札は送られない");
}

// 5. 実際にサーバーを立ててブラウザ役3人で遊ぶ
async function integration() {
  const { server, io } = createServer({ table: { actionTimeoutMs: 0, nextHandDelayMs: 200 } });
  await new Promise((r) => server.listen(0, r));
  const url = `http://localhost:${server.address().port}`;
  const clients = [0, 1, 2].map(() => ioc(url, { forceNew: true }));
  const states = [null, null, null];
  clients.forEach((c, k) => c.on("state", (s) => (states[k] = s)));
  await Promise.all(clients.map((c) => new Promise((r) => c.on("connect", r))));
  const call = (c, ev, d) => new Promise((r) => c.emit(ev, d, r));

  const { code } = await call(clients[0], "create", { name: "A", playerId: "a", stack: 1000, bb: 20 });
  assert(/^[A-Z0-9]{5}$/.test(code));
  await call(clients[1], "join", { code, name: "B", playerId: "b" });
  await call(clients[2], "join", { code: code.toLowerCase(), name: "C", playerId: "c" });
  const bad = await call(clients[2], "join", { code: "ZZZZZ", name: "C", playerId: "c" });
  assert(bad.error);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(100);
  assert.strictEqual(states[0].seats.filter(Boolean).length, 3);
  assert(states[0].canStart);
  await call(clients[0], "start");
  await wait(100);

  // 2ハンド分、全員コール/チェックで進める
  let played = 0, startHand = null;
  for (let step = 0; step < 200 && played < 2; step++) {
    const s = states[0];
    if (startHand === null) startHand = s.log.join("\n");
    const k = states.findIndex((x) => x && x.legal);
    if (k >= 0) {
      const L = states[k].legal;
      const r = await call(clients[k], "action", { type: L.canCheck ? "check" : "call" });
      assert(!r.error, r.error);
    } else if (s.stage === "showdown") {
      played++;
      assert(s.lastResult.winners.length >= 1);
      const sum = s.seats.filter(Boolean).reduce((a, p) => a + p.chips, 0);
      assert.strictEqual(sum, 3000, "サーバー経由でもチップ総量一定");
      await wait(300);
      continue;
    }
    await wait(30);
  }
  assert.strictEqual(played, 2, "2ハンド遊べた");

  // 他人の番に行動するとエラー
  const k = states.findIndex((x) => x && !x.legal && x.stage !== "showdown");
  if (k >= 0) {
    const r = await call(clients[k], "action", { type: "fold" });
    assert(r.error);
  }

  // 切断→再接続で同じ席・同じチップに戻る
  const before = states[1].seats[states[1].mySeat].chips;
  clients[1].disconnect();
  await wait(100);
  assert.strictEqual(states[0].seats[states[1].mySeat].connected, false);
  const c1 = ioc(url, { forceNew: true });
  let s1 = null; c1.on("state", (s) => (s1 = s));
  await new Promise((r) => c1.on("connect", r));
  await call(c1, "join", { code, name: "B", playerId: "b" });
  await wait(100);
  assert.strictEqual(s1.seats[s1.mySeat].name, "B");
  assert(Math.abs(s1.seats[s1.mySeat].chips - before) <= 1000);
  assert.strictEqual(s1.seats.filter(Boolean).length, 3, "席が増えていない");

  // index.html が配信される
  const html = await (await fetch(url + "/")).text();
  assert(html.includes("フレンド"));

  [clients[0], clients[2], c1].forEach((c) => c.disconnect());
  for (const r of createServer.rooms || []) r;
  io.close(); server.close();
  console.log("✓ サーバー経由で3人対戦・再接続・画面配信");
}

(async () => {
  randomSim();
  sidePot();
  headsUp();
  privacy();
  await integration();
  console.log("すべてのテストに合格しました");
  process.exit(0);
})().catch((e) => { console.error("✗", e); process.exit(1); });
