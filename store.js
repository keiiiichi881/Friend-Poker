// 保存先:部屋とチップ、ユーザー、ログイン情報、通算成績
// 環境変数 DATABASE_URL (PostgreSQL) があればそこに保存、なければメモリだけ(再起動で消える)

function memoryStore() {
  const rooms = new Map();
  const users = new Map();     // id -> { id, display, hash, salt }
  const sessions = new Map();  // token -> userId
  const daily = new Map();     // `${userId}|${day}` -> { userId, day, net, hands }
  const games = new Map();     // gameId -> { id, room, status, startedAt, endedAt, players, summary }
  const hands = new Map();     // gameId -> Map(no -> data)
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const config = new Map();
  return {
    kind: "memory",
    async getConfig(key) { return config.has(key) ? clone(config.get(key)) : null; },
    async setConfig(key, value) { config.set(key, clone(value)); },

    async saveGame(g) { games.set(g.id, clone(g)); },
    async getGame(id) { const g = games.get(id); return g ? clone(g) : null; },
    async listPlayingGames(limit = 50) {
      return [...games.values()].filter((g) => g.status !== "ended").sort((a, b) => b.startedAt - a.startedAt).slice(0, limit).map(clone);
    },
    async listGames(playerId, limit = 50) {
      return [...games.values()].filter((g) => g.players.includes(playerId))
        .sort((a, b) => b.startedAt - a.startedAt).slice(0, limit).map(clone);
    },
    async saveHand(gameId, no, data) {
      if (!hands.has(gameId)) hands.set(gameId, new Map());
      hands.get(gameId).set(no, JSON.stringify(data));
    },
    async listHands(gameId) {
      const m = hands.get(gameId);
      return m ? [...m.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => JSON.parse(v)) : [];
    },
    async load(code) { const v = rooms.get(code); return v ? JSON.parse(v) : null; },
    async save(code, data) { rooms.set(code, JSON.stringify(data)); },
    async exists(code) { return rooms.has(code); },

    async createUser(u) {
      if (users.has(u.id)) throw new Error("そのIDはもう使われています");
      users.set(u.id, { ...u });
    },
    async getUser(id) { const u = users.get(id); return u ? { ...u } : null; },
    async setDisplay(id, display) { const u = users.get(id); if (u) u.display = display; },
    async setPassword(id, hash, salt) { const u = users.get(id); if (u) Object.assign(u, { hash, salt }); },
    async createSession(token, userId) { sessions.set(token, userId); },
    async getSession(token) { return sessions.get(token) || null; },
    async deleteSession(token) { sessions.delete(token); },

    async addResults(rows) {
      for (const r of rows) {
        const k = `${r.userId}|${r.day}`;
        const d = daily.get(k) || { userId: r.userId, day: r.day, net: 0, hands: 0 };
        d.net += r.net;
        d.hands += r.hands;
        daily.set(k, d);
      }
    },
    async ranking(sinceDay) {
      const agg = new Map();
      for (const d of daily.values()) {
        if (sinceDay && d.day < sinceDay) continue;
        const a = agg.get(d.userId) || { id: d.userId, net: 0, hands: 0, days: 0 };
        a.net += d.net; a.hands += d.hands; a.days += 1;
        agg.set(d.userId, a);
      }
      return [...agg.values()]
        .map((a) => ({ ...a, display: (users.get(a.id) || {}).display || a.id }))
        .filter((a) => a.hands > 0)
        .sort((x, y) => y.net - x.net);
    },
  };
}

function postgresStore(url) {
  const { Pool } = require("pg");
  const local = /@(localhost|127\.0\.0\.1)[:/]|sslmode=disable/.test(url);
  let cleanUrl = url;
  try {
    const u = new URL(url);
    u.searchParams.delete("sslmode");
    u.searchParams.delete("channel_binding");
    cleanUrl = u.toString();
  } catch {}
  const pool = new Pool({ connectionString: cleanUrl, ssl: local ? false : { rejectUnauthorized: false }, max: 3 });
  const ready = (async () => {
    await pool.query(`CREATE TABLE IF NOT EXISTS poker_rooms (
      code TEXT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS poker_users (
      id TEXT PRIMARY KEY, display TEXT NOT NULL, hash TEXT NOT NULL, salt TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS poker_sessions (
      token TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS poker_config (key TEXT PRIMARY KEY, value JSONB NOT NULL)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS poker_games (
      id TEXT PRIMARY KEY, room TEXT NOT NULL, status TEXT NOT NULL, started_at TIMESTAMPTZ NOT NULL,
      ended_at TIMESTAMPTZ, players JSONB NOT NULL, summary JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS poker_hands (
      game_id TEXT NOT NULL, no INT NOT NULL, data JSONB NOT NULL, PRIMARY KEY (game_id, no))`);
    // 1年より前のゲームとハンドは削除
    await pool.query(`DELETE FROM poker_hands WHERE game_id IN (SELECT id FROM poker_games WHERE started_at < now() - interval '365 days')`);
    await pool.query(`DELETE FROM poker_games WHERE started_at < now() - interval '365 days'`);
    await pool.query(`CREATE TABLE IF NOT EXISTS poker_user_daily (
      user_id TEXT NOT NULL, day DATE NOT NULL, net BIGINT NOT NULL DEFAULT 0, hands INT NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, day))`);
    // 60日使われていない部屋、180日前のログイン情報は削除
    await pool.query(`DELETE FROM poker_rooms WHERE updated_at < now() - interval '60 days'`);
    await pool.query(`DELETE FROM poker_sessions WHERE created_at < now() - interval '180 days'`);
  })();
  ready.catch((e) => console.error("DB初期化エラー:", e.message));
  const q = async (sql, params) => { await ready; return pool.query(sql, params); };
  return {
    kind: "postgres",
    async load(code) {
      const r = await q("SELECT data FROM poker_rooms WHERE code = $1", [code]);
      return r.rows[0] ? r.rows[0].data : null;
    },
    async save(code, data) {
      await q(`INSERT INTO poker_rooms (code, data, updated_at) VALUES ($1, $2, now())
        ON CONFLICT (code) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`, [code, data]);
    },
    async exists(code) {
      const r = await q("SELECT 1 FROM poker_rooms WHERE code = $1", [code]);
      return r.rowCount > 0;
    },

    async getConfig(key) {
      const r = await q("SELECT value FROM poker_config WHERE key = $1", [key]);
      return r.rows[0] ? r.rows[0].value : null;
    },
    async setConfig(key, value) {
      await q(`INSERT INTO poker_config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, JSON.stringify(value)]);
    },
    async saveGame(g) {
      await q(`INSERT INTO poker_games (id, room, status, started_at, ended_at, players, summary, updated_at)
        VALUES ($1, $2, $3, to_timestamp($4 / 1000.0), CASE WHEN $5::BIGINT IS NULL THEN NULL ELSE to_timestamp($5 / 1000.0) END, $6, $7, now())
        ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, ended_at = EXCLUDED.ended_at,
        players = EXCLUDED.players, summary = EXCLUDED.summary, updated_at = now()`,
        [g.id, g.room, g.status, g.startedAt, g.endedAt || null, JSON.stringify(g.players), JSON.stringify(g.summary)]);
    },
    async getGame(id) {
      const r = await q(`SELECT id, room, status, (EXTRACT(EPOCH FROM started_at) * 1000)::BIGINT AS "startedAt",
        (EXTRACT(EPOCH FROM ended_at) * 1000)::BIGINT AS "endedAt", players, summary FROM poker_games WHERE id = $1`, [id]);
      const g = r.rows[0];
      return g ? { ...g, startedAt: Number(g.startedAt), endedAt: g.endedAt === null ? null : Number(g.endedAt) } : null;
    },
    async listPlayingGames(limit = 50) {
      const r = await q(`SELECT id, room, status, (EXTRACT(EPOCH FROM started_at) * 1000)::BIGINT AS "startedAt",
        players, summary FROM poker_games WHERE status <> 'ended' ORDER BY started_at DESC LIMIT $1`, [limit]);
      return r.rows.map((g) => ({ ...g, startedAt: Number(g.startedAt) }));
    },
    async listGames(playerId, limit = 50) {
      const r = await q(`SELECT id, room, status, (EXTRACT(EPOCH FROM started_at) * 1000)::BIGINT AS "startedAt",
        (EXTRACT(EPOCH FROM ended_at) * 1000)::BIGINT AS "endedAt", players, summary FROM poker_games
        WHERE players ? $1 ORDER BY started_at DESC LIMIT $2`, [playerId, limit]);
      return r.rows.map((g) => ({ ...g, startedAt: Number(g.startedAt), endedAt: g.endedAt === null ? null : Number(g.endedAt) }));
    },
    async saveHand(gameId, no, data) {
      await q(`INSERT INTO poker_hands (game_id, no, data) VALUES ($1, $2, $3)
        ON CONFLICT (game_id, no) DO UPDATE SET data = EXCLUDED.data`, [gameId, no, JSON.stringify(data)]);
    },
    async listHands(gameId) {
      const r = await q("SELECT data FROM poker_hands WHERE game_id = $1 ORDER BY no", [gameId]);
      return r.rows.map((x) => x.data);
    },

    async createUser(u) {
      const r = await q(`INSERT INTO poker_users (id, display, hash, salt) VALUES ($1, $2, $3, $4)
        ON CONFLICT (id) DO NOTHING`, [u.id, u.display, u.hash, u.salt]);
      if (r.rowCount === 0) throw new Error("そのIDはもう使われています");
    },
    async getUser(id) {
      const r = await q("SELECT id, display, hash, salt FROM poker_users WHERE id = $1", [id]);
      return r.rows[0] || null;
    },
    async setDisplay(id, display) { await q("UPDATE poker_users SET display = $2 WHERE id = $1", [id, display]); },
    async setPassword(id, hash, salt) { await q("UPDATE poker_users SET hash = $2, salt = $3 WHERE id = $1", [id, hash, salt]); },
    async createSession(token, userId) { await q("INSERT INTO poker_sessions (token, user_id) VALUES ($1, $2)", [token, userId]); },
    async getSession(token) {
      const r = await q("SELECT user_id FROM poker_sessions WHERE token = $1", [token]);
      return r.rows[0] ? r.rows[0].user_id : null;
    },
    async deleteSession(token) { await q("DELETE FROM poker_sessions WHERE token = $1", [token]); },

    async addResults(rows) {
      for (const r of rows) {
        await q(`INSERT INTO poker_user_daily (user_id, day, net, hands) VALUES ($1, $2, $3, $4)
          ON CONFLICT (user_id, day) DO UPDATE SET net = poker_user_daily.net + EXCLUDED.net,
          hands = poker_user_daily.hands + EXCLUDED.hands`, [r.userId, r.day, r.net, r.hands]);
      }
    },
    async ranking(sinceDay) {
      const r = await q(`SELECT d.user_id AS id, COALESCE(u.display, d.user_id) AS display,
          SUM(d.net)::BIGINT AS net, SUM(d.hands)::INT AS hands, COUNT(*)::INT AS days
        FROM poker_user_daily d LEFT JOIN poker_users u ON u.id = d.user_id
        WHERE ($1::DATE IS NULL OR d.day >= $1::DATE)
        GROUP BY d.user_id, u.display HAVING SUM(d.hands) > 0 ORDER BY net DESC`, [sinceDay || null]);
      return r.rows.map((x) => ({ ...x, net: Number(x.net) }));
    },
  };
}

function makeStore() {
  const url = process.env.DATABASE_URL;
  if (url) {
    console.log("保存先: PostgreSQL");
    return postgresStore(url);
  }
  console.log("保存先: メモリ(DATABASE_URL を設定すると再起動しても残ります)");
  return memoryStore();
}

module.exports = { makeStore, memoryStore };
