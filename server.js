'use strict';

/*
 * RLlive — live Rocket League match dashboard.
 *
 * Reads the game's OFFICIAL Stats API (a local socket — nothing leaves your PC)
 * and serves a dashboard that opens fullscreen on the second monitor as soon
 * as Rocket League starts.
 *
 *   Rocket League  --ws://127.0.0.1:49124-->  server.js  --SSE-->  browser
 *
 * Zero npm dependencies: uses Node's built-in WebSocket + http.
 * Requires Node 18+ (global WebSocket is stable in 22).
 *
 * Config lives in <RL>\TAGame\Config\DefaultStatsAPI.ini:
 *   [TAGame.MatchStatsExporter_TA]
 *   PacketSendRate=30
 *   Port=49123      ; TCP  (fallback)
 *   WebPort=49124   ; WebSocket (primary)
 *
 * IMPORTANT: Rocket League only reads that ini at startup. Restart the game
 * after changing it.
 */

const http  = require('http');
const fs    = require('fs');
const path  = require('path');
const net   = require('net');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

/* Edge lives in the x86 tree on most builds and in the x64 tree on some. */
const EDGE_PATHS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
function resolveEdge() {
  return EDGE_PATHS.find(p => fs.existsSync(p)) || EDGE_PATHS[0];
}

const CFG = {
  httpPort   : 49130,
  wsPort     : 49124,   // WebPort  in DefaultStatsAPI.ini
  tcpPort    : 49123,   // Port     in DefaultStatsAPI.ini (fallback)
  gameExe    : 'RocketLeague.exe',
  edge       : resolveEdge(),
  /* Fallback bounds: full screen on a second 1080p monitor at x=1920.
   * detectMonitor() replaces these with the real display layout at startup,
   * so single-monitor machines get the window on their only screen. */
  monitor    : { x: 1920, y: 0, w: 1920, h: 1080 },
  screens    : [],        // every detected display, filled by detectMonitor()
  autoClose  : true,    // close the tracker window when the game exits
  pollMs     : 2000,
  retryMs    : 3000,
  /*
   * Rocket League binds its stats ports shortly after the process appears but
   * is not always ready to complete the WebSocket handshake yet. Without a
   * timeout the client socket sits in CONNECTING forever — no open, no error,
   * no close, so nothing ever triggers a retry. Both timeouts below exist for
   * that reason.
   */
  wsTimeoutMs: 6000,    // give up on a handshake that never completes
  idleMs     : 10000,   // a connection that has never delivered a byte is suspect
};

const PUBLIC_DIR = path.join(__dirname, 'public');
const LOG_FILE   = path.join(__dirname, 'server.log');
const APP_URL    = `http://127.0.0.1:${CFG.httpPort}`;
const UNKNOWN_LOG = path.join(__dirname, 'unknown-events.log');

/* ---------------------------------------------------------------- version
 * Rollouts ship as GitHub releases of UPDATE_REPO: each release carries the
 * two runtime files (server.js, index.html) plus SHA256SUMS.txt. The app
 * replaces ONLY those two - history.json and settings.json are never part
 * of an update - then restarts itself. publish.ps1 bumps VERSION. */
const VERSION = '1.0.6';
const UPDATE_REPO = 'hugodward-cloud/RLlive';   // empty disables the updater

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-cache' });
  res.end(JSON.stringify(obj));
}

/* Newest release of UPDATE_REPO (GitHub API, no token needed for public
 * repos). Throws on network/API trouble - callers turn that into 'offline'. */
async function latestRelease() {
  const r = await fetch(
    `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`,
    { headers: { 'User-Agent': 'RLLive', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`github http ${r.status}`);
  return r.json();
}

/* '1.2.3' < '1.10.0' - numeric per segment, never string order. */
function isNewer(a, b) {
  const pa = String(a || '').split('.').map(Number);
  const pb = String(b || '').split('.').map(Number);
  if (!pa.length || pa.some(Number.isNaN) || pb.some(Number.isNaN)) return false;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

/*
 * Restart onto the freshly swapped server.js. A replacement copy waits (and
 * retries) until OUR port is actually free - i.e. until this process has
 * exited - before binding, so the swap can never leave the tracker dead or
 * racing an EADDRINUSE with a second instance.
 */
function restartSelf() {
  const probe = `
    const net = require('net');
    let tries = 0;
    const go = () => {
      const s = net.connect(${CFG.httpPort}, '127.0.0.1');
      s.on('connect', () => { s.destroy(); if (++tries > 60) process.exit(0);
                              setTimeout(go, 1000); });   // still us: wait
      s.on('error', () => {                              // port free: we're gone
        require('child_process').spawn(process.execPath,
          [${JSON.stringify(__filename)}], {
            detached: true, stdio: 'ignore', cwd: ${JSON.stringify(__dirname)},
            windowsHide: true }).unref();
        process.exit(0);
      });
    };
    setTimeout(go, 500);
  `;
  spawn(process.execPath, ['-e', probe],
        { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  setTimeout(() => process.exit(0), 800);   // free the port for the replacement
}

/*
 * Every event the Stats API documents. Chat and quick chat are NOT in that
 * list — but if a client build ever emits an undocumented event (that is the
 * only way chat could reach us), capture a few samples so the payload shape
 * can be read after a match and wired up properly.
 */
const KNOWN_EVENTS = new Set([
  'UpdateState', 'BallHit', 'BoostPickup', 'ClockUpdatedSeconds', 'CountdownBegin',
  'CrossbarHit', 'GoalReplayEnd', 'GoalReplayStart', 'GoalReplayWillEnd', 'GoalScored',
  'MatchCreated', 'MatchDestroyed', 'MatchEnded', 'MatchInitialized', 'MatchPaused',
  'MatchUnpaused', 'PlayerJoined', 'PlayerLeft', 'PodiumStart', 'ReplayCreated',
  'RoundStarted', 'StatfeedEvent',
]);
const unknownCount = Object.create(null);

function noteUnknown(ev, data) {
  const n = (unknownCount[ev] = (unknownCount[ev] || 0) + 1);
  if (n > 5) return;                       // a few samples per name is plenty
  const line = `${new Date().toISOString()}  ${ev}  ${JSON.stringify(data).slice(0, 800)}\n`;
  /* Incognito: not one byte of match payload reaches disk - even for events
   * the dashboard does not understand yet. The event NAME is still worth a
   * line in the console log (it carries no players, scores or results). */
  if (!settings.incognito) fs.appendFile(UNKNOWN_LOG, line, () => {});
  if (n === 1) log(`unknown Stats API event "${ev}" -> ${path.basename(UNKNOWN_LOG)}`);
}

/*
 * A dedicated Edge profile is ESSENTIAL, not cosmetic:
 *
 * If Edge is already running (it almost always is — background mode), a plain
 * `msedge.exe --app=...` hands the URL to the EXISTING instance, which ignores
 * --window-position/--window-size entirely and opens the window on the primary
 * monitor at a default size. Giving the tracker its own --user-data-dir forces
 * a separate browser instance that honours the window flags, and gives us a
 * unique string to identify/kill later WITHOUT ever touching the user's Edge.
 */
const EDGE_PROFILE = path.join(process.env.LOCALAPPDATA || '', 'RLLive', 'edge');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js'  : 'text/javascript; charset=utf-8',
  '.css' : 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png' : 'image/png',
  '.svg' : 'image/svg+xml',
  '.ico' : 'image/x-icon',
};

function log(msg) {
  // ASCII-only: the log is appended from a Node process whose console codepage
  // is not guaranteed to be UTF-8, so avoid non-ASCII glyphs entirely.
  const line = `[${new Date().toISOString()}] ${String(msg).replace(/[^\x20-\x7E]/g, '?')}\n`;
  console.log(line.trimEnd());
  try { fs.appendFileSync(LOG_FILE, line); } catch (_) { /* ignore */ }
}

/* ------------------------------------------------------------------ state */

const sse = new Set();

const status = {
  gameRunning : false,
  connected   : false,
  hasMatch    : false,
  phase       : 'waiting',   // waiting | connecting | live | idle
  detail      : 'Waiting for Rocket League…',
};

let lastGame = null;   // last { event, data } received from the game

function send(res, obj) {
  try { res.write(`data: ${JSON.stringify(obj)}\n\n`); }
  catch (_) { sse.delete(res); }
}
function broadcast(obj) { for (const res of sse) send(res, obj); }
function setStatus(patch) {
  Object.assign(status, patch);
  broadcast({ type: 'status', status });
}

/* --------------------------------------------------------- HTTP + SSE */

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  const qs  = new URLSearchParams((req.url || '').split('?')[1] || '');

  if (url === '/events') {
    res.writeHead(200, {
      'Content-Type'     : 'text/event-stream',
      'Cache-Control'    : 'no-cache',
      'Connection'       : 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    send(res, { type: 'status', status });          // replay current status
    if (lastGame) send(res, { type: 'game', ...lastGame });
    send(res, Object.assign({ type: 'me' }, meState()));   // name + incognito badge
    sse.add(res);
    req.on('close', () => sse.delete(res));
    return;
  }

  if (url === '/history') {
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify({ matches: history }));
    return;
  }

  /* Who am I, and is recording on? The bottom-left name and the player page
   * read this. POST {confirm:"<id>"} settles an undecided identity in one tap
   * - it only ever accepts a candidate deduced from the rosters, never an
   * arbitrary name, so a stray POST changes nothing. */
  if (url === '/me' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      let ok = false;
      try {
        const d = deduceMe();
        const pick = (d.candidates || [])
          .find(c => c.id === JSON.parse(body || '{}').confirm);
        if (pick) {
          me = { name: pick.name, id: pick.id, games: d.games || 0 };
          saveMe();
          log('player confirmed: ' + pick.name);
          ok = true;
        }
      } catch (_) { /* malformed body */ }
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-cache' });
      res.end(JSON.stringify(Object.assign({ ok: ok }, meState())));
      if (ok) broadcast(Object.assign({ type: 'me' }, meState()));
    });
    return;
  }

  if (url === '/me') {
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify(meState()));
    return;
  }

  if (url === '/clear-history' && req.method === 'POST') {
    /*
     * Destructive endpoint - two safeguards, because an accidental wipe
     * already happened once (a bare test POST with no body):
     *   1. the body must say {"confirm":"CLEAR"} - a stray/scripted POST
     *      without it is refused and changes nothing;
     *   2. whatever is being cleared is copied to history.backup.json first,
     *      so even a real clear is never the end of the data.
     */
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      let confirm = null;
      try { confirm = JSON.parse(body || '{}').confirm; } catch (_) { confirm = null; }
      if (confirm !== 'CLEAR') {
        log('clear-history refused: missing confirmation - nothing was cleared');
        res.writeHead(400, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify({ ok: false, reason: 'confirmation-required' }));
        return;
      }
      let backedUp = false;
      if (history.length) {
        try {
          fs.writeFileSync(HISTORY_BACKUP,
            JSON.stringify({ clearedAt: new Date().toISOString(), matches: history }, null, 2));
          backedUp = true;
        } catch (_) { /* backup is best-effort; the clear still proceeds */ }
      }
      const n = history.length;
      history = [];
      saveHistory();
      log(`win/loss history cleared from settings (${n} match(es), backup: ${backedUp ? 'yes' : 'n/a'})`);
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-cache' });
      res.end(JSON.stringify({ ok: true, cleared: n, backup: backedUp }));
    });
    return;
  }

  if (url === '/tracker') {
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-cache' });
    const platform = String(qs.get('platform') || '').toLowerCase();
    const id = String(qs.get('id') || '');
    if (!/^[a-z0-9]{2,6}$/.test(platform) || !/^[A-Za-z0-9._-]{3,64}$/.test(id)) {
      res.end(JSON.stringify({ ok: false, reason: 'bad-request' }));
      return;
    }
    getTracker(platform, id, data => {
      try { res.end(JSON.stringify(data)); } catch (_) { /* client gone */ }
    });
    return;
  }

  const settingsObj = () => ({
    settings: Object.assign({}, settings, { resolved: resolvedIndex() }),
    screens : CFG.screens || [],
  });

  if (url === '/settings') {
    if (req.method === 'POST') {
      let body = '';
      req.on('data', c => { body += c; if (body.length > 8192) req.destroy(); });
      req.on('end', () => {
        let ok = false, seen = false;
        try {
          const s = JSON.parse(body || '{}');
          if (s && Object.prototype.hasOwnProperty.call(s, 'monitor')) {
            seen = true;
            if (Number.isInteger(s.monitor) && s.monitor >= 0 &&
                s.monitor < (CFG.screens || []).length) {
              settings.monitor = s.monitor; ok = true;
            }
          }
          if (s && Object.prototype.hasOwnProperty.call(s, 'mode')) {
            seen = true;
            if (VALID_MODES.has(s.mode)) { settings.mode = s.mode; ok = true; }
          }
          /* Incognito: strictly a boolean, default OFF. Only decides whether
           * finished matches are RECORDED - it never hides the live view. */
          if (s && Object.prototype.hasOwnProperty.call(s, 'incognito')) {
            seen = true;
            if (typeof s.incognito === 'boolean') {
              settings.incognito = s.incognito; ok = true;
            }
          }
        } catch (_) { /* malformed body */ }
        if (ok) {
          saveSettings();
          applyMonitor();
          log(`settings saved: display ${resolvedIndex() + 1}, mode ${settings.mode}, ` +
              `incognito ${settings.incognito ? 'on' : 'off'}`);
          broadcast(Object.assign({ type: 'me' }, meState()));  // rail badge updates now
        }
        res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(Object.assign({ ok: ok && seen }, settingsObj())));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify(settingsObj()));
    return;
  }

  if (url === '/apply') {
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify({ ok: true }));
    reopenTracker();                       // the answering page dies with the window
    return;
  }

  /* ---------------------------------------------------------- updater
   * /update/check  - compares VERSION with the newest GitHub release.
   * /update/apply  - downloads that release's two runtime files, verifies
   *                  them against the release's SHA256SUMS.txt, swaps them
   *                  in (history.json / settings.json are NEVER touched),
   *                  then restarts the server onto the new code.
   * Requires an explicit {"confirm":"UPDATE"} body - same safeguard
   * philosophy as /clear-history: no accidental wipes or overwrites.
   */
  if (url === '/update/check' && req.method === 'GET') {
    (async () => {
      if (!UPDATE_REPO) {
        sendJson(res, 200, { ok: false, reason: 'no-source', current: VERSION });
        return;
      }
      try {
        const rel = await latestRelease();
        const latest = String((rel && rel.tag_name) || '').replace(/^v/, '');
        sendJson(res, 200, {
          ok: true, current: VERSION, latest,
          update: isNewer(latest, VERSION),
          notes: String((rel && rel.body) || '').slice(0, 2000),
          url: (rel && rel.html_url) || '',
        });
      } catch (e) {
        sendJson(res, 200, { ok: false, reason: 'offline', current: VERSION,
                             detail: String(e && e.message || e) });
      }
    })();
    return;
  }

  if (url === '/update/apply' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      let confirm = null;
      try { confirm = JSON.parse(body || '{}').confirm; } catch (_) { confirm = null; }
      if (confirm !== 'UPDATE') {
        log('update apply refused: missing confirmation - nothing was changed');
        sendJson(res, 400, { ok: false, reason: 'confirmation-required' });
        return;
      }
      if (!UPDATE_REPO) {
        sendJson(res, 400, { ok: false, reason: 'no-source' });
        return;
      }
      try {
        const rel = await latestRelease();
        const want = { 'server.js': null, 'index.html': null, 'SHA256SUMS.txt': null };
        for (const a of (rel && rel.assets) || []) {
          if (Object.prototype.hasOwnProperty.call(want, a.name)) want[a.name] = a.browser_download_url;
        }
        const missing = Object.keys(want).filter(k => !want[k]);
        if (missing.length) {
          sendJson(res, 400, { ok: false, reason: 'bad-release', missing });
          return;
        }
        const got = {};
        await Promise.all(Object.keys(want).map(async k => {
          const r = await fetch(want[k], { signal: AbortSignal.timeout(30000) });
          if (!r.ok) throw new Error(`${k}: download failed (http ${r.status})`);
          got[k] = Buffer.from(await r.arrayBuffer());
        }));

        /* Verify every byte against the release manifest before touching disk. */
        const sums = {};
        for (const line of got['SHA256SUMS.txt'].toString('utf8').split(/\r?\n/)) {
          const m = /^([0-9a-fA-F]{64})\s+[* ]?(.+)$/.exec(line.trim());
          if (m) sums[m[2].trim()] = m[1].toLowerCase();
        }
        for (const k of ['server.js', 'index.html']) {
          const want64 = sums[k];
          const have64 = crypto.createHash('sha256').update(got[k]).digest('hex');
          if (!want64 || want64 !== have64) {
            log(`update aborted: checksum mismatch for ${k} - nothing was changed`);
            sendJson(res, 400, { ok: false, reason: 'checksum-mismatch', file: k });
            return;
          }
        }

        /* Swap: back the old files up, then write via tmp+rename (atomic). */
        const target = {
          'server.js': path.join(__dirname, 'server.js'),
          'index.html': path.join(PUBLIC_DIR, 'index.html'),
        };
        for (const k of Object.keys(target)) {
          const p = target[k];
          try {
            if (fs.existsSync(p)) fs.copyFileSync(p, p + '.bak');
          } catch (_) { /* backup is best-effort */ }
          const tmp = p + '.new';
          fs.writeFileSync(tmp, got[k]);
          fs.renameSync(tmp, p);           // atomic: never a half-written file
        }
        const latest = String((rel && rel.tag_name) || '').replace(/^v/, '');
        log(`update ${VERSION} -> ${latest} installed; restarting`);
        sendJson(res, 200, { ok: true, current: VERSION, latest });
        setTimeout(restartSelf, 500);      // let this response flush first
      } catch (e) {
        log(`update failed: ${e && e.message || e}`);
        sendJson(res, 502, { ok: false, reason: 'download-failed',
                             detail: String(e && e.message || e) });
      }
    });
    return;
  }

  const rel = url === '/' ? '/index.html' : url;
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end(); return; }

  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(buf);
  });
});

server.listen(CFG.httpPort, '127.0.0.1', () => log(`dashboard ready: ${APP_URL}`));
server.on('error', e => {
  /*
   * A second copy (login entry + someone double-clicking again) must never
   * fight over the port: whoever binds first owns the tracker, the rest bow
   * out quietly.
   */
  if (e && e.code === 'EADDRINUSE') {
    log(`port ${CFG.httpPort} already in use - another tracker instance is running; exiting`);
    process.exit(0);
  }
  log(`HTTP error: ${e.message}`);
});

/* -------------------------------------------------- game socket (WS/TCP) */

let ws = null, tcp = null, retryTimer = null, wantGame = false;
let triedTcp = false;   // TCP already attempted during this connect cycle
let idleTimer = null;   // watchdog: connected but never said anything
let gotData = false;    // the current connection has proven itself

function clearIdle()  { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } }
function clearRetry() { if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } }

function connectGame() {
  if (!wantGame || ws || tcp || retryTimer) return;
  setStatus({ phase: 'connecting', detail: 'Connecting to Rocket League…' });
  triedTcp = false;
  gotData = false;
  tryConnectWs();
}

/*
 * Only guards the FIRST connection. The game binds its port before it can
 * speak the handshake, and the raw TCP port accepts connections while staying
 * silent — both look "connected" but deliver nothing. Once a single message
 * has arrived the socket is proven and is never watched again, because
 * UpdateState legitimately stops between matches.
 */
function watchIdle(kind) {
  if (gotData) return;
  clearIdle();
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (!wantGame) return;
    log(`${kind} connection stayed silent for ${CFG.idleMs}ms - dropping it`);
    teardown();
    scheduleRetry();
  }, CFG.idleMs);
}

function markData() {
  if (gotData) return;
  gotData = true;
  clearIdle();
}

function teardown() {
  clearIdle();
  if (ws) { const s = ws; ws = null; try { s.close(); } catch (_) {} }
  if (tcp) { const s = tcp; tcp = null; try { s.destroy(); } catch (_) {} }
}

function tryConnectWs() {
  if (!wantGame || ws) return;
  let sock;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${CFG.wsPort}`);
  } catch (e) {
    log(`WS construct failed: ${e.message}`);
    return tryConnectTcp();
  }
  ws = sock;

  // A handshake that neither completes nor fails still has to end, otherwise
  // the tracker waits forever with no socket left to close.
  const killer = setTimeout(() => {
    if (ws !== sock) return;
    log(`WS handshake timed out after ${CFG.wsTimeoutMs}ms`);
    ws = null;
    try { sock.close(); } catch (_) {}
    if (wantGame) {
      if (!triedTcp) { triedTcp = true; tryConnectTcp(); }
      else scheduleRetry();
    }
  }, CFG.wsTimeoutMs);

  sock.addEventListener('open', () => {
    clearTimeout(killer);
    if (ws !== sock) return;
    log(`game WebSocket connected on port ${CFG.wsPort}`);
    setStatus({ connected: true, phase: 'live', detail: 'Connected — waiting for match' });
    watchIdle('WebSocket');
  });
  sock.addEventListener('message', ev => { markData(); handleRaw(ev.data); });
  sock.addEventListener('error', () => { /* the close handler does the work */ });
  sock.addEventListener('close', () => {
    clearTimeout(killer);
    if (ws !== sock) return;      // already torn down on purpose
    ws = null;
    log('game WebSocket closed');
    if (!wantGame) return;
    if (!triedTcp) { triedTcp = true; tryConnectTcp(); }
    else scheduleRetry();
  });
}

function tryConnectTcp() {
  if (!wantGame || tcp) return;
  let buf = '';
  let sock;

  try {
    sock = net.connect(CFG.tcpPort, '127.0.0.1');
  } catch (e) {
    log(`TCP connect failed: ${e.message}`);
    return scheduleRetry();
  }
  tcp = sock;

  sock.setEncoding('utf8');
  sock.on('connect', () => {
    if (tcp !== sock) return;
    log(`game TCP connected on port ${CFG.tcpPort}`);
    setStatus({ connected: true, phase: 'live', detail: 'Connected — waiting for match' });
    watchIdle('TCP');
  });
  sock.on('data', chunk => {
    markData();
    buf += chunk;
    // The TCP stream is concatenated JSON — split it by brace depth.
    let start = 0, depth = 0, inStr = false, esc = false;
    for (let i = 0; i < buf.length; i++) {
      const c = buf[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) {
          const json = buf.slice(start, i + 1);
          start = i + 1;
          try { handleRaw(json); } catch (_) { /* skip malformed */ }
        }
      }
    }
    buf = buf.slice(start);
  });
  sock.on('error', () => { /* the close handler does the work */ });
  sock.on('close', () => {
    if (tcp !== sock) return;
    tcp = null;
    log('game TCP closed');
    if (wantGame) scheduleRetry();
  });
}

function scheduleRetry() {
  if (!wantGame || retryTimer) return;
  retryTimer = setTimeout(() => { retryTimer = null; connectGame(); }, CFG.retryMs);
}

function disconnectGame() {
  wantGame = false;
  triedTcp = false;
  gotData = false;
  clearRetry();
  teardown();
}

function handleRaw(raw) {
  let msg;
  try { msg = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(String(raw)); }
  catch (_) { return; }
  if (!msg || !msg.Event) return;

  /*
   * The game double-encodes its payload: on the wire `Data` arrives as a JSON
   * *string* nested inside the envelope, not as an object (the docs show an
   * object — the socket disagrees). Without this second decode every field
   * lookup downstream sees a string and the dashboard renders an empty match.
   */
  let data = msg.Data;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch (_) { /* leave it as-is */ }
  }

  lastGame = { event: msg.Event, data };
  if (!KNOWN_EVENTS.has(msg.Event)) noteUnknown(msg.Event, data);
  broadcast({ type: 'game', event: msg.Event, data });
  trackMatch(msg.Event, data);

  if (msg.Event === 'UpdateState') {
    if (!status.hasMatch || status.phase !== 'live') {
      setStatus({ hasMatch: true, phase: 'live', detail: 'Live' });
    }
  } else if (msg.Event === 'MatchDestroyed') {
    setStatus({ hasMatch: false, detail: 'Connected — waiting for match' });
  }
}

/* ------------------------------------------------------- match history
 * Finished matches append to history.json next to server.js; the Charts tab
 * reads them back after restarts. This file is RUNTIME DATA - not part of the
 * installer payload - so updating RLlive never touches your history.
 */
const HISTORY_FILE   = path.join(__dirname, 'history.json');
const HISTORY_BACKUP = path.join(__dirname, 'history.backup.json');  // pre-clear copy
const HISTORY_MAX    = 500;

let history = [];
try {
  const raw = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
  if (Array.isArray(raw)) history = raw;
} catch (_) { /* first run */ }

function saveHistory() {
  try {
    const tmp = HISTORY_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(history));
    fs.renameSync(tmp, HISTORY_FILE);          // atomic: never a half-written file
  } catch (e) { log('history write failed: ' + e.message); }
}

/* ------------------------------------------------------------- identity
 * WHO are you? The Stats API never says (the official docs were checked:
 * a Player carries Name/PrimaryId/TeamNum plus SPECTATOR car state, and
 * nothing local), so the name is deduced from your OWN team's rosters:
 * across the last 2-3 finished matches exactly one player sits on your
 * side every single game - team-mates rotate, you don't. A regular party
 * queue keeps two candidates alive forever, so nothing is guessed then:
 * the player page offers a one-tap "that's me" instead.
 *
 * player.json is IDENTITY, not playing data: one name, never a score, a
 * result or a roster - which is why Incognito mode may keep writing it.
 */
const PLAYER_FILE = path.join(__dirname, 'player.json');
let me = { name: null, id: null, games: 0 };
try {
  const p = JSON.parse(fs.readFileSync(PLAYER_FILE, 'utf8'));
  if (p && typeof p.name === 'string' && p.name) {
    me = { name: p.name, id: p.id || null, games: Number(p.games) || 0 };
  }
} catch (_) { /* first run */ }

function saveMe() {
  try {
    const tmp = PLAYER_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(me, null, 2));
    fs.renameSync(tmp, PLAYER_FILE);            // atomic, like history/settings
  } catch (e) { log('player write failed: ' + e.message); }
}

/* Your side of a finished match: platform id -> display name. A match with
 * no latched team (spectating) is skipped, never counted as evidence. */
function teamRoster(rec) {
  if (!rec || rec.myTeam === null || rec.myTeam === undefined) return null;
  const out = new Map();
  for (const p of rec.players || []) {
    if (p.team !== rec.myTeam) continue;
    const key = p.id || (p.name ? 'name:' + p.name : null);
    if (key) out.set(key, p.name || key);
  }
  return out.size ? out : null;
}

/* Matches watched while Incognito is on: kept in memory ONLY (history.json
 * stays untouched), so identity detection still works during a private run. */
let liveRosters = [];   // { at, roster }

/* Every roster this install knows about, oldest first. */
function allRosters() {
  const list = [];
  for (const r of history) {
    const ro = teamRoster(r);
    if (ro) list.push({ at: r.endedAt || '', roster: ro });
  }
  for (const r of liveRosters) list.push(r);
  list.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return list.map(r => r.roster);
}

/* Intersect the games you have on record:
 *   one constant player   -> { key, name, games }   that is you
 *   several constant ones -> { candidates, games }  a party queue: ask
 *   fewer than two games  -> { candidates: [] }     not enough evidence
 *
 * The first pass looks at the last 2-3 games (fresh evidence, and the spec's
 * "after 2-3 games"). When that leaves a TIE - a regular party queue, where
 * both names sit on your side every time - the window widens to EVERY game
 * on record before anything is offered as a guess: you are in all of your own
 * history, a team-mate can easily have missed one. Only a tie across the
 * whole history stays undecided. */
function deduceMe() {
  const rosters = allRosters();
  if (rosters.length < 2) return { candidates: [], games: rosters.length };
  const nameOf = k => {
    for (let i = rosters.length - 1; i >= 0; i--) {
      const n = rosters[i].get(k); if (n) return n;
    }
    return k;
  };
  const intersect = list => {
    let cand = new Set(list[0].keys());
    for (let i = 1; i < list.length && cand.size; i++)
      cand = new Set([...cand].filter(k => list[i].has(k)));
    return cand;
  };
  const settle = (cand, games) => {
    if (cand.size === 1) {
      const key = [...cand][0];
      return { key, name: nameOf(key), games };
    }
    return { candidates: [...cand].map(k => ({ id: k, name: nameOf(k) })), games };
  };

  const fresh = intersect(rosters.slice(-3));
  if (fresh.size === 1) return settle(fresh, Math.min(3, rosters.length));
  const all = intersect(rosters);
  return settle(all.size ? all : fresh, rosters.length);
}

/* Recompute after every finished match. A name already learned is only ever
 * refined by a NEW unique answer - an ambiguous party streak never blanks a
 * name the rail is already showing. */
function refreshMe() {
  const hit = deduceMe();
  if (!hit.key || (me.name === hit.name && me.id === hit.key)) return false;
  me = { name: hit.name, id: hit.key, games: hit.games || me.games };
  saveMe();
  log('player identified: ' + hit.name);
  return true;
}

/* What the dashboard is told: who we think you are, whether recording is
 * on, and - while undecided - the constant candidates to pick from. */
function meState() {
  refreshMe();                               // keeps GETs honest after restarts
  const d = deduceMe();
  return {
    name: me.name || null,
    id: me.id || null,
    games: me.games || 0,
    incognito: !!settings.incognito,
    candidates: me.name ? [] : (d.candidates || []),
  };
}

/* Same team detection as the dashboard: SPECTATOR fields (Boost, Speed,
 * bHasCar) only exist for players on YOUR team. */
function detectTeam(players) {
  if (!Array.isArray(players)) return null;
  const seen = { 0: false, 1: false };
  for (const p of players) {
    if (p.TeamNum !== 0 && p.TeamNum !== 1) continue;
    if (typeof p.Boost === 'number' || typeof p.Speed === 'number' ||
        typeof p.bHasCar === 'boolean') seen[p.TeamNum] = true;
  }
  if (seen[0] && !seen[1]) return 0;
  if (seen[1] && !seen[0]) return 1;
  return null;
}

/* Latched per-match capture state (reset when a new match appears). */
let hSnap = null, hMyTeam = null, hPoss = [0, 0], hSavedId = null;

/* ONLY RANKED GAMES ARE RECORDED. Casual, private, exhibition, training,
 * Labs, FACEIT, tournaments - none of it reaches history.json, so Charts,
 * streaks and win rate only ever tell the ranked story. Ids come from the
 * game's own playlist registry (see PLAYLISTS in public/index.html). */
const RANKED_PLAYLISTS = new Set([
  10, 11, 12, 13,      // Ranked Duel 1v1, Ranked Doubles 2v2, Solo Standard, Standard 3v3
  27, 28, 29, 30,      // Ranked Hoops, Rumble, Dropshot, Snow Day
  61,                  // Ranked 4v4
]);

function trackMatch(event, d) {
  if (event === 'MatchCreated' || event === 'MatchInitialized') {
    hSnap = null; hMyTeam = null; hPoss = [0, 0]; hSavedId = null;
    return;
  }
  if (event === 'UpdateState') {
    hSnap = d;
    const t = detectTeam(d.Players);
    if (t !== null) hMyTeam = t;               // latch the first clear answer
    const g = d.Game || {};
    const bt = g.Ball && g.Ball.TeamNum;
    if (!g.bReplay && (bt === 0 || bt === 1)) hPoss[bt]++;   // possession ticks
    return;
  }
  if (event === 'MatchEnded' && hSnap) {
    const id = hSnap.MatchGuid || ('t' + Date.now());
    if (hSavedId === id) return;               // exactly one record per match
    hSavedId = id;
    const g = hSnap.Game || {};
    const teams = (g.Teams || []).map(t => ({
      n: t.TeamNum, name: t.Name || null,
      score: t.Score || 0, color: t.ColorPrimary || null,
    }));
    const winner = typeof d.WinnerTeamNum === 'number' ? d.WinnerTeamNum : null;
    const rec = {
      id,
      endedAt : new Date().toISOString(),
      playlist: typeof g.PlaylistId === 'number' ? g.PlaylistId : null,
      arena   : g.Arena || null,
      timeLeft: Math.round(Number(g.TimeSeconds) || 0),
      overtime: !!g.bOvertime,
      winner,
      myTeam  : hMyTeam,
      won     : (hMyTeam !== null && winner !== null) ? winner === hMyTeam : null,
      teams,
      players: (hSnap.Players || [])
        .filter(p => p.TeamNum === 0 || p.TeamNum === 1)
        .map(p => ({
          name: p.Name || null, id: p.PrimaryId || null, team: p.TeamNum,
          score: p.Score || 0, goals: p.Goals || 0, assists: p.Assists || 0,
          saves: p.Saves || 0, shots: p.Shots || 0, touches: p.Touches || 0,
          demos: p.Demos || 0,
        })),
      poss: [hPoss[0], hPoss[1]],
    };

    /* Not a ranked game: skipped like Incognito - no history entry, but
     * YOUR side's roster still goes to memory so the bottom-left name and
     * identity detection keep working through a casual session. */
    if (!RANKED_PLAYLISTS.has(rec.playlist)) {
      const ro = teamRoster(rec);
      if (ro) {
        liveRosters.push({ at: rec.endedAt, roster: ro });
        if (liveRosters.length > 12) liveRosters.shift();
      }
      const identified = refreshMe();
      log('non-ranked match skipped: not recorded (playlist ' + rec.playlist + ')' +
          (identified ? ' - player identified: ' + me.name : ''));
      if (identified) broadcast(Object.assign({ type: 'me' }, meState()));
      return;
    }

    /*
     * INCOGNITO (off by default): the match is watched live and then DROPPED.
     * Not one byte of it reaches history.json - no result, no roster, no
     * possession ticks. Only YOUR side's roster is kept in memory so the
     * name at the bottom-left keeps working during a private session, and
     * everything already recorded stays in Charts exactly as it was.
     */
    if (settings.incognito) {
      const ro = teamRoster(rec);
      if (ro) {
        liveRosters.push({ at: rec.endedAt, roster: ro });
        if (liveRosters.length > 12) liveRosters.shift();
      }
      const identified = refreshMe();
      log('incognito: match not recorded' +
          (identified ? ' - player identified: ' + me.name : ''));
      if (identified) broadcast(Object.assign({ type: 'me' }, meState()));
      return;
    }

    history.push(rec);
    if (history.length > HISTORY_MAX) history.splice(0, history.length - HISTORY_MAX);
    saveHistory();
    log('match saved: ' + (rec.won === null ? 'no result' : rec.won ? 'win' : 'loss') +
        ' ' + teams.map(t => t.score).join('-') + ' (' + history.length + ' in history)');
    if (refreshMe()) broadcast(Object.assign({ type: 'me' }, meState()));
  }
}

/* ------------------------------------------------- tracker.gg bridge
 * The official Tracker Network API (public-api.tracker.gg + TRN-Api-Key)
 * does not serve Rocket League: RL is absent from their documented titles
 * and their support tells users to ask Psyonix - TRN only re-licenses
 * Psyonix data for their own sites. The site's own JSON endpoint does
 * serve it, but gates requests on browser fetch-metadata: with the
 * Origin/Referer/sec-fetch headers the tracker.gg SPA sends, curl.exe
 * gets the profile JSON; without them it gets NotFound, and Node's TLS
 * stack gets a hard "Access Blocked" page either way - which is why the
 * pull runs through curl.exe (inbox on Windows 10/11, spawned with
 * windowsHide so no console ever pops).
 *
 * One plain GET per player, cached five minutes: no challenge-solving,
 * no cookies, no accounts. If they tighten the gate this fails honestly
 * and the dashboard falls back to the "open profile" button.
 */
const TRACKER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';
const TRACKER_API = 'https://api.tracker.gg/api/v2/rocket-league/standard/profile';
const TRACKER_SITE = 'https://tracker.gg/rocket-league';
const TRACKER_HEADERS = [
  '-H', 'Accept: application/json',
  '-H', 'Accept-Language: en-US,en;q=0.9',
  '-H', 'Origin: https://tracker.gg',
  '-H', 'Referer: https://tracker.gg/rocket-league/',
  '-H', 'sec-fetch-site: same-site',
  '-H', 'sec-fetch-mode: cors',
  '-H', 'sec-fetch-dest: empty',
];
const trackerCache = new Map();   // 'platform/id' -> { t, data }

/* The Stats API says ps4/ps5; tracker.gg calls that platform psn. */
function mapTrackerPlatform(platform) {
  const p = String(platform || '').toLowerCase();
  return (p === 'ps4' || p === 'ps5') ? 'psn' : p;
}

function trackerProfileUrl(platform, id) {
  return `${TRACKER_SITE}/profile/${mapTrackerPlatform(platform)}/${id}`;
}

/* Verified against the live response: every competitive segment carries
 * stats.tier.metadata.name ("Bronze II"), stats.division.metadata.name
 * ("Division III") and stats.rating.value (MMR); total wins sit on the
 * "Lifetime" segment as stats.wins.value. There is no stats.rank at all.
 * The card shows the player's MAIN playlist - the ranked segment with the
 * most matches played - and Casual never counts as a rank. */
function pickTrackerStats(j) {
  try {
    const segs = (j && j.data && j.data.segments) || [];
    let best = null;
    let wins = null;
    for (const s of segs) {
      const st = s.stats || {};
      const name = (s.metadata && s.metadata.name) || '';
      if (name === 'Lifetime') {
        const w = st.wins;
        if (w) wins = w.value !== undefined ? w.value : w.displayValue;
        continue;
      }
      if (name === 'Casual') continue;
      const tier = st.tier && st.tier.metadata && st.tier.metadata.name;
      const mmr = st.rating && st.rating.value;
      if (!tier || mmr === undefined || mmr === null) continue;   // peak-only rows
      const played = (st.matchesPlayed && st.matchesPlayed.value) || 0;
      if (!best || played > best.played) {
        const div = st.division && st.division.metadata && st.division.metadata.name;
        best = { name, tier: div ? `${tier} ${div}` : tier, mmr, played };
      }
    }
    if (!best) return { tier: null, rank: null, mmr: null, wins: wins !== undefined ? wins : null };
    return { tier: best.name, rank: best.tier, mmr: best.mmr,
             wins: wins !== undefined ? wins : null };
  } catch (_) { /* unexpected shape */ }
  return null;
}

/* Read one API body: a profile JSON -> stats; a NotFound -> no-profile;
 * anything else (Access Blocked html, a challenge, a TRN 500) -> blocked. */
function parseTrackerBody(stdout) {
  let j = null;
  try { j = JSON.parse(String(stdout)); } catch (_) { return { ok: false, reason: 'blocked' }; }
  if (j && j.data && j.data.platformInfo) {
    const picked = pickTrackerStats(j) || { tier: null, rank: null, mmr: null, wins: null };
    return Object.assign({ ok: true }, picked);
  }
  const e = j && j.errors && j.errors[0];
  if (e && /not found/i.test(String(e.message || ''))) return { ok: false, reason: 'no-profile' };
  /* Rate-limited by their WAF: back the cache way off so a burst of player
   * clicks never hammers them (and never invites a captcha we won't solve). */
  if (e && /warden|too many requests|captcha/i.test(String(e.code) + ' ' + String(e.message))) {
    return { ok: false, reason: 'challenge' };
  }
  return { ok: false, reason: 'blocked' };
}

/* One shared lane for every pull: their WAF challenges bursts, so pulls are
 * spaced globally, concurrent requests for the same player share a single
 * pull, and one challenge cools the WHOLE bridge for 15 minutes (a per-key
 * cooldown alone would still burn one doomed request per player). */
const TRACKER_SPACING_MS = 10e3;
const trackerPending = new Map();   // key -> [cb] waiting on one in-flight pull
let trackerNextAt = 0;              // earliest time the next curl may start
let trackerBlockedUntil = 0;        // global challenge cooldown

function getTracker(platform, id, cb) {
  const key = platform + '/' + id;
  const hit = trackerCache.get(key);
  /* Successes: 5 minutes. Ordinary failures: 1 minute. A Warden challenge:
   * 15 minutes - retrying faster only prolongs the rate limit. */
  const ttl = hit && hit.data.ok ? 300e3
           : hit && hit.data.reason === 'challenge' ? 900e3
           : 60e3;
  if (hit && Date.now() - hit.t < ttl) return cb(hit.data);
  if (Date.now() < trackerBlockedUntil) return cb({ ok: false, reason: 'challenge' });
  if (trackerPending.has(key)) return trackerPending.get(key).push(cb);
  trackerPending.set(key, [cb]);

  const wait = Math.max(0, trackerNextAt - Date.now());
  trackerNextAt = Math.max(Date.now(), trackerNextAt) + TRACKER_SPACING_MS;
  setTimeout(() => {
    const url = `${TRACKER_API}/${mapTrackerPlatform(platform)}/${encodeURIComponent(id)}`;
    const args = ['-s', '--compressed', '--max-time', '10', '-A', TRACKER_UA]
      .concat(TRACKER_HEADERS, [url]);
    execFile('curl.exe', args, { windowsHide: true, timeout: 15000 }, (err, stdout) => {
      const data = (err || !stdout) ? { ok: false, reason: 'blocked' }
                                    : parseTrackerBody(stdout);
      if (data.ok) data.url = trackerProfileUrl(platform, id);
      if (data.reason === 'challenge') trackerBlockedUntil = Date.now() + 900e3;
      trackerCache.set(key, { t: Date.now(), data });
      const waiting = trackerPending.get(key) || [];
      trackerPending.delete(key);
      for (const reply of waiting) reply(data);
    });
  }, wait);
}

/* ------------------------------------------------------------- settings
 * settings.json sits next to server.js: RUNTIME data like history.json,
 * never part of the installer payload, so updates never touch it. Display
 * and window mode live here because the SERVER spawns the tracker window.
 */
const SETTINGS_FILE = path.join(__dirname, 'settings.json');
const VALID_MODES = new Set(['fullscreen', 'borderless', 'windowed']);
const MODE_DEFAULT = 'fullscreen';

let settings = { monitor: null, mode: MODE_DEFAULT, incognito: false };   // monitor null = auto-pick
try {
  const s = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  if (s && typeof s === 'object') {
    if (Number.isInteger(s.monitor) && s.monitor >= 0) settings.monitor = s.monitor;
    if (VALID_MODES.has(s.mode)) settings.mode = s.mode;
    if (typeof s.incognito === 'boolean') settings.incognito = s.incognito;
  }
} catch (_) { /* first run */ }

function saveSettings() {
  try {
    const tmp = SETTINGS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2));
    fs.renameSync(tmp, SETTINGS_FILE);          // atomic: never a half-written file
  } catch (e) { log('settings write failed: ' + e.message); }
}

/* The display the tracker window opens on: the chosen one when it still
 * exists, otherwise the second display when there is one (the historical
 * behaviour), otherwise the primary. */
function resolvedMonitor() {
  const s = CFG.screens || [];
  if (!s.length) return null;
  if (Number.isInteger(settings.monitor) && s[settings.monitor]) return s[settings.monitor];
  return s.length > 1 ? (s.find(x => !x.primary) || s[1]) : s[0];
}
function resolvedIndex() {
  const m = resolvedMonitor();
  return m ? m.i : -1;
}
function applyMonitor() {
  const m = resolvedMonitor();
  if (m) CFG.monitor = { x: m.x, y: m.y, w: m.w, h: m.h };
}

/* ------------------------------------------- detect game, open the window */

let gameRunning = false;
let trackerOpen = false;

function openTracker() {
  if (trackerOpen) return;

  /*
   * A window may already be up: opened by hand, or left over from a previous
   * server run (the flag is per-process). Ask Windows before spawning so we
   * never stack a second fullscreen tracker on top of the first.
   */
  const marker = EDGE_PROFILE.replace(/'/g, "''");
  const probe = `@(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | ` +
                `Where-Object { $_.CommandLine -like '*${marker}*' }).Count`;
  /* windowsHide on EVERY console child: after an in-app update the server
   * runs detached with no console of its own, and without this flag each
   * tasklist/powershell call would pop a visible console window. */
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', probe],
           { windowsHide: true }, (err, stdout) => {
    if (!err && parseInt(String(stdout).trim(), 10) > 0) {
      trackerOpen = true;
      log('tracker window already open');
      return;
    }
    spawnTracker();
  });
}

function spawnTracker() {
  const m = CFG.monitor;
  const mode = VALID_MODES.has(settings.mode) ? settings.mode : MODE_DEFAULT;
  let px = m.x, py = m.y, pw = m.w, ph = m.h;   // where the window will land
  const args = [
    `--app=${APP_URL}`,
    `--user-data-dir=${EDGE_PROFILE}`,
  ];

  if (mode === 'windowed') {
    /* A readable 1280x720 window centred on the chosen display. */
    pw = Math.min(1280, m.w);
    ph = Math.min(720, m.h);
    px = m.x + Math.round((m.w - pw) / 2);
    py = m.y + Math.round((m.h - ph) / 2);
    args.push(`--window-position=${px},${py}`);
    args.push(`--window-size=${pw},${ph}`);
  } else {
    /* Full screen and borderless both start sized to the display; full
     * screen then hands the window to Chromium's real fullscreen mode
     * (no taskbar), borderless leaves it as an ordinary window. */
    args.push(`--window-position=${px},${py}`);
    args.push(`--window-size=${pw},${ph}`);
    if (mode === 'fullscreen') args.push('--start-fullscreen');
  }

  args.push(
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-session-crashed-bubble',
  );

  try {
    const child = spawn(CFG.edge, args, { detached: true, stdio: 'ignore' });
    child.on('error', e => log(`failed to open Edge: ${e.message}`));
    child.unref();
    trackerOpen = true;
    log(`tracker opened (${mode}) at ${px},${py} ${pw}x${ph}`);
  } catch (e) {
    log(`failed to open Edge: ${e.message}`);
  }
}

/* Close the tracker window (dedicated profile only - never the user's own
 * Edge) and open it again so new display/window settings take effect. */
function reopenTracker() {
  const marker = EDGE_PROFILE.replace(/'/g, "''");
  const ps = `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | ` +
             `Where-Object { $_.CommandLine -like '*${marker}*' } | ` +
             `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
           { windowsHide: true }, () => {
    trackerOpen = false;
    log('tracker window reopening with new settings');
    setTimeout(spawnTracker, 700);
  });
}

function closeTracker() {
  if (!trackerOpen) return;
  /*
   * Kill ONLY processes using the tracker's dedicated profile directory.
   * Never filter on the URL or window title: if the URL ever reaches the
   * user's main Edge instance, a title-based kill closes their whole session.
   */
  const marker = EDGE_PROFILE.replace(/'/g, "''");
  const ps = `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | ` +
             `Where-Object { $_.CommandLine -like '*${marker}*' } | ` +
             `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
           { windowsHide: true }, err => {
    trackerOpen = false;
    log(err ? `tracker close reported: ${err.message}` : 'tracker window closed');
  });
}

function pollGame() {
  execFile('tasklist', ['/FI', `IMAGENAME eq ${CFG.gameExe}`, '/NH'],
           { windowsHide: true }, (err, stdout) => {
    const running = !err && !!stdout && stdout.toUpperCase().includes(CFG.gameExe.toUpperCase());
    if (running === gameRunning) return;
    gameRunning = running;

    if (running) {
      log('Rocket League started');
      setStatus({ gameRunning: true, phase: 'connecting', detail: 'Connecting to Rocket League…' });
      wantGame = true;
      connectGame();
      openTracker();
    } else {
      log('Rocket League exited');
      disconnectGame();
      lastGame = null;
      setStatus({
        gameRunning: false, connected: false, hasMatch: false,
        phase: 'waiting', detail: 'Waiting for Rocket League…',
      });
      if (CFG.autoClose) closeTracker();
    }
  });
}

/*
 * Ask Windows where the displays are before the first poll: the tracker must
 * open on the chosen display (or, by default, the second one when it exists,
 * and the only one otherwise - a hardcoded x=1920 would put the window
 * off-screen on a single-display PC). Every screen is kept so the Settings
 * tab can offer the full list.
 */
function detectMonitor(done) {
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms;',
    '$all = @([System.Windows.Forms.Screen]::AllScreens);',
    '$list = @(); $i = 0;',
    'foreach ($s in $all) { $b = $s.Bounds; $list += @{ i = $i++; name = [string]$s.DeviceName; x = $b.X; y = $b.Y; w = $b.Width; h = $b.Height; primary = [bool]$s.Primary } };',
    'ConvertTo-Json @{ screens = $list; n = $all.Count } -Depth 5',
  ].join(' ');
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
           { windowsHide: true }, (err, stdout) => {
    if (!err) {
      try {
        const b = JSON.parse(String(stdout).trim());
        if (b && b.screens && b.screens.length) {
          CFG.screens = b.screens;
          applyMonitor();
          log(`display: ${b.n} screen(s), tracker window at ${CFG.monitor.x},${CFG.monitor.y} ${CFG.monitor.w}x${CFG.monitor.h}`);
        }
      } catch (_) { /* keep the fallback bounds */ }
    }
    done();
  });
}

detectMonitor(() => {
  setInterval(pollGame, CFG.pollMs);
  pollGame();
  log(`RLlive running - watching for ${CFG.gameExe}`);
});

process.on('SIGINT', () => { disconnectGame(); process.exit(0); });
process.on('SIGTERM', () => { disconnectGame(); process.exit(0); });
