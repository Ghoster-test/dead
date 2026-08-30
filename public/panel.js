const $ = id => document.getElementById(id);

let state = null;

function lockPanel() {
  document.body.classList.remove('authed');
  sessionStorage.removeItem('dms-unlocked');
  sessionStorage.removeItem('dms-logopen');
  $('unlockRow').classList.remove('hidden');
  const app = $('panelApp');
  if (app) app.classList.add('hidden');
  const scrub = id => { const el = $(id); if (el) el.innerHTML = ''; };
  scrub('webhookList');
  scrub('wipeList');
  scrub('statTiles');
  scrub('logBody');
  const lchev = $('logPanel') && $('logPanel').querySelector('.lchev');
  if (lchev) { lchev.textContent = '▸'; $('logPanel').querySelector('.sec-head').classList.remove('open'); }
  const um = $('unlockMsg');
  if (um && !um.classList.contains('error')) { um.textContent = 'Sesja wygasła — wpisz hasło ponownie.'; um.className = 'msg warn'; }
}

async function checkSession() {
  try {
    const r = await fetch('/api/session');
    if (!r.ok && sessionStorage.getItem('dms-unlocked') === '1') lockPanel();
  } catch (e) {}
}

let appInjected = false;

const APP_MARKUP =
  '<div class="tiles" id="statTiles"></div>' +
  '<div class="secgrid">' +

  '<section class="sec sec-wide">' +
  '<div class="sec-head"><span class="sec-no">01</span><h2>KONFIGURACJA I KOMENDY</h2><span class="sec-tag">CORE&nbsp;/&nbsp;ALARM</span></div>' +
  '<div class="grid2">' +
  '<div class="field"><label>INTERWAŁ LOGOWANIA (MINUTY)</label><input type="number" id="cfgInterval" min="1"></div>' +
  '<div class="field"><label>NOWE HASŁO (OPCJONALNIE)</label><input type="password" id="cfgNewPass" placeholder="ZOSTAW PUSTE, JEŚLI BEZ ZMIAN"></div>' +
  '</div>' +
  '<div class="cmdrow">' +
  '<div class="cmdcmd cmd-trig">' +
  '<div class="cmd-top"><b>TRIGGER</b><span id="triggerStatus" class="wfState"></span></div>' +
  '<p class="cmd-desc">Natychmiast wyzeruj czas — alert zostaje wysłany na Discord.</p>' +
  '<div class="cmd-edit">' +
  '<label for="cfgTriggerPass">NOWE HASŁO TRIGGER</label>' +
  '<input type="password" id="cfgTriggerPass" placeholder="WPIŚZ, JEŚLI ZMIENIASZ">' +
  '<label class="chk"><input type="checkbox" id="cfgTriggerClear"> WYCZYŚĆ</label>' +
  '</div></div>' +
  '<div class="cmdcmd cmd-stop">' +
  '<div class="cmd-top"><b>STOP</b><span id="stopStatus" class="wfState"></span></div>' +
  '<p class="cmd-desc">Wyłącza licznik całkowicie — brak odliczania i alertów.</p>' +
  '<div class="cmd-edit">' +
  '<label for="cfgStopPass">NOWE HASŁO STOP</label>' +
  '<input type="password" id="cfgStopPass" placeholder="WPIŚZ, JEŚLI ZMIENIASZ">' +
  '<label class="chk"><input type="checkbox" id="cfgStopClear"> WYCZYŚĆ</label>' +
  '</div></div>' +
  '</div>' +
  '<p class="hint">Licznik resetuje się przy zalogowaniu na stronie głównej; wygaśnięcie = alert na Discord i niszczenie folderów. Komendy TRIGGER/STOP wpisujesz w tym samym polu logowania — WIELKOŚĆ LITER MA ZNACZENIE.</p>' +
  '</section>' +

  '<section class="sec sec-wide">' +
  '<div class="sec-head"><span class="sec-no">02</span><h2>WEBHOOKI DISCORD</h2><span class="sec-tag" id="hookTag">—</span></div>' +
  '<div id="webhookList"></div>' +
  '<button id="addWebhookBtn" type="button" class="ghost btn-wide">+ DODAJ WEBHOOK</button>' +
  '</section>' +

  '<section class="sec sec-wide sec-danger">' +
  '<div class="sec-head"><span class="sec-no">03</span><h2>NISZCZENIE FOLDERÓW</h2><span class="sec-tag" id="wipeTag">BRAK CELÓW</span></div>' +
  '<p class="hint">NIEODWRACALNE: gdy licznik wybije 0, zawartość folderów zostanie nadpisana i usunięta. Ścieżki systemowe są blokowane.</p>' +
  '<div id="wipeList"></div>' +
  '<button id="addWipeBtn" type="button" class="ghost btn-wide">+ DODAJ CEL</button>' +
  '</section>' +

  '<section class="sec sec-wide acts">' +
  '<div class="field authfield">' +
  '<label>AUTORYZACJA — AKTUALNE HASŁO LOGOWANIA</label>' +
  '<input type="password" id="cfgPass" placeholder="WYMAGANE DO ZAPISU I TESTÓW">' +
  '</div>' +
  '<div class="btnrow">' +
  '<button id="saveBtn" type="button" class="btn-main">▶ ZAPISZ USTAWIENIA</button>' +
  '<button id="testBtn" type="button" class="ghost">WYŚLIJ TESTY</button>' +
  '</div>' +
  '<div id="cfgMsg" class="msg center"></div>' +
  '</section>' +

  '</div>' +

  '<section id="logPanel" class="log">' +
  '<div class="sec-head log-head"><span class="sec-no">LOG</span><span class="lchev">▸</span><h2>DZIENNICZEK WYSYŁEK</h2><span class="live">●</span></div>' +
  '<div id="logBody" class="logbody hidden"><p class="hint">WCZYTYWANIE&hellip;</p></div>' +
  '</section>';

function ensureApp() {
  if (appInjected) return;
  $('panelApp').innerHTML = APP_MARKUP;
  appInjected = true;

  $('cfgPass').addEventListener('keydown', e => { if (e.key === 'Enter') $('saveBtn').click(); });
  $('addWebhookBtn').onclick = addWebhook;
  $('addWipeBtn').onclick = addWipe;
  $('saveBtn').onclick = async () => { await handleSave(); };
  $('testBtn').onclick = async () => { await handleTest(); };

  const head = $('logPanel').querySelector('.sec-head');
  const chev = $('logPanel').querySelector('.lchev');
  head.onclick = () => {
    const open = $('logBody').classList.toggle('hidden');
    chev.textContent = open ? '▸' : '▾';
    head.classList.toggle('open', !open);
    try { sessionStorage.setItem('dms-logopen', open ? '0' : '1'); } catch (e) {}
  };
}

async function loadState() {
  try {
    const r = await fetch('/api/state');
    if (!r.ok) throw new Error('serwer');
    state = await r.json();
  } catch (e) {
    state = null;
  }
}

async function showSettings() {
  ensureApp();
  $('panelApp').classList.remove('hidden');
  await loadState();
  applyConfigToForm();
  refreshLog();
}

$('unlockBtn').onclick = async () => {
  const msg = $('unlockMsg');
  msg.className = 'msg';
  const r = await fetch('/api/unlock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: $('unlockPass').value })
  });
  const data = await r.json();
  if (!r.ok) {
    msg.textContent = (data.error || 'Nieprawidłowy kod') + ' — zwróć uwagę na WIELKOŚĆ LITER i spacje.';
    msg.className = 'msg error';
    return;
  }
  $('unlockPass').value = '';
  document.body.classList.add('authed');
  $('unlockRow').classList.add('hidden');
  $('unlockMsg').textContent = '';
  try { sessionStorage.setItem('dms-unlocked', '1'); } catch (e) {}
  showSettings();
};

$('unlockPass').addEventListener('keydown', e => { if (e.key === 'Enter') $('unlockBtn').click(); });

function applyConfigToForm() {
  if (!state) return;
  const fill = (id, val) => {
    const el = $(id);
    if (document.activeElement !== el) el.value = val;
  };
  fill('cfgInterval', state.config.intervalMin);

  const ts = $('triggerStatus');
  ts.textContent = state.config.hasTriggerPass ? '● ARMED' : '○ OFF';
  ts.className = 'wfState ' + (state.config.hasTriggerPass ? 'ok' : 'none');
  const ss = $('stopStatus');
  ss.textContent = state.config.hasStopPass ? '● ARMED' : '○ OFF';
  ss.className = 'wfState ' + (state.config.hasStopPass ? 'ok' : 'none');

  renderWipeList();

  const c = state.config;
  if (!$('statTiles').children.length) buildTiles();
  const val = (id, text, armed) => {
    const b = $(id);
    b.textContent = text;
    b.className = armed ? 'armed' : 'dim';
  };
  val('tInterval', c.intervalMin + ' MIN', true);
  val('tHooks', c.webhooks.length + ' (' + c.webhooks.filter(w => w.url).length + ' URL)', c.webhooks.length > 0);
  val('tTrig', c.hasTriggerPass ? 'ARMED' : 'OFF', c.hasTriggerPass);
  val('tStop', c.hasStopPass ? 'ARMED' : 'OFF', c.hasStopPass);
  const wipe = c.wipeFolders.length;
  $('wipeTag').textContent = wipe ? wipe + ' CELÓW' : 'BRAK CELÓW';
  val('tWipe', wipe ? wipe + ' CELÓW' : 'BRAK', wipe > 0);

  const list = $('webhookList');
  list.innerHTML = '';
  c.webhooks.forEach((w, i) => list.appendChild(buildWhCard(w, i)));
}

function buildTiles() {
  const defs = [
    ['tTimer', 'LICZNIK'],
    ['tInterval', 'INTERWAŁ'],
    ['tHooks', 'WEBHOOKI'],
    ['tTrig', 'TRIGGER'],
    ['tStop', 'STOP'],
    ['tWipe', 'NISZCZENIE']
  ];
  $('statTiles').innerHTML = defs.map(d =>
    '<div class="tile"><span class="tlabel">' + d[1] + '</span><b id="' + d[0] + '" class="dim">—</b></div>'
  ).join('');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function fmtLeft(dl) {
  if (!dl) return 'WYŁĄCZONY';
  const s = Math.max(0, Math.floor((dl - Date.now()) / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return h > 0 ? h + ':' + pad2(m) + ':' + pad2(ss) : pad2(m) + ':' + pad2(ss);
}

function buildWhCard(w, idx) {
  const card = document.createElement('div');
  card.className = 'webhook';
  card.dataset.id = w.id;
  card.innerHTML =
    '<div class="whhead">' +
    '<b class="whkey">LINK&nbsp;' + String(idx + 1).padStart(2, '0') + '</b>' +
    '<span class="whdot"></span>' +
    '<button class="ghost removeWh" type="button">USUŃ</button>' +
    '</div>' +
    '<div class="field"><label>URL WEBHOOKA DISCORD</label><input type="text" class="whUrl" placeholder="https://discord.com/api/webhooks/..."></div>' +
    '<div class="field"><label>TREŚĆ WIADOMOŚCI ALERTU</label><input type="text" class="whMsg"></div>' +
    '<div class="field"><label>FOLDER ZE ZDJĘCIAMI (OPCJONALNIE)</label><input type="text" class="whFolder" placeholder="C:\zdjecia\alarm"></div>' +
    '<div class="field"><label>ZDJĘCIA DLA TEGO WEBHOOKA (WYMAGA AKTUALNEGO HASŁA)</label>' +
    '<input type="file" class="whUpload" multiple accept="image/*" hidden>' +
    '<button class="ghost whPick" type="button">+ DODAJ ZDJĘCIA</button>' +
    '<div class="whPhotos"></div></div>';

  const urlIn = card.querySelector('.whUrl');
  urlIn.value = w.url;
  card.querySelector('.whMsg').value = w.message;
  card.querySelector('.whFolder').value = w.folderPath;

  const dot = card.querySelector('.whdot');
  const upd = () => {
    dot.className = 'whdot ' + (/^https?:\/\//i.test(urlIn.value.trim()) ? 'on' : 'off');
  };
  urlIn.addEventListener('input', upd);
  upd();

  card.querySelector('.removeWh').onclick = () => card.remove();

  const pick = card.querySelector('.whPick');
  const input = card.querySelector('.whUpload');
  pick.onclick = () => input.click();
  input.onchange = async () => {
    const files = Array.from(input.files);
    input.value = '';
    if (!files.length) return;
    const payload = [];
    for (const f of files) {
      const b64 = await readFileB64(f);
      payload.push({ name: f.name, data: b64 });
    }
    const r = await fetch('/api/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: $('cfgPass').value, webhook: w.id, files: payload })
    });
    const data = await r.json();
    if (r.status === 401) { lockPanel(); return; }
    flashMsg(r.ok ? 'Dodano ' + (data.added || 0) + ' zdjęć.' : (data.error || 'Błąd dodawania zdjęć.'), r.ok);
    if (r.ok) loadPhotos(card, w.id);
  };

  loadPhotos(card, w.id);
  return card;
}

async function loadPhotos(card, webhookId) {
  const box = card.querySelector('.whPhotos');
  let photos = [];
  try {
    const r = await fetch('/api/photos?webhook=' + encodeURIComponent(webhookId));
    const data = await r.json();
    photos = data.photos || [];
  } catch (e) {}
  box.innerHTML = '';
  if (!photos.length) {
    box.innerHTML = '<p class="hint" style="grid-column: 1/-1;">Brak zdjęć.</p>';
    return;
  }
  for (const ph of photos) {
    const d = document.createElement('div');
    d.className = 'whphoto';
    d.innerHTML =
      '<img src="/uploads/' + encodeURIComponent(webhookId) + '/' + encodeURIComponent(ph.name) + '" alt="">' +
      '<div class="pname">' + ph.name + '</div>' +
      '<button class="pdel" type="button">&times;</button>';
    d.querySelector('.pdel').onclick = async () => {
      const r = await fetch('/api/deletephoto', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: $('cfgPass').value, webhook: webhookId, name: ph.name })
      });
      if (r.status === 401) { lockPanel(); return; }
      if (r.ok) loadPhotos(card, webhookId);
      else flashMsg('Błąd usuwania.', false);
    };
    box.appendChild(d);
  }
}

function addWebhook() {
  const id = 'w' + Date.now();
  const card = buildWhCard({ id: id, url: '', message: '', folderPath: '' });
  $('webhookList').appendChild(card);
}

function wipeRow(path, exists) {
  const row = document.createElement('div');
  row.className = 'wiperow';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'wfPath';
  input.placeholder = 'C:\\ścieżka\\do\\folderu';
  input.value = path || '';
  const state = document.createElement('span');
  if (exists === null || exists === undefined || exists === '') {
    state.className = 'wfState none';
    state.textContent = '?';
  } else {
    state.className = exists ? 'wfState ok' : 'wfState bad';
    state.textContent = exists ? '✓' : '✗';
  }
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'ghost';
  del.textContent = '✕';
  del.onclick = () => row.remove();
  row.appendChild(input);
  row.appendChild(state);
  row.appendChild(del);
  return row;
}

function renderWipeList() {
  const list = $('wipeList');
  list.innerHTML = '';
  const folders = (state.config.wipeFolders || []).map(f => (typeof f === 'string' ? { path: f, exists: null } : f));
  if (!folders.length) {
    list.innerHTML = '<p class="hint">Brak folderów.</p>';
    return;
  }
  for (const f of folders) list.appendChild(wipeRow(f.path, f.exists));
}

function addWipe() {
  const list = $('wipeList');
  const hint = list.querySelector('.hint');
  if (hint) hint.remove();
  list.appendChild(wipeRow('', null));
}

async function handleSave() {
  const msg = $('cfgMsg');
  msg.className = 'msg';
  const cards = Array.from($('webhookList').querySelectorAll('.webhook'));
  const webhooks = cards.map(c => ({
    id: c.dataset.id,
    url: c.querySelector('.whUrl').value,
    message: c.querySelector('.whMsg').value,
    folderPath: c.querySelector('.whFolder').value
  }));
  const wipeFolders = Array.from($('wipeList').querySelectorAll('.wfPath')).map(i => i.value.trim()).filter(Boolean);
  const payload = {
    password: $('cfgPass').value,
    intervalMin: parseInt($('cfgInterval').value, 10) || 30,
    webhooks: webhooks,
    newPassword: $('cfgNewPass').value,
    wipeFolders: wipeFolders
  };
  if ($('cfgTriggerClear').checked || $('cfgTriggerPass').value.trim()) {
    payload.triggerPass = $('cfgTriggerClear').checked ? '' : $('cfgTriggerPass').value.trim();
  }
  if ($('cfgStopClear').checked || $('cfgStopPass').value.trim()) {
    payload.stopPass = $('cfgStopClear').checked ? '' : $('cfgStopPass').value.trim();
  }
  const r = await fetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await r.json();
  if (!r.ok) {
    if (r.status === 401) { lockPanel(); return; }
    msg.textContent = data.error || 'Błąd zapisu';
    msg.className = 'msg error';
    return;
  }
  $('cfgNewPass').value = '';
  $('cfgPass').value = '';
  $('cfgTriggerPass').value = '';
  $('cfgTriggerClear').checked = false;
  $('cfgStopPass').value = '';
  $('cfgStopClear').checked = false;
  msg.textContent = 'Ustawienia zapisane';
  msg.className = 'msg ok';
  await loadState();
  applyConfigToForm();
}

async function handleTest() {
  const msg = $('cfgMsg');
  msg.className = 'msg';
  const r = await fetch('/api/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: $('cfgPass').value })
  });
  const data = await r.json();
  if (!r.ok) {
    if (r.status === 401) { lockPanel(); return; }
    msg.textContent = data.error || 'Błąd testów';
    msg.className = 'msg error';
    return;
  }
  msg.textContent = data.message || 'Testy wysłane.';
  msg.className = 'msg ok';
  if (r.ok) await refreshLog();
}

async function refreshLog() {
  const body = $('logBody');
  try {
    const r = await fetch('/api/log');
    if (!r.ok) {
      body.innerHTML = '<p class="hint">Brak dostępu — sesja wygasła. Zamknij stronę i odblokuj panel ponownie.</p>';
      return;
    }
    const items = await r.json();
    if (!items.length) {
      body.innerHTML = '<p class="hint">Brak wpisów. Po wysłaniu alertu lub testu zobaczysz tu szczegóły.</p>';
      return;
    }
    body.innerHTML = '';
    for (const it of items) {
      const d = document.createElement('div');

      let ok = it.status === 'ok' || it.status === 'trigger' || it.status === 'stop';
      d.className = 'logitem ' + (ok ? 'isok' : 'isbad');

      let badge;
      if (it.type === 'login' && it.status === 'trigger') badge = 'TRIGGER — ODPALONY';
      else if (it.type === 'login' && it.status === 'stop') badge = 'STOP — ZATRZYMANY';
      else if (it.type === 'login' && it.status === 'ok') badge = 'LOGIN — OK';
      else if (it.type === 'login') badge = 'LOGIN — ODRZUCONY';
      else badge = (it.type === 'alert' ? 'ALERT' : it.type === 'test' ? 'TEST' : 'NISZCZENIE') + (ok ? ' — WYSŁANO' : ' — BŁĄD');

      let html =
        '<div class="lrowh"><span class="logbadge ' + (ok ? 'ok' : 'bad') + '">' + badge + '</span>' +
        '<span class="logdate">' + new Date(it.t).toLocaleString('pl-PL') + '</span></div>' +
        '<div class="lklist">';
      if (it.where) html += '<div class="lrow"><span class="lkey">DO</span><span class="lval">' + escapeHtml(it.where) + '</span></div>';
      if (it.what) html += '<div class="lrow"><span class="lkey">WIADOMOŚĆ</span><span class="lval">' + escapeHtml(it.what) + '</span></div>';
      if (it.files && it.files.length) {
        html += '<div class="lrow"><span class="lkey">ZDJĘCIA&nbsp;(' + it.files.length + ')</span><span class="lval">' +
          it.files.map(f => '<span class="lfile">' + escapeHtml(f) + '</span>').join('') + '</span></div>';
      } else {
        html += '<div class="lrow"><span class="lkey">ZDJĘCIA</span><span class="lval">brak</span></div>';
      }
      if (it.error) html += '<div class="lrow"><span class="lkey">BŁĄD</span><span class="lval">' + escapeHtml(it.error) + '</span></div>';
      html += '</div>';

      d.innerHTML = html;
      body.appendChild(d);
    }
  } catch (e) {
    body.innerHTML = '<p class="hint">Nie udało się pobrać dzienniczka.</p>';
  }
}

function flashMsg(text, ok) {
  const msg = $('cfgMsg');
  msg.textContent = text;
  msg.className = ok ? 'msg ok' : 'msg error';
}

function readFileB64(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result.split(',')[1] || '');
    fr.onerror = reject;
    fr.readAsDataURL(file);
  });
}

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

setInterval(() => {
  const el = $('tTimer');
  if (el) el.textContent = fmtLeft(state ? state.deadline : null);
}, 1000);

setInterval(() => {
  const lp = $('logPanel');
  if (lp && !lp.classList.contains('hidden')) refreshLog();
}, 7000);

setInterval(checkSession, 15000);

(function devtoolsWatch() {
  setInterval(() => {
    if (!document.body.classList.contains('authed')) return;
    const dw = window.outerWidth - window.innerWidth;
    const dh = window.outerHeight - window.innerHeight;
    if (dw > 160 || dh > 160) {
      lockPanel();
      const um = $('unlockMsg');
      if (um) { um.textContent = 'Wykryto narzędzia deweloperskie — wpisz hasło ponownie.'; um.className = 'msg warn'; }
    }
  }, 2000);
})();

(async () => {
  try {
    if (sessionStorage.getItem('dms-unlocked') !== '1') return;
    const pr = await fetch('/api/log');
    if (!pr.ok) {
      sessionStorage.removeItem('dms-unlocked');
      sessionStorage.removeItem('dms-logopen');
      return;
    }
    $('unlockRow').classList.add('hidden');
    await showSettings();
    if (sessionStorage.getItem('dms-logopen') === '1') {
      $('logBody').classList.remove('hidden');
      $('logPanel').querySelector('.lchev').textContent = '▾';
      $('logPanel').querySelector('.sec-head').classList.add('open');
    }
  } catch (e) {}
})();