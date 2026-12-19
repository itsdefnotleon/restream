const $ = (s) => document.querySelector(s);
let jobs = [], serverSkew = 0, editing = null;

async function api(path, opts = {}) {
  const r = await fetch('/api' + path, { headers: { 'Content-Type': 'application/json' }, ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== '/login') { if (!$('#app').classList.contains('hidden')) showAuth(false); throw new Error('Not logged in'); }
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const now = () => Date.now() + serverSkew;
function dur(sec) {
  sec = Math.max(0, Math.floor(sec)); const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  return (d ? d + 'd ' : '') + [h, m, s].map((x) => String(x).padStart(2, '0')).join(':');
}
const fmtTime = (t) => t ? new Date(t).toLocaleString() : '—';
const toLocalInput = (t) => { if (!t) return ''; const d = new Date(t); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };

// ---------- auth ----------
let setupMode = false;
function showAuth(setup) {
  setupMode = setup;
  $('#app').classList.add('hidden'); $('#auth').classList.remove('hidden');
  $('#authHint').textContent = setup ? 'First run: create your admin account.' : 'Log in to manage your restreams.';
  $('#authBtn').textContent = setup ? 'Create admin' : 'Log in';
}
function showApp() { $('#auth').classList.add('hidden'); $('#app').classList.remove('hidden'); refresh(); }
$('#authForm').onsubmit = async (e) => {
  e.preventDefault(); $('#authErr').textContent = '';
  const f = new FormData(e.target);
  try { await api(setupMode ? '/setup' : '/login', { method: 'POST', body: Object.fromEntries(f) }); showApp(); }
  catch (err) { $('#authErr').textContent = err.message; }
};
$('#logoutBtn').onclick = async () => { await api('/logout', { method: 'POST' }); showAuth(false); };

// ---------- jobs list ----------
async function refresh() {
  if ($('#app').classList.contains('hidden')) return; // not logged in: nothing to poll
  try { const d = await api('/jobs'); serverSkew = d.now - Date.now(); jobs = d.jobs; render(); } catch {}
}

function render() {
  const el = $('#jobs');
  if (!jobs.length) { el.innerHTML = '<div class="empty">No streams yet. Click “+ Schedule stream”.</div>'; return; }
  el.innerHTML = jobs.map(card).join('');
}

function card(j) {
  const t = now(), rt = j.runtime || {};
  let headline = '', sub = '', pct = null;
  if (j.status === 'scheduled') {
    headline = 'Starts in ' + dur((j.startAt - t) / 1000);
    sub = fmtTime(j.startAt) + (j.endAt ? ' → ' + fmtTime(j.endAt) : j.endWithSource !== false && ['youtube', 'twitch'].includes(j.sourceType) ? ' → until the stream ends' : ' → until stopped');
  } else if (['live', 'starting', 'waiting', 'retrying'].includes(j.status)) {
    headline = j.status === 'live' ? 'On air ' + dur(rt.uptime || 0)
      : j.status === 'starting' ? 'Connecting…' : j.status === 'waiting' ? 'Waiting for stream to go live…' : 'Retrying in ' + dur(((j.retryAt || t) - t) / 1000);
    if (j.endAt) { pct = Math.min(100, (t - j.startAt) / (j.endAt - j.startAt) * 100); sub = 'Ends in ' + dur((j.endAt - t) / 1000) + ' (' + fmtTime(j.endAt) + ')'; }
    else sub = j.endWithSource !== false && ['youtube', 'twitch'].includes(j.sourceType) ? 'Ends when the source stream ends' : 'No end time — runs until stopped';
  } else {
    headline = j.status === 'finished' ? 'Finished' : 'Stopped';
    sub = 'Scheduled ' + fmtTime(j.startAt);
  }
  const m = j.sourceMeta;
  const stats = ['live'].includes(j.status) ? `<div class="stats">
      <div><span>Uptime</span><b>${dur(rt.uptime || 0)}</b></div>
      <div><span>Bitrate</span><b>${esc(rt.bitrate || '—')}</b></div>
      <div><span>Speed</span><b>${esc(rt.speed || '—')}</b></div>
      <div><span>Sent</span><b>${rt.sentKB ? (rt.sentKB / 1024).toFixed(1) + ' MB' : '—'}</b></div></div>` : '';
  const err = (j.status === 'retrying' || j.status === 'stopped') && j.lastError ? `<div class="errline">${esc(j.lastError)}</div>` : '';
  const active = ['live', 'starting', 'waiting', 'retrying'].includes(j.status);
  return `<div class="card job">
    <div class="row" style="justify-content:space-between"><h3>${esc(j.name)}</h3><span class="badge s-${j.status}">${j.status}</span></div>
    <div class="src">${esc(j.sourceType.toUpperCase())} · ${esc(j.sourceUrl)}<br>→ ${j.icecast.tls ? 'https' : 'http'}://${esc(j.icecast.host)}:${j.icecast.port}${esc(j.icecast.mount)} (${esc(j.icecast.format)} ${j.icecast.bitrate}k)</div>
    ${m ? `<div class="meta">${m.thumbnail ? `<img src="${esc(m.thumbnail)}" alt="">` : ''}<div><b>${esc(m.title)}</b><div class="muted small">${esc(m.channel)}</div></div></div>` : ''}
    <div class="big">${headline}</div><div class="muted small">${sub}</div>
    ${pct !== null ? `<div class="bar"><div style="width:${pct}%"></div></div>` : ''}
    ${stats}${err}
    <div class="row" style="margin-top:10px">
      ${active ? `<button class="danger small" onclick="act('${j.id}','stop')">Stop</button>` : `<button class="small" onclick="act('${j.id}','start')">Start now</button>`}
      <button class="ghost small" onclick="openForm('${j.id}')">Edit</button>
      <button class="ghost small" onclick="showLog('${j.id}')">Log</button>
      <button class="ghost small" onclick="del('${j.id}')">Delete</button>
    </div></div>`;
}

async function act(id, a) { try { await api(`/jobs/${id}/${a}`, { method: 'POST' }); refresh(); } catch (e) { alert(e.message); } }
async function del(id) { if (confirm('Delete this stream?')) { await api('/jobs/' + id, { method: 'DELETE' }); refresh(); } }
function showLog(id) {
  const j = jobs.find((x) => x.id === id);
  $('#logTitle').textContent = 'Log — ' + j.name;
  $('#logBody').textContent = (j.log || []).join('\n') || 'No entries yet.';
  $('#logDlg').showModal(); $('#logBody').scrollTop = 1e9;
}

// ---------- form ----------
const form = $('#jobForm');
function openForm(id) {
  editing = id ? jobs.find((j) => j.id === id) : null;
  form.reset(); $('#jobErr').textContent = ''; $('#probeOut').textContent = '';
  $('#dlgTitle').textContent = editing ? 'Edit stream' : 'Schedule stream';
  const j = editing;
  const v = j ? {
    name: j.name, sourceType: j.sourceType, sourceUrl: j.sourceUrl, startAt: toLocalInput(j.startAt), endAt: toLocalInput(j.endAt),
    artist: j.artist, title: j.title, ic_type: j.icecast.type || 'icecast',
    streamTitle: j.streamTitle, stationName: j.stationName, genre: j.genre, description: j.description,
    ic_host: j.icecast.host, ic_port: j.icecast.port, ic_mount: j.icecast.mount, ic_username: j.icecast.username,
    ic_password: j.icecast.password, ic_format: j.icecast.format, ic_bitrate: j.icecast.bitrate,
  } : { startAt: toLocalInput(Date.now() + 5 * 60000) };
  // Prefill Icecast settings from the most recent job for convenience.
  if (!j && jobs.length) { const last = jobs[jobs.length - 1].icecast; Object.assign(v, { ic_type: last.type || 'icecast', ic_host: last.host, ic_port: last.port, ic_mount: last.mount, ic_username: last.username, ic_format: last.format, ic_bitrate: last.bitrate }); }
  for (const [k, val] of Object.entries(v)) if (form.elements[k] && val != null) form.elements[k].value = val;
  form.elements.autoMetadata.checked = j ? j.autoMetadata !== false : true;
  form.elements.endWithSource.checked = j ? j.endWithSource !== false : true;
  form.elements.ic_tls.checked = !!(j && j.icecast.tls);
  form.elements.ic_public.checked = !!(j && j.icecast.public);
  $('#icTestOut').textContent = ''; applyType(false);
  $('#jobDlg').showModal();
}
$('#newBtn').onclick = () => openForm();
$('#cancelBtn').onclick = () => $('#jobDlg').close();
form.elements.startNow.onchange = (e) => { form.elements.startAt.disabled = e.target.checked; };

// Server type: AzuraCast hides Icecast-only fields and suggests its usual DJ settings.
function applyType(changed) {
  const az = form.elements.ic_type.value === 'azuracast';
  form.classList.toggle('azura', az);
  if (changed && az) {
    if (form.elements.ic_port.value === '8000') form.elements.ic_port.value = '8005';
    if (!form.elements.ic_mount.value || form.elements.ic_mount.value === '/live') form.elements.ic_mount.value = '/';
    if (form.elements.ic_username.value === 'source') form.elements.ic_username.value = '';
  }
}
form.elements.ic_type.onchange = () => applyType(true);

$('#icTestBtn').onclick = async () => {
  const f = form.elements, out = $('#icTestOut');
  out.className = 'muted small'; out.textContent = 'Connecting… (about 5 seconds)';
  try {
    const r = await api('/test-icecast', { method: 'POST', body: { jobId: editing && editing.id, icecast: {
      type: f.ic_type.value, host: f.ic_host.value, port: f.ic_port.value, mount: f.ic_mount.value, username: f.ic_username.value,
      password: f.ic_password.value, format: f.ic_format.value, bitrate: f.ic_bitrate.value, tls: f.ic_tls.checked } } });
    if (r.ok) { out.className = 'ok small'; out.textContent = '✅ Connected and sent audio successfully.'; }
    else { out.className = 'error small'; out.textContent = '❌ ' + (r.hint ? r.hint + ' ' : '') + '(' + r.error + ')'; }
  } catch (e) { out.className = 'error small'; out.textContent = '❌ ' + e.message; }
};

$('#probeBtn').onclick = async () => {
  const out = $('#probeOut');
  const sourceType = form.elements.sourceType.value;
  if (!['youtube', 'twitch'].includes(sourceType)) { out.textContent = 'Metadata is fetched for YouTube/Twitch only.'; return; }
  out.textContent = 'Fetching…';
  try {
    const m = await api('/probe', { method: 'POST', body: { sourceType, sourceUrl: form.elements.sourceUrl.value } });
    out.textContent = `${m.channel} — ${m.title}` + (m.isLive ? ' (LIVE)' : m.upcoming ? ` (upcoming${m.startsAt ? ', starts ' + fmtTime(m.startsAt) : ''})` : ' (not live right now)');
    if (m.upcoming && m.startsAt && !form.elements.startNow.checked && !editing) form.elements.startAt.value = toLocalInput(m.startsAt);
    if (!form.elements.stationName.value) form.elements.stationName.value = m.channel;
    if (!form.elements.artist.value) form.elements.artist.placeholder = m.channel;
    if (!form.elements.title.value) form.elements.title.placeholder = m.title;
  } catch (e) { out.textContent = 'Error: ' + e.message; }
};

form.onsubmit = async (e) => {
  e.preventDefault();
  const f = form.elements;
  const body = {
    name: f.name.value, sourceType: f.sourceType.value, sourceUrl: f.sourceUrl.value,
    startNow: f.startNow.checked,
    startAt: f.startAt.value ? new Date(f.startAt.value).toISOString() : null,
    endAt: f.endAt.value ? new Date(f.endAt.value).toISOString() : null,
    artist: f.artist.value, title: f.title.value,
    streamTitle: f.streamTitle.value, stationName: f.stationName.value, genre: f.genre.value, description: f.description.value,
    autoMetadata: f.autoMetadata.checked, endWithSource: f.endWithSource.checked,
    icecast: { type: f.ic_type.value, host: f.ic_host.value, port: f.ic_port.value, mount: f.ic_mount.value, username: f.ic_username.value,
      password: f.ic_password.value, format: f.ic_format.value, bitrate: f.ic_bitrate.value, tls: f.ic_tls.checked, public: f.ic_public.checked },
  };
  try {
    await api(editing ? '/jobs/' + editing.id : '/jobs', { method: editing ? 'PUT' : 'POST', body });
    $('#jobDlg').close(); refresh();
  } catch (err) { $('#jobErr').textContent = err.message; }
};

// ---------- boot ----------
(async () => {
  const me = await api('/me');
  if (me.ephemeral) $('#volWarn').classList.remove('hidden');
  if (me.user) showApp(); else showAuth(me.setupNeeded);
  setInterval(refresh, 3000);
  setInterval(() => { if (!$('#app').classList.contains('hidden')) render(); }, 1000);
})();

// ---------- yt-dlp test ----------
$('#testBtn').onclick = () => $('#testDlg').showModal();
$('#testForm').onsubmit = async (e) => {
  e.preventDefault();
  const out = $('#testOut'), url = e.target.elements.url.value.trim();
  out.textContent = url ? 'Testing… (this can take up to a minute)' : 'Checking versions…';
  try {
    const r = await api('/test-ytdlp', { method: 'POST', body: { url } });
    const lines = [`yt-dlp:  ${r.ytdlp}`, `ffmpeg:  ${r.ffmpeg}`];
    if (url) {
      lines.push('');
      if (r.ok && r.upcoming) lines.push('⏳ Upcoming stream: found, not live yet', `Title:   ${r.title}`, `Channel: ${r.channel}`,
        `Starts:  ${r.startsAt ? fmtTime(r.startsAt) : 'unknown'}`, '', 'You can schedule it now: the restream waits until it goes live.');
      else if (r.ok) lines.push(`✅ Works (${r.seconds}s)`, `Title:   ${r.title}`, `Channel: ${r.channel}`,
        `Live:    ${r.isLive ? 'yes' : 'no'}`, `Format:  ${r.format}`, `Media URL check: ${r.mediaReachable ?? 'n/a'}`);
      else lines.push(`❌ Failed${r.seconds ? ` (${r.seconds}s)` : ''}`, r.error, ...(r.hint ? ['', 'Hint: ' + r.hint] : []));
    }
    out.textContent = lines.join('\n');
  } catch (err) { out.textContent = 'Error: ' + err.message; }
};
