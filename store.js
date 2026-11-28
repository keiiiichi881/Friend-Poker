// 部屋とチップの保存先
// 環境変数 DATABASE_URL (PostgreSQL) があればそこに保存、なければメモリだけ(再起動で消える)

function memoryStore() {
  const m = new Map();
  return {
    kind: "memory",
    async load(code) { const v = m.get(code); return v ? JSON.parse(v) : null; },
    async save(code, data) { m.set(code, JSON.stringify(data)); },
    async exists(code) { return m.has(code); },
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
    // 60日使われていない部屋は削除
    await pool.query(`DELETE FROM poker_rooms WHERE updated_at < now() - interval '60 days'`);
  })();
  ready.catch((e) => console.error("DB初期化エラー:", e.message));
  return {
    kind: "postgres",
    async load(code) {
      await ready;
      const r = await pool.query("SELECT data FROM poker_rooms WHERE code = $1", [code]);
      return r.rows[0] ? r.rows[0].data : null;
    },
    async save(code, data) {
      await ready;
      await pool.query(
        `INSERT INTO poker_rooms (code, data, updated_at) VALUES ($1, $2, now())
         ON CONFLICT (code) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
        [code, data]
      );
    },
    async exists(code) {
      await ready;
      const r = await pool.query("SELECT 1 FROM poker_rooms WHERE code = $1", [code]);
      return r.rowCount > 0;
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
