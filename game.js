// ポーカーのゲーム進行(サーバー側だけで動く)
// テキサスホールデム(ノーリミット)とオマハ(ポットリミット)に対応
const crypto = require("crypto");
const { Hand } = require("pokersolver");

const MAX_SEATS = 9;
const GAMES = {
  nlh: { name: "テキサスホールデム", hole: 2 },
  plo: { name: "オマハ (PLO)", hole: 4 },
};
const ACTION_SECS = [0, 15, 20, 30, 45, 60, 90];
const LEVEL_MINS = [0, 5, 10, 15, 20, 30, 60];
const RIT_MODES = { off: "なし", ask: "全員が同意したとき", always: "常に" };
const DEFAULT_SETTINGS = { game: "nlh", stack: 1000, sb: 10, bb: 20, actionSec: 30, levelMinutes: 0, allowRebuy: true, runItTwice: "ask", buyinMin: null, buyinMax: null,
  tbCards: 2, tbSec: 30, tbRecover: 10, sevenDeuce: false, sdBB: 5 };
const TB_SECS = [10, 15, 20, 30, 45, 60, 90];

const HAND_NAMES_JA = {
  "Royal Flush": "ロイヤルフラッシュ",
  "Straight Flush": "ストレートフラッシュ",
  "Four of a Kind": "フォーカード",
  "Full House": "フルハウス",
  Flush: "フラッシュ",
  Straight: "ストレート",
  "Three of a Kind": "スリーカード",
  "Two Pair": "ツーペア",
  Pair: "ワンペア",
  "High Card": "ハイカード",
};
const cardText = (c) => (c[0] === "T" ? "10" : c[0]) + ({ s: "♠", h: "♥", d: "♦", c: "♣" })[c[1]];
const jaName = (h) => HAND_NAMES_JA[h.name] || h.name;

function newDeck() {
  const d = [];
  for (const s of "shdc") for (const r of "23456789TJQKA") d.push(r + s);
  for (let i = d.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

function combos(arr, k) {
  const out = [];
  const rec = (start, cur) => {
    if (cur.length === k) return out.push(cur.slice());
    for (let i = start; i < arr.length; i++) { cur.push(arr[i]); rec(i + 1, cur); cur.pop(); }
  };
  rec(0, []);
  return out;
}

// 一番強い役を作る(オマハは手札2枚+場3枚ちょうど)
function bestHand(game, hole, board, cache) {
  if (game !== "plo") return Hand.solve([...hole, ...board]);
  let best = null;
  for (const h of combos(hole, 2)) for (const b of combos(board, 3)) {
    const cards = [...h, ...b];
    let s;
    if (cache) {
      const key = cards.slice().sort().join("");
      s = cache.get(key);
      if (!s) { s = Hand.solve(cards); cache.set(key, s); }
    } else s = Hand.solve(cards);
    if (!best) { best = s; continue; }
    const w = Hand.winners([best, s]);
    if (w.length === 1 && w[0] === s) best = s;
  }
  return best;
}

// 勝率(エクイティ)を計算する。残りカードが少なければ全通り、多ければランダムに試す
const FULL_DECK = (() => { const d = []; for (const s of "shdc") for (const r of "23456789TJQKA") d.push(r + s); return d; })();
function equity(game, hands, board, dead = [], budgetMs = 250) {
  const used = new Set([...hands.flat(), ...board, ...dead]);
  const rest = FULL_DECK.filter((c) => !used.has(c));
  const need = 5 - board.length;
  const share = new Array(hands.length).fill(0);
  let total = 0;
  const cache = game === "plo" ? new Map() : null;
  const run = (b) => {
    if (cache && cache.size > 200000) cache.clear();
    const solved = hands.map((h) => bestHand(game, h, b, cache));
    const w = Hand.winners(solved);
    solved.forEach((h, i) => { if (w.includes(h)) share[i] += 1 / w.length; });
    total++;
  };
  // 計算量の目安(オマハは1人あたり60通りの組み合わせを調べる)
  const cost = (n) => n * hands.length * (game === "plo" ? 60 : 1);
  const exactCount = need === 1 ? rest.length : need === 2 ? (rest.length * (rest.length - 1)) / 2 : Infinity;
  if (need <= 0) run(board);
  else if (cost(exactCount) <= (game === "plo" ? 20000 : 8000) * Math.min(1, budgetMs / 250)) for (const c of combos(rest, need)) run([...board, ...c]);
  else {
    // 時間を決めてランダムに試す(サーバーを止めないため)
    const start = Date.now();
    const maxIter = 20000;
    const minIter = budgetMs < 20 ? 10 : game === "plo" ? 40 : 100;
    const pool = rest.slice();
    while (total < maxIter && (total < minIter || Date.now() - start < budgetMs)) {
      for (let k = 0; k < need; k++) {
        const j = k + Math.floor(Math.random() * (pool.length - k));
        [pool[k], pool[j]] = [pool[j], pool[k]];
      }
      run([...board, ...pool.slice(0, need)]);
    }
  }
  return share.map((x) => x / total);
}

const pickInt = (v, lo, hi, def) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def;
};

function normalizeSettings(input = {}, base = DEFAULT_SETTINGS) {
  const s = { ...base };
  if (input.game in GAMES) s.game = input.game;
  if (input.bb !== undefined) s.bb = pickInt(input.bb, 2, 1000000, s.bb);
  if (input.sb !== undefined) s.sb = pickInt(input.sb, 1, s.bb, Math.floor(s.bb / 2));
  else if (input.bb !== undefined) s.sb = Math.max(1, Math.floor(s.bb / 2));
  s.sb = Math.max(1, Math.min(s.sb, s.bb));
  if (input.stack !== undefined) s.stack = pickInt(input.stack, 1, 100000000, s.stack);
  if (ACTION_SECS.includes(Number(input.actionSec))) s.actionSec = Number(input.actionSec);
  if (LEVEL_MINS.includes(Number(input.levelMinutes))) s.levelMinutes = Number(input.levelMinutes);
  if (input.allowRebuy !== undefined) s.allowRebuy = !!input.allowRebuy;
  // バイインの範囲(未設定なら、古い「初期チップ」〜その2倍)
  const num = (v) => v !== undefined && v !== null && v !== "";
  if (num(input.buyinMin)) s.buyinMin = pickInt(input.buyinMin, 1, 1000000000, s.buyinMin);
  if (num(input.buyinMax)) s.buyinMax = pickInt(input.buyinMax, 1, 1000000000, s.buyinMax);
  if (!s.buyinMin) s.buyinMin = s.stack;
  if (!s.buyinMax) s.buyinMax = s.buyinMin * 2;
  s.buyinMin = Math.max(s.buyinMin, s.bb);
  if (s.buyinMax < s.buyinMin) s.buyinMax = s.buyinMin;
  delete s.addonMin;
  delete s.addonMax;
  if (input.runItTwice in RIT_MODES) s.runItTwice = input.runItTwice;
  // タイムバンク: 最大枚数・1枚の秒数・何ハンドごとに1枚回復(0なら回復なし)
  if (num(input.tbCards)) s.tbCards = pickInt(input.tbCards, 0, 20, s.tbCards);
  if (TB_SECS.includes(Number(input.tbSec))) s.tbSec = Number(input.tbSec);
  if (num(input.tbRecover)) s.tbRecover = pickInt(input.tbRecover, 0, 500, s.tbRecover);
  // 27ゲーム
  if (input.sevenDeuce !== undefined) s.sevenDeuce = !!input.sevenDeuce;
  if (num(input.sdBB)) s.sdBB = pickInt(input.sdBB, 1, 100, s.sdBB);
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) if (s[k] === undefined) s[k] = v;
  if (!(s.runItTwice in RIT_MODES)) s.runItTwice = "ask";
  return s;
}

class Table {
  constructor(settings = {}, opts = {}) {
    this.opts = opts;
    this.settings = normalizeSettings(settings);
    this.nextHandDelayMs = opts.nextHandDelayMs ?? 6000;
    this.runoutDelayMs = opts.runoutDelayMs ?? 1600;
    this.ritVoteMs = opts.ritVoteMs ?? 10000;
    this.board2 = null;   // ランイットトワイスの2回目のボード
    this.runout = null;   // オールイン後に自動でめくっている途中
    this.equity = null;   // 席番号 -> 勝率(%)
    this.ritVote = null;  // 2回めくるかの投票
    this.runoutTimer = null;
    this.ritTimer = null;
    this.seats = new Array(MAX_SEATS).fill(null);
    this.stage = "waiting"; // waiting | preflop | flop | turn | river | showdown
    this.dealer = -1;
    this.board = [];
    this.deck = [];
    this.game = this.settings.game;
    this.sb = this.settings.sb;
    this.bb = this.settings.bb;
    this.level = 0;
    this.levelStartedAt = 0;
    this.currentBet = 0;
    this.minRaise = this.bb;
    this.toAct = -1;
    this.deadline = 0;
    this.lastResult = null;
    this.log = [];
    this.seq = 0;
    this.handNo = 0;
    this.hostId = null;
    this.paused = false;
    this.stats = {};   // playerId -> { name, bought, final }
    this.history = []; // 過去のハンド
    this.cur = null;   // 進行中のハンドの記録
    this.timer = null;
    this.nextTimer = null;
    this.onChange = () => {};
    this.onHandEnd = () => {};
    this.onGameEnd = () => {};
    // ゲーム(終了ボタンで区切られる1回分)
    this.gameId = opts.gameId || null;
    this.gameStartedAt = Date.now();
    this.maxGameMs = opts.maxGameMs ?? 12 * 3600 * 1000; // 開始(最初のハンド)から12時間で自動終了
    this.endReason = null;
    this.ended = false;
    this.endRequested = false;
    this.lastGame = null;
    this.participants = [];   // このゲームで1ハンドでも参加した人
    this.highlights = { maxPot: null, sevenDeuce: [] };
    this.timerSpan = 0;
  }

  get actionTimeoutMs() {
    return this.opts.actionTimeoutMs ?? this.settings.actionSec * 1000;
  }

  // ---------- 席の管理 ----------
  findSeat(playerId) {
    return this.seats.findIndex((p) => p && p.id === playerId);
  }

  // 着席。初めての人はバイイン額(範囲内)が必要。前に座っていた人は前のチップのまま戻る
  needsBuyin(playerId) {
    if (this.findSeat(playerId) >= 0) return false;
    const st = this.stats[playerId];
    return !(st && st.final > 0);
  }

  checkBuyin(amount) {
    const { buyinMin, buyinMax } = this.settings;
    const amt = Math.floor(Number(amount));
    if (!Number.isFinite(amt) || amt < buyinMin || amt > buyinMax) {
      throw new Error(`バイインは ${buyinMin}〜${buyinMax} の間で選んでください`);
    }
    return amt;
  }

  sit(playerId, name, buyin) {
    if (this.ended && this.findSeat(playerId) < 0) throw new Error("このゲームは終了しました。ホストが新しいゲームを始めるまでお待ちください");
    const existing = this.findSeat(playerId);
    if (existing >= 0) {
      const p = this.seats[existing];
      if (name) p.name = name;
      if (p.leaving) { p.leaving = false; this.addLog(`${p.name} が戻りました`); }
      if (!this.hostId) this.hostId = playerId;
      return existing;
    }
    const idx = this.seats.findIndex((s) => s === null);
    if (idx < 0) throw new Error("満席です");
    let st = this.stats[playerId];
    let chips;
    if (st && st.final > 0) { chips = st.final; st.final = null; }
    else {
      chips = this.checkBuyin(buyin);
      if (!st) st = this.stats[playerId] = { name, bought: 0, final: null };
      st.bought += chips;
      st.final = null;
    }
    st.name = name;
    this.seats[idx] = {
      id: playerId, name, chips, hand: [], bet: 0, totalBet: 0,
      folded: false, allIn: false, acted: false, inHand: false,
      connected: true, leaving: false, pendingAddon: 0, lastAction: null,
      sittingOut: false, sitOutNext: false, owesBB: false, timeouts: 0,
      tbCards: this.settings.tbCards, tbHands: 0,
    };
    if (!this.hostId) this.hostId = playerId;
    this.addLog(`${name} が ${chips} で着席しました`);
    return idx;
  }

  removeSeat(i) {
    const p = this.seats[i];
    if (!p) return;
    if (this.stats[p.id]) this.stats[p.id].final = p.chips;
    this.seats[i] = null;
    if (this.hostId === p.id) {
      const next = this.seats.find((o) => o && !o.leaving);
      this.hostId = next ? next.id : null;
      if (next) this.addLog(`${next.name} がホストになりました`);
    }
  }

  leave(playerId, reason = "退席しました") {
    const i = this.findSeat(playerId);
    if (i < 0) return;
    const p = this.seats[i];
    if (p.inHand && !p.folded && this.isBetting() && !this.runout) {
      if (this.toAct === i) this.act(playerId, { type: "fold" });
      else { p.folded = true; this.addLog(`${p.name}: フォールド`); this.afterAction(null); }
    }
    this.addLog(`${p.name} が${reason}`);
    if (p.inHand && this.isBetting()) {
      p.leaving = true;
      if (this.hostId === p.id) {
        const next = this.seats.find((o) => o && !o.leaving);
        this.hostId = next ? next.id : null;
        if (next) this.addLog(`${next.name} がホストになりました`);
      }
    } else this.removeSeat(i);
    this.onChange();
  }

  // アドオン(チップを足す)。足した後の持ち点がバイインの最大値まで。
  // チップが0なら、バイインの範囲内で買い直し。ハンド中なら予約して、ハンドが終わったら足す
  addonLimits(p) {
    const st = this.settings;
    const inHand = p.inHand && this.isBetting();
    const stack = p.chips + (inHand ? p.totalBet : 0);
    if (stack === 0 && !inHand) return { rebuy: true, min: st.buyinMin, max: st.buyinMax };
    return { rebuy: false, min: 1, max: Math.max(0, st.buyinMax - stack) };
  }

  addon(playerId, amount) {
    if (this.ended) throw new Error("このゲームは終了しました");
    const i = this.findSeat(playerId);
    if (i < 0) throw new Error("着席していません");
    const p = this.seats[i];
    if (!this.settings.allowRebuy) throw new Error("この部屋ではアドオンできません");
    const amt = Math.floor(Number(amount));
    if (amt === 0 && p.pendingAddon) {
      p.pendingAddon = 0;
      this.addLog(`${p.name} がアドオンの予約を取り消しました`);
      return this.onChange();
    }
    const lim = this.addonLimits(p);
    if (lim.max <= 0) throw new Error(`持ち点がバイインの上限(${this.settings.buyinMax})に達しているのでアドオンできません`);
    if (!Number.isFinite(amt) || amt < lim.min || amt > lim.max) {
      throw new Error(`${lim.rebuy ? "バイイン" : "アドオン"}は ${lim.min}〜${lim.max} の間で選んでください`);
    }
    if (p.inHand && this.isBetting()) {
      p.pendingAddon = amt;
      this.addLog(`${p.name} が +${amt} のアドオンを予約(このハンドの後に追加)`);
    } else {
      this.applyAddon(p, amt, lim.rebuy);
    }
    this.onChange();
  }

  applyAddon(p, amt, rebuy = false) {
    p.pendingAddon = 0;
    // 予約していた場合、ハンドの結果で持ち点が変わっているので上限に合わせる
    amt = Math.min(amt, this.settings.buyinMax - p.chips);
    if (amt <= 0) { this.addLog(`${p.name} のアドオンは上限に達していたため追加しませんでした`); return; }
    p.chips += amt;
    this.stats[p.id].bought += amt;
    this.addLog(rebuy ? `${p.name} が ${amt} でバイインし直しました` : `${p.name} が ${amt} をアドオン`);
  }

  // ---------- 離席(シットアウト) ----------
  // 離席: ハンド中なら次のハンドから休む。戻るときは次のハンドでBBを払う
  setSitOut(playerId, out) {
    const i = this.findSeat(playerId);
    if (i < 0) throw new Error("着席していません");
    const p = this.seats[i];
    if (out) {
      if (p.sittingOut || p.sitOutNext) return;
      if (p.inHand && this.isBetting()) {
        p.sitOutNext = true;
        this.addLog(`${p.name} は次のハンドから離席します`);
      } else {
        p.sittingOut = true;
        this.addLog(`${p.name} が離席しました`);
      }
    } else {
      if (p.sitOutNext) {
        p.sitOutNext = false;
        this.addLog(`${p.name} が離席を取り消しました`);
      } else if (p.sittingOut) {
        p.sittingOut = false;
        p.timeouts = 0;
        p.owesBB = this.handNo > 0;
        this.addLog(`${p.name} が戻りました${p.owesBB ? "(次のハンドでBBを払います)" : ""}`);
      }
    }
    this.onChange();
  }

  // ---------- ホスト操作 ----------
  // ホスト、または開発者(ADMIN_IDS)だけが操作できる
  canManage(playerId) {
    return playerId === this.hostId || !!(this.opts.isAdmin && this.opts.isAdmin(playerId));
  }

  requireHost(playerId) {
    if (!this.canManage(playerId)) throw new Error("ホストだけが操作できます");
  }

  updateSettings(playerId, input) {
    this.requireHost(playerId);
    const before = this.settings;
    this.settings = normalizeSettings(input, before);
    const s = this.settings;
    if (s.bb !== before.bb || s.sb !== before.sb || s.levelMinutes !== before.levelMinutes) {
      this.level = 0;
      this.levelStartedAt = Date.now();
    }
    const changes = [];
    if (s.game !== before.game) changes.push(`ゲーム: ${GAMES[s.game].name}`);
    if (s.sb !== before.sb || s.bb !== before.bb) changes.push(`ブラインド ${s.sb}/${s.bb}`);
    if (s.buyinMin !== before.buyinMin || s.buyinMax !== before.buyinMax) changes.push(`バイイン ${s.buyinMin}〜${s.buyinMax}`);
    if (s.actionSec !== before.actionSec) changes.push(`持ち時間 ${s.actionSec ? s.actionSec + "秒" : "無制限"}`);
    if (s.levelMinutes !== before.levelMinutes) changes.push(`ブラインドアップ ${s.levelMinutes ? s.levelMinutes + "分ごと" : "なし"}`);
    if (s.allowRebuy !== before.allowRebuy) changes.push(`アドオン ${s.allowRebuy ? "あり" : "なし"}`);
    if (s.runItTwice !== before.runItTwice) changes.push(`ランイットトワイス ${RIT_MODES[s.runItTwice]}`);
    if (s.tbCards !== before.tbCards || s.tbSec !== before.tbSec || s.tbRecover !== before.tbRecover) {
      changes.push(s.tbCards ? `タイムバンク ${s.tbCards}枚×${s.tbSec}秒${s.tbRecover ? `(${s.tbRecover}ハンドごとに1枚回復)` : ""}` : "タイムバンク なし");
      for (const p of this.seats) if (p) p.tbCards = Math.min(p.tbCards, s.tbCards);
    }
    if (s.sevenDeuce !== before.sevenDeuce || s.sdBB !== before.sdBB) changes.push(s.sevenDeuce ? `27ゲーム オン(${s.sdBB}BB)` : "27ゲーム オフ");
    if (changes.length) this.addLog(`設定変更(次のハンドから): ${changes.join("、")}`);
    if (this.isBetting() && s.actionSec !== before.actionSec && this.toAct >= 0) this.startTimer();
    this.onChange();
  }

  kick(playerId, seat) {
    this.requireHost(playerId);
    const p = this.seats[seat];
    if (!p) throw new Error("その席には誰もいません");
    if (p.id === playerId) throw new Error("自分はキックできません");
    this.leave(p.id, "キックされました");
    return p.id;
  }

  setPaused(playerId, paused) {
    this.requireHost(playerId);
    this.paused = !!paused;
    this.addLog(this.paused ? "ホストが一時停止しました(このハンドの後で止まります)" : "再開しました");
    if (!this.paused && !this.isBetting() && this.handNo > 0) {
      clearTimeout(this.nextTimer);
      this.nextTimer = setTimeout(() => this.startHand(), 1000);
    }
    this.onChange();
  }

  // ---------- 手札を見せる ----------
  canShow(i) {
    const p = this.seats[i];
    return !!(p && this.stage === "showdown" && this.lastResult && p.hand.length && !this.lastResult.shown[i]);
  }

  showCards(playerId) {
    const i = this.findSeat(playerId);
    if (!this.canShow(i)) throw new Error("今は手札を見せられません");
    const p = this.seats[i];
    this.lastResult.shown[i] = p.hand;
    if (this.cur) this.cur.shown[p.id] = true;
    this.addLog(`${p.name} が手札を公開: ${p.hand.join(" ")}`);
    this.onChange();
  }

  isBetting() {
    return ["preflop", "flop", "turn", "river"].includes(this.stage);
  }

  addLog(msg) {
    this.log.push(msg);
    this.seq++;
    if (this.log.length > 60) this.log.shift();
    if (this.cur && !this.cur.done) this.cur.actions.push(msg);
  }

  nextIndex(from, pred) {
    for (let k = 1; k <= MAX_SEATS; k++) {
      const i = (((from + k) % MAX_SEATS) + MAX_SEATS) % MAX_SEATS;
      if (this.seats[i] && pred(this.seats[i], i)) return i;
    }
    return -1;
  }

  canAct(p) {
    return p && p.inHand && !p.folded && !p.allIn;
  }

  // ---------- ハンド開始 ----------
  canStart() {
    if (this.ended) return false;
    return this.seats.filter((p) => p && p.chips > 0 && !p.leaving && !p.sittingOut && !p.sitOutNext).length >= 2;
  }

  applyLevel() {
    const s = this.settings;
    const now = Date.now();
    if (!this.levelStartedAt) this.levelStartedAt = now;
    if (s.levelMinutes > 0) {
      while (now - this.levelStartedAt >= s.levelMinutes * 60000) {
        this.level++;
        this.levelStartedAt += s.levelMinutes * 60000;
        this.addLog(`ブラインドアップ! レベル${this.level + 1}`);
      }
    }
    const mul = 2 ** Math.min(this.level, 20);
    this.sb = s.sb * mul;
    this.bb = s.bb * mul;
    this.game = s.game;
  }

  startHand(manual = false) {
    if (this.isBetting()) return false;
    clearTimeout(this.nextTimer);
    if (manual) this.paused = false;
    if (this.paused || this.ended) return false;
    if (this.handNo > 0 && this.timeUp()) {
      this.endReason = "time";
      this.addLog("開始から12時間たったため、ゲームを終了します");
      this.finalizeGame();
      return false;
    }
    this.seats.forEach((p, i) => { if (p && p.leaving) this.removeSeat(i); });
    if (!this.canStart()) {
      this.stage = "waiting";
      this.onChange();
      return false;
    }
    this.applyLevel();
    if (this.handNo === 0) this.gameStartedAt = Date.now(); // ゲームの開始時刻 = 最初のハンド
    this.handNo++;
    this.deck = newDeck();
    this.board = [];
    this.board2 = null;
    this.runout = null;
    this.equity = null;
    this.ritVote = null;
    clearTimeout(this.runoutTimer);
    clearTimeout(this.ritTimer);
    this.lastResult = null;
    this.refunded = 0;
    for (const p of this.seats) {
      if (!p) continue;
      Object.assign(p, { hand: [], bet: 0, totalBet: 0, folded: false, allIn: false, acted: false, lastAction: null });
      if (p.sitOutNext) { p.sittingOut = true; p.sitOutNext = false; }
      p.inHand = p.chips > 0 && !p.sittingOut;
    }
    const inHand = (p) => p.inHand;
    this.dealer = this.nextIndex(this.dealer, inHand);
    const players = this.seats.filter((p) => p && p.inHand).length;
    let sbIdx, bbIdx;
    if (players === 2) {
      sbIdx = this.dealer; // ヘッズアップはディーラーがSB
      bbIdx = this.nextIndex(sbIdx, inHand);
    } else {
      sbIdx = this.nextIndex(this.dealer, inHand);
      bbIdx = this.nextIndex(sbIdx, inHand);
    }
    this.cur = {
      no: this.handNo, game: this.game, sb: this.sb, bb: this.bb, board: [], actions: [],
      players: [], winners: [], shown: {}, done: false, t: Date.now(),
    };
    this.addLog(`--- ハンド #${this.handNo} ${GAMES[this.game].name} ${this.sb}/${this.bb} ---`);
    this.postBlind(sbIdx, this.sb, "SB");
    this.postBlind(bbIdx, this.bb, "BB");
    // 離席から戻った人はBBを払う(自分のベットとして扱う)
    this.seats.forEach((p, i) => {
      if (!p || !p.inHand) return;
      if (p.owesBB && i !== sbIdx && i !== bbIdx) {
        const amt = Math.min(this.bb, p.chips);
        this.putChips(p, amt);
        p.lastAction = "BB";
        this.addLog(`${p.name}: BB ${amt}(離席から復帰)`);
      }
      p.owesBB = false;
    });
    const hole = GAMES[this.game].hole;
    for (let r = 0; r < hole; r++) {
      let i = sbIdx;
      for (let n = 0; n < players; n++) {
        this.seats[i].hand.push(this.deck.pop());
        i = this.nextIndex(i, inHand);
      }
    }
    this.seats.forEach((p, i) => {
      if (p && p.inHand) this.cur.players.push({ id: p.id, name: p.name, seat: i, cards: p.hand.slice(), start: p.chips + p.totalBet, end: 0 });
    });
    this.stage = "preflop";
    if (!this.participants) this.participants = [];
    for (const hp of this.cur.players) if (!this.participants.includes(hp.id)) this.participants.push(hp.id);
    this.recordStep("カードが配られました");
    this.currentBet = this.bb;
    this.minRaise = this.bb;
    this.toAct = this.nextIndex(bbIdx, (p) => this.canAct(p));
    if (this.toAct < 0 || this.roundComplete()) this.nextStreet();
    else this.startTimer();
    this.onChange();
    return true;
  }

  postBlind(i, amount, label) {
    const p = this.seats[i];
    const amt = Math.min(amount, p.chips);
    this.putChips(p, amt);
    p.lastAction = label;
    this.addLog(`${p.name}: ${label} ${amt}`);
  }

  potTotal() {
    return this.seats.reduce((s, p) => s + (p ? p.totalBet : 0), 0);
  }

  // ---------- アクション ----------
  legalActions(i) {
    const p = this.seats[i];
    if (!this.isBetting() || i !== this.toAct || !this.canAct(p)) return null;
    const toCall = Math.min(this.currentBet - p.bet, p.chips);
    const allInTo = p.bet + p.chips;
    let maxTo = allInTo;
    if (this.game === "plo") {
      // ポットリミット: コールした後のポット額までレイズできる
      const potLimitTo = this.currentBet + this.potTotal() + (this.currentBet - p.bet);
      maxTo = Math.min(allInTo, potLimitTo);
    }
    const minTo = Math.min(this.currentBet + this.minRaise, maxTo);
    return {
      canCheck: toCall === 0,
      toCall,
      canRaise: allInTo > this.currentBet,
      minRaiseTo: minTo,
      maxRaiseTo: maxTo,
      allInTo,
    };
  }

  act(playerId, { type, amount } = {}, auto = false) {
    const i = this.findSeat(playerId);
    if (i < 0) throw new Error("着席していません");
    const legal = this.legalActions(i);
    if (!legal) throw new Error("あなたの番ではありません");
    const p = this.seats[i];
    let label;

    if (type === "fold") {
      label = "フォールド";
      p.folded = true;
      this.addLog(`${p.name}: フォールド`);
    } else if (type === "check") {
      if (!legal.canCheck) throw new Error("チェックできません");
      label = "チェック";
      this.addLog(`${p.name}: チェック`);
    } else if (type === "call") {
      if (legal.toCall === 0) throw new Error("コールする額がありません");
      this.putChips(p, legal.toCall);
      label = "コール";
      this.addLog(`${p.name}: コール ${legal.toCall}${p.allIn ? " (オールイン)" : ""}`);
    } else if (type === "raise" || type === "allin") {
      if (!legal.canRaise) throw new Error("レイズできません");
      let to = type === "allin" ? legal.maxRaiseTo : Math.floor(Number(amount));
      if (!Number.isFinite(to)) throw new Error("金額が不正です");
      to = Math.min(to, legal.maxRaiseTo);
      if (to < legal.minRaiseTo && to !== legal.maxRaiseTo) throw new Error(`最低 ${legal.minRaiseTo} まで上げてください`);
      if (to <= this.currentBet) {
        this.putChips(p, to - p.bet);
        label = "コール";
        this.addLog(`${p.name}: コール ${to} (オールイン)`);
      } else {
        const raiseBy = to - this.currentBet;
        if (raiseBy >= this.minRaise) this.minRaise = raiseBy;
        const wasBet = this.currentBet === 0;
        label = wasBet ? "ベット" : "レイズ";
        this.putChips(p, to - p.bet);
        this.currentBet = to;
        for (const o of this.seats) if (o && o !== p) o.acted = false;
        this.addLog(`${p.name}: ${wasBet ? "ベット" : "レイズ"} ${to}${p.allIn ? " (オールイン)" : ""}`);
      }
    } else {
      throw new Error("不明なアクションです");
    }
    p.acted = true;
    if (!auto) p.timeouts = 0;
    p.lastAction = p.allIn && label !== "フォールド" ? "オールイン" : label;
    this.recordStep(this.lastLine());
    this.afterAction(i);
    this.onChange();
  }

  putChips(p, amt) {
    amt = Math.min(amt, p.chips);
    p.chips -= amt;
    p.bet += amt;
    p.totalBet += amt;
    if (p.chips === 0) p.allIn = true;
  }

  alive() {
    return this.seats.filter((p) => p && p.inHand && !p.folded);
  }

  roundComplete() {
    const actors = this.seats.filter((p) => this.canAct(p));
    if (actors.length === 0) return true;
    if (actors.length === 1 && actors[0].bet >= this.currentBet) return true;
    return actors.every((p) => p.acted && p.bet === this.currentBet);
  }

  afterAction(i) {
    clearTimeout(this.timer);
    if (!this.isBetting() || this.runout) return;
    if (this.alive().length === 1) return this.finishFolded();
    if (this.roundComplete()) return this.nextStreet();
    if (i === null && this.canAct(this.seats[this.toAct])) return this.startTimer();
    this.toAct = this.nextIndex(i === null ? this.toAct : i, (p) => this.canAct(p));
    this.startTimer();
  }

  nextStreet() {
    clearTimeout(this.timer);
    for (const p of this.seats) if (p) { p.bet = 0; p.acted = false; if (!p.folded && !p.allIn) p.lastAction = null; }
    this.currentBet = 0;
    this.minRaise = this.bb;
    const order = ["preflop", "flop", "turn", "river"];
    const idx = order.indexOf(this.stage);
    if (idx === 3) return this.showdown();
    // これ以上ベットできる人がいない(オールイン)→ 手札を公開して残りを自動でめくる
    if (this.seats.filter((p) => this.canAct(p)).length <= 1) return this.startRunout();
    this.stage = order[idx + 1];
    this.deck.pop(); // バーンカード
    const n = this.stage === "flop" ? 3 : 1;
    for (let k = 0; k < n; k++) this.board.push(this.deck.pop());
    for (const p of this.seats) if (p && !p.folded && !p.allIn) p.lastAction = null;
    this.recordStep(`${{ flop: "フロップ", turn: "ターン", river: "リバー" }[this.stage]}: ${this.board.slice(this.stage === "flop" ? 0 : -1).map(cardText).join(" ")}`);
    this.toAct = this.nextIndex(this.dealer, (p) => this.canAct(p));
    this.startTimer();
  }

  // ---------- 再生用の記録 ----------
  // ハンドの各場面(誰が何をしたか、チップ、ボード)を記録して、あとで動画のように再生できるようにする
  recordStep(caption, reveal = false) {
    if (!this.cur || this.cur.done) return;
    if (!this.cur.steps) this.cur.steps = [];
    const prevReveal = this.cur.steps.length ? this.cur.steps[this.cur.steps.length - 1].r : 0;
    this.cur.steps.push({
      c: caption,
      st: this.stage,
      b: this.board.slice(),
      b2: this.board2 ? this.board2.slice() : null,
      p: this.potTotal(),
      r: reveal || prevReveal ? 1 : 0,
      s: this.cur.players.map((hp) => {
        const q = this.seats[hp.seat];
        if (!q || q.id !== hp.id) return [hp.seat, 0, 0, "", 1];
        return [hp.seat, q.chips, q.bet, q.lastAction || "", q.folded ? 1 : 0];
      }),
    });
  }

  lastLine() {
    return this.log[this.log.length - 1] || "";
  }

  // ---------- オールイン後の自動めくり・勝率・ランイットトワイス ----------
  startRunout() {
    clearTimeout(this.timer);
    this.toAct = -1;
    this.deadline = 0;
    const alive = this.alive();
    this.runout = { twice: false, base: this.board.length, run: 1 };
    for (const p of alive) this.cur.shown[p.id] = true;
    this.addLog("オールイン! 手札を公開します");
    this.recordStep("オールイン! 手札を公開", true);
    const mode = this.settings.runItTwice;
    if (this.board.length < 5 && mode === "always") {
      this.runout.twice = true;
      this.addLog("ランイットトワイス: 2回めくります");
    }
    this.updateEquity();
    if (this.board.length < 5 && mode === "ask") {
      const votes = {};
      for (const p of alive) votes[this.seats.indexOf(p)] = null;
      this.ritVote = { votes, deadline: Date.now() + this.ritVoteMs };
      this.ritTimer = setTimeout(() => { this.resolveRit(false); this.onChange(); }, this.ritVoteMs);
      return;
    }
    this.scheduleRunout();
  }

  voteRit(playerId, yes) {
    const i = this.findSeat(playerId);
    const v = this.ritVote;
    if (!v || !(i in v.votes)) throw new Error("今は投票できません");
    if (v.votes[i] !== null) throw new Error("もう投票しました");
    v.votes[i] = !!yes;
    this.addLog(`${this.seats[i].name}: ${yes ? "2回めくりたい" : "1回でいい"}`);
    if (!yes) this.resolveRit(false);
    else if (Object.values(v.votes).every((x) => x === true)) this.resolveRit(true);
    this.onChange();
  }

  resolveRit(twice) {
    clearTimeout(this.ritTimer);
    if (!this.ritVote || !this.runout) return;
    this.ritVote = null;
    this.runout.twice = twice;
    this.addLog(twice ? "全員が同意: 2回めくります" : "1回だけめくります");
    this.scheduleRunout();
  }

  scheduleRunout() {
    clearTimeout(this.runoutTimer);
    if (!this.runoutDelayMs) return this.runoutStep();
    // 2回目は少し速くめくる
    const delay = this.runout.run === 2 ? Math.round(this.runoutDelayMs * 0.7) : this.runoutDelayMs;
    this.runoutTimer = setTimeout(() => {
      if (!this.runout) return;
      this.runoutStep();
      this.onChange();
    }, delay);
  }

  runoutStep() {
    const r = this.runout;
    const target = r.run === 1 ? this.board : this.board2;
    if (target.length < 5) {
      const n = target.length === 0 ? 3 : 1;
      this.deck.pop(); // バーンカード
      for (let k = 0; k < n; k++) target.push(this.deck.pop());
      if (r.run === 1) this.stage = { 3: "flop", 4: "turn", 5: "river" }[target.length];
      this.recordStep(`${r.run === 2 ? "2回目 " : ""}${{ 3: "フロップ", 4: "ターン", 5: "リバー" }[target.length]}: ${target.slice(target.length === 3 ? 0 : -1).map(cardText).join(" ")}`);
    } else if (r.run === 1 && r.twice) {
      r.run = 2;
      this.board2 = this.board.slice(0, r.base);
    } else {
      return this.showdown();
    }
    this.updateEquity();
    this.scheduleRunout();
  }

  updateEquity() {
    const alive = this.alive();
    const r = this.runout;
    const board = r && r.run === 2 ? this.board2 : this.board;
    const dead = r && r.run === 2 ? this.board.slice(r.base) : [];
    const eq = equity(this.game, alive.map((p) => p.hand), board, dead, this.opts.equityBudgetMs ?? 250);
    this.equity = {};
    alive.forEach((p, k) => { this.equity[this.seats.indexOf(p)] = Math.round(eq[k] * 100); });
  }

  // ---------- 決着 ----------
  finishFolded() {
    const winner = this.alive()[0];
    const pot = this.potTotal();
    winner.chips += pot;
    this.addLog(`${winner.name} が ${pot} を獲得`);
    this.lastResult = { winners: [{ name: winner.name, amount: pot, handName: null }], shown: {}, winSeats: [this.seats.indexOf(winner)] };
    for (const p of this.seats) if (p) p.bet = 0;
    winner.lastAction = "WIN";
    this.recordStep(`${winner.name} が ${pot} を獲得`);
    this.applySevenDeuce(true);
    this.endHand();
  }

  buildPots() {
    const contributors = this.seats.filter((p) => p && p.totalBet > 0);
    const alive = this.alive();
    const levels = [...new Set(alive.map((p) => p.totalBet))].sort((a, b) => a - b);
    const pots = [];
    let prev = 0;
    for (const lv of levels) {
      let amount = 0;
      for (const p of contributors) amount += Math.max(0, Math.min(p.totalBet, lv) - prev);
      const eligible = alive.filter((p) => p.totalBet >= lv);
      if (amount > 0) pots.push({ amount, eligible });
      prev = lv;
    }
    let rest = 0;
    for (const p of contributors) rest += Math.max(0, p.totalBet - prev);
    // 降りた人が出しすぎていた分は、勝負になったポット(参加資格が2人以上)の最後に入れる
    if (rest > 0 && pots.length) {
      const contested = pots.filter((x) => x.eligible.length > 1);
      (contested.length ? contested[contested.length - 1] : pots[pots.length - 1]).amount += rest;
    }
    return pots;
  }

  showdown() {
    clearTimeout(this.timer);
    clearTimeout(this.runoutTimer);
    this.stage = "showdown";
    this.toAct = -1;
    this.equity = null;
    const alive = this.alive();
    const boards = this.board2 ? [this.board, this.board2] : [this.board];
    const allPots = this.buildPots();
    // 相手がコールしきれなかった分(参加資格が1人だけのポット)は「返却」。勝ちには数えない
    const refunds = new Map();
    for (const pot of allPots.filter((x) => x.eligible.length === 1)) {
      const p = pot.eligible[0];
      p.chips += pot.amount;
      refunds.set(p, (refunds.get(p) || 0) + pot.amount);
    }
    for (const [p, amount] of refunds) this.addLog(`${p.name} にコールされなかった ${amount} を返却`);
    this.refunded = [...refunds.values()].reduce((a, x) => a + x, 0);
    const pots = allPots.filter((x) => x.eligible.length > 1);
    const won = new Map();
    const winners = [];
    boards.forEach((board, r) => {
      const solved = new Map(alive.map((p) => [p, bestHand(this.game, p.hand, board)]));
      const wonRun = new Map();
      for (const pot of pots) {
        // 2回めくるときはポットを半分ずつ(端数は1回目)
        const amount = boards.length === 1 ? pot.amount : r === 0 ? Math.ceil(pot.amount / 2) : Math.floor(pot.amount / 2);
        if (amount <= 0) continue;
        const hands = pot.eligible.map((p) => solved.get(p));
        const winHands = Hand.winners(hands);
        const ws = pot.eligible.filter((p) => winHands.includes(solved.get(p)));
        const ordered = [];
        let i = this.dealer;
        for (let k = 0; k < MAX_SEATS; k++) {
          i = (i + 1) % MAX_SEATS;
          if (ws.includes(this.seats[i])) ordered.push(this.seats[i]);
        }
        const share = Math.floor(amount / ordered.length);
        let odd = amount - share * ordered.length;
        for (const w of ordered) {
          const amt = share + (odd-- > 0 ? 1 : 0);
          w.chips += amt;
          wonRun.set(w, (wonRun.get(w) || 0) + amt);
          won.set(w, (won.get(w) || 0) + amt);
        }
      }
      const prefix = boards.length > 1 ? `${r + 1}回目: ` : "";
      for (const [p, amount] of wonRun) {
        const handName = jaName(solved.get(p));
        this.addLog(`${prefix}${p.name} が ${amount} を獲得 (${handName})`);
        winners.push({ name: p.name, amount, handName, run: boards.length > 1 ? r + 1 : 0 });
      }
      for (const p of alive) if (!wonRun.has(p)) this.addLog(`${prefix}${p.name}: ${jaName(solved.get(p))}`);
    });
    const shown = {};
    this.seats.forEach((p, i) => { if (p && alive.includes(p)) { shown[i] = p.hand; this.cur.shown[p.id] = true; } });
    this.lastResult = { winners, shown, winSeats: [...won.keys()].map((p) => this.seats.indexOf(p)) };
    for (const p of this.seats) if (p) { p.bet = 0; if (p.inHand && !p.folded) p.lastAction = won.has(p) ? "WIN" : ""; }
    this.recordStep(winners.map((w) => `${w.run ? w.run + "回目 " : ""}${w.name} +${w.amount}${w.handName ? "(" + w.handName + ")" : ""}`).join(" / "), true);
    this.applySevenDeuce(false);
    this.endHand();
  }

  // 27ゲーム: 7と2のオフスートでポット(の一部でも)を取ったら、ほかの参加者全員から決めた額をもらう
  static isSevenDeuce(hand) {
    if (!hand || hand.length !== 2) return false;
    const r = hand.map((c) => c[0]).sort().join("");
    return r === "27" && hand[0][1] !== hand[1][1];
  }

  applySevenDeuce(bluff) {
    if (!this.lastResult || !this.cur) return;
    // 7-2で勝ったのに対象外のときは、理由をログに残す(あとで確認できるように)
    const sdWinners = this.lastResult.winSeats.map((ws) => this.seats[ws]).filter((w) => w && w.hand && w.hand.length === 2 && w.hand.map((c) => c[0]).sort().join("") === "27");
    if (!this.settings.sevenDeuce || this.game !== "nlh") {
      if (sdWinners.length) this.addLog(`(7-2で勝ちましたが、27ゲームは${this.game !== "nlh" ? "ホールデムだけが対象です" : "オフになっています"})`);
      return;
    }
    for (const w of sdWinners) if (!Table.isSevenDeuce(w.hand)) this.addLog(`(${w.name} の 7-2 は同じスートなので、27ゲームの対象外です)`);
    const each = this.settings.sdBB * this.bb;
    const results = [];
    for (const ws of this.lastResult.winSeats) {
      const w = this.seats[ws];
      if (!w || !Table.isSevenDeuce(w.hand)) continue;
      const payments = [];
      for (const hp of this.cur.players) {
        const p = this.seats[hp.seat];
        if (!p || p.id !== hp.id || p === w) continue;
        const pay = Math.min(each, p.chips);
        if (pay <= 0) continue;
        p.chips -= pay;
        w.chips += pay;
        payments.push({ seat: hp.seat, name: p.name, amount: pay });
      }
      const total = payments.reduce((a, x) => a + x.amount, 0);
      this.lastResult.shown[ws] = w.hand;
      this.cur.shown[w.id] = true;
      this.addLog(`🎯 27ゲーム! ${w.name} が 7-2 で${bluff ? "ブラフ成功" : "勝利"}: 全員から ${each} ずつ(合計 ${total})`);
      results.push({ seat: ws, name: w.name, cards: w.hand.slice(), each, total, bluff, payments });
    }
    if (results.length) {
      this.lastResult.sevenDeuce = results;
      this.cur.sevenDeuce = results.map((r) => ({ name: r.name, total: r.total }));
      this.recordStep(`27ゲーム! ${results.map((r) => `${r.name} が全員から ${r.each} ずつ`).join(" / ")}`, !bluff);
      for (const r of results) this.highlights.sevenDeuce.push({ no: this.handNo, name: r.name, each: r.each, bluff: r.bluff });
    }
  }

  endHand() {
    clearTimeout(this.timer);
    clearTimeout(this.runoutTimer);
    clearTimeout(this.ritTimer);
    this.runout = null;
    this.ritVote = null;
    this.stage = "showdown";
    this.toAct = -1;
    for (const p of this.seats) if (p) p.bet = 0;
    if (this.cur) {
      this.cur.board = this.board.slice();
      this.cur.board2 = this.board2 ? this.board2.slice() : null;
      this.cur.winners = this.lastResult.winners;
      for (const hp of this.cur.players) {
        const p = this.seats[hp.seat];
        hp.end = p && p.id === hp.id ? p.chips : 0;
      }
      this.cur.done = true;
      this.history.push(this.cur);
      if (this.history.length > 30) this.history.shift();
      // タイムバンクの回復
      const st = this.settings;
      for (const hp of this.cur.players) {
        const p = this.seats[hp.seat];
        if (!p || p.id !== hp.id) continue;
        p.tbHands = (p.tbHands || 0) + 1;
        if (st.tbRecover > 0 && p.tbHands >= st.tbRecover) {
          p.tbHands = 0;
          if (p.tbCards < st.tbCards) p.tbCards++;
        }
      }
      const pot = this.potTotal() - (this.refunded || 0);
      const top = this.lastResult.winners[0];
      if (top && (!this.highlights.maxPot || pot > this.highlights.maxPot.amount)) {
        this.highlights.maxPot = { no: this.handNo, name: top.name, amount: pot, handName: top.handName || null };
      }
      try { this.onHandEnd(this.cur); } catch (e) { console.error(e); }
    }
    if (this.endRequested) {
      for (const p of this.seats) if (p) p.pendingAddon = 0;
      return this.finalizeGame();
    }
    for (const p of this.seats) if (p && p.pendingAddon) this.applyAddon(p, p.pendingAddon);
    this.scheduleNext();
  }

  scheduleNext() {
    clearTimeout(this.nextTimer);
    if (this.paused) return;
    // 27ゲームの演出があるときは少し長めに待つ
    const extra = this.lastResult && this.lastResult.sevenDeuce ? Math.min(4000, this.nextHandDelayMs) : 0;
    this.nextTimer = setTimeout(() => {
      if (!this.startHand()) { this.stage = "waiting"; this.onChange(); }
    }, this.nextHandDelayMs + extra);
  }

  // ---------- 持ち時間 ----------
  startTimer() {
    clearTimeout(this.timer);
    this.deadline = 0;
    if (!this.actionTimeoutMs) return;
    const who = this.toAct;
    const hand = this.handNo;
    const arm = (ms) => {
      this.deadline = Date.now() + ms;
      this.timerSpan = ms;
      this.timer = setTimeout(onExpire, ms);
    };
    const onExpire = () => {
      const p = this.seats[who];
      if (!p || this.toAct !== who || this.handNo !== hand) return;
      const legal = this.legalActions(who);
      if (!legal) return;
      // タイムバンクがあれば自動で1枚使う
      if (p.tbCards > 0) {
        p.tbCards--;
        this.addLog(`${p.name}: ⏱ タイムバンク使用 (+${this.settings.tbSec}秒、残り${p.tbCards}枚)`);
        arm(this.opts.tbMs ?? this.settings.tbSec * 1000);
        this.onChange();
        return;
      }
      this.addLog(`${p.name}: 時間切れ`);
      p.timeouts = (p.timeouts || 0) + 1;
      if (p.timeouts >= 2 && !p.sittingOut) {
        p.sitOutNext = true;
        this.addLog(`${p.name} は時間切れが続いたため、次のハンドから自動で離席します`);
      }
      this.act(p.id, { type: legal.canCheck ? "check" : "fold" }, true);
    };
    arm(this.actionTimeoutMs);
  }

  destroy() {
    clearTimeout(this.timer);
    clearTimeout(this.runoutTimer);
    clearTimeout(this.ritTimer);
    clearTimeout(this.nextTimer);
  }

  // ---------- ゲーム終了 ----------
  endGame(playerId) {
    this.requireHost(playerId);
    if (this.ended) throw new Error("このゲームはもう終了しています");
    if (this.isBetting()) {
      this.endRequested = true;
      this.addLog("ホストがゲーム終了を選びました。このハンドが終わったら終了します");
      this.onChange();
      return;
    }
    this.finalizeGame();
  }

  cancelEnd(playerId) {
    this.requireHost(playerId);
    if (!this.endRequested || this.ended) return;
    this.endRequested = false;
    this.addLog("ゲーム終了を取り消しました");
    this.onChange();
  }

  finalizeGame() {
    clearTimeout(this.timer);
    clearTimeout(this.nextTimer);
    this.ended = true;
    this.endRequested = false;
    this.stage = "ended";
    this.toAct = -1;
    this.lastGame = this.gameSummary(true);
    this.addLog("ゲームを終了しました");
    try { this.onGameEnd(this.lastGame); } catch (e) { console.error(e); }
    this.onChange();
  }

  // ---------- 12時間の自動終了 ----------
  endsAt() {
    return this.handNo > 0 && this.maxGameMs ? this.gameStartedAt + this.maxGameMs : 0;
  }

  timeUp() {
    const e = this.endsAt();
    return !!e && Date.now() >= e;
  }

  // 定期的に呼ばれる。時間になったら、ハンド中なら終了を予約、そうでなければ終了
  checkTimeLimit() {
    if (this.ended || !this.timeUp()) return;
    if (this.isBetting()) {
      if (!this.endRequested) {
        this.endRequested = true;
        this.endReason = "time";
        this.addLog("開始から12時間たったため、このハンドで終了します");
        this.onChange();
      }
      return;
    }
    this.endReason = "time";
    this.addLog("開始から12時間たったため、ゲームを終了します");
    this.finalizeGame();
  }

  // ---------- ゲーム手数料 ----------
  // 終了時に参加者全員から決まった額を記録し(持ち点と関係なく)、開発者の収支に入れる。チップは動かさない
  applyFee(players) {
    const f = this.opts.getFee ? this.opts.getFee() : null;
    if (!f || !f.enabled || !f.amount || !f.receiverId) return { players, fee: null };
    const rid = "u:" + f.receiverId;
    const payers = players.filter((p) => p.id !== rid && p.bought > 0);
    if (!payers.length) return { players, fee: null };
    const total = f.amount * payers.length;
    let dev = players.find((p) => p.id === rid);
    const out = players.map((p) => {
      const fee = p.id === rid ? total : payers.includes(p) ? -f.amount : 0;
      return { ...p, fee, net: p.chips - p.bought + fee, isDev: p.id === rid };
    });
    if (!dev) out.push({ id: rid, name: f.receiverName || "開発者", chips: 0, bought: 0, fee: total, net: total, seated: false, isDev: true, notPlaying: true });
    out.sort((a, b) => b.net - a.net);
    return { players: out, fee: { amount: f.amount, count: payers.length, total, receiverId: rid, receiverName: f.receiverName || "開発者" } };
  }

  // このゲームの集計(ID付き。外に出すときは viewer に合わせて変換する)
  gameSummary(final = false) {
    const base = this.leaderboard(true);
    const { players, fee } = final ? this.applyFee(base) : { players: base, fee: null };
    return {
      gameId: this.gameId,
      game: this.settings.game,
      sb: this.settings.sb,
      bb: this.settings.bb,
      hands: this.handNo,
      startedAt: this.gameStartedAt,
      endedAt: this.ended ? Date.now() : null,
      players,
      fee,
      endReason: this.endReason,
      highlights: this.highlights,
    };
  }

  newGame(playerId, gameId) {
    this.requireHost(playerId);
    if (!this.ended) throw new Error("先にゲームを終了してください");
    this.seats = new Array(MAX_SEATS).fill(null);
    Object.assign(this, {
      stats: {}, history: [], handNo: 0, dealer: -1, board: [], board2: null, lastResult: null,
      level: 0, levelStartedAt: 0, ended: false, endRequested: false, lastGame: null, stage: "waiting",
      gameId, gameStartedAt: Date.now(), participants: [], highlights: { maxPot: null, sevenDeuce: [] }, paused: false, endReason: null,
    });
    this.addLog("新しいゲームが始まりました。バイインして着席してください");
    this.onChange();
  }

  summaryFor(sum, playerId) {
    if (!sum) return null;
    // ログインIDは外に出さない(手数料を受け取る開発者のIDも)
    const fee = sum.fee ? (({ receiverId, ...f }) => f)(sum.fee) : sum.fee;
    return { ...sum, fee, players: sum.players.map(({ id, ...r }) => ({ ...r, isMe: id === playerId })) };
  }

  // ---------- 収支・履歴 ----------
  leaderboard(withIds = false) {
    return Object.entries(this.stats).map(([id, st]) => {
      const i = this.findSeat(id);
      const p = this.seats[i];
      const chips = p ? p.chips + (this.isBetting() ? p.totalBet : 0) : st.final || 0;
      const row = { name: st.name, chips, bought: st.bought, net: chips - st.bought, seated: !!p };
      if (withIds) row.id = id;
      return row;
    }).sort((a, b) => b.net - a.net);
  }

  historyFor(playerId) {
    return this.history.slice().reverse().map((h) => ({
      no: h.no, game: h.game, sb: h.sb, bb: h.bb, board: h.board, board2: h.board2 || null, sevenDeuce: h.sevenDeuce || null, actions: h.actions, winners: h.winners, t: h.t,
      players: h.players.map((p) => ({
        name: p.name, seat: p.seat, start: p.start, end: p.end, isMe: p.id === playerId,
        cards: h.shown[p.id] || p.id === playerId ? p.cards : null,
      })),
    }));
  }

  // ---------- 保存と復元 ----------
  toSnapshot() {
    const betting = this.isBetting();
    const stats = JSON.parse(JSON.stringify(this.stats));
    for (const p of this.seats) {
      if (p && p.leaving && stats[p.id]) stats[p.id].final = p.chips + (betting ? p.totalBet : 0);
    }
    return {
      v: 1,
      settings: this.settings,
      hostId: this.hostId,
      handNo: this.handNo,
      dealer: this.dealer,
      level: this.level,
      levelStartedAt: this.levelStartedAt,
      stats,
      history: this.history.slice(-20),
      gameId: this.gameId, gameStartedAt: this.gameStartedAt, ended: this.ended, lastGame: this.lastGame, endReason: this.endReason,
      participants: this.participants, highlights: this.highlights,
      // ハンド途中で保存された場合は、そのハンドで出したチップを戻した状態で保存する
      seats: this.seats.map((p) => p && !p.leaving && {
        id: p.id, name: p.name, chips: p.chips + (betting ? p.totalBet : 0),
        tbCards: p.tbCards, tbHands: p.tbHands, sittingOut: p.sittingOut || p.sitOutNext,
      }),
    };
  }

  static fromSnapshot(snap, opts = {}) {
    const t = new Table(snap.settings, opts);
    Object.assign(t, {
      hostId: snap.hostId, handNo: snap.handNo || 0, dealer: snap.dealer ?? -1,
      level: snap.level || 0, levelStartedAt: snap.levelStartedAt || 0,
      stats: snap.stats || {}, history: snap.history || [],
      gameId: snap.gameId || opts.gameId || null, gameStartedAt: snap.gameStartedAt || Date.now(),
      ended: !!snap.ended, lastGame: snap.lastGame || null, participants: snap.participants || [], endReason: snap.endReason || null,
      highlights: snap.highlights || { maxPot: null, sevenDeuce: [] },
    });
    if (t.ended) t.stage = "ended";
    (snap.seats || []).forEach((s, i) => {
      if (!s) return;
      t.seats[i] = {
        id: s.id, name: s.name, chips: s.chips, hand: [], bet: 0, totalBet: 0,
        folded: false, allIn: false, acted: false, inHand: false, connected: false, leaving: false, pendingAddon: 0, lastAction: null,
        sittingOut: !!s.sittingOut, sitOutNext: false, owesBB: false, timeouts: 0,
        tbCards: s.tbCards ?? t.settings.tbCards, tbHands: s.tbHands || 0,
      };
    });
    t.addLog("部屋を復元しました。「ゲーム開始」で再開できます");
    return t;
  }

  // ---------- 各プレイヤーに見せてよい情報 ----------
  viewFor(playerId) {
    const me = this.findSeat(playerId);
    const shown = (this.lastResult && this.lastResult.shown) || {};
    const s = this.settings;
    return {
      stage: this.stage,
      game: this.game,
      gameName: GAMES[this.game].name,
      handNo: this.handNo,
      board: this.board,
      board2: this.board2,
      runout: !!this.runout,
      ritVote: this.ritVote && {
        deadline: this.ritVote.deadline,
        canVote: me in this.ritVote.votes && this.ritVote.votes[me] === null,
        votes: Object.entries(this.ritVote.votes).map(([seat, v]) => ({ name: this.seats[seat] ? this.seats[seat].name : "", vote: v })),
      },
      pot: this.potTotal(),
      currentBet: this.currentBet,
      dealer: this.dealer,
      toAct: this.toAct,
      deadline: this.toAct >= 0 ? this.deadline : 0,
      actionMs: this.actionTimeoutMs,
      sb: this.sb,
      bb: this.bb,
      level: this.level + 1,
      nextLevelAt: s.levelMinutes > 0 && this.levelStartedAt ? this.levelStartedAt + s.levelMinutes * 60000 : 0,
      settings: s,
      isHost: this.canManage(playerId),
      isRealHost: playerId === this.hostId,
      hostName: (this.seats.find((p) => p && p.id === this.hostId) || {}).name || "",
      paused: this.paused,
      mySeat: me,
      legal: me >= 0 ? this.legalActions(me) : null,
      addon: me >= 0 ? this.addonLimits(this.seats[me]) : null,
      needBuyin: this.needsBuyin(playerId),
      canShow: me >= 0 && this.canShow(me),
      canStart: !this.isBetting() && (this.stage === "waiting" || this.paused) && this.canStart(),
      lastResult: this.lastResult && { winners: this.lastResult.winners, winSeats: this.lastResult.winSeats, sevenDeuce: this.lastResult.sevenDeuce || null },
      timerSpan: this.timerSpan || this.actionTimeoutMs,
      log: this.log.slice(-20),
      seq: this.seq,
      leaderboard: this.leaderboard(),
      gameId: this.gameId,
      gameStartedAt: this.gameStartedAt,
      endsAt: this.ended ? 0 : this.endsAt(),
      endReason: this.endReason,
      ended: this.ended,
      endRequested: this.endRequested,
      lastGame: this.summaryFor(this.lastGame, playerId),
      seats: this.seats.map((p, i) => p && {
        name: p.name,
        chips: p.chips,
        bet: p.bet,
        committed: p.totalBet || 0,
        folded: p.folded,
        allIn: p.allIn,
        inHand: p.inHand,
        connected: p.connected,
        isHost: p.id === this.hostId,
        cards: i === me && p.hand.length ? p.hand
          : shown[i] || (this.runout && p.inHand && !p.folded ? p.hand : null),
        equity: this.equity && this.equity[i] !== undefined ? this.equity[i] : null,
        hasCards: p.inHand && !p.folded && p.hand.length > 0,
        holeCount: p.hand.length,
        lastAction: p.lastAction,
        pendingAddon: p.pendingAddon || 0,
        sittingOut: !!p.sittingOut,
        sitOutNext: !!p.sitOutNext,
        owesBB: !!p.owesBB,
        tbCards: p.tbCards || 0,
      }),
    };
  }
}

module.exports = { Table, newDeck, bestHand, equity, normalizeSettings, GAMES, RIT_MODES };
