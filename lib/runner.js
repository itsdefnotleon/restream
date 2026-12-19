// Scheduler + ffmpeg/yt-dlp process management.
const { spawn, execFile } = require('child_process');
const db = require('./db');

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
const RETRY_DELAY_MS = 10_000;
const META_REFRESH_MS = 120_000;

const running = new Map(); // jobId -> { procs, stats, startedAt, metaTimer, stopping }

const now = () => Date.now();
const job = (id) => db.state.jobs.find((j) => j.id === id);

function log(j, msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  j.log = (j.log || []).concat(line).slice(-200);
  db.save();
}

function setStatus(j, status, extra = {}) {
  Object.assign(j, { status }, extra);
  db.save();
}

// ---------- source resolution ----------
function ytdlpJson(url) {
  return new Promise((resolve, reject) => {
    execFile(YTDLP, ['--no-playlist', '--dump-single-json', '--no-warnings', '--ignore-no-formats-error', url],
      { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 }, (err, out, stderr) => {
        if (err) return reject(new Error((stderr || err.message).trim().split('\n').pop()));
        try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
      });
  });
}

async function fetchSourceMeta(j) {
  if (j.sourceType !== 'youtube' && j.sourceType !== 'twitch') return null;
  const info = await ytdlpJson(j.sourceUrl);
  return {
    title: info.fulltitle || info.title || '',
    channel: info.uploader || info.channel || '',
    isLive: !!info.is_live,
    upcoming: info.live_status === 'is_upcoming',
    liveStatus: info.live_status || '',
    startsAt: info.release_timestamp ? info.release_timestamp * 1000 : null,
    thumbnail: info.thumbnail || '',
  };
}

// If an .m3u (not HLS) playlist is given, pick its first stream URL.
async function resolveM3U(url) {
  if (/\.m3u8(\?|$)/i.test(url)) return url;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    const text = await res.text();
    if (text.includes('#EXT-X-')) return url; // HLS served under another name
    const entry = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
    if (!entry) throw new Error('playlist has no entries');
    return new URL(entry, url).toString();
  } catch (e) {
    throw new Error(`M3U fetch failed: ${e.message}`);
  }
}

// ---------- icecast ----------
const FORMATS = {
  mp3: { codec: ['-c:a', 'libmp3lame'], fmt: 'mp3', ct: 'audio/mpeg' },
  aac: { codec: ['-c:a', 'aac'], fmt: 'adts', ct: 'audio/aac' },
  ogg: { codec: ['-c:a', 'libvorbis'], fmt: 'ogg', ct: 'application/ogg' },
  opus: { codec: ['-c:a', 'libopus'], fmt: 'ogg', ct: 'audio/ogg' },
};

function iceUrl(ic) {
  const mount = ic.mount.startsWith('/') ? ic.mount : '/' + ic.mount;
  const user = encodeURIComponent(ic.username || 'source');
  const pass = encodeURIComponent(ic.password || '');
  return `icecast://${user}:${pass}@${ic.host}:${ic.port || 8000}${mount}`;
}

const isAzura = (j) => (j.icecast && j.icecast.type) === 'azuracast';

// Now-playing info. AzuraCast gets separate Artist and Title ("Artist - Title").
function nowPlaying(j, meta) {
  if (isAzura(j)) {
    const artist = j.artist || (meta && meta.channel) || j.name;
    const title = j.title || (meta && meta.title) || j.name;
    return { artist, title, song: `${artist} - ${title}` };
  }
  let song = j.streamTitle;
  if (!song) song = meta && meta.title ? (meta.channel ? `${meta.channel} - ${meta.title}` : meta.title) : j.name;
  return { artist: (meta && meta.channel) || '', title: song, song };
}
const streamTitle = (j, meta) => nowPlaying(j, meta).song;

async function updateIcecastMetadata(j, np) {
  const ic = j.icecast;
  const extra = isAzura(j) ? `&artist=${encodeURIComponent(np.artist)}&title=${encodeURIComponent(np.title)}` : '';
  const proto = ic.tls ? 'https' : 'http';
  const mount = ic.mount.startsWith('/') ? ic.mount : '/' + ic.mount;
  const url = `${proto}://${ic.host}:${ic.port || 8000}/admin/metadata?mount=${encodeURIComponent(mount)}&mode=updinfo&song=${encodeURIComponent(np.song)}${extra}`;
  const auth = Buffer.from(`${ic.username || 'source'}:${ic.password}`).toString('base64');
  try {
    const r = await fetch(url, { headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) log(j, `Metadata update returned HTTP ${r.status}`);
  } catch (e) { log(j, `Metadata update failed: ${e.message}`); }
}

// Connect to the server with a few seconds of silence to check host, port, mount and login.
function testIcecast(ic) {
  return new Promise((resolve) => {
    const f = FORMATS[ic.format] || FORMATS.mp3;
    const args = ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '4',
      ...f.codec, '-b:a', `${ic.bitrate || 128}k`, '-content_type', f.ct, '-ice_name', 'Restream connection test',
      ...(ic.tls ? ['-tls', '1'] : []), '-f', f.fmt, iceUrl(ic)];
    const p = spawn(FFMPEG, args);
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => p.kill('SIGKILL'), 20_000);
    p.on('exit', (code) => {
      clearTimeout(t);
      if (code === 0) return resolve({ ok: true });
      const msg = err.trim().split('\n').filter(Boolean).pop() || (code === null ? 'Timed out' : `ffmpeg exit ${code}`);
      let hint = '';
      if (/401|unauthori[sz]ed/i.test(err)) hint = 'Wrong username or password.';
      else if (/403|forbidden|in use/i.test(err)) hint = 'The mount is already in use (another stream is connected) or not allowed for this user.';
      else if (/refused/i.test(err)) hint = 'Nothing is listening on that host and port. Check the port (AzuraCast DJ port, e.g. 8005).';
      else if (/resolve|name or service|not known/i.test(err)) hint = 'The host name could not be found.';
      else if (/timed out|timeout/i.test(msg) || code === null) hint = 'No answer from the server: check host, port and firewall.';
      else if (/tls|ssl|handshake/i.test(err)) hint = 'TLS problem: try with TLS turned off (or on).';
      resolve({ ok: false, error: msg, hint });
    });
  });
}

// ---------- process control ----------
function parseProgress(r, chunk) {
  const s = chunk.toString();
  const t = s.match(/time=(\d+):(\d+):(\d+\.?\d*)/g);
  if (t) {
    const [, h, m, sec] = t[t.length - 1].match(/(\d+):(\d+):(\d+\.?\d*)/);
    r.stats.mediaSeconds = +h * 3600 + +m * 60 + +sec;
  }
  const b = s.match(/bitrate=\s*([\d.]+\s*kbits\/s)/g);
  if (b) r.stats.bitrate = b[b.length - 1].replace('bitrate=', '').trim();
  const sp = s.match(/speed=\s*([\d.]+x)/g);
  if (sp) r.stats.speed = sp[sp.length - 1].replace('speed=', '').trim();
  const sz = s.match(/size=\s*(\d+)\s*(?:KiB|kB)/gi);
  if (sz) r.stats.sentKB = +sz[sz.length - 1].match(/(\d+)/)[1];
  r.stats.lastUpdate = now();
  for (const line of s.split(/[\r\n]+/)) {
    if (/error|failed|refused|unauthorized|forbidden|not found/i.test(line) && !/^\s*size=/.test(line)) {
      r.lastError = line.trim().slice(0, 300);
    }
  }
}

async function startJob(j) {
  if (running.has(j.id)) return;
  const r = { procs: [], stats: {}, startedAt: now(), stopping: false, metaTimer: null };
  running.set(j.id, r);
  setStatus(j, 'starting', { lastError: null });
  log(j, `Starting (${j.sourceType}) ${j.sourceUrl}`);

  try {
    let meta = null;
    if (j.sourceType === 'youtube' || j.sourceType === 'twitch') {
      meta = await fetchSourceMeta(j);
      j.sourceMeta = meta;
      log(j, `Source: "${meta.title}" by ${meta.channel}${meta.isLive ? ' (LIVE)' : ''}`);
      if (meta.upcoming) {
        setStatus(j, 'waiting');
        log(j, `Stream has not started yet${meta.startsAt ? ' (expected ' + new Date(meta.startsAt).toISOString() + ')' : ''}. Waiting for it to go live…`);
      }
    }
    if (r.stopping) return;

    const ic = j.icecast;
    const f = FORMATS[ic.format] || FORMATS.mp3;
    const np = nowPlaying(j, meta);
    const title = np.song;
    const out = [
      '-vn', ...f.codec, '-b:a', `${ic.bitrate || 128}k`, '-ar', '44100', '-ac', '2',
      '-content_type', f.ct,
      // AzuraCast (Liquidsoap) ignores station name/genre/description/public: only send them to Icecast.
      ...(isAzura(j)
        ? ['-ice_name', np.song, '-metadata', `artist=${np.artist}`, '-metadata', `title=${np.title}`]
        : ['-ice_name', j.stationName || title,
           '-ice_description', j.description || (meta ? meta.channel : '') || '',
           '-ice_genre', j.genre || '',
           '-ice_public', ic.public ? '1' : '0',
           '-metadata', `title=${title}`]),
      ...(ic.tls ? ['-tls', '1'] : []),
      '-f', f.fmt, iceUrl(ic),
    ];

    let ff;
    if (j.sourceType === 'youtube' || j.sourceType === 'twitch') {
      // Let yt-dlp handle HLS segment refreshing and pipe to ffmpeg.
      const yt = spawn(YTDLP, ['--no-playlist', '--wait-for-video', '15', '-f', 'bestaudio/best', '--no-part', '-q',
        '--hls-use-mpegts', '-o', '-', j.sourceUrl]);
      ff = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'info', '-re', '-i', 'pipe:0', ...out]);
      yt.stdout.pipe(ff.stdin);
      ff.stdin.on('error', () => {});
      yt.stderr.on('data', (d) => { const l = d.toString().trim(); if (l && !/waiting for|remaining|will begin|retrying/i.test(l)) r.lastError = l.slice(0, 300); });
      yt.on('exit', (code) => { if (!r.stopping && code) log(j, `yt-dlp exited with code ${code}`); });
      r.procs.push(yt);
    } else {
      const input = j.sourceType === 'm3u' ? await resolveM3U(j.sourceUrl) : j.sourceUrl;
      if (r.stopping) return;
      ff = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'info', '-reconnect', '1',
        '-reconnect_streamed', '1', '-reconnect_delay_max', '10', '-re', '-i', input, ...out]);
    }
    r.procs.push(ff);
    ff.stderr.on('data', (d) => {
      parseProgress(r, d);
      if ((j.status === 'starting' || j.status === 'waiting') && r.stats.mediaSeconds > 0) {
        r.wentLive = true;
        setStatus(j, 'live'); log(j, `Live on ${ic.host}:${ic.port}${ic.mount} as "${title}"`);
        // Push now-playing once connected (in-stream tags aren't sent for every format).
        setTimeout(() => { if (running.get(j.id) === r) updateIcecastMetadata(j, nowPlaying(j, j.sourceMeta)); }, 2000);
      }
    });
    ff.on('exit', (code, sig) => onExit(j, r, code, sig));

    if (meta && j.autoMetadata !== false) {
      r.metaTimer = setInterval(async () => {
        try {
          const m = await fetchSourceMeta(j);
          if (m && m.title !== (j.sourceMeta || {}).title) {
            j.sourceMeta = m;
            const np2 = nowPlaying(j, m);
            log(j, `Title changed -> "${np2.song}"`);
            await updateIcecastMetadata(j, np2);
          }
        } catch { /* ignore transient errors */ }
      }, META_REFRESH_MS);
    }
  } catch (e) {
    r.lastError = e.message;
    log(j, `Error: ${e.message}`);
    onExit(j, r, 1);
  }
}

function onExit(j, r, code, sig) {
  if (running.get(j.id) !== r) return;
  clearInterval(r.metaTimer);
  r.procs.forEach((p) => { try { p.kill('SIGKILL'); } catch {} });
  running.delete(j.id);
  if (r.stopping) return;
  const ended = j.endAt && now() >= j.endAt;
  if (ended) { setStatus(j, 'finished'); log(j, 'Reached end time'); return; }
  j.retries = (j.retries || 0) + 1;
  if (r.wentLive && j.endWithSource !== false && (j.sourceType === 'youtube' || j.sourceType === 'twitch')) {
    checkSourceEnded(j);
  }
  log(j, `Stream stopped (code ${code ?? sig}). ${r.lastError ? 'Last error: ' + r.lastError + '. ' : ''}Retrying in ${RETRY_DELAY_MS / 1000}s (attempt ${j.retries})`);
  setStatus(j, 'retrying', { lastError: r.lastError || `exit ${code}`, retryAt: now() + RETRY_DELAY_MS });
}

// After a drop, ask YouTube/Twitch whether the broadcast is over.
async function checkSourceEnded(j) {
  let ended = false, why = '';
  try {
    const m = await fetchSourceMeta(j);
    if (m && !m.isLive && !m.upcoming) { ended = true; why = m.liveStatus || 'not live'; }
  } catch (e) {
    if (/not currently live|is offline|not live|has ended|no longer live/i.test(e.message)) { ended = true; why = e.message; }
  }
  if (ended && j.status === 'retrying' && !running.has(j.id)) {
    setStatus(j, 'finished', { retryAt: null, lastError: null });
    log(j, `Source stream has ended (${why}). Finished.`);
  }
}

function stopJob(j, finalStatus = 'stopped', reason = 'Stopped by admin') {
  const r = running.get(j.id);
  if (r) {
    r.stopping = true;
    clearInterval(r.metaTimer);
    r.procs.forEach((p) => { try { p.kill('SIGTERM'); } catch {} });
    setTimeout(() => r.procs.forEach((p) => { try { p.kill('SIGKILL'); } catch {} }), 5000);
    running.delete(j.id);
  }
  setStatus(j, finalStatus, { retryAt: null });
  log(j, reason);
}

function tick() {
  const t = now();
  for (const j of db.state.jobs) {
    const active = ['starting', 'waiting', 'live', 'retrying'].includes(j.status);
    if (active && j.endAt && t >= j.endAt) { stopJob(j, 'finished', 'Reached end time'); continue; }
    if (j.status === 'scheduled' && t >= j.startAt) { j.retries = 0; startJob(j); }
    else if (j.status === 'retrying' && t >= (j.retryAt || 0) && !running.has(j.id)) startJob(j);
  }
}

function init() {
  // Jobs that were running when the server stopped get resumed.
  for (const j of db.state.jobs) {
    if (['starting', 'waiting', 'live', 'retrying'].includes(j.status)) { j.status = 'retrying'; j.retryAt = 0; }
  }
  setInterval(tick, 2000);
  tick();
}

function runtime(id) {
  const r = running.get(id);
  if (!r) return null;
  return { ...r.stats, startedAt: r.startedAt, uptime: Math.floor((now() - r.startedAt) / 1000), lastError: r.lastError };
}

module.exports = { testIcecast, init, startJob, stopJob, runtime, fetchSourceMeta, running, job };
