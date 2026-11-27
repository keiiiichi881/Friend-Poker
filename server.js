// サーバー本体:画面の配信と、部屋ごとのリアルタイム通信
const path = require("path");
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");
const { Table } = require("./game");

function createServer(opts = {}) {
  const app = express();
  const fs = require("fs");
  const indexFile = ["public/index.html", "Public/index.html", "index.html", "public/public/index.html"]
    .map((p) => path.join(__dirname, p)).find((f) => fs.existsSync(f));
  app.get("/", (req, res) => indexFile ? res.sendFile(indexFile)
    : res.status(500).send("index.html が見つかりません。サーバーにあるもの: " + fs.readdirSync(__dirname).join(", ")));
  const server = http.createServer(app);
  const io = new Server(server);
  const rooms = new Map(); // code -> { table, sockets: Map(socketId -> playerId), emptySince }

  function broadcast(code) {
    const room = rooms.get(code);
    if (!room) return;
    for (const [sid, pid] of room.sockets) {
      io.to(sid).emit("state", { code, ...room.table.viewFor(pid) });
    }
  }

  function makeCode() {
    let code;
    do code = Math.random().toString(36).slice(2, 7).toUpperCase();
    while (rooms.has(code));
    return code;
  }

  const clampInt = (v, lo, hi, def) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def;
  };

  io.on("connection", (socket) => {
    let joined = null; // { code, playerId }

    const reply = (cb, data) => typeof cb === "function" && cb(data);
    const guard = (fn) => (data, cb) => {
      try { fn(data || {}, cb); }
      catch (e) { reply(cb, { error: e.message }); }
    };

    function enter(code, playerId, name) {
      const room = rooms.get(code);
      if (!room) throw new Error("部屋が見つかりません");
      room.table.sit(playerId, name);
      const p = room.table.seats[room.table.findSeat(playerId)];
      p.connected = true;
      room.sockets.set(socket.id, playerId);
      room.emptySince = 0;
      socket.join(code);
      joined = { code, playerId };
      broadcast(code);
    }

    socket.on("create", guard((d, cb) => {
      const name = String(d.name || "").trim().slice(0, 12);
      if (!name || !d.playerId) throw new Error("名前を入力してください");
      const bb = clampInt(d.bb, 2, 100000, 20);
      const table = new Table({
        stack: clampInt(d.stack, bb * 10, 10000000, 1000),
        sb: Math.max(1, Math.floor(bb / 2)),
        bb,
        ...opts.table,
      });
      const code = makeCode();
      rooms.set(code, { table, sockets: new Map(), emptySince: 0 });
      table.onChange = () => broadcast(code);
      enter(code, String(d.playerId), name);
      reply(cb, { code });
    }));

    socket.on("join", guard((d, cb) => {
      const name = String(d.name || "").trim().slice(0, 12);
      if (!name || !d.playerId) throw new Error("名前を入力してください");
      const code = String(d.code || "").trim().toUpperCase();
      enter(code, String(d.playerId), name);
      reply(cb, { code });
    }));

    const withTable = (fn) => guard((d, cb) => {
      if (!joined) throw new Error("部屋に入っていません");
      const room = rooms.get(joined.code);
      if (!room) throw new Error("部屋が見つかりません");
      fn(room.table, d);
      reply(cb, { ok: true });
    });

    socket.on("start", withTable((t) => {
      if (!t.startHand()) throw new Error("2人以上必要です");
    }));
    socket.on("action", withTable((t, d) => t.act(joined.playerId, d)));
    socket.on("rebuy", withTable((t) => t.rebuy(joined.playerId)));
    socket.on("leave", withTable((t) => {
      t.leave(joined.playerId);
      const room = rooms.get(joined.code);
      room.sockets.delete(socket.id);
      socket.leave(joined.code);
      joined = null;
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

  // 誰もいない部屋は30分で片付ける
  const sweeper = setInterval(() => {
    for (const [code, room] of rooms) {
      if (room.emptySince && Date.now() - room.emptySince > 30 * 60 * 1000) {
        room.table.destroy();
        rooms.delete(code);
      }
    }
  }, 60 * 1000);
  sweeper.unref();

  return { server, io, rooms };
}

if (require.main === module) {
  const port = process.env.PORT || 3000;
  createServer().server.listen(port, () => console.log(`http://localhost:${port}`));
}

module.exports = { createServer };
