const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const os = require('os');

const CFG = JSON.parse(fs.readFileSync(path.join(__dirname, 'agent.json'), 'utf8').replace(/^\uFEFF/, ''));
const STATUS_URL = new URL(CFG.statusUrl);
if (CFG.key) STATUS_URL.searchParams.set('key', CFG.key);
const POLL_MS = Math.max(10000, parseInt(CFG.pollMs, 10) || 30000);
const MAX_FILES = parseInt(CFG.maxFiles, 10) || 10;
const MAX_MB = parseInt(CFG.maxFileMB, 10) || 5;
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);

const LOG_FILE = path.join(__dirname, 'agent.log.json');
const STATE_FILE = path.join(__dirname, 'agent.state.json');

function loadJson(f, fallback) {
  try {
    const raw = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch (e) {
    return fallback;
  }
}

let log = loadJson(LOG_FILE, []);
let state = loadJson(STATE_FILE, {});

function saveLog() {
  log = log.slice(-100);
  fs.writeFileSync(LOG_FILE, JSON.stringify(log, null, 2));
}

function saveState() {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function addLog(type, status, where, what, error) {
  log.push({ t: Date.now(), type, status, where, what, error: error || '' });
  saveLog();
}

function mimeOf(name) {
  const e = path.extname(name).toLowerCase();
  return {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp'
  }[e] || 'application/octet-stream';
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
    const boundary = '----DeadManSwitchAgent' + crypto.randomBytes(12).toString('hex');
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

function secureWipe(dirPath) {
  const dest = path.resolve(dirPath);
  const low = dest.toLowerCase();
  const dangerous =
    /^[a-zA-Z]:[\\/]*$/.test(dest) ||
    /^[\\/]+$/.test(dest) ||
    low.startsWith('c:\\windows') ||
    low.startsWith('c:\\program files') ||
    low.startsWith('c:\\programdata') ||
    low.startsWith(__dirname.toLowerCase()) ||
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
  const wipe = dir => {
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
        wipe(full);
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
  wipe(dest);
  try {
    fs.rmdirSync(dest);
  } catch (e) {}
  return { ok: true, files: files };
}

function collectFilesFor(w) {
  const out = [];
  const dirs = [];
  if (w.folderPath) dirs.push(w.folderPath);
  dirs.push(path.join(__dirname, 'uploads'));
  for (const dir of dirs) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      continue;
    }
    names.sort();
    for (const name of names) {
      if (out.length >= MAX_FILES) return out;
      if (!IMAGE_EXTS.has(path.extname(name).toLowerCase())) continue;
      const full = path.join(dir, name);
      let st;
      try {
        st = fs.statSync(full);
      } catch (e) {
        continue;
      }
      if (!st.isFile()) continue;
      if (st.size > MAX_MB * 1024 * 1024) continue;
      out.push({ name: name, type: mimeOf(name), data: fs.readFileSync(full) });
    }
  }
  return out;
}

function fetchStatus() {
  return new Promise(resolve => {
    const mod = STATUS_URL.protocol === 'https:' ? https : http;
    const req = mod.get(STATUS_URL, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (e) {
          resolve({ error: 'odpowiedź niezrozumiała' });
        }
      });
    });
    req.setTimeout(10000, () => {
      req.destroy();
      resolve({ error: 'timeout' });
    });
    req.on('error', () => resolve({ error: 'brak łączności' }));
  });
}

async function doAlert(until) {
  if (state.lastFired === until) return;
  console.log('[agent] TERMIN — wykonuję akcje...');
  let wipeOk = true;
  for (const fp of CFG.wipeFolders || []) {
    const r = secureWipe(fp);
    addLog('wipe', r.ok ? 'ok' : 'błąd', fp, r.ok ? 'nadpisano i usunięto pliki: ' + r.files : 'błąd: ' + r.error, r.ok ? '' : r.error);
    if (!r.ok) wipeOk = false;
  }
  const webhooks = (CFG.webhooks || []).filter(w => /^https?:\/\//i.test(String(w.url || '').trim()));
  if (!webhooks.length) {
    addLog('alert', 'błąd', 'brak webhooków', 'Alert NIE wysłany — brak skonfigurowanych webhooków.', 'brak webhooka');
  }
  for (const w of webhooks) {
    let content = w.message || 'ALERT: nie nastąpiło logowanie w wyznaczonym czasie!';
    content += '\nCzas zdarzenia: ' + new Date().toLocaleString('pl-PL');
    content += '\nKomputer: ' + os.hostname();
    if ((CFG.wipeFolders || []).length) {
      content += '\nNiszczenie folderów: ' + (wipeOk ? 'wykonane' : 'częściowo NIEUDANE — sprawdź log');
    }
    const files = collectFilesFor(w);
    try {
      await sendDiscord(w.url, content, files);
      addLog('alert', 'ok', w.url, content, '');
      console.log('[agent] ALERT wysłany: ' + w.url + ' · zdjęć: ' + files.length);
    } catch (e) {
      addLog('alert', 'błąd', w.url, content, e.message);
      console.error('[agent] ALERT błąd: ' + e.message);
    }
  }
  state.lastFired = until;
  saveState();
  console.log('[agent] gotowe, ostatni wyzwolony termin: ' + until);
}

let lastNetErr = 0;

async function poll() {
  const s = await fetchStatus();
  if (s.error) {
    if (Date.now() - lastNetErr > 5 * 60 * 1000) {
      lastNetErr = Date.now();
      addLog('net', 'błąd', STATUS_URL.href, 'brak dostępu do serwera nadrzędnego', s.error);
      console.error('[agent] brak dostępu do chmury: ' + s.error);
    }
    return;
  }
  if (s.armed && s.expired) await doAlert(s.until);
}

console.log('[agent] start — odpytuję co ' + POLL_MS + ' ms: ' + STATUS_URL.href.replace(/[?&]key=.*/i, ''));
poll();
setInterval(poll, POLL_MS);