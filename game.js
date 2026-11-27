// テキサスホールデムのゲーム進行(サーバー側だけで動く)
const crypto = require("crypto");
const { Hand } = require("pokersolver");

const MAX_SEATS = 9;

function newDeck() {
  const d = [];
  for (const s of "shdc") for (const r of "23456789TJQKA") d.push(r + s);
  for (let i = d.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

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

class Table {
  constructor({ stack = 1000, sb = 10, bb = 20, actionTimeoutMs = 30000, nextHandDelayMs = 5000 } = {}) {
    this.stack = stack;
    this.sb = sb;
    this.bb = bb;
    this.actionTimeoutMs = actionTimeoutMs;
    this.nextHandDelayMs = nextHandDelayMs;
    this.seats = new Array(MAX_SEATS).fill(null);
    this.stage = "waiting"; // waiting | preflop | flop | turn | river | showdown
    this.dealer = -1;
    this.board = [];
    this.deck = [];
    this.currentBet = 0;
    this.minRaise = bb;
    this.toAct = -1;
    this.deadline = 0;
    this.lastResult = null;
    this.log = [];
    this.handNo = 0;
    this.timer = null;
    this.nextTimer = null;
    this.onChange = () => {};
  }

  // ---------- 席の管理 ----------
  findSeat(playerId) {
    return this.seats.findIndex((p) => p && p.id === playerId);
  }

  sit(playerId, name) {
    const existing = this.findSeat(playerId);
    if (existing >= 0) {
      this.seats[existing].name = name || this.seats[existing].name;
      this.seats[existing].leaving = false;
      return existing;
    }
    const idx = this.seats.findIndex((s) => s === null);
    if (idx < 0) throw new Error("満席です");
    this.seats[idx] = {
      id: playerId, name, chips: this.stack, hand: [], bet: 0, totalBet: 0,
      folded: false, allIn: false, acted: false, inHand: false,
      connected: true, leaving: false,
    };
    this.addLog(`${name} が着席しました`);
    return idx;
  }

  leave(playerId) {
    const i = this.findSeat(playerId);
    if (i < 0) return;
    const p = this.seats[i];
    if (p.inHand && !p.folded && this.isBetting()) {
      if (this.toAct === i) this.act(playerId, { type: "fold" });
      else { p.folded = true; this.afterAction(null); }
    }
    if (p.inHand && this.isBetting()) p.leaving = true;
    else this.seats[i] = null;
    this.addLog(`${p.name} が退席しました`);
    this.onChange();
  }

  rebuy(playerId) {
    const i = this.findSeat(playerId);
    if (i < 0) return;
    const p = this.seats[i];
    if (p.inHand && this.isBetting()) throw new Error("ハンド中は補充できません");
    if (p.chips > 0) throw new Error("チップが0のときだけ補充できます");
    p.chips = this.stack;
    this.addLog(`${p.name} がチップを補充しました (+${this.stack})`);
    this.onChange();
  }

  isBetting() {
    return ["preflop", "flop", "turn", "river"].includes(this.stage);
  }

  addLog(msg) {
    this.log.push(msg);
    if (this.log.length > 40) this.log.shift();
  }

  // 座席を時計回りにたどる
  nextIndex(from, pred) {
    for (let k = 1; k <= MAX_SEATS; k++) {
      const i = (from + k + MAX_SEATS) % MAX_SEATS;
      if (this.seats[i] && pred(this.seats[i], i)) return i;
    }
    return -1;
  }

  canAct(p) {
    return p && p.inHand && !p.folded && !p.allIn;
  }

  // ---------- ハンド開始 ----------
  canStart() {
    return this.seats.filter((p) => p && p.chips > 0 && !p.leaving).length >= 2;
  }

  startHand() {
    if (this.isBetting()) return false;
    clearTimeout(this.nextTimer);
    // 退席予定の人を外す
    this.seats = this.seats.map((p) => (p && p.leaving ? null : p));
    if (!this.canStart()) {
      this.stage = "waiting";
      this.onChange();
      return false;
    }
    this.handNo++;
    this.deck = newDeck();
    this.board = [];
    this.lastResult = null;
    for (const p of this.seats) {
      if (!p) continue;
      Object.assign(p, { hand: [], bet: 0, totalBet: 0, folded: false, allIn: false, acted: false });
      p.inHand = p.chips > 0;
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
    this.addLog(`--- ハンド #${this.handNo} ---`);
    this.postBlind(sbIdx, this.sb, "SB");
    this.postBlind(bbIdx, this.bb, "BB");
    // 2枚ずつ配る
    for (let r = 0; r < 2; r++) {
      let i = sbIdx;
      for (let n = 0; n < players; n++) {
        this.seats[i].hand.push(this.deck.pop());
        i = this.nextIndex(i, inHand);
      }
    }
    this.stage = "preflop";
    this.currentBet = this.bb;
    this.minRaise = this.bb;
    this.toAct = this.nextIndex(bbIdx, (p) => this.canAct(p));
    // ブラインドだけで全員オールインになった場合など
    if (this.toAct < 0 || this.roundComplete()) this.nextStreet();
    else this.startTimer();
    this.onChange();
    return true;
  }

  postBlind(i, amount, label) {
    const p = this.seats[i];
    const amt = Math.min(amount, p.chips);
    p.chips -= amt;
    p.bet += amt;
    p.totalBet += amt;
    if (p.chips === 0) p.allIn = true;
    this.addLog(`${p.name}: ${label} ${amt}`);
  }

  // ---------- アクション ----------
  legalActions(i) {
    const p = this.seats[i];
    if (!this.isBetting() || i !== this.toAct || !this.canAct(p)) return null;
    const toCall = Math.min(this.currentBet - p.bet, p.chips);
    const maxTo = p.bet + p.chips;
    const minTo = Math.min(this.currentBet + this.minRaise, maxTo);
    return {
      canCheck: toCall === 0,
      toCall,
      canRaise: maxTo > this.currentBet,
      minRaiseTo: minTo,
      maxRaiseTo: maxTo,
    };
  }

  act(playerId, { type, amount }) {
    const i = this.findSeat(playerId);
    if (i < 0) throw new Error("着席していません");
    const legal = this.legalActions(i);
    if (!legal) throw new Error("あなたの番ではありません");
    const p = this.seats[i];

    if (type === "fold") {
      p.folded = true;
      this.addLog(`${p.name}: フォールド`);
    } else if (type === "check") {
      if (!legal.canCheck) throw new Error("チェックできません");
      this.addLog(`${p.name}: チェック`);
    } else if (type === "call") {
      if (legal.toCall === 0) throw new Error("コールする額がありません");
      this.putChips(p, legal.toCall);
      this.addLog(`${p.name}: コール ${legal.toCall}${p.allIn ? " (オールイン)" : ""}`);
    } else if (type === "raise" || type === "allin") {
      if (!legal.canRaise && type === "raise") throw new Error("レイズできません");
      let to = type === "allin" ? legal.maxRaiseTo : Math.floor(Number(amount));
      if (!Number.isFinite(to)) throw new Error("金額が不正です");
      to = Math.min(to, legal.maxRaiseTo);
      if (to < legal.minRaiseTo && to !== legal.maxRaiseTo) throw new Error(`最低 ${legal.minRaiseTo} まで上げてください`);
      if (to <= this.currentBet) {
        // 持ち点がコール額以下のオールイン
        this.putChips(p, to - p.bet);
        this.addLog(`${p.name}: コール ${to} (オールイン)`);
      } else {
        const raiseBy = to - this.currentBet;
        if (raiseBy >= this.minRaise) this.minRaise = raiseBy;
        const wasBet = this.currentBet === 0;
        this.putChips(p, to - p.bet);
        this.currentBet = to;
        for (const o of this.seats) if (o && o !== p) o.acted = false;
        this.addLog(`${p.name}: ${wasBet ? "ベット" : "レイズ"} ${to}${p.allIn ? " (オールイン)" : ""}`);
      }
    } else {
      throw new Error("不明なアクションです");
    }
    p.acted = true;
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
    if (this.alive().length === 1) return this.finishFolded();
    if (this.roundComplete()) return this.nextStreet();
    const from = i === null ? this.toAct - 1 : i;
    if (i === null && this.canAct(this.seats[this.toAct])) return this.startTimer();
    this.toAct = this.nextIndex(from, (p) => this.canAct(p));
    this.startTimer();
  }

  nextStreet() {
    clearTimeout(this.timer);
    for (const p of this.seats) if (p) { p.bet = 0; p.acted = false; }
    this.currentBet = 0;
    this.minRaise = this.bb;
    const order = ["preflop", "flop", "turn", "river"];
    const idx = order.indexOf(this.stage);
    if (idx === 3) return this.showdown();
    this.stage = order[idx + 1];
    this.deck.pop(); // バーンカード
    const n = this.stage === "flop" ? 3 : 1;
    for (let k = 0; k < n; k++) this.board.push(this.deck.pop());
    const actors = this.seats.filter((p) => this.canAct(p));
    if (actors.length <= 1) return this.nextStreet(); // 残りは自動でめくる
    this.toAct = this.nextIndex(this.dealer, (p) => this.canAct(p));
    this.startTimer();
  }

  // ---------- 決着 ----------
  finishFolded() {
    const winner = this.alive()[0];
    const pot = this.seats.reduce((s, p) => s + (p ? p.totalBet : 0), 0);
    winner.chips += pot;
    this.addLog(`${winner.name} が ${pot} を獲得`);
    this.lastResult = { winners: [{ name: winner.name, amount: pot, handName: null }], shown: {} };
    this.endHand();
  }

  // サイドポットを計算する
  buildPots() {
    const contributors = this.seats.filter((p) => p && p.totalBet > 0);
    const levels = [...new Set(this.alive().map((p) => p.totalBet))].sort((a, b) => a - b);
    const pots = [];
    let prev = 0;
    for (const lv of levels) {
      let amount = 0;
      for (const p of contributors) amount += Math.max(0, Math.min(p.totalBet, lv) - prev);
      const eligible = this.alive().filter((p) => p.totalBet >= lv);
      if (amount > 0) pots.push({ amount, eligible });
      prev = lv;
    }
    // 降りた人が最大額より多く出していた分(通常は起きない)を最後のポットへ
    let rest = 0;
    for (const p of contributors) rest += Math.max(0, p.totalBet - prev);
    if (rest > 0 && pots.length) pots[pots.length - 1].amount += rest;
    return pots;
  }

  showdown() {
    clearTimeout(this.timer);
    this.stage = "showdown";
    this.toAct = -1;
    const alive = this.alive();
    const solved = new Map(alive.map((p) => [p, Hand.solve([...p.hand, ...this.board])]));
    const won = new Map();
    for (const pot of this.buildPots()) {
      const hands = pot.eligible.map((p) => solved.get(p));
      const winHands = Hand.winners(hands);
      const winners = pot.eligible.filter((p) => winHands.includes(solved.get(p)));
      // 端数はディーラーの左隣から近い順に
      const ordered = [];
      let i = this.dealer;
      for (let k = 0; k < MAX_SEATS; k++) {
        i = (i + 1) % MAX_SEATS;
        if (winners.includes(this.seats[i])) ordered.push(this.seats[i]);
      }
      const share = Math.floor(pot.amount / ordered.length);
      let odd = pot.amount - share * ordered.length;
      for (const w of ordered) {
        const amt = share + (odd-- > 0 ? 1 : 0);
        w.chips += amt;
        won.set(w, (won.get(w) || 0) + amt);
      }
    }
    const shown = {};
    this.seats.forEach((p, i) => { if (p && alive.includes(p)) shown[i] = p.hand; });
    const winners = [...won.entries()].map(([p, amount]) => {
      const handName = HAND_NAMES_JA[solved.get(p).name] || solved.get(p).name;
      this.addLog(`${p.name} が ${amount} を獲得 (${handName})`);
      return { name: p.name, amount, handName };
    });
    for (const p of alive) {
      if (!won.has(p)) this.addLog(`${p.name}: ${HAND_NAMES_JA[solved.get(p).name]}`);
    }
    this.lastResult = { winners, shown };
    this.endHand();
  }

  endHand() {
    clearTimeout(this.timer);
    this.stage = "showdown";
    this.toAct = -1;
    for (const p of this.seats) if (p) { p.bet = 0; }
    // 次のハンドを自動で始める
    clearTimeout(this.nextTimer);
    this.nextTimer = setTimeout(() => {
      for (const p of this.seats) if (p) p.inHand = false;
      if (!this.startHand()) { this.stage = "waiting"; this.onChange(); }
    }, this.nextHandDelayMs);
  }

  // ---------- 持ち時間 ----------
  startTimer() {
    clearTimeout(this.timer);
    if (!this.actionTimeoutMs) return;
    this.deadline = Date.now() + this.actionTimeoutMs;
    const who = this.toAct;
    this.timer = setTimeout(() => {
      const p = this.seats[who];
      if (!p || this.toAct !== who) return;
      const legal = this.legalActions(who);
      if (!legal) return;
      this.addLog(`${p.name}: 時間切れ`);
      this.act(p.id, { type: legal.canCheck ? "check" : "fold" });
    }, this.actionTimeoutMs);
  }

  destroy() {
    clearTimeout(this.timer);
    clearTimeout(this.nextTimer);
  }

  // ---------- 各プレイヤーに見せてよい情報 ----------
  viewFor(playerId) {
    const me = this.findSeat(playerId);
    const shown = (this.lastResult && this.lastResult.shown) || {};
    return {
      stage: this.stage,
      board: this.board,
      pot: this.seats.reduce((s, p) => s + (p ? p.totalBet : 0), 0),
      currentBet: this.currentBet,
      dealer: this.dealer,
      toAct: this.toAct,
      deadline: this.toAct >= 0 ? this.deadline : 0,
      sb: this.sb,
      bb: this.bb,
      stack: this.stack,
      mySeat: me,
      legal: me >= 0 ? this.legalActions(me) : null,
      canStart: !this.isBetting() && this.stage === "waiting" && this.canStart(),
      lastResult: this.lastResult && { winners: this.lastResult.winners },
      log: this.log.slice(-15),
      seats: this.seats.map((p, i) => p && {
        name: p.name,
        chips: p.chips,
        bet: p.bet,
        folded: p.folded,
        allIn: p.allIn,
        inHand: p.inHand,
        connected: p.connected,
        // 自分の手札と、ショーダウンで公開された手札だけ見せる
        cards: i === me ? p.hand : shown[i] || null,
        hasCards: p.inHand && !p.folded && p.hand.length > 0,
      }),
    };
  }
}

module.exports = { Table, newDeck };
