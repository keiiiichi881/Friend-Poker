// サーバー本体:画面の配信、部屋ごとのリアルタイム通信、保存
const path = require("path");
const fs = require("fs");
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");
const { Table } = require("./game");
const { makeStore } = require("./store");

const STAMPS = ["👍", "😂", "😱", "🔥", "🤔", "👏", "😭", "🙏", "ナイスハンド!", "GG", "早く〜", "やられた…", "オールインだ!", "ナイスフォールド"];

function createServer(opts = {}) {
  const app = express();
  const store = opts.store || makeStore();
  const tableOpts = opts.table || {};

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

  function attach(code, table) {
    const room = { table, sockets: new Map(), chat: [], emptySince: 0, saveTimer: null };
    rooms.set(code, room);
    table.onChange = () => { broadcast(code); scheduleSave(code); };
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
        return attach(code, Table.fromSnapshot(snap, tableOpts));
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
      const name = cleanName(d.name);
      if (!d.playerId) throw new Error("プレイヤーIDがありません");
      const table = new Table({ bb: d.bb, game: d.game, buyinMin: d.buyinMin, buyinMax: d.buyinMax, stack: d.buyinMin }, tableOpts);
      table.hostId = String(d.playerId); // 部屋を作った人がホスト
      const code = await makeCode();
      attach(code, table);
      return enter(code, String(d.playerId), name, d.buyin);
    }));

    socket.on("join", guard(async (d) => {
      const name = cleanName(d.name);
      if (!d.playerId) throw new Error("プレイヤーIDがありません");
      return enter(String(d.code || "").trim().toUpperCase(), String(d.playerId), name, d.buyin);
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
    socket.on("rit", withRoom(({ table }, d) => table.voteRit(joined.playerId, !!d.yes)));
    socket.on("show", withRoom(({ table }) => table.showCards(joined.playerId)));
    socket.on("settings", withRoom(({ table }, d) => table.updateSettings(joined.playerId, d)));
    socket.on("pause", withRoom(({ table }, d) => table.setPaused(joined.playerId, d.paused)));
    socket.on("history", withRoom(({ table }) => ({ history: table.historyFor(joined.playerId) })));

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
  const sweeper = setInterval(() => {
    for (const [code, room] of rooms) {
      if (room.emptySince && Date.now() - room.emptySince > 30 * 60 * 1000 && !room.table.isBetting()) {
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
