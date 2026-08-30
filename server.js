const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const UPLOADS = path.join(ROOT, 'uploads');
const STATE_FILE = path.join(ROOT, 'state.json');
const LOG_FILE = path.join(ROOT, 'log.json');
const PORT = process.env.PORT || 3000;

const MAX_FILE_MB = 8;
const MAX_FILES_SEND = 10;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
const WRONG_PASS_WINDOW = 5 * 60 * 1000;

const AUTH_MAX_FAILS = 5;
const AUTH_LOCK_MS = 60 * 1000;
const AUTH_WINDOW_MS = 60 * 60 * 1000;
const GLOBAL_MAX_FAILS = 40;
const GLOBAL_LOCK_MS = 10 * 60 * 1000;
const SESSION_TTL = 5 * 60 * 1000;

const SECRET_FILE = path.join(ROOT, 'secret.key');
let secretKey = null;
function getSecret() {
  if (secretKey) return secretKey;
  if (process.env.DMS_SECRET_KEY && /^[0-9a-f]{64}$/i.test(process.env.DMS_SECRET_KEY)) {
    secretKey = Buffer.from(process.env.DMS_SECRET_KEY, 'hex');
    return secretKey;
  }
  try {
    const s = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(s)) {
      secretKey = Buffer.from(s, 'hex');
      return secretKey;
    }
  } catch (e) {}
  secretKey = crypto.randomBytes(32);
  try {
    fs.writeFileSync(SECRET_FILE, secretKey.toString('hex'), { mode: 0o600 });
  } catch (e) {}
  return secretKey;
}

function enc(plain) {
  if (plain === null || plain === undefined || plain === '') return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getSecret(), iv);
  const c = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return 'e1.' + iv.toString('hex') + '.' + cipher.getAuthTag().toString('hex') + '.' + c.toString('hex');
}

function dec(payload) {
  if (!payload || typeof payload !== 'string' || !payload.startsWith('e1.')) return payload;
  const parts = payload.split('.');
  if (parts.length !== 4) return payload;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', getSecret(), Buffer.from(parts[1], 'hex'));
    decipher.setAuthTag(Buffer.from(parts[2], 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(parts[3], 'hex')), decipher.final()]).toString('utf8');
  } catch (e) {
    return payload;
  }
}

function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  return 'p1.' + salt.toString('hex') + '.' + crypto.scryptSync(String(pw || ''), salt, 64).toString('hex');
}

function verifyPw(pw, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const input = String(pw || '');
  if (stored.startsWith('p1.')) {
    const parts = stored.split('.');
    if (parts.length !== 3) return false;
    try {
      const dk = crypto.scryptSync(input, Buffer.from(parts[1], 'hex'), 64);
      return crypto.timingSafeEqual(dk, Buffer.from(parts[2], 'hex'));
    } catch (e) {
      return false;
    }
  }
  return input === stored;
}

const ipFails = new Map();
const sessions = new Map();
let globalFails = 0;
let globalLockedUntil = 0;

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  const first = Array.isArray(xff) ? xff[0] : (xff ? String(xff).split(',')[0].trim() : '');
  return first || req.socket.remoteAddress || 'unknown';
}

function ipLocked(ip) {
  const f = ipFails.get(ip);
  if (!f) return false;
  if (!f.lockedUntil || f.lockedUntil <= Date.now()) {
    if (f.lockedUntil) ipFails.delete(ip);
    return false;
  }
  return true;
}

function recordFail(ip) {
  const now = Date.now();
  const f = ipFails.get(ip) || { count: 0, lockedUntil: 0, windowStart: now };
  if (now - f.windowStart > AUTH_WINDOW_MS) {
    f.count = 0;
    f.windowStart = now;
  }
  f.count++;
  if (f.count >= AUTH_MAX_FAILS) {
    f.lockedUntil = now + AUTH_LOCK_MS;
    f.count = 0;
    f.windowStart = now;
  }
  ipFails.set(ip, f);
  globalFails++;
  if (globalFails >= GLOBAL_MAX_FAILS) {
    globalLockedUntil = now + GLOBAL_LOCK_MS;
    globalFails = 0;
  }
}

function clearFails(ip) {
  ipFails.delete(ip);
}

function setSession(res) {
  const t = crypto.randomBytes(24).toString('hex');
  sessions.set(t, Date.now() + SESSION_TTL);
  res.setHeader('Set-Cookie', 'dms_session=' + t + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + Math.floor(SESSION_TTL / 1000));
  return t;
}

function hasSession(req) {
  const m = /(?:^|;\s*)dms_session=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return false;
  const t = m[1];
  if (!sessions.has(t)) return false;
  const exp = sessions.get(t);
  if (exp < Date.now()) {
    sessions.delete(t);
    return false;
  }
  return true;
}

function defaultConfig() {
  return {
    intervalMin: 30,
    password: '',
    triggerPass: '',
    stopPass: '',
    wipeFolders: [],
    webhooks: [
      { id: 'w1', url: '', message: 'ALERT: nie nastąpiło logowanie w wyznaczonym czasie!', folderPath: '' }
    ]
  };
}

let state = { config: defaultConfig(), deadline: null, alerted: false, lastReset: null };
let log = [];

function loadState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    parsed.config = Object.assign(defaultConfig(), parsed.config || {});
    state = parsed;
  } catch (e) {
    state = { config: defaultConfig(), deadline: null, alerted: false, lastReset: null };
  }
  if (typeof state.alerted !== 'boolean') state.alerted = false;
  if (typeof state.deadline !== 'number') state.deadline = null;
  if (typeof state.lastReset !== 'number') state.lastReset = null;
  delete state.lockUntil;
  delete state.lockPenalty;
  const old = state.config;
  if (old.webhookUrl && (!Array.isArray(old.webhooks) || old.webhooks.length === 0)) {
    old.webhooks = [{ id: 'w1', url: old.webhookUrl, message: old.message || 'ALERT: nie nastąpiło logowanie w wyznaczonym czasie!', folderPath: old.folderPath || '' }];
  }
  delete old.webhookUrl;
  delete old.message;
  delete old.folderPath;
  if (!Array.isArray(old.webhooks) || old.webhooks.length === 0) {
    old.webhooks = [{ id: 'w1', url: '', message: '', folderPath: '' }];
  }
  old.webhooks = old.webhooks.map(w => ({
    id: String(w.id || 'w' + Math.floor(Math.random() * 100000)),
    url: String(w.url || ''),
    message: String(w.message || ''),
    folderPath: String(w.folderPath || '')
  }));
  if (!Array.isArray(old.wipeFolders)) {
    old.wipeFolders = [];
  }
  if (old.wipePath) {
    old.wipeFolders.push(old.wipePath);
  }
  delete old.wipePath;
  old.wipeFolders = old.wipeFolders.map(x => String(x || '').trim()).filter(Boolean);
  decryptSecrets();
}

function decryptSecrets() {
  const c = state.config;
  c.webhooks = (c.webhooks || []).map(w => ({
    id: String(w.id || ''),
    url: dec(w.url),
    message: dec(w.message),
    folderPath: dec(w.folderPath)
  }));
  c.wipeFolders = (c.wipeFolders || []).map(f => dec(f));
  for (const k of ['password', 'triggerPass', 'stopPass']) {
    const v = c[k];
    if (v && !(typeof v === 'string' && v.startsWith('p1.'))) c[k] = hashPw(v);
  }
}

function saveState() {
  const s = JSON.parse(JSON.stringify(state));
  const c = s.config || {};
  c.webhooks = (c.webhooks || []).map(w => ({
    id: w.id,
    url: enc(w.url),
    message: enc(w.message),
    folderPath: enc(w.folderPath)
  }));
  c.wipeFolders = (c.wipeFolders || []).map(f => enc(f));
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

function punishWrongPassword() {
  if (!state.deadline || state.deadline <= Date.now()) return false;
  const wanted = Date.now() + WRONG_PASS_WINDOW;
  if (state.deadline > wanted) {
    state.deadline = wanted;
    state.alerted = false;
    saveState();
    return true;
  }
  return false;
}

function loadLog() {
  try {
    log = JSON.parse(fs.readFileSync(LOG_FILE, 'utf8'));
  } catch (e) {
    log = [];
  }
  if (!Array.isArray(log)) log = [];
  let dirty = false;
  log = log.filter(e => e && typeof e === 'object').map(e => {
    const out = { t: e.t, type: e.type, status: e.status, where: e.where, what: e.what, files: e.files, error: e.error };
    if (typeof out.where !== 'string' || !out.where.startsWith('e1.')) { out.where = enc(String(out.where || '')); dirty = true; }
    if (typeof out.what !== 'string' || !out.what.startsWith('e1.')) { out.what = enc(String(out.what || '')); dirty = true; }
    if (Array.isArray(out.files)) { out.files = out.files.length ? enc(JSON.stringify(out.files)) : ''; dirty = true; }
    if (typeof out.error !== 'string' || !out.error.startsWith('e1.')) { out.error = enc(String(out.error || '')); dirty = true; }
    return out;
  });
  if (log.length > 100) log = log.slice(0, 100);
  if (dirty) {
    try { fs.writeFileSync(LOG_FILE, JSON.stringify(log, null, 2)); } catch (e) {}
  }
}

function addLog(type, status, where, what, files, error) {
  log.unshift({
    t: Date.now(),
    type: type,
    status: status,
    where: enc(where),
    what: enc(what),
    files: files && files.length ? enc(JSON.stringify(files)) : '',
    error: enc(error || '')
  });
  if (log.length > 100) log = log.slice(0, 100);
  try {
    fs.writeFileSync(LOG_FILE, JSON.stringify(log, null, 2));
  } catch (e) {}
}

function intervalMs() {
  return Math.max(1, (state.config.intervalMin || 1)) * 60000;
}

function resetTimer() {
  state.deadline = Date.now() + intervalMs();
  state.alerted = false;
  state.lastReset = Date.now();
  saveState();
}

function publicConfig() {
  const c = state.config;
  let wipeFolders = [];
  try {
    wipeFolders = c.wipeFolders.map(p => {
      let exists = false;
      try {
        exists = fs.statSync(p).isDirectory();
      } catch (e) {}
      return { path: p, exists: exists };
    });
  } catch (e) {}
  return {
    intervalMin: c.intervalMin,
    passwordSet: !!c.password,
    hasTriggerPass: !!c.triggerPass,
    hasStopPass: !!c.stopPass,
    wipeFolders: wipeFolders,
    webhooks: c.webhooks.map(w => ({ id: w.id, url: w.url, message: w.message, folderPath: w.folderPath }))
  };
}

function statePayload(publicOnly) {
  if (publicOnly) {
    return {
      deadline: state.deadline,
      totalIntervalMs: intervalMs(),
      alerted: state.alerted,
      lastReset: state.lastReset,
      config: {
        intervalMin: state.config.intervalMin,
        passwordSet: !!state.config.password,
        hasTriggerPass: !!state.config.triggerPass,
        hasStopPass: !!state.config.stopPass,
        wipeCount: state.config.wipeFolders.length,
        webhookCount: state.config.webhooks.filter(w => /^https?:\/\//i.test(String(w.url || '').trim())).length
      },
      serverTime: Date.now()
    };
  }
  return {
    deadline: state.deadline,
    totalIntervalMs: intervalMs(),
    alerted: state.alerted,
    lastReset: state.lastReset,
    config: publicConfig(),
    serverTime: Date.now()
  };
}

function mimeOf(file) {
  const ext = path.extname(file).toLowerCase();
  const m = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.ico': 'image/x-icon'
  };
  return m[ext] || 'application/octet-stream';
}

function serveStatic(res, filePath) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Nie znaleziono');
      return;
    }
    res.writeHead(200, { 'Content-Type': mimeOf(filePath), 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

function readBody(req, limitMb) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const limit = (limitMb || 32) * 1024 * 1024;
    req.on('data', c => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Za duża odpowiedź'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendDiscord(webhookUrl, content, files) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(webhookUrl);
    } catch (e) {
      reject(new Error('Nieprawidłowy URL webhooka'));
      return;
    }
    const mod = u.protocol === 'https:' ? https : http;
    const boundary = '----DeadManSwitch' + crypto.randomBytes(12).toString('hex');
    const parts = [];
    const txt = s => parts.push(Buffer.from(s, 'utf8'));
    txt('--' + boundary + '\r\n');
    txt('Content-Disposition: form-data; name="content"\r\n\r\n');
    txt(content + '\r\n');
    if (files && files.length) {
      files.forEach((f, i) => {
        txt('--' + boundary + '\r\n');
        txt('Content-Disposition: form-data; name="file' + i + '"; filename="' + f.name + '"\r\n');
        txt('Content-Type: ' + (f.type || 'application/octet-stream') + '\r\n\r\n');
        parts.push(f.data);
        txt('\r\n');
      });
    }
    txt('--' + boundary + '--\r\n');
    const body = Buffer.concat(parts);
    const req = mod.request(
      {
        method: 'POST',
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname,
        headers: {
          'Content-Type': 'multipart/form-data; boundary=' + boundary,
          'Content-Length': body.length
        }
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(text);
          else reject(new Error('Discord: HTTP ' + res.statusCode + ' ' + text.slice(0, 300)));
        });
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

function webhookDir(id) {
  return path.join(UPLOADS, String(id));
}

function collectFilesFor(w) {
  const out = [];
  const dirs = [webhookDir(w.id)];
  if (w.folderPath) dirs.push(w.folderPath);
  for (const dir of dirs) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      continue;
    }
    names.sort();
    for (const name of names) {
      if (out.length >= MAX_FILES_SEND) return out;
      if (!IMAGE_EXTS.has(path.extname(name).toLowerCase())) continue;
      const full = path.join(dir, name);
      let st;
      try {
        st = fs.statSync(full);
      } catch (e) {
        continue;
      }
      if (!st.isFile()) continue;
      if (st.size > MAX_FILE_MB * 1024 * 1024) continue;
      out.push({ name: name, path: full, type: mimeOf(name), data: fs.readFileSync(full) });
    }
  }
  return out;
}

function secureWipe(dirPath) {
  const dest = path.resolve(dirPath);
  const low = dest.toLowerCase();
  const dangerous =
    /^[a-zA-Z]:[\\/]*$/.test(dest) ||
    /^[\\/]+$/.test(dest) ||
    low.startsWith('c:\\windows') ||
    low.startsWith('c:\\program files') ||
    low.startsWith('c:\\programdata') ||
    low.startsWith(ROOT.toLowerCase()) ||
    dest === os.homedir();
  if (dangerous) return { ok: false, error: 'Niebezpieczna ścieżka — odmowa.' };
  let stats;
  try {
    stats = fs.statSync(dest);
  } catch (e) {
    return { ok: false, error: 'Folder nie istnieje.' };
  }
  if (!stats.isDirectory()) return { ok: false, error: 'To nie jest folder.' };
  let files = 0;
  const pass = Buffer.alloc(1024 * 1024);
  const wipeFiles = dir => {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch (e) {
      return;
    }
    for (const name of entries) {
      const full = path.join(dir, name);
      let st;
      try {
        st = fs.lstatSync(full);
      } catch (e) {
        continue;
      }
      if (st.isDirectory()) {
        wipeFiles(full);
        try {
          fs.rmdirSync(full);
        } catch (e) {}
      } else if (st.isFile()) {
        try {
          const size = st.size;
          const fd = fs.openSync(full, 'r+');
          let written = 0;
          while (written < size) {
            if (written % (1024 * 1024) === 0) crypto.randomFillSync(pass);
            const len = Math.min(pass.length, size - written);
            fs.writeSync(fd, pass, 0, len, written);
            written += len;
          }
          fs.closeSync(fd);
          fs.unlinkSync(full);
          files++;
        } catch (e) {}
      }
    }
  };
  wipeFiles(dest);
  try {
    fs.rmdirSync(dest);
  } catch (e) {}
  return { ok: true, files: files };
}

let alerting = false;

async function sendAlert() {
  if (alerting) return;
  alerting = true;
  try {
    let wipeOk = true;
    if (state.config.wipeFolders.length) {
      for (const fp of state.config.wipeFolders) {
        const r = secureWipe(fp);
        addLog('wipe', r.ok ? 'ok' : 'błąd', fp, r.ok ? 'Bezpiecznie nadpisano i usunięto pliki: ' + r.files : 'Błąd: ' + r.error, [], r.ok ? '' : r.error);
        if (!r.ok) wipeOk = false;
      }
    }
    const webhooks = state.config.webhooks.filter(w => /^https?:\/\//i.test(String(w.url || '').trim()));
    if (!webhooks.length) {
      addLog('alert', 'błąd', 'brak webhooków', 'Nie skonfigurowano żadnego webhooka — alert NIE został wysłany.', [], 'brak webhooka w ustawieniach');
      state.alerted = true;
      saveState();
      return;
    }
    for (const w of webhooks) {
      let content = w.message || 'ALERT: nie nastąpiło logowanie w wyznaczonym czasie!';
      content += '\nCzas zdarzenia: ' + new Date().toLocaleString('pl-PL');
      content += '\nKomputer: ' + os.hostname();
      if (state.config.wipeFolders.length) {
        content += '\nNiszczenie folderów: ' + (wipeOk ? 'wykonane' : 'częściowo NIEUDANE — sprawdź dzienniczek');
      }
      const files = collectFilesFor(w);
      try {
        await sendDiscord(w.url, content, files);
        addLog('alert', 'ok', w.id + ' — ' + w.url, content, files.map(f => f.path), '');
        console.log('ALERT wysłany (' + w.id + '): ' + w.url + ' · zdjęć: ' + files.length);
      } catch (e) {
        addLog('alert', 'błąd', w.id + ' — ' + w.url, content, files.map(f => f.path), e.message);
        console.error('ALERT błąd (' + w.id + '): ' + e.message);
      }
    }
    state.alerted = true;
    saveState();
  } finally {
    alerting = false;
  }
}

function checkAlert() {
  if (state.alerted) return;
  if (!state.deadline) return;
  if (Date.now() >= state.deadline) sendAlert();
}

setInterval(checkAlert, 5000);

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of ipFails) if (v.lockedUntil && v.lockedUntil < now) ipFails.delete(k);
  for (const [k, v] of sessions) if (v < now) sessions.delete(k);
}, 10 * 60 * 1000);

async function testWebhooks(webhookId) {
  const webhooks = state.config.webhooks.filter(w => /^https?:\/\//i.test(String(w.url || '').trim()) && (webhookId ? w.id === webhookId : true));
  if (!webhooks.length) return { ok: false, error: 'Brak webhooków z URL' };
  let sent = 0;
  let failed = 0;
  for (const w of webhooks) {
    const files = collectFilesFor(w);
    const content = 'TEST webhooka Dead Man Switch — działa!\nZdjęć do wysłania: ' + files.length;
    try {
      await sendDiscord(w.url, content, files);
      sent++;
      addLog('test', 'ok', w.id + ' — ' + w.url, content, files.map(f => f.path), '');
    } catch (e) {
      failed++;
      addLog('test', 'błąd', w.id + ' — ' + w.url, content, files.map(f => f.path), e.message);
    }
  }
  return { ok: sent > 0, message: 'Wysłano: ' + sent + ', błędy: ' + failed };
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  const fwd = req.headers['x-forwarded-proto'];
  if (fwd && String(fwd).split(',')[0].trim().toLowerCase() === 'http') {
    res.writeHead(301, { Location: 'https://' + req.headers.host + req.url });
    res.end();
    return;
  }

  if (req.method === 'GET' && p === '/api/state') {
    const publicOnly = url.searchParams.get('public') === '1';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(statePayload(publicOnly)));
    return;
  }

  if (req.method === 'GET' && p === '/api/session') {
    if (!hasSession(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Brak sesji' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === 'GET' && p === '/api/log') {
    if (!hasSession(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Brak sesji — odblokuj panel.' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(log.map(e => ({
      t: e.t,
      type: e.type,
      status: e.status,
      where: dec(e.where),
      what: dec(e.what),
      files: (() => {
        const v = e.files;
        if (typeof v === 'string' && v.startsWith('e1.')) {
          try {
            const a = JSON.parse(dec(v));
            return Array.isArray(a) ? a : [];
          } catch (err) {
            return [];
          }
        }
        return Array.isArray(v) ? v : [];
      })(),
      error: dec(e.error)
    }))));
    return;
  }

  if (req.method === 'GET' && p === '/api/photos') {
    if (!hasSession(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Brak sesji — odblokuj panel.' }));
      return;
    }
    const id = url.searchParams.get('webhook') || '';
    let list = [];
    try {
      list = fs.readdirSync(webhookDir(id))
        .filter(n => IMAGE_EXTS.has(path.extname(n).toLowerCase()))
        .map(n => ({ name: n, size: fs.statSync(path.join(webhookDir(id), n)).size }));
    } catch (e) {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ webhook: id, photos: list }));
    return;
  }

  if (req.method === 'GET' && p.startsWith('/uploads/')) {
    if (!hasSession(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Brak sesji — odblokuj panel.' }));
      return;
    }
    const parts = p.split('/').filter(Boolean);
    if (parts.length >= 2) {
      const id = parts[1];
      const name = path.basename(parts[parts.length - 1]);
      serveStatic(res, path.join(webhookDir(id), name));
    } else {
      res.writeHead(404);
      res.end();
    }
    return;
  }

  if (req.method === 'GET' && p.startsWith('/assets/')) {
    serveStatic(res, path.join(PUBLIC, path.basename(p)));
    return;
  }

  if (req.method === 'POST') {
    let body;
    try {
      body = JSON.parse((await readBody(req)).toString('utf8'));
    } catch (e) {
      body = {};
    }

    if (p === '/api/login') {
      const ip = clientIp(req);
      if (globalLockedUntil > Date.now() || ipLocked(ip)) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Zbyt wiele prób logowania. Odczekaj chwilę.' }));
        return;
      }
      const pw = String(body.password || '');
      const pwTrim = pw.trim();
      const isNormal = verifyPw(pwTrim, state.config.password);
      const isTrigger = !isNormal && verifyPw(pwTrim, state.config.triggerPass);
      const isStop = !isNormal && verifyPw(pwTrim, state.config.stopPass);
      let wasFirstSetup = false;
      if (!state.config.password) {
        const trimmed = pw.trim();
        if (!trimmed) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Przy pierwszym logowaniu ustaw hasło.' }));
          return;
        }
        state.config.password = hashPw(trimmed);
        wasFirstSetup = true;
        clearFails(ip);
      }
      if (isTrigger) {
        clearFails(ip);
        state.deadline = Date.now();
        state.alerted = false;
        state.lastReset = Date.now();
        saveState();
        addLog('login', 'trigger', 'localhost', 'TRIGGER — czas natychmiast na ZERO, alert wysyłany', [], '');
        sendAlert();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(statePayload()));
        return;
      }
      if (isStop) {
        clearFails(ip);
        state.deadline = null;
        state.alerted = false;
        state.lastReset = Date.now();
        saveState();
        addLog('login', 'stop', 'localhost', 'STOP — licznik wyłączony', [], '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(statePayload()));
        return;
      }
      if (!wasFirstSetup && !verifyPw(pw, state.config.password)) {
        recordFail(ip);
        const punished = punishWrongPassword();
        addLog('login', 'bad', 'localhost', punished ? 'Nieprawidłowe hasło — licznik skrócony do 5 minut' : 'Nieprawidłowe hasło', [], '');
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: punished ? 'Nieprawidłowe hasło. Licznik skrócony do 5 minut.' : 'Nieprawidłowe hasło.' }));
        return;
      }
      resetTimer();
      clearFails(ip);
      addLog('login', 'ok', 'localhost', 'Logowanie — licznik zresetowany', [], '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(statePayload()));
      return;
    }

    if (p === '/api/unlock') {
      const ip = clientIp(req);
      if (globalLockedUntil > Date.now() || ipLocked(ip)) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Zbyt wiele prób. Odczekaj chwilę.' }));
        return;
      }
      if (state.config.password && !verifyPw(String(body.password || ''), state.config.password)) {
        recordFail(ip);
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Nieprawidłowy kod dostępu.' }));
        return;
      }
      clearFails(ip);
      setSession(res);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (p === '/api/config') {
      if (!hasSession(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Brak sesji — odblokuj panel ponownie.' }));
        return;
      }
      const n = parseInt(body.intervalMin, 10);
      if (n && n >= 1) state.config.intervalMin = n;
      if (typeof body.newPassword === 'string' && body.newPassword.trim()) state.config.password = hashPw(body.newPassword.trim());
      if (typeof body.triggerPass === 'string') state.config.triggerPass = body.triggerPass.trim() ? hashPw(body.triggerPass.trim()) : '';
      if (typeof body.stopPass === 'string') state.config.stopPass = body.stopPass.trim() ? hashPw(body.stopPass.trim()) : '';
      if (Array.isArray(body.wipeFolders)) {
        state.config.wipeFolders = body.wipeFolders.map(x => String(x || '').trim()).filter(Boolean);
      }
      if (Array.isArray(body.webhooks)) {
        state.config.webhooks = body.webhooks
          .filter(w => w && typeof w === 'object')
          .map(w => ({
            id: String(w.id || 'w' + Math.floor(Math.random() * 100000)),
            url: String(w.url || '').trim(),
            message: String(w.message || ''),
            folderPath: String(w.folderPath || '').trim()
          }));
        if (!state.config.webhooks.length) {
          state.config.webhooks = [{ id: 'w1', url: '', message: '', folderPath: '' }];
        }
      }
      saveState();
      try {
        const dirs = fs.readdirSync(UPLOADS);
        const ids = new Set(state.config.webhooks.map(w => w.id));
        for (const d of dirs) {
          if (!ids.has(d)) fs.rmSync(path.join(UPLOADS, d), { recursive: true, force: true });
        }
      } catch (e) {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(statePayload()));
      return;
    }

    if (p === '/api/test') {
      if (!hasSession(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Brak sesji — odblokuj panel ponownie.' }));
        return;
      }
      const result = await testWebhooks(body.webhookId || '');
      if (!result.ok && result.error) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: result.error }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, message: result.message }));
      return;
    }

    if (p === '/api/upload') {
      if (!hasSession(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Brak sesji — odblokuj panel ponownie.' }));
        return;
      }
      const id = String(body.webhook || 'w1');
      const dir = webhookDir(id);
      fs.mkdirSync(dir, { recursive: true });
      let added = 0;
      const files = Array.isArray(body.files) ? body.files : [];
      for (const f of files) {
        const name = path.basename(String(f.name || 'plik.png')).replace(/[^\w.\- ]+/g, '_');
        if (!IMAGE_EXTS.has(path.extname(name).toLowerCase())) continue;
        const buf = Buffer.from(String(f.data || ''), 'base64');
        if (buf.length === 0 || buf.length > MAX_FILE_MB * 1024 * 1024) continue;
        let out = name;
        let i = 1;
        const base = path.parse(name);
        while (fs.existsSync(path.join(dir, out))) out = base.name + '-' + i++ + base.ext;
        fs.writeFileSync(path.join(dir, out), buf);
        added++;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ added: added }));
      return;
    }

    if (p === '/api/deletephoto') {
      if (!hasSession(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Brak sesji — odblokuj panel ponownie.' }));
        return;
      }
      const id = String(body.webhook || '');
      const name = path.basename(String(body.name || ''));
      const full = path.join(webhookDir(id), name);
      if (name && fs.existsSync(full) && IMAGE_EXTS.has(path.extname(name).toLowerCase())) {
        fs.unlinkSync(full);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
  }

  if (req.method === 'GET') {
    if (p === '/panel' || p === '/panel.html') {
      serveStatic(res, path.join(PUBLIC, 'panel.html'));
      return;
    }
    if (p === '/' || !p) {
      serveStatic(res, path.join(PUBLIC, 'index.html'));
      return;
    }
    if (p === '/favicon.svg') {
      serveStatic(res, path.join(PUBLIC, 'favicon.svg'));
      return;
    }
  }

  serveStatic(res, path.join(PUBLIC, 'index.html'));
}

const server = http.createServer((req, res) => {
  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = function (code, headers) {
    headers = headers || {};
    const add = {
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer'
    };
    for (const k of Object.keys(add)) {
      if (!(k in headers)) headers[k] = add[k];
    }
    return origWriteHead(code, headers);
  };
  handle(req, res).catch(err => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message }));
  });
});

fs.mkdirSync(UPLOADS, { recursive: true });
loadState();
saveState();
loadLog();
if (state.deadline && Date.now() >= state.deadline && !state.alerted) sendAlert();

server.listen(PORT, '0.0.0.0', () => {
  console.log('Dead Man Switch działa: http://localhost:' + PORT);
});