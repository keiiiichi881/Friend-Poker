// サーバー本体:画面の配信、部屋ごとのリアルタイム通信、保存
const path = require("path");
const fs = require("fs");
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");
const { Table } = require("./game");
const { makeStore } = require("./store");

const crypto = require("crypto");

// パスワードは scrypt でハッシュ化して保存(元のパスワードは保存しない)
function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(String(password), salt, 32).toString("hex");
  return { hash, salt };
}
function checkPassword(password, user) {
  const { hash } = hashPassword(password, user.salt);
  return crypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(user.hash, "hex"));
}
// スマホで起きやすい入力のずれをそろえる(全角→半角、前後の空白、大文字)
const normId = (v) => String(v || "").normalize("NFKC").trim().toLowerCase();
const normPw = (v) => String(v || "").normalize("NFKC").trim();
// 日本時間の日付 (YYYY-MM-DD)
const jstDay = (t = Date.now()) => new Date(t + 9 * 3600 * 1000).toISOString().slice(0, 10);

// ハンドの記録を、見る人に合わせて変換する(見せていない他人の手札は隠す、IDは出さない)
function handFor(h, viewerId) {
  return {
    no: h.no, game: h.game, sb: h.sb, bb: h.bb, t: h.t, board: h.board || [], board2: h.board2 || null,
    winners: h.winners || [], sevenDeuce: h.sevenDeuce || null, actions: h.actions || [], steps: h.steps || [],
    players: (h.players || []).map((p) => ({
      name: p.name, seat: p.seat, start: p.start, end: p.end, isMe: p.id === viewerId,
      cards: (h.shown && h.shown[p.id]) || p.id === viewerId ? p.cards : null,
    })),
  };
}
function summaryFor(sum, viewerId) {
  if (!sum) return null;
  // ログインIDは外に出さない(手数料を受け取る開発者のIDも)
  const fee = sum.fee ? (({ receiverId, ...f }) => f)(sum.fee) : sum.fee;
  return { ...sum, fee, players: (sum.players || []).map(({ id, ...r }) => ({ ...r, isMe: id === viewerId })) };
}

const STAMPS = ["👍", "😂", "😱", "🔥", "🤔", "👏", "😭", "🙏", "ナイスハンド!", "GG", "早く〜", "やられた…", "オールインだ!", "ナイスフォールド"];

function createServer(opts = {}) {
  const app = express();
  const store = opts.store || makeStore();
  // 開発者: Render の環境変数 ADMIN_IDS にログインIDをカンマ区切りで。先頭の人がゲーム手数料を受け取る
  const adminIds = String(opts.adminIds ?? process.env.ADMIN_IDS ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  const isAdmin = (u) => !!u && adminIds.includes(u.id);
  const fee = { enabled: true, amount: 50, receiverId: adminIds[0] || null, receiverName: null };
  (async () => {
    try {
      const saved = await store.getConfig("fee");
      if (saved) Object.assign(fee, { enabled: !!saved.enabled, amount: Number(saved.amount) || 0 });
      if (fee.receiverId) {
        const u = await store.getUser(fee.receiverId);
        fee.receiverName = u ? u.display : null;
      }
    } catch (e) { console.error("手数料設定の読み込みエラー:", e.message); }
  })();
  const tableOpts = { ...(opts.table || {}), getFee: () => fee, isAdmin: (pid) => typeof pid === "string" && pid.startsWith("u:") && adminIds.includes(pid.slice(2)) };

  // 画面ファイル(index.html)の場所を探す
  const indexFile = ["public/index.html", "Public/index.html", "index.html", "public/public/index.html"]
    .map((p) => path.join(__dirname, p)).find((f) => fs.existsSync(f));
  app.get("/", (req, res) => indexFile ? res.sendFile(indexFile)
    : res.status(500).send("index.html が見つかりません。サーバーにあるもの: " + fs.readdirSync(__dirname).join(", ")));
  app.get("/healthz", (req, res) => res.send("ok"));
  // アイコンやPWA用のファイル(index.html と同じフォルダから配信)
  if (indexFile) {
    const dir = path.dirname(indexFile);
    app.get("/sw.js", (req, res) => { res.set("Cache-Control", "no-cache"); res.sendFile(path.join(dir, "sw.js")); });
    app.use(express.static(dir, { index: false, dotfiles: "ignore" }));
  }

  const server = http.createServer(app);
  const io = new Server(server);
  const rooms = new Map(); // code -> { table, sockets: Map(socketId -> playerId), chat: [], emptySince, saveTimer }

  function broadcast(code) {
    const room = rooms.get(code);
    if (!room) return;
    for (const [sid, pid] of room.sockets) {
      io.to(sid).emit("state", { code, persistent: store.kind !== "memory", stamps: STAMPS, ...room.table.viewFor(pid) });
    }
  }

  function scheduleSave(code) {
    const room = rooms.get(code);
    if (!room) return;
    clearTimeout(room.saveTimer);
    room.saveTimer = setTimeout(() => {
      store.save(code, room.table.toSnapshot()).catch((e) => console.error("保存エラー:", e.message));
    }, opts.saveDelayMs ?? 1500);
  }

  function saveGameRecord(code, table, status) {
    if (!table.gameId) return;
    const summary = status === "ended" && table.lastGame ? table.lastGame : table.gameSummary();
    store.saveGame({
      id: table.gameId, room: code, status, startedAt: table.gameStartedAt,
      endedAt: status === "ended" ? summary.endedAt || Date.now() : null,
      // 手数料を受け取る開発者は、遊んでいなくても「過去のゲーム」に出るようにする
      players: [...new Set([...(table.participants || []), ...(summary.fee ? [summary.fee.receiverId] : [])])], summary,
    }).catch((e) => console.error("ゲームの保存エラー:", e.message));
  }

  function attach(code, table) {
    if (!table.gameId) table.gameId = crypto.randomUUID();
    table.onGameEnd = () => { if ((table.participants || []).length) saveGameRecord(code, table, "ended"); };
    const room = { table, sockets: new Map(), chat: [], emptySince: 0, saveTimer: null };
    rooms.set(code, room);
    table.onChange = () => { broadcast(code); scheduleSave(code); };
    // ログインしている人の成績を、ハンドごとに通算成績へ記録
    table.onHandEnd = (h) => {
      // ハンドの記録(動画再生用)とゲームの集計を保存
      if (table.gameId) {
        const { done, ...data } = h;
        void done;
        store.saveHand(table.gameId, h.no, data).catch((e) => console.error("ハンドの保存エラー:", e.message));
        saveGameRecord(code, table, "playing");
      }
      const day = jstDay();
      const rows = h.players.filter((p) => p.id.startsWith("u:"))
        .map((p) => ({ userId: p.id.slice(2), day, net: p.end - p.start, hands: 1 }));
      if (rows.length) store.addResults(rows).catch((e) => console.error("成績の保存エラー:", e.message));
    };
    return room;
  }

  // 部屋を探す(メモリになければ保存先から復元)
  const loading = new Map();
  async function getRoom(code) {
    if (rooms.has(code)) return rooms.get(code);
    if (!loading.has(code)) {
      loading.set(code, (async () => {
        const snap = await store.load(code);
        if (!snap || rooms.has(code)) return rooms.get(code) || null;
        const room = attach(code, Table.fromSnapshot(snap, tableOpts));
        room.table.checkTimeLimit();
        return room;
      })().finally(() => loading.delete(code)));
    }
    return loading.get(code);
  }

  async function makeCode() {
    for (;;) {
      const code = Math.random().toString(36).slice(2, 7).toUpperCase();
      if (code.length === 5 && !rooms.has(code) && !(await store.exists(code))) return code;
    }
  }

  io.on("connection", (socket) => {
    let joined = null; // { code, playerId }
    let user = null;   // ログイン中なら { id, display }
    let attempts = [];
    let lastChat = 0;

    const reply = (cb, data) => typeof cb === "function" && cb(data);
    const guard = (fn) => async (data, cb) => {
      try { reply(cb, (await fn(data || {})) || { ok: true }); }
      catch (e) { reply(cb, { error: e.message || "エラーが起きました" }); }
    };
    const cleanName = (n) => {
      const name = String(n || "").trim().slice(0, 12);
      if (!name) throw new Error("名前を入力してください");
      return name;
    };

    // ログインしていれば「u:ログインID」、していなければ端末ごとのID
    function resolvePlayer(d) {
      if (user) return { playerId: "u:" + user.id, name: user.display };
      const pid = String(d.playerId || "");
      if (!pid) throw new Error("プレイヤーIDがありません");
      if (pid.startsWith("u:")) throw new Error("ログインし直してください");
      return { playerId: pid, name: cleanName(d.name) };
    }

    // ---------- ログイン ----------
    const ID_RE = /^[a-zA-Z0-9_]{3,16}$/;
    function limitAttempts() {
      const now = Date.now();
      attempts = attempts.filter((t) => now - t < 60000);
      if (attempts.length >= 10) throw new Error("しばらく待ってからもう一度試してください");
      attempts.push(now);
    }
    async function startSession(u) {
      const token = crypto.randomBytes(24).toString("hex");
      await store.createSession(token, u.id);
      user = { id: u.id, display: u.display, isAdmin: isAdmin(u) };
      return { token, user };
    }
    socket.on("register", guard(async (d) => {
      limitAttempts();
      const id = normId(d.loginId);
      if (!ID_RE.test(id)) throw new Error("ログインIDは半角英数字と _ で3〜16文字にしてください");
      const password = normPw(d.password);
      if (password.length < 6) throw new Error("パスワードは6文字以上にしてください");
      const display = cleanName(d.display);
      await store.createUser({ id, display, ...hashPassword(password) });
      if (fee.receiverId === id) fee.receiverName = display;
      return startSession({ id, display });
    }));
    socket.on("login", guard(async (d) => {
      limitAttempts();
      const id = normId(d.loginId);
      const u = await store.getUser(id);
      // どちらが違うのかを分けて伝える(原因がわかるように)。サーバーのログにも残す(パスワードは残さない)
      if (!u) {
        console.log(`ログイン失敗: ID「${id}」は登録されていません`);
        throw new Error(`ログインID「${id}」は登録されていません。表示名ではなく、登録したときのログインIDを入れてください`);
      }
      const raw = String(d.password || "");
      if (!checkPassword(raw, u) && !checkPassword(normPw(raw), u)) {
        console.log(`ログイン失敗: ID「${id}」のパスワードが違います`);
        throw new Error("パスワードが違います");
      }
      return startSession(u);
    }));
    socket.on("auth", guard(async (d) => {
      const uid = d.token ? await store.getSession(String(d.token)) : null;
      const u = uid ? await store.getUser(uid) : null;
      if (!u) { user = null; return { user: null }; }
      user = { id: u.id, display: u.display, isAdmin: isAdmin(u) };
      return { user };
    }));
    socket.on("logout", guard(async (d) => {
      if (d.token) await store.deleteSession(String(d.token));
      user = null;
    }));
    // ---------- 開発者メニュー ----------
    socket.on("adminGet", guard(async () => {
      if (!isAdmin(user)) throw new Error("開発者だけが使えます");
      const games = fee.receiverId ? await store.listGames("u:" + fee.receiverId, 200) : [];
      const receipts = games.filter((g) => g.status === "ended" && g.summary && g.summary.fee)
        .map((g) => ({ room: g.room, endedAt: g.endedAt || g.startedAt, count: g.summary.fee.count, amount: g.summary.fee.amount, total: g.summary.fee.total }));
      return { fee: { enabled: fee.enabled, amount: fee.amount, receiverName: fee.receiverName, receiverId: fee.receiverId }, receipts };
    }));
    socket.on("adminPlaying", guard(async () => {
      if (!isAdmin(user)) throw new Error("開発者だけが使えます");
      const list = await store.listPlayingGames(50);
      return {
        games: list.map((g) => {
          const live = rooms.get(g.room);
          return {
            id: g.id, room: g.room, startedAt: g.startedAt, hands: (g.summary && g.summary.hands) || 0,
            players: g.summary ? g.summary.players.length : 0,
            seated: live && live.table.gameId === g.id ? live.table.seats.filter(Boolean).length : 0,
          };
        }),
      };
    }));
    socket.on("adminEndGame", guard(async (d) => {
      if (!isAdmin(user)) throw new Error("開発者だけが使えます");
      const g = await store.getGame(String(d.gameId || ""));
      if (!g) throw new Error("ゲームが見つかりません");
      if (g.status === "ended") return { done: true };
      const room = await getRoom(g.room);
      if (room && room.table.gameId === g.id && !room.table.ended) {
        room.table.endReason = room.table.endReason || "admin";
        room.table.endGame("u:" + user.id);
        return { done: !room.table.endRequested, requested: !!room.table.endRequested };
      }
      // 部屋がもう残っていない場合は、記録だけ終了にする
      await store.saveGame({ ...g, status: "ended", endedAt: Date.now() });
      return { done: true };
    }));
    socket.on("adminResetPassword", guard(async (d) => {
      if (!isAdmin(user)) throw new Error("開発者だけが使えます");
      const id = normId(d.loginId);
      const u = await store.getUser(id);
      if (!u) throw new Error(`ログインID「${id}」は登録されていません`);
      const password = normPw(d.password);
      if (password.length < 6) throw new Error("パスワードは6文字以上にしてください");
      const h = hashPassword(password);
      await store.setPassword(id, h.hash, h.salt);
      return { id, display: u.display };
    }));
    socket.on("adminSetFee", guard(async (d) => {
      if (!isAdmin(user)) throw new Error("開発者だけが使えます");
      const amount = Math.floor(Number(d.amount));
      if (!Number.isFinite(amount) || amount < 0 || amount > 1000000) throw new Error("手数料は0〜1,000,000で入れてください");
      fee.enabled = !!d.enabled;
      fee.amount = amount;
      await store.setConfig("fee", { enabled: fee.enabled, amount: fee.amount });
      return { fee: { enabled: fee.enabled, amount: fee.amount } };
    }));

    socket.on("rename", guard(async (d) => {
      if (!user) throw new Error("ログインしていません");
      const display = cleanName(d.display);
      await store.setDisplay(user.id, display);
      if (fee.receiverId === user.id) fee.receiverName = display;
      user.display = display;
      // 座っている部屋の名前も変える
      const pid = "u:" + user.id;
      for (const [code, room] of rooms) {
        const i = room.table.findSeat(pid);
        if (i >= 0) room.table.seats[i].name = display;
        if (room.table.stats[pid]) room.table.stats[pid].name = display;
        if (i >= 0) broadcast(code);
      }
      if (joined) joined.name = display;
      return { user };
    }));
    socket.on("ranking", guard(async (d) => {
      const since = d.period === "month" ? jstDay().slice(0, 8) + "01" : null;
      const list = await store.ranking(since);
      return { ranking: list.map((r) => ({ display: r.display, net: r.net, hands: r.hands, days: r.days, me: !!user && r.id === user.id })) };
    }));

    // 部屋に入る。初めての人はバイイン額を選ぶまで観戦扱い
    async function enter(code, playerId, name, buyin) {
      const room = await getRoom(code);
      if (!room) throw new Error("部屋が見つかりません");
      if (joined && joined.code !== code) leaveSocket();
      const t = room.table;
      const need = t.needsBuyin(playerId);
      if (!need || buyin !== undefined) {
        t.sit(playerId, name, buyin);
        t.seats[t.findSeat(playerId)].connected = true;
      }
      // ホストが誰もいない部屋(全員が抜けた部屋など)は、入った人がホストになる
      if (!t.hostId) { t.hostId = playerId; t.addLog(`${name} がホストになりました`); }
      room.sockets.set(socket.id, playerId);
      room.emptySince = 0;
      socket.join(code);
      joined = { code, playerId, name };
      socket.emit("chatHistory", room.chat);
      broadcast(code);
      scheduleSave(code);
      const seated = t.findSeat(playerId) >= 0;
      return { code, needBuyin: !seated, buyinMin: t.settings.buyinMin, buyinMax: t.settings.buyinMax };
    }

    function leaveSocket() {
      const room = rooms.get(joined.code);
      if (room) {
        room.sockets.delete(socket.id);
        if (room.sockets.size === 0) room.emptySince = Date.now();
      }
      socket.leave(joined.code);
      joined = null;
    }

    socket.on("create", guard(async (d) => {
      const { playerId, name } = resolvePlayer(d);
      const table = new Table({ bb: d.bb, game: d.game, buyinMin: d.buyinMin, buyinMax: d.buyinMax, stack: d.buyinMin }, tableOpts);
      table.hostId = playerId; // 部屋を作った人がホスト
      const code = await makeCode();
      attach(code, table);
      return enter(code, playerId, name, d.buyin);
    }));

    socket.on("join", guard(async (d) => {
      const { playerId, name } = resolvePlayer(d);
      return enter(String(d.code || "").trim().toUpperCase(), playerId, name, d.buyin);
    }));

    const withRoom = (fn) => guard(async (d) => {
      if (!joined) throw new Error("部屋に入っていません");
      const room = rooms.get(joined.code);
      if (!room) throw new Error("部屋が見つかりません");
      return fn(room, d);
    });

    socket.on("start", withRoom(({ table }) => {
      if (table.paused && table.hostId !== joined.playerId) throw new Error("一時停止中です。ホストが再開できます");
      if (!table.startHand(true)) throw new Error("チップを持った人が2人以上必要です");
    }));
    socket.on("action", withRoom(({ table }, d) => table.act(joined.playerId, d)));
    socket.on("sit", withRoom((room, d) => {
      const t = room.table;
      t.sit(joined.playerId, joined.name, d.buyin);
      t.seats[t.findSeat(joined.playerId)].connected = true;
      t.onChange();
    }));
    socket.on("addon", withRoom(({ table }, d) => table.addon(joined.playerId, d.amount)));
    socket.on("sitout", withRoom(({ table }, d) => table.setSitOut(joined.playerId, !!d.out)));
    socket.on("rit", withRoom(({ table }, d) => table.voteRit(joined.playerId, !!d.yes)));
    socket.on("show", withRoom(({ table }) => table.showCards(joined.playerId)));
    socket.on("settings", withRoom(({ table }, d) => table.updateSettings(joined.playerId, d)));
    socket.on("pause", withRoom(({ table }, d) => table.setPaused(joined.playerId, d.paused)));
    socket.on("history", withRoom(({ table }) => ({ history: table.historyFor(joined.playerId) })));

    // ---------- ゲーム終了・新しいゲーム ----------
    socket.on("endGame", withRoom(({ table }) => table.endGame(joined.playerId)));
    socket.on("cancelEnd", withRoom(({ table }) => table.cancelEnd(joined.playerId)));
    socket.on("newGame", withRoom(({ table }) => table.newGame(joined.playerId, crypto.randomUUID())));

    // ---------- 過去のゲームとハンド履歴 ----------
    const viewerOf = (d) => {
      if (user) return "u:" + user.id;
      const pid = String(d.playerId || "");
      if (!pid || pid.startsWith("u:")) throw new Error("ログインし直してください");
      return pid;
    };
    socket.on("games", guard(async (d) => {
      const vid = viewerOf(d);
      const list = await store.listGames(vid, 50);
      return {
        games: list.map((g) => {
          const sum = summaryFor(g.summary, vid);
          const me = sum.players.find((p) => p.isMe);
          return { id: g.id, room: g.room, status: g.status, startedAt: g.startedAt, endedAt: g.endedAt, summary: sum, myNet: me ? me.net : null };
        }),
      };
    }));
    socket.on("gameHands", guard(async (d) => {
      const vid = viewerOf(d);
      const id = String(d.gameId || "");
      const g = await store.getGame(id);
      // 進行中で、まだ記録がないゲームは、部屋にいる人なら空の一覧を返す
      const inRoom = joined && rooms.get(joined.code) && rooms.get(joined.code).table.gameId === id;
      if (!g && !inRoom) throw new Error("ゲームが見つかりません");
      if (g && !g.players.includes(vid) && !inRoom) throw new Error("このゲームには参加していません");
      const hands = g ? await store.listHands(id) : [];
      return {
        game: g ? { id: g.id, room: g.room, status: g.status, startedAt: g.startedAt, endedAt: g.endedAt, summary: summaryFor(g.summary, vid) } : null,
        hands: hands.map((h) => handFor(h, vid)).reverse(),
      };
    }));

    socket.on("kick", withRoom((room, d) => {
      const kickedId = room.table.kick(joined.playerId, Number(d.seat));
      for (const [sid, pid] of room.sockets) {
        if (pid !== kickedId) continue;
        io.to(sid).emit("kicked");
        room.sockets.delete(sid);
        const s = io.sockets.sockets.get(sid);
        if (s) s.leave(joined.code);
      }
    }));

    socket.on("chat", withRoom((room, d) => {
      const now = Date.now();
      if (now - lastChat < 600) throw new Error("少し待ってから送ってください");
      lastChat = now;
      const t = room.table;
      const seat = t.findSeat(joined.playerId);
      if (seat < 0) throw new Error("着席していません");
      let text;
      let stamp = false;
      if (d.stamp !== undefined) {
        text = STAMPS[Number(d.stamp)];
        if (!text) throw new Error("スタンプがありません");
        stamp = true;
      } else {
        text = String(d.text || "").trim().slice(0, 100);
        if (!text) return;
      }
      const msg = { name: t.seats[seat].name, seat, text, stamp, t: now };
      room.chat.push(msg);
      if (room.chat.length > 50) room.chat.shift();
      io.to(joined.code).emit("chat", msg);
    }));

    socket.on("leave", withRoom(({ table }) => {
      table.leave(joined.playerId);
      leaveSocket();
    }));

    socket.on("disconnect", () => {
      if (!joined) return;
      const room = rooms.get(joined.code);
      if (!room) return;
      room.sockets.delete(socket.id);
      const stillHere = [...room.sockets.values()].includes(joined.playerId);
      const i = room.table.findSeat(joined.playerId);
      if (i >= 0 && !stillHere) room.table.seats[i].connected = false;
      if (room.sockets.size === 0) room.emptySince = Date.now();
      broadcast(joined.code);
    });
  });

  // 誰もいない部屋は30分でメモリから外す(保存先には残る)
  // 12時間の自動終了を確認(30秒ごと)
  const clock = setInterval(() => {
    for (const room of rooms.values()) { try { room.table.checkTimeLimit(); } catch (e) { console.error(e); } }
  }, opts.clockMs ?? 30000);
  clock.unref();

  const sweeper = setInterval(() => {
    for (const [code, room] of rooms) {
      if (room.emptySince && Date.now() - room.emptySince > 30 * 60 * 1000 && !room.table.isBetting()) {
        // 全員が席を離れたまま30分たったゲームは、自動で終了する(進行中のまま残らないように)
        const t = room.table;
        if (!t.ended && t.handNo > 0 && !t.seats.some((p) => p)) {
          t.endReason = "empty";
          t.addLog("全員が退席したため、ゲームを終了しました");
          t.finalizeGame();
        }
        clearTimeout(room.saveTimer);
        store.save(code, room.table.toSnapshot()).catch(() => {});
        room.table.destroy();
        rooms.delete(code);
      }
    }
  }, 60 * 1000);
  sweeper.unref();

  // 終了するときは全部屋を保存
  async function saveAll() {
    await Promise.all([...rooms].map(([code, room]) => store.save(code, room.table.toSnapshot()).catch(() => {})));
  }

  return { server, io, rooms, saveAll, store };
}

if (require.main === module) {
  const port = process.env.PORT || 3000;
  const { server, saveAll } = createServer();
  server.listen(port, () => console.log(`http://localhost:${port}`));
  const shutdown = async () => { await saveAll(); process.exit(0); };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

module.exports = { createServer, STAMPS };
