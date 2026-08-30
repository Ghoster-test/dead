const $ = id => document.getElementById(id);

let state = null;
let syncOffset = 0;
let lastDeadline = 0;
let lastTotal = 0;

try {
  const saved = JSON.parse(sessionStorage.getItem('dms-main') || 'null');
  if (saved) {
    lastDeadline = saved.lastDeadline || 0;
    lastTotal = saved.lastTotal || 0;
  }
} catch (e) {}

function persistMain() {
  try {
    sessionStorage.setItem('dms-main', JSON.stringify({
      lastDeadline: lastDeadline,
      lastTotal: lastTotal,
      lastReset: state ? state.lastReset : null,
      alerted: state ? !!state.alerted : false
    }));
  } catch (e) {}
}

async function poll() {
  try {
    const r = await fetch('/api/state?public=1');
    if (!r.ok) throw new Error('serwer');
    state = await r.json();
    syncOffset = state.serverTime - Date.now();
    if (state.deadline) {
      lastDeadline = state.deadline;
      lastTotal = state.totalIntervalMs;
    } else {
      lastDeadline = 0;
    }
    const net = $('netState');
    net.textContent = '● LIVE';
    net.classList.remove('off');
    tick();
    persistMain();
  } catch (e) {
    const st = $('status');
    st.textContent = 'SERWER NIEDOSTĘPNY';
    st.className = 'status st-err';
    const net = $('netState');
    net.textContent = '● OFFLINE';
    net.classList.add('off');
    document.title = 'DEAD MAN SWITCH — OFFLINE';
  }
}

function tick() {
  const timer = $('timer');
  const status = $('status');
  const progressLabel = $('progressLabel');
  const lastResetEl = $('lastReset');

  if (state && state.lastReset) {
    lastResetEl.textContent = 'OSTATNI RESET: ' + new Date(state.lastReset).toLocaleTimeString('pl-PL');
  } else {
    lastResetEl.textContent = 'NO RESET';
  }

  if (!lastDeadline) {
    timer.textContent = '--:--:--';
    status.textContent = state && state.config.passwordSet ? 'NIE URUCHOMIONY — ZALOGUJ SIĘ' : 'USTAW HASŁO I ZALOGUJ SIĘ';
    status.className = 'status st-idle';
    setHue(120);
    progressLabel.textContent = 'POZOSTAŁO 100%';
    $('barfill').style.width = '0%';
    document.title = 'DEAD MAN SWITCH — STANDBY';
    document.body.classList.remove('danger', 'critical');
    return;
  }

  const remaining = lastDeadline - (Date.now() + syncOffset);
  const secs = Math.max(0, Math.ceil(remaining / 1000));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  timer.textContent = String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');

  const frac = Math.max(0, Math.min(1, remaining / lastTotal));
  document.title = timer.textContent + ' · ' + Math.round(frac * 100) + '% — DEAD MAN SWITCH';

  let hue;
  if (frac >= 0.666) hue = 120;
  else if (frac >= 0.333) hue = Math.round(120 - 60 * ((frac - 0.333) / 0.333));
  else hue = Math.round(60 * (frac / 0.333));
  if (state && state.alerted) hue = 0;
  setHue(hue);

  $('barfill').style.width = (frac * 100).toFixed(1) + '%';
  progressLabel.textContent = 'POZOSTAŁO ' + Math.round(frac * 100) + '%';

  if (state && state.alerted) {
    status.textContent = 'ODLICZANIE ZAKOŃCZONE — ZALOGUJ SIĘ';
    status.className = 'status';
  } else if (frac <= 0) {
    status.textContent = 'ODLICZANIE ZAKOŃCZONE — WYSYŁANIE…';
    status.className = 'status';
  } else if (frac < 0.333) {
    status.textContent = 'UWAGA! ZALOGUJ SIĘ NATYCHMIAST';
    status.className = 'status';
  } else if (frac < 0.666) {
    status.textContent = 'ZBLIŻA SIĘ CZAS LOGOWANIA';
    status.className = 'status';
  } else {
    status.textContent = 'SYSTEM AKTYWNY';
    status.className = 'status';
  }

  document.body.classList.toggle('danger', secs <= 90 || frac <= 0.15 || (state && state.alerted));
  document.body.classList.toggle('critical', secs <= 25 || frac <= 0.05 || (state && state.alerted));
}

function setHue(hue) {
  document.body.style.setProperty('--hue', String(hue));
  document.body.style.backgroundColor = 'hsl(' + hue + ', 60%, 12%)';
}

setInterval(poll, 2000);
setInterval(tick, 200);

$('loginBtn').onclick = async () => {
  const pw = $('loginPass').value;
  const msg = $('loginMsg');
  msg.className = 'msg';
  const r = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: pw })
  });
  const data = await r.json();
  if (!r.ok) {
    msg.textContent = data.error || 'BŁĄD LOGOWANIA';
    msg.className = 'msg error';
    await poll();
    return;
  }
  $('loginPass').value = '';
  if (data.deadline && data.deadline <= Date.now() + syncOffset) {
    msg.textContent = 'TRIGGER — CZAS NA ZERO, ALERT WYSYŁANY';
  } else if (!data.deadline) {
    msg.textContent = 'STOP — LICZNIK WYŁĄCZONY';
    lastDeadline = 0;
    tick();
  } else {
    msg.textContent = 'ZALOGOWANO — LICZNIK WZNOWIONY';
  }
  msg.className = 'msg ok';
  await poll();
};

$('loginPass').addEventListener('keydown', e => { if (e.key === 'Enter') $('loginBtn').click(); });

tick();
poll();