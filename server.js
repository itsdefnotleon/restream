const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const path = require('path');
const db = require('./lib/db');
const runner = require('./lib/runner');

const PORT = process.env.PORT || 3000;
if (!db.state.sessionSecret) { db.state.sessionSecret = crypto.randomBytes(32).toString('hex'); db.save(); }

const app = express();
app.use(express.json());
app.use(session({
  secret: db.state.sessionSecret, resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', maxAge: 7 * 24 * 3600 * 1000 },
}));
app.use(express.static(path.join(__dirname, 'public')));

const auth = (req, res, next) => (req.session.user ? next() : res.status(401).json({ error: 'Not logged in' }));

// ---------- auth ----------
app.get('/api/me', (req, res) => res.json({ setupNeeded: !db.state.admin, user: req.session.user || null }));

app.post('/api/setup', async (req, res) => {
  if (db.state.admin) return res.status(400).json({ error: 'Admin already exists' });
  const { username, password } = req.body || {};
  if (!username || !password || password.length < 8) return res.status(400).json({ error: 'Username and a password of at least 8 characters are required' });
  db.state.admin = { username, hash: await bcrypt.hash(password, 12) };
  db.save();
  req.session.user = username;
  res.json({ ok: true });
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  const a = db.state.admin;
  if (!a || username !== a.username || !(await bcrypt.compare(password || '', a.hash))) {
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  req.session.regenerate(() => { req.session.user = username; res.json({ ok: true }); });
});

app.post('/api/logout', (req, res) => req.session.destroy(() => res.json({ ok: true })));

app.post('/api/password', auth, async (req, res) => {
  const { current, next } = req.body || {};
  if (!(await bcrypt.compare(current || '', db.state.admin.hash))) return res.status(400).json({ error: 'Current password is wrong' });
  if (!next || next.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters' });
  db.state.admin.hash = await bcrypt.hash(next, 12); db.save();
  res.json({ ok: true });
});

// ---------- jobs ----------
const publicJob = (j) => ({
  ...j,
  icecast: { ...j.icecast, password: j.icecast.password ? '••••••••' : '' },
  runtime: runner.runtime(j.id),
});

function validate(b, existing) {
  const errs = [];
  if (!b.name) errs.push('Name is required');
  if (!['m3u', 'youtube', 'twitch', 'url'].includes(b.sourceType)) errs.push('Invalid source type');
  if (!/^https?:\/\//i.test(b.sourceUrl || '')) errs.push('Source URL must start with http(s)://');
  const startAt = b.startNow ? Date.now() : Date.parse(b.startAt);
  if (!startAt) errs.push('Start time is required');
  const endAt = b.endAt ? Date.parse(b.endAt) : null;
  if (endAt && endAt <= startAt) errs.push('End time must be after start time');
  const ic = b.icecast || {};
  if (!ic.host) errs.push('Icecast host is required');
  if (!ic.mount) errs.push('Icecast mount is required');
  if (!ic.password && !(existing && existing.icecast.password)) errs.push('Icecast source password is required');
  if (errs.length) return { errs };
  return {
    data: {
      name: String(b.name).trim(),
      sourceType: b.sourceType,
      sourceUrl: String(b.sourceUrl).trim(),
      startAt, endAt,
      streamTitle: b.streamTitle || '',
      stationName: b.stationName || '',
      description: b.description || '',
      genre: b.genre || '',
      autoMetadata: b.autoMetadata !== false,
      icecast: {
        host: String(ic.host).trim().replace(/^https?:\/\//, '').replace(/\/.*$/, ''),
        port: Number(ic.port) || 8000,
        mount: ic.mount.startsWith('/') ? ic.mount : '/' + ic.mount,
        username: ic.username || 'source',
        password: ic.password && ic.password !== '••••••••' ? ic.password : existing ? existing.icecast.password : '',
        format: ic.format || 'mp3',
        bitrate: Number(ic.bitrate) || 128,
        tls: !!ic.tls,
        public: !!ic.public,
      },
    },
  };
}

app.get('/api/jobs', auth, (req, res) => {
  res.json({ now: Date.now(), jobs: [...db.state.jobs].sort((a, b) => a.startAt - b.startAt).map(publicJob) });
});

app.post('/api/jobs', auth, (req, res) => {
  const { errs, data } = validate(req.body);
  if (errs) return res.status(400).json({ error: errs.join('. ') });
  const j = { id: crypto.randomUUID(), ...data, status: 'scheduled', createdAt: Date.now(), log: [] };
  db.state.jobs.push(j); db.save();
  res.json(publicJob(j));
});

app.put('/api/jobs/:id', auth, (req, res) => {
  const j = runner.job(req.params.id);
  if (!j) return res.status(404).json({ error: 'Not found' });
  const { errs, data } = validate(req.body, j);
  if (errs) return res.status(400).json({ error: errs.join('. ') });
  const wasActive = runner.running.has(j.id);
  if (wasActive) runner.stopJob(j, 'scheduled', 'Restarting with new settings');
  Object.assign(j, data, { status: 'scheduled' });
  db.save();
  res.json(publicJob(j));
});

app.post('/api/jobs/:id/stop', auth, (req, res) => {
  const j = runner.job(req.params.id);
  if (!j) return res.status(404).json({ error: 'Not found' });
  runner.stopJob(j);
  res.json(publicJob(j));
});

app.post('/api/jobs/:id/start', auth, (req, res) => {
  const j = runner.job(req.params.id);
  if (!j) return res.status(404).json({ error: 'Not found' });
  if (j.endAt && j.endAt <= Date.now()) j.endAt = null;
  j.startAt = Date.now(); j.status = 'scheduled'; db.save();
  res.json(publicJob(j));
});

app.delete('/api/jobs/:id', auth, (req, res) => {
  const j = runner.job(req.params.id);
  if (!j) return res.status(404).json({ error: 'Not found' });
  if (runner.running.has(j.id)) runner.stopJob(j);
  db.state.jobs.splice(db.state.jobs.indexOf(j), 1); db.save();
  res.json({ ok: true });
});

// Preview YouTube/Twitch metadata before scheduling.
app.post('/api/probe', auth, async (req, res) => {
  const { sourceType, sourceUrl } = req.body || {};
  try {
    const meta = await runner.fetchSourceMeta({ sourceType, sourceUrl });
    res.json(meta || {});
  } catch (e) { res.status(400).json({ error: e.message }); }
});

runner.init();
app.listen(PORT, () => console.log(`Restream UI on http://localhost:${PORT}`));
