/**
 * MTMatrix — accounts + tracking-set sync
 * ---------------------------------------
 * Lets someone keep their parcel-tracking sets under a username + password so they can pick them up on
 * another device. No email, no recovery: this is a convenience, not a vault (tracking data isn't private).
 *
 * Storage: any Postgres (Neon or Supabase) given by DATABASE_URL (or POSTGRES_URL). Tables are created on
 * first use. Without a database URL the routes answer {enabled:false} and the site works as before
 * (sets saved only in the browser).
 *
 * Routes (all JSON):
 *   GET    /api/account/me              {enabled, username|null}   (Authorization: Bearer <token> optional)
 *   POST   /api/account/signup          {username, password} -> {token, username}
 *   POST   /api/account/login           {username, password} -> {token, username}
 *   POST   /api/account/logout          ends this device's session
 *   GET    /api/account/sets?since=ISO  -> {now, sets:[{id, updated, deleted, data}]}  (changed since `since`, or all)
 *   PUT    /api/account/sets/:id        {updated, data}  -> {ok} | 409 {conflict, remote}
 *   DELETE /api/account/sets/:id        {updated}        -> {ok} | 409 {conflict, remote}
 *
 * A set is saved only if it is newer (by its `updated` time) than the copy already stored, so an older copy
 * never overwrites a newer one; the loser gets a 409 with the stored copy and the browser takes that instead.
 */

const express = require("express");
const crypto = require("crypto");

const DB_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL || "";
const MAX_SETS = 200;                    // per account
const MAX_SET_BYTES = 3 * 1024 * 1024;   // one set as JSON (Vercel caps a request body at 4.5 MB)
const SESSION_DAYS = 365;                // unused this long -> signed out
const LOCK_AFTER = 10, LOCK_MINUTES = 15;

let pool = null, schemaReady = null;
function db() {
  if (!pool) {
    const { Pool } = require("pg");
    pool = new Pool({ connectionString: DB_URL, max: 3, idleTimeoutMillis: 10000, connectionTimeoutMillis: 10000 });
    pool.on("error", () => {});          // an idle connection dropped by the server; the pool replaces it
  }
  return pool;
}
function q(text, params) { return db().query(text, params); }
function ensureSchema() {
  if (!schemaReady) {
    schemaReady = q(`
      create table if not exists mt_users (
        id bigserial primary key,
        username text not null unique,          -- lower case, for lookups
        display_name text not null,             -- as typed at sign-up
        pw_hash text not null,
        created_at timestamptz not null default now(),
        failed_logins int not null default 0,
        locked_until timestamptz
      );
      create table if not exists mt_sessions (
        token_hash text primary key,
        user_id bigint not null references mt_users(id) on delete cascade,
        created_at timestamptz not null default now(),
        last_used timestamptz not null default now()
      );
      create table if not exists mt_sets (
        user_id bigint not null references mt_users(id) on delete cascade,
        set_id text not null,
        updated timestamptz not null,           -- the set's own "last changed" time (from the browser)
        deleted boolean not null default false,
        data jsonb,                             -- null once deleted (kept so other devices learn of the delete)
        saved_at timestamptz not null default now(),
        primary key (user_id, set_id)
      );
      create index if not exists mt_sets_saved on mt_sets (user_id, saved_at);
    `).catch((err) => { schemaReady = null; throw err; });
  }
  return schemaReady;
}

// --- passwords (scrypt, built into Node) + session tokens ---
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64);
  return "scrypt$" + salt.toString("base64") + "$" + key.toString("base64");
}
function checkPassword(pw, stored) {
  const [kind, salt, key] = String(stored).split("$");
  if (kind !== "scrypt" || !salt || !key) return false;
  const want = Buffer.from(key, "base64");
  const got = crypto.scryptSync(pw, Buffer.from(salt, "base64"), want.length);
  return crypto.timingSafeEqual(got, want);
}
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
async function newSession(userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  await q("insert into mt_sessions (token_hash, user_id) values ($1, $2)", [sha(token), userId]);
  return token;
}

// --- request helpers ---
const USERNAME_RE = /^[A-Za-z0-9._-]{3,32}$/;
function cleanCreds(body) {
  const username = String((body && body.username) || "").trim();
  const password = String((body && body.password) || "");
  if (!USERNAME_RE.test(username)) return { error: "Usernames are 3–32 letters, numbers, dots, dashes or underscores." };
  if (password.length < 6 || password.length > 200) return { error: "Passwords need at least 6 characters." };
  return { username, password };
}
function tokenOf(req) {
  const m = /^Bearer\s+(\S+)$/i.exec(req.get("authorization") || "");
  return m ? m[1] : null;
}
async function userOf(req) {
  const t = tokenOf(req);
  if (!t) return null;
  const r = await q(
    `select u.id, u.display_name, s.last_used from mt_sessions s join mt_users u on u.id = s.user_id
     where s.token_hash = $1 and s.last_used > now() - make_interval(days => $2)`, [sha(t), SESSION_DAYS]);
  const u = r.rows[0];
  if (!u) return null;
  // Slide the expiry along at most once a day (keeps writes rare).
  if (Date.now() - new Date(u.last_used).getTime() > 864e5)
    q("update mt_sessions set last_used = now() where token_hash = $1", [sha(t)]).catch(() => {});
  return { id: u.id, username: u.display_name };
}
const iso = (v) => {
  const d = new Date(v);
  return isNaN(d) ? null : d.toISOString();
};
const rowOut = (r) => ({ id: r.set_id, updated: iso(r.updated), deleted: r.deleted, data: r.data });

// Sign-ups per IP, per server instance — just enough to stop a script filling the database.
const signups = new Map();
function signupAllowed(ip) {
  const now = Date.now(), list = (signups.get(ip) || []).filter((t) => now - t < 3600e3);
  if (list.length >= 5) return false;
  list.push(now); signups.set(ip, list);
  return true;
}

const router = express.Router();
router.use(express.json({ limit: "4mb" }));

// No database configured: say so, and refuse the rest.
router.use(async (req, res, next) => {
  if (!DB_URL) return req.path === "/me" ? res.json({ enabled: false, username: null }) : res.status(503).json({ error: "Accounts aren't set up on this server." });
  try { await ensureSchema(); next(); }
  catch (err) { console.error("account db:", err.message); res.status(503).json({ error: "The account database isn't reachable right now." }); }
});
// Wrap async handlers so a database error becomes a 503 instead of a hung request.
const h = (fn) => (req, res) => fn(req, res).catch((err) => {
  console.error("account:", err.message);
  if (!res.headersSent) res.status(503).json({ error: "The account database isn't reachable right now." });
});
const needUser = (fn) => h(async (req, res) => {
  const user = await userOf(req);
  if (!user) return res.status(401).json({ error: "Signed out — sign in again." });
  return fn(req, res, user);
});

router.get("/me", h(async (req, res) => {
  const user = await userOf(req);
  res.json({ enabled: true, username: user ? user.username : null });
}));

router.post("/signup", h(async (req, res) => {
  const c = cleanCreds(req.body);
  if (c.error) return res.status(400).json({ error: c.error });
  const ip = String(req.get("x-forwarded-for") || req.ip || "").split(",")[0].trim();   // Vercel puts the visitor's IP first
  if (!signupAllowed(ip)) return res.status(429).json({ error: "Too many new accounts from here — try again later." });
  const r = await q(
    "insert into mt_users (username, display_name, pw_hash) values ($1, $2, $3) on conflict (username) do nothing returning id",
    [c.username.toLowerCase(), c.username, hashPassword(c.password)]);
  if (!r.rows[0]) return res.status(409).json({ error: "That username is taken — pick another, or sign in if it's yours." });
  res.json({ token: await newSession(r.rows[0].id), username: c.username });
}));

router.post("/login", h(async (req, res) => {
  const username = String((req.body && req.body.username) || "").trim().toLowerCase();
  const password = String((req.body && req.body.password) || "");
  const r = await q("select id, display_name, pw_hash, locked_until from mt_users where username = $1", [username]);
  const u = r.rows[0];
  if (u && u.locked_until && new Date(u.locked_until) > new Date())
    return res.status(429).json({ error: "Too many wrong passwords — wait 15 minutes and try again." });
  if (!u || !checkPassword(password, u.pw_hash)) {
    if (u) await q(
      `update mt_users set failed_logins = case when failed_logins + 1 >= $2 then 0 else failed_logins + 1 end,
         locked_until = case when failed_logins + 1 >= $2 then now() + make_interval(mins => $3) else locked_until end
       where id = $1`, [u.id, LOCK_AFTER, LOCK_MINUTES]);
    return res.status(401).json({ error: "Wrong username or password." });
  }
  await q("update mt_users set failed_logins = 0, locked_until = null where id = $1", [u.id]);
  res.json({ token: await newSession(u.id), username: u.display_name });
}));

router.post("/logout", h(async (req, res) => {
  const t = tokenOf(req);
  if (t) await q("delete from mt_sessions where token_hash = $1", [sha(t)]);
  res.json({ ok: true });
}));

router.get("/sets", needUser(async (req, res, user) => {
  const since = req.query.since ? iso(req.query.since) : null;
  // The database's clock, read before the sets, so nothing saved meanwhile is missed next time. The 10 s overlap
  // covers saves still committing; re-sending a set the browser already has is harmless.
  const now = iso((await q("select now() as now")).rows[0].now);
  const r = since
    ? await q("select set_id, updated, deleted, data from mt_sets where user_id = $1 and saved_at > $2::timestamptz - interval '10 seconds'", [user.id, since])
    : await q("select set_id, updated, deleted, data from mt_sets where user_id = $1", [user.id]);
  res.json({ now, sets: r.rows.map(rowOut) });
}));

// Insert or replace one set (or its deletion marker) unless the stored copy is newer.
async function putSet(req, res, user, deleted) {
  const id = String(req.params.id || "");
  const updated = iso(req.body && req.body.updated);
  if (!id || id.length > 64 || !updated) return res.status(400).json({ error: "Bad set." });
  let data = null;
  if (!deleted) {
    data = req.body.data;
    if (!data || typeof data !== "object" || data.id !== id) return res.status(400).json({ error: "Bad set." });
    if (Buffer.byteLength(JSON.stringify(data)) > MAX_SET_BYTES) return res.status(413).json({ error: "This set is too big to save to your account." });
    const n = await q("select count(*)::int as n from mt_sets where user_id = $1 and not deleted and set_id <> $2", [user.id, id]);
    if (n.rows[0].n >= MAX_SETS) return res.status(413).json({ error: "Your account is at its limit of " + MAX_SETS + " sets." });
  }
  const r = await q(
    `insert into mt_sets (user_id, set_id, updated, deleted, data) values ($1, $2, $3, $4, $5)
     on conflict (user_id, set_id) do update set updated = excluded.updated, deleted = excluded.deleted, data = excluded.data, saved_at = now()
       where mt_sets.updated <= excluded.updated
     returning set_id`, [user.id, id, updated, deleted, deleted ? null : data]);
  if (r.rows[0]) return res.json({ ok: true });
  const cur = await q("select set_id, updated, deleted, data from mt_sets where user_id = $1 and set_id = $2", [user.id, id]);
  res.status(409).json({ conflict: true, remote: cur.rows[0] ? rowOut(cur.rows[0]) : null });
}
router.put("/sets/:id", needUser((req, res, user) => putSet(req, res, user, false)));
router.delete("/sets/:id", needUser((req, res, user) => putSet(req, res, user, true)));

// Bad JSON / too large a body.
router.use((err, req, res, next) => {
  if (err && err.type === "entity.too.large") return res.status(413).json({ error: "This set is too big to save to your account." });
  if (err) return res.status(400).json({ error: "Bad request." });
  next();
});

module.exports = router;
