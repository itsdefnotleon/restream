// Tiny JSON-file store: no native dependencies.
const fs = require('fs');
const path = require('path');

// On Railway, use the attached volume wherever it is mounted.
const DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.DATA_DIR || path.join(__dirname, '..', 'data');
// Running on Railway without a volume: everything is lost on each deploy.
const EPHEMERAL = !!process.env.RAILWAY_ENVIRONMENT_NAME && !process.env.RAILWAY_VOLUME_MOUNT_PATH;
if (EPHEMERAL) console.warn('WARNING: no Railway volume attached; data will be lost on every deploy. Add a volume mounted at /data.');
const FILE = path.join(DATA_DIR, 'db.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

let state = { admin: null, jobs: [], sessionSecret: null };
if (fs.existsSync(FILE)) {
  try { state = { ...state, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; }
  catch (e) { console.error('Could not parse db.json, starting fresh:', e.message); }
}

let timer = null;
function save() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, FILE);
  }, 100);
}

module.exports = { state, save, DATA_DIR, EPHEMERAL };
