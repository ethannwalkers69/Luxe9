try { require('dotenv').config(); } catch {}
const http = require('http'), path = require('path'), crypto = require('crypto');
const express = require('express'), rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs'), jwt = require('jsonwebtoken');
const { WebSocketServer } = require('ws');
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 10 });
const q = (t, p) => pool.query(t, p);

// ---------- Lucky 9 rules (server-only) ----------
// Pure Lucky 9 rules. Server-only; clients never send cards or scores.
const SUITS = ['S', 'H', 'D', 'C'];

const cardValue = (c) => c.r;                       // A=1, 2-10 face value
const total = (cards) => cards.reduce((n, c) => n + cardValue(c), 0);
const score = (cards) => total(cards) % 10;         // 10/20/30 -> 0. Whole hand first.
const compare = (a, b) => (a > b ? 1 : a < b ? -1 : 0); // compare FINAL scores, never raw totals

function newDeck() {
  const d = [];
  for (const s of SUITS) for (let r = 1; r <= 10; r++) d.push({ r, s });
  for (let i = d.length - 1; i > 0; i--) {           // Fisher-Yates with CSPRNG
    const j = crypto.randomInt(i + 1);
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

// Computer sees only its own hand.
const botShouldHit = (cards) => score(cards) <= 4;

const G = { cardValue, total, score, compare, newDeck, botShouldHit };
const SCHEMA = `CREATE TABLE IF NOT EXISTS avatars (id SERIAL PRIMARY KEY, key TEXT UNIQUE NOT NULL, label TEXT NOT NULL, gender TEXT NOT NULL CHECK (gender IN ('male','female')), active BOOLEAN NOT NULL DEFAULT TRUE);
INSERT INTO avatars (key,label,gender) VALUES
 ('m1','Ace','male'),('m2','Dealer','male'),('m3','Baron','male'),('m4','Rook','male'),
 ('f1','Queenie','female'),('f2','Vega','female'),('f3','Jade','female'),('f4','Nova','female')
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL, username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'player' CHECK (role IN ('player','admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','banned')),
  last_seen TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS admin_accounts (user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, granted_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS player_profiles (
  user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  avatar_id INT REFERENCES avatars(id), xp INT NOT NULL DEFAULT 0, level INT NOT NULL DEFAULT 1,
  matches INT NOT NULL DEFAULT 0, wins INT NOT NULL DEFAULT 0, losses INT NOT NULL DEFAULT 0, ties INT NOT NULL DEFAULT 0,
  win_streak INT NOT NULL DEFAULT 0, daily_streak INT NOT NULL DEFAULT 0, last_daily DATE);
CREATE INDEX IF NOT EXISTS idx_profiles_wins ON player_profiles (wins DESC);
CREATE TABLE IF NOT EXISTS virtual_wallets (user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, balance BIGINT NOT NULL DEFAULT 10000 CHECK (balance >= 0));
CREATE TABLE IF NOT EXISTS coin_transactions (
  id BIGSERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id), amount BIGINT NOT NULL,
  type TEXT NOT NULL, ref TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_tx_user ON coin_transactions (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS matches (
  id UUID PRIMARY KEY, mode TEXT NOT NULL CHECK (mode IN ('quick','private','computer')),
  bet BIGINT NOT NULL CHECK (bet > 0), winner_id INT REFERENCES users(id), is_tie BOOLEAN NOT NULL DEFAULT FALSE,
  started_at TIMESTAMPTZ NOT NULL, ended_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS match_players (
  match_id UUID NOT NULL REFERENCES matches(id) ON DELETE CASCADE, user_id INT REFERENCES users(id),
  is_bot BOOLEAN NOT NULL DEFAULT FALSE, cards JSONB NOT NULL, action TEXT NOT NULL CHECK (action IN ('hit','stand')),
  final_score INT NOT NULL CHECK (final_score BETWEEN 0 AND 9), result TEXT NOT NULL CHECK (result IN ('win','lose','tie')));
CREATE INDEX IF NOT EXISTS idx_mp_user ON match_players (user_id);
CREATE TABLE IF NOT EXISTS bets (id BIGSERIAL PRIMARY KEY, match_id UUID NOT NULL REFERENCES matches(id) ON DELETE CASCADE, user_id INT NOT NULL REFERENCES users(id), amount BIGINT NOT NULL CHECK (amount > 0), payout BIGINT NOT NULL DEFAULT 0);

CREATE TABLE IF NOT EXISTS friend_requests (id SERIAL PRIMARY KEY, from_id INT NOT NULL REFERENCES users(id), to_id INT NOT NULL REFERENCES users(id), status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')), UNIQUE (from_id,to_id));
CREATE TABLE IF NOT EXISTS friends (user_id INT NOT NULL REFERENCES users(id), friend_id INT NOT NULL REFERENCES users(id), PRIMARY KEY (user_id,friend_id), CHECK (user_id <> friend_id));
CREATE TABLE IF NOT EXISTS private_rooms (code TEXT PRIMARY KEY, host_id INT NOT NULL REFERENCES users(id), bet BIGINT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at TIMESTAMPTZ DEFAULT now());

CREATE TABLE IF NOT EXISTS daily_rewards (day INT PRIMARY KEY CHECK (day BETWEEN 1 AND 7), coins BIGINT NOT NULL);
INSERT INTO daily_rewards VALUES (1,500),(2,750),(3,1000),(4,1500),(5,2000),(6,3000),(7,5000) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS reward_claims (id BIGSERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id), claim_date DATE NOT NULL, streak INT NOT NULL, coins BIGINT NOT NULL, UNIQUE (user_id, claim_date));

CREATE TABLE IF NOT EXISTS player_xp (id BIGSERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id), amount INT NOT NULL, reason TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS badges (id SERIAL PRIMARY KEY, key TEXT UNIQUE NOT NULL, label TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS achievements (id SERIAL PRIMARY KEY, key TEXT UNIQUE NOT NULL, label TEXT NOT NULL, goal INT NOT NULL DEFAULT 1, badge_id INT REFERENCES badges(id));
CREATE TABLE IF NOT EXISTS player_achievements (user_id INT NOT NULL REFERENCES users(id), achievement_id INT NOT NULL REFERENCES achievements(id), progress INT NOT NULL DEFAULT 0, unlocked_at TIMESTAMPTZ, PRIMARY KEY (user_id, achievement_id));
`;

const SECRET = process.env.JWT_SECRET;
if (!SECRET || !process.env.DATABASE_URL) { console.error('Set JWT_SECRET and DATABASE_URL'); process.exit(1); }
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '10kb' }));
app.use('/avatars', express.static(path.join(__dirname, 'avatars')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.use('/api/auth', rateLimit({ windowMs: 15 * 60e3, max: 40 }));
app.use('/api', rateLimit({ windowMs: 60e3, max: 120 }));
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => { console.error(e); res.status(500).json({ error: 'Server error' }); });

// ---------- auth ----------
const sign = (u) => jwt.sign({ id: u.id, role: u.role }, SECRET, { expiresIn: '30d' });
async function auth(req, res, next) {
  try {
    const p = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), SECRET);
    const { rows } = await q('SELECT id,role,status FROM users WHERE id=$1', [p.id]);
    if (!rows[0] || rows[0].status !== 'active') return res.status(403).json({ error: 'Account unavailable' });
    req.user = rows[0]; next();
  } catch { res.status(401).json({ error: 'Not signed in' }); }
}
const profileSql = `SELECT u.id,u.username,u.role,a.key AS avatar,p.xp,p.level,p.matches,p.wins,p.losses,p.ties,p.daily_streak,w.balance::int AS balance,
  CASE WHEN p.matches=0 THEN 0 ELSE round(100.0*p.wins/p.matches) END AS win_rate
  FROM users u JOIN player_profiles p ON p.user_id=u.id JOIN virtual_wallets w ON w.user_id=u.id LEFT JOIN avatars a ON a.id=p.avatar_id WHERE u.id=$1`;

app.post('/api/auth/register', wrap(async (req, res) => {
  const { email, password, username, avatar } = req.body || {};
  if (!/^\S+@\S+\.\S+$/.test(email || '') || (password || '').length < 8 || !/^[A-Za-z0-9_]{3,16}$/.test(username || ''))
    return res.status(400).json({ error: 'Valid email, 8+ char password and 3-16 char username (letters, numbers, _) required' });
  const av = await q('SELECT id FROM avatars WHERE key=$1 AND active', [avatar]);
  if (!av.rows[0]) return res.status(400).json({ error: 'Choose an avatar' });
  const cl = await pool.connect();
  try {
    await cl.query('BEGIN');
    const u = (await cl.query('INSERT INTO users(email,username,password_hash) VALUES(lower($1),$2,$3) RETURNING id,role',
      [email, username, await bcrypt.hash(password, 11)])).rows[0];
    await cl.query('INSERT INTO player_profiles(user_id,avatar_id) VALUES($1,$2)', [u.id, av.rows[0].id]);
    await cl.query('INSERT INTO virtual_wallets(user_id) VALUES($1)', [u.id]);
    await cl.query(`INSERT INTO coin_transactions(user_id,amount,type) VALUES($1,10000,'signup')`, [u.id]);
    await cl.query('COMMIT');
    res.json({ token: sign(u) });
  } catch (e) {
    await cl.query('ROLLBACK');
    if (e.code === '23505') return res.status(409).json({ error: 'Email or username already taken' });
    throw e;
  } finally { cl.release(); }
}));
app.post('/api/auth/login', wrap(async (req, res) => {
  const { email, password } = req.body || {};
  const { rows } = await q('SELECT * FROM users WHERE email=lower($1)', [String(email || '')]);
  const u = rows[0];
  if (!u || !(await bcrypt.compare(String(password || ''), u.password_hash))) return res.status(401).json({ error: 'Wrong email or password' });
  if (u.status !== 'active') return res.status(403).json({ error: `Account ${u.status}` });
  res.json({ token: sign(u) });
}));
app.get('/api/me', auth, wrap(async (req, res) => res.json((await q(profileSql, [req.user.id])).rows[0])));
app.post('/api/me/avatar', auth, wrap(async (req, res) => {
  const r = await q('UPDATE player_profiles SET avatar_id=(SELECT id FROM avatars WHERE key=$1 AND active) WHERE user_id=$2 AND EXISTS(SELECT 1 FROM avatars WHERE key=$1 AND active)', [req.body.avatar, req.user.id]);
  res.status(r.rowCount ? 200 : 400).json({ ok: !!r.rowCount });
}));
app.get('/api/leaderboard', wrap(async (req, res) => res.json((await q(
  `SELECT u.username,a.key AS avatar,p.level,p.wins,CASE WHEN p.matches=0 THEN 0 ELSE round(100.0*p.wins/p.matches) END AS win_rate
   FROM player_profiles p JOIN users u ON u.id=p.user_id LEFT JOIN avatars a ON a.id=p.avatar_id WHERE u.status='active' ORDER BY p.wins DESC,p.matches ASC LIMIT 50`)).rows)));

// Daily reward: one atomic, server-validated claim per UTC day
app.post('/api/daily/claim', auth, wrap(async (req, res) => {
  const cl = await pool.connect();
  try {
    await cl.query('BEGIN');
    const p = (await cl.query('SELECT daily_streak, last_daily, (now() AT TIME ZONE \'utc\')::date AS today FROM player_profiles WHERE user_id=$1 FOR UPDATE', [req.user.id])).rows[0];
    const today = new Date(p.today).toISOString().slice(0, 10);
    const last = p.last_daily ? new Date(p.last_daily).toISOString().slice(0, 10) : null;
    if (last === today) { await cl.query('ROLLBACK'); return res.status(409).json({ error: 'Already claimed today' }); }
    const yest = new Date(Date.parse(today) - 864e5).toISOString().slice(0, 10);
    const streak = last === yest ? p.daily_streak + 1 : 1;
    const coins = (await cl.query('SELECT coins FROM daily_rewards WHERE day=$1', [((streak - 1) % 7) + 1])).rows[0].coins;
    await cl.query('INSERT INTO reward_claims(user_id,claim_date,streak,coins) VALUES($1,$2,$3,$4)', [req.user.id, today, streak, coins]);
    await cl.query('UPDATE player_profiles SET daily_streak=$2,last_daily=$3 WHERE user_id=$1', [req.user.id, streak, today]);
    await cl.query('UPDATE virtual_wallets SET balance=balance+$2 WHERE user_id=$1', [req.user.id, coins]);
    await cl.query(`INSERT INTO coin_transactions(user_id,amount,type) VALUES($1,$2,'daily')`, [req.user.id, coins]);
    await cl.query('COMMIT');
    res.json({ coins, streak });
  } catch (e) { await cl.query('ROLLBACK'); throw e; } finally { cl.release(); }
}));

// ---------- game engine (all state server-side) ----------
const ACTION_MS = 30000;
const queue = [];                 // {user, bet, ws}
const rooms = new Map();          // code -> {user, bet, ws}
const byUser = new Map();         // userId -> match (prevents duplicate matches, enables reconnect)
const sockets = new Map();        // userId -> ws
const send = (ws, o) => ws && ws.readyState === 1 && ws.send(JSON.stringify(o));
const pushTo = (id, o) => send(sockets.get(id), o);

async function debit(id, amt) {
  const r = await q('UPDATE virtual_wallets SET balance=balance-$2 WHERE user_id=$1 AND balance>=$2 RETURNING balance', [id, amt]);
  if (r.rowCount) await q(`INSERT INTO coin_transactions(user_id,amount,type) VALUES($1,$2,'bet')`, [id, -amt]);
  return r.rowCount > 0;
}
const refund = (id, amt) => q('UPDATE virtual_wallets SET balance=balance+$2 WHERE user_id=$1', [id, amt]);

function view(m, uid) {
  const me = m.p.find((x) => x.id === uid), op = m.p.find((x) => x !== me);
  const reveal = m.done;
  const w = m.winner;
  return { type: 'state', bet: m.bet, done: m.done, deadline: m.deadline,
    me: { cards: me.cards, acted: !!me.action, action: me.action, score: G.score(me.cards) },
    opp: { name: op.name, avatar: op.avatar, acted: !!op.action, action: reveal ? op.action : null,
      cards: reveal ? op.cards : op.cards.map(() => null), score: reveal ? G.score(op.cards) : null },
    result: reveal ? (w === 'tie' ? 'tie' : w === uid ? 'win' : 'lose') : null };
}
const broadcast = (m) => m.p.forEach((p) => !p.bot && pushTo(p.id, view(m, p.id)));

async function startMatch(mode, bet, a, b) {          // a,b: {id,name,avatar,bot?}
  const humans = [a, b].filter((x) => !x.bot), paid = [];
  for (const h of humans) {
    if (byUser.has(h.id) || !(await debit(h.id, bet))) { for (const p of paid) await refund(p.id, bet); humans.forEach((x) => pushTo(x.id, { type: 'error', error: byUser.has(h.id) ? 'Already in a match' : `${h.name} cannot cover the bet` })); return; }
    paid.push(h);
  }
  const deck = G.newDeck();
  const m = { id: crypto.randomUUID(), mode, bet, started: new Date(), deck, done: false, settled: false,
    p: [a, b].map((x) => ({ ...x, cards: [deck.pop(), deck.pop()], action: null })) };
  m.p.forEach((p) => !p.bot && byUser.set(p.id, m));
  const bot = m.p.find((p) => p.bot);
  if (bot) { bot.action = G.botShouldHit(bot.cards) ? 'hit' : 'stand'; if (bot.action === 'hit') bot.cards.push(deck.pop()); }
  m.deadline = Date.now() + ACTION_MS;
  m.timer = setTimeout(() => m.p.forEach((p) => act(m, p.id, 'stand')), ACTION_MS);
  broadcast(m);
}

function act(m, uid, action) {
  const p = m.p.find((x) => x.id === uid);
  if (!p || m.done || p.action || !['hit', 'stand'].includes(action)) return;   // one irreversible action
  p.action = action;
  if (action === 'hit') p.cards.push(m.deck.pop());                              // max 3 cards
  if (m.p.every((x) => x.action)) finish(m).catch(console.error); else broadcast(m);
}

async function finish(m) {
  if (m.settled) return; m.settled = true; m.done = true; clearTimeout(m.timer);
  const [a, b] = m.p, c = G.compare(G.score(a.cards), G.score(b.cards));
  m.winner = c === 0 ? 'tie' : (c > 0 ? a : b).id;
  const cl = await pool.connect();
  try {
    await cl.query('BEGIN');
    const win = m.winner === 'tie' ? null : m.p.find((x) => x.id === m.winner);
    await cl.query('INSERT INTO matches(id,mode,bet,winner_id,is_tie,started_at) VALUES($1,$2,$3,$4,$5,$6)',
      [m.id, m.mode, m.bet, win && !win.bot ? win.id : null, m.winner === 'tie', m.started]);
    for (const p of m.p) {
      const r = m.winner === 'tie' ? 'tie' : p.id === m.winner ? 'win' : 'lose';
      await cl.query('INSERT INTO match_players VALUES($1,$2,$3,$4,$5,$6,$7)', [m.id, p.bot ? null : p.id, !!p.bot, JSON.stringify(p.cards), p.action, G.score(p.cards), r]);
      if (p.bot) continue;
      const pay = r === 'win' ? m.bet * 2 : r === 'tie' ? m.bet : 0, xp = 20 + (r === 'win' ? 30 : 0);
      await cl.query('INSERT INTO bets(match_id,user_id,amount,payout) VALUES($1,$2,$3,$4)', [m.id, p.id, m.bet, pay]);
      if (pay) {
        await cl.query('UPDATE virtual_wallets SET balance=balance+$2 WHERE user_id=$1', [p.id, pay]);
        await cl.query(`INSERT INTO coin_transactions(user_id,amount,type,ref) VALUES($1,$2,'payout',$3)`, [p.id, pay, m.id]);
      }
      await cl.query(`UPDATE player_profiles SET matches=matches+1, wins=wins+($2='win')::int, losses=losses+($2='lose')::int, ties=ties+($2='tie')::int,
        win_streak=CASE WHEN $2='win' THEN win_streak+1 ELSE 0 END, xp=xp+$3, level=(xp+$3)/100+1 WHERE user_id=$1`, [p.id, r, xp]);
      await cl.query('INSERT INTO player_xp(user_id,amount,reason) VALUES($1,$2,$3)', [p.id, xp, r]);
    }
    await cl.query('COMMIT');
  } catch (e) { await cl.query('ROLLBACK'); m.settled = false; throw e; } finally { cl.release(); }
  broadcast(m);
  m.p.forEach((p) => byUser.delete(p.id));
}

async function onMessage(ws, msg) {
  const u = ws.user, bet = Number(msg.bet);
  const needBet = () => Number.isInteger(bet) && bet >= 1 && bet <= 1e6;
  const m = byUser.get(u.id);
  if (msg.type === 'hit' || msg.type === 'stand') return m && act(m, u.id, msg.type);
  if (m) return send(ws, { type: 'error', error: 'Finish your current match first' });
  if (['bot', 'quick', 'room_create'].includes(msg.type) && !needBet()) return send(ws, { type: 'error', error: 'Invalid bet' });
  const me = { id: u.id, name: u.username, avatar: u.avatar };
  if (msg.type === 'bot') return startMatch('computer', bet, me, { id: 'bot', name: 'Computer', avatar: 'm2', bot: true });
  if (msg.type === 'quick') {
    const i = queue.findIndex((x) => x.bet === bet && x.user.id !== u.id);
    if (i >= 0) { const [o] = queue.splice(i, 1); return startMatch('quick', bet, o.user, me); }
    queue.push({ user: me, bet }); return send(ws, { type: 'searching' });
  }
  if (msg.type === 'cancel') { const i = queue.findIndex((x) => x.user.id === u.id); if (i >= 0) queue.splice(i, 1); for (const [c, r] of rooms) if (r.user.id === u.id) rooms.delete(c); return send(ws, { type: 'lobby' }); }
  if (msg.type === 'room_create') {
    const code = crypto.randomBytes(3).toString('hex').toUpperCase();
    rooms.set(code, { user: me, bet }); return send(ws, { type: 'room', code });
  }
  if (msg.type === 'room_join') {
    const code = String(msg.code || '').toUpperCase(), r = rooms.get(code);
    if (!r || r.user.id === u.id) return send(ws, { type: 'error', error: 'Room not found' });
    rooms.delete(code); return startMatch('private', r.bet, r.user, me);
  }
}

// ---------- server + websocket ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 2048 });
wss.on('connection', async (ws, req) => {
  try {
    const p = jwt.verify(new URL(req.url, 'http://x').searchParams.get('token'), SECRET);
    const r = await q('SELECT u.id,u.username,u.status,a.key AS avatar FROM users u JOIN player_profiles pp ON pp.user_id=u.id LEFT JOIN avatars a ON a.id=pp.avatar_id WHERE u.id=$1', [p.id]);
    if (!r.rows[0] || r.rows[0].status !== 'active') throw new Error('x');
    ws.user = r.rows[0]; sockets.get(ws.user.id)?.close(); sockets.set(ws.user.id, ws);
  } catch { return ws.close(4001, 'unauthorized'); }
  ws.isAlive = true; ws.on('pong', () => (ws.isAlive = true));
  const m = byUser.get(ws.user.id); if (m) send(ws, view(m, ws.user.id));   // reconnect: restore state, hidden cards stay hidden
  ws.on('message', (d) => { try { onMessage(ws, JSON.parse(d)).catch(console.error); } catch {} });
  ws.on('close', () => {
    if (sockets.get(ws.user.id) === ws) sockets.delete(ws.user.id);
    const i = queue.findIndex((x) => x.user.id === ws.user.id); if (i >= 0) queue.splice(i, 1);
    for (const [c, r] of rooms) if (r.user.id === ws.user.id) rooms.delete(c);
  });                                                                        // active match survives; auto-stand fires on timeout
});
setInterval(() => wss.clients.forEach((c) => { if (!c.isAlive) return c.terminate(); c.isAlive = false; c.ping(); }), 25000);
pool.query(SCHEMA).then(() => server.listen(process.env.PORT || 3000, () => console.log('Lucky 9 listening')))
  .catch((e) => { console.error('Schema setup failed', e); process.exit(1); });
