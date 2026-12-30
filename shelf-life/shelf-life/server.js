'use strict';
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const webpush = require('web-push');
const cron = require('node-cron');
const { Pool, types } = require('pg');
const ocr = require('./lib/ocr-client');

types.setTypeParser(1082, (v) => v); // keep DATE columns as 'YYYY-MM-DD' strings (no timezone shifting)

// ---------- config ----------
const PORT = process.env.PORT || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const JWT_SECRET = process.env.JWT_SECRET;
const REMIND_AFTER_HOUR = Number(process.env.REMIND_AFTER_HOUR || 8);
const COOKIE = 'sl_token';

if (!process.env.DATABASE_URL) fatal('DATABASE_URL is missing. Copy .env.example to .env and fill it in.');
if (!JWT_SECRET || JWT_SECRET.length < 24) fatal('JWT_SECRET is missing or too short. Run: npm run keys');
function fatal(msg) { console.error(msg); process.exit(1); }

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
});

const PUSH_READY = !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
if (PUSH_READY) {
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
} else {
  console.warn('VAPID keys missing: browser reminders are disabled. Run: npm run keys');
}

// ---------- app ----------
const app = express();
if (IS_PROD) app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(self), geolocation=(), microphone=()',
  });
  next();
});
app.use(express.json({ limit: '50kb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });

// ---------- tiny rate limiter for login/signup ----------
const hits = new Map();
function limitAuth(req, res, next) {
  const key = req.ip;
  const now = Date.now();
  const rec = (hits.get(key) || []).filter((t) => now - t < 15 * 60 * 1000);
  if (rec.length >= 20) return bad(res, 'Too many tries. Give it a few minutes.', 429);
  rec.push(now);
  hits.set(key, rec);
  next();
}
setInterval(() => { const n = Date.now(); for (const [k, v] of hits) if (!v.some((t) => n - t < 15 * 60 * 1000)) hits.delete(k); }, 10 * 60 * 1000).unref();

// ---------- auth ----------
function setSession(res, userId) {
  const token = jwt.sign({ uid: userId }, JWT_SECRET, { expiresIn: '30d' });
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: IS_PROD, maxAge: 30 * 24 * 3600 * 1000, path: '/' });
}

function auth(req, res, next) {
  try {
    req.uid = jwt.verify(req.cookies[COOKIE], JWT_SECRET).uid;
    next();
  } catch {
    bad(res, 'Please log in.', 401);
  }
}

const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 11);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function validTz(tz) {
  if (typeof tz !== 'string' || tz.length > 64) return 'UTC';
  try { await pool.query('SELECT now() AT TIME ZONE $1', [tz]); return tz; } catch { return 'UTC'; }
}

app.post('/api/auth/signup', limitAuth, wrap(async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 80);
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!name) return bad(res, 'What should we call you?');
  if (!EMAIL_RE.test(email) || email.length > 200) return bad(res, 'That email doesn\'t look right.');
  if (password.length < 8 || password.length > 200) return bad(res, 'Password needs at least 8 characters.');
  const tz = await validTz(req.body.tz);
  const hash = await bcrypt.hash(password, 11);
  try {
    const { rows } = await pool.query(
      'INSERT INTO users (email, name, password_hash, tz) VALUES ($1,$2,$3,$4) RETURNING id, name, email',
      [email, name, hash, tz]
    );
    setSession(res, rows[0].id);
    res.status(201).json({ user: rows[0] });
  } catch (e) {
    if (e.code === '23505') return bad(res, 'There\'s already an account with that email. Try logging in.', 409);
    throw e;
  }
}));

app.post('/api/auth/login', limitAuth, wrap(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const { rows } = await pool.query('SELECT id, name, email, password_hash FROM users WHERE lower(email)=$1', [email]);
  const u = rows[0];
  // compare against a dummy hash when no user, so timing doesn't reveal which emails exist
  const ok = await bcrypt.compare(password, u ? u.password_hash : DUMMY_HASH);
  if (!u || !ok) return bad(res, 'Email or password didn\'t match.', 401);
  setSession(res, u.id);
  res.json({ user: { id: u.id, name: u.name, email: u.email } });
}));

app.post('/api/auth/logout', (req, res) => {
  res.clearCookie(COOKIE, { path: '/' });
  res.json({ ok: true });
});

app.get('/api/me', auth, wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT id, name, email FROM users WHERE id=$1', [req.uid]);
  if (!rows[0]) return bad(res, 'Please log in.', 401);
  const subs = await pool.query('SELECT count(*)::int AS n FROM push_subscriptions WHERE user_id=$1', [req.uid]);
  res.json({ user: rows[0], push: { configured: PUSH_READY, devices: subs.rows[0].n } });
}));

// ---------- products ----------
const CATEGORIES = ['medicine', 'food', 'cosmetic', 'other'];

function cleanProduct(b) {
  const name = String(b.name || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  const category = CATEGORIES.includes(b.category) ? b.category : 'other';
  const expiry = String(b.expiry_date || '');
  const note = b.note ? String(b.note).trim().slice(0, 300) : null;
  const source = b.source === 'scan' ? 'scan' : 'manual';
  if (!name) return { error: 'Give it a name.' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry)) return { error: 'Pick an expiry date.' };
  const [y, m, d] = expiry.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (y < 1990 || y > 2100 || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return { error: 'That date doesn\'t exist.' };
  return { name, category, expiry, note, source };
}

app.get('/api/products', auth, wrap(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT id, name, category, expiry_date, note, source, created_at FROM products WHERE user_id=$1 ORDER BY expiry_date ASC, name ASC',
    [req.uid]
  );
  res.json({ products: rows });
}));

app.post('/api/products', auth, wrap(async (req, res) => {
  const p = cleanProduct(req.body);
  if (p.error) return bad(res, p.error);
  const count = await pool.query('SELECT count(*)::int AS n FROM products WHERE user_id=$1', [req.uid]);
  if (count.rows[0].n >= 1000) return bad(res, 'That\'s a lot of stuff! Clear out some old items first.');
  const { rows } = await pool.query(
    `INSERT INTO products (user_id, name, category, expiry_date, note, source)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, name, category, expiry_date, note, source, created_at`,
    [req.uid, p.name, p.category, p.expiry, p.note, p.source]
  );
  res.status(201).json({ product: rows[0] });
  setImmediate(() => runReminders(req.uid).catch((e) => console.error('reminder run failed', e.message)));
}));

app.put('/api/products/:id', auth, wrap(async (req, res) => {
  const p = cleanProduct(req.body);
  if (p.error) return bad(res, p.error);
  const { rows } = await pool.query(
    `UPDATE products SET name=$3, category=$4, note=$5,
       last_notified_stage = CASE WHEN expiry_date <> $6::date THEN NULL ELSE last_notified_stage END,
       expiry_date=$6::date, updated_at=now()
     WHERE id=$1 AND user_id=$2
     RETURNING id, name, category, expiry_date, note, source, created_at`,
    [req.params.id, req.uid, p.name, p.category, p.note, p.expiry]
  ).catch((e) => { if (e.code === '22P02') return { rows: [] }; throw e; });
  if (!rows[0]) return bad(res, 'Couldn\'t find that item.', 404);
  res.json({ product: rows[0] });
  setImmediate(() => runReminders(req.uid).catch(() => {}));
}));

app.delete('/api/products/:id', auth, wrap(async (req, res) => {
  const r = await pool.query('DELETE FROM products WHERE id=$1 AND user_id=$2', [req.params.id, req.uid])
    .catch((e) => { if (e.code === '22P02') return { rowCount: 0 }; throw e; });
  if (!r.rowCount) return bad(res, 'Couldn\'t find that item.', 404);
  res.json({ ok: true });
}));

// ---------- push subscriptions ----------
app.get('/api/push/key', auth, (req, res) => {
  if (!PUSH_READY) return bad(res, 'Reminders aren\'t set up on this server yet.', 503);
  res.json({ key: process.env.VAPID_PUBLIC_KEY });
});

app.post('/api/push/subscribe', auth, wrap(async (req, res) => {
  const { endpoint, keys } = req.body || {};
  if (typeof endpoint !== 'string' || !/^https:\/\//.test(endpoint) || endpoint.length > 1000 || !keys || !keys.p256dh || !keys.auth)
    return bad(res, 'That subscription looks off.');
  await pool.query(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES ($1,$2,$3,$4)
     ON CONFLICT (endpoint) DO UPDATE SET user_id=EXCLUDED.user_id, p256dh=EXCLUDED.p256dh, auth=EXCLUDED.auth`,
    [req.uid, endpoint, String(keys.p256dh), String(keys.auth)]
  );
  res.status(201).json({ ok: true });
  setImmediate(() => runReminders(req.uid).catch(() => {}));
}));

app.post('/api/push/unsubscribe', auth, wrap(async (req, res) => {
  const endpoint = String((req.body || {}).endpoint || '');
  await pool.query('DELETE FROM push_subscriptions WHERE user_id=$1 AND endpoint=$2', [req.uid, endpoint]);
  res.json({ ok: true });
}));

app.post('/api/push/test', auth, wrap(async (req, res) => {
  const n = await sendToUser(req.uid, { title: 'Shelf Life', body: 'Reminders are on. We\'ll nudge you before things go off.', tag: 'test' });
  if (!n) return bad(res, 'No device is subscribed yet.', 409);
  res.json({ delivered: n });
}));

// ---------- optional: open-source OCR service ----------
app.get('/api/ocr/status', auth, wrap(async (req, res) => res.json(await ocr.status())));

app.post('/api/ocr', auth, express.raw({ type: 'application/octet-stream', limit: '12mb' }), wrap(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) return bad(res, 'No image received.');
  try {
    res.json(await ocr.recognize(req.body));
  } catch (e) {
    console.error('ocr service:', e.message);
    bad(res, 'The reading service didn\'t answer.', 502);
  }
}));

app.get('/healthz', wrap(async (req, res) => { await pool.query('SELECT 1'); res.json({ ok: true }); }));

// ---------- reminders ----------
async function sendToUser(userId, payload) {
  if (!PUSH_READY) return 0;
  const { rows } = await pool.query('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id=$1', [userId]);
  let ok = 0;
  for (const s of rows) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), { TTL: 12 * 3600 });
      ok++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) await pool.query('DELETE FROM push_subscriptions WHERE id=$1', [s.id]);
      else console.error('push failed:', e.statusCode || e.message);
    }
  }
  return ok;
}

const stageFor = (days) => (days <= 0 ? 0 : days <= 1 ? 1 : days <= 7 ? 7 : 30);

function message(p) {
  const d = p.days_left;
  if (d < 0) return `${p.name} expired ${-d} day${d === -1 ? '' : 's'} ago.`;
  if (d === 0) return `${p.name} expires today.`;
  if (d === 1) return `${p.name} expires tomorrow.`;
  if (d <= 7) return `${p.name} expires in ${d} days.`;
  return `${p.name} expires in ${d} days. Plan to use it up.`;
}

let running = false;
// Looks at everyone's products (or one user's) and sends any reminder that hasn't gone out yet.
async function runReminders(onlyUser) {
  if (!PUSH_READY || running) return;
  running = true;
  try {
    const params = [];
    let extra = '';
    if (onlyUser) { params.push(onlyUser); extra = 'AND u.id = $1'; }
    const { rows } = await pool.query(
      `SELECT p.id, p.name, p.last_notified_stage, u.id AS uid,
              (p.expiry_date - (now() AT TIME ZONE u.tz)::date) AS days_left,
              EXTRACT(hour FROM (now() AT TIME ZONE u.tz))::int AS local_hour
         FROM products p
         JOIN users u ON u.id = p.user_id
        WHERE p.expiry_date <= (now() AT TIME ZONE u.tz)::date + 30
          AND EXISTS (SELECT 1 FROM push_subscriptions s WHERE s.user_id = u.id)
          ${extra}
        ORDER BY u.id, p.expiry_date`,
      params
    );

    const byUser = new Map();
    for (const r of rows) {
      if (r.local_hour < REMIND_AFTER_HOUR) continue;
      const stage = stageFor(r.days_left);
      if (r.last_notified_stage !== null && stage >= r.last_notified_stage) continue;
      if (!byUser.has(r.uid)) byUser.set(r.uid, []);
      byUser.get(r.uid).push({ ...r, stage });
    }

    for (const [uid, items] of byUser) {
      let delivered = 0;
      if (items.length <= 3) {
        for (const it of items) {
          const n = await sendToUser(uid, { title: it.days_left < 0 ? 'Already expired' : 'Heads up', body: message(it), tag: `p-${it.id}` });
          if (n) { delivered++; await markSent([it]); }
        }
      } else {
        const worst = items.slice(0, 3).map((i) => i.name).join(', ');
        const n = await sendToUser(uid, { title: `${items.length} things need a look`, body: `${worst} and ${items.length - 3} more are expiring or expired.`, tag: 'summary' });
        if (n) { delivered++; await markSent(items); }
      }
      if (delivered) console.log(`reminders: user ${uid} <- ${items.length} item(s)`);
    }
  } finally {
    running = false;
  }
}

async function markSent(items) {
  for (const it of items) await pool.query('UPDATE products SET last_notified_stage=$2 WHERE id=$1', [it.id, it.stage]);
}

// ---------- start ----------
app.use('/api', (req, res) => bad(res, 'Not found.', 404));
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error(err);
  if (res.headersSent) return;
  bad(res, 'Something broke on our side. Try again.', 500);
});

(async () => {
  try {
    await pool.query(fs.readFileSync(path.join(__dirname, 'db', 'schema.sql'), 'utf8'));
  } catch (e) {
    fatal(`Can't reach the database (${e.message}). Check DATABASE_URL in .env.`);
  }
  app.listen(PORT, () => console.log(`Shelf Life is up at http://localhost:${PORT}`));
  cron.schedule('*/30 * * * *', () => runReminders().catch((e) => console.error('reminder run failed', e.message)));
  setTimeout(() => runReminders().catch(() => {}), 15 * 1000);
})();
