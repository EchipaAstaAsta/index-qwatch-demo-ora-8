#!/usr/bin/env node
/*
 * camera-plugin: connects a Hikvision IP camera to the Queue Watch page.
 * Plain Node.js (18+), no npm packages. Runs on macOS, Windows and Linux.
 *
 * What it does
 *   - Serves the app (the folder above this one) on http://localhost:8080
 *   - Finds the camera on every network port by Hikvision SADP discovery (UDP multicast 239.255.255.250:37020),
 *     so a direct Ethernet cable with self-assigned 169.254.x.x addresses works with no setup
 *   - Logs in with HTTP Digest auth and hands the page JPEG frames from the camera's ISAPI snapshot URL
 *   - Remembers a working login in camera.config.json (only on this computer, file mode 600) and logs in
 *     again by itself on the next start, after a camera reboot or when the camera's IP address changes
 *
 * HTTP API for the page
 *   GET  /cam/status            -> { ip, model, loggedIn, saved, error }
 *   GET  /cam/status?rescan=1   -> same, after a new discovery
 *   POST /cam/login             <- { user, pass, remember }  -> { ok, ip, model } | { ok:false, error }
 *   POST /cam/forget            -> forget the saved login
 *   GET  /cam.jpg               -> one fresh JPEG frame (409 if not logged in, 502 if the camera fails)
 *   GET  /cam.mjpg              -> live MJPEG stream (multipart/x-mixed-replace), 25 fps with ffmpeg, else snapshots
 *
 * Settings (environment variables, all optional)
 *   PORT=8080  CAM_IP=169.254.x.x  CAM_USER=admin  CAM_PASS=...  CAM_CONFIG=/path/to/camera.config.json
 *   FFMPEG=/path/to/ffmpeg  FPS=25   (live video; without ffmpeg the page gets snapshots, about 2 fps)
 */
const http = require('http'), fs = require('fs'), path = require('path');
const crypto = require('crypto'), dgram = require('dgram'), os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');                       // the app folder
const PORT = +process.env.PORT || 8080;
const PUBLIC_DEMO = process.env.QWATCH_PUBLIC_DEMO === '1';
const CONFIG = process.env.CAM_CONFIG || path.join(ROOT, 'camera.config.json');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json',
                '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
                '.mjs': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm', '.onnx': 'application/octet-stream' };
// Cross-origin isolation lets the YOLOX person detector (onnxruntime-web) use several CPU threads.
// "credentialless" still allows the Google Fonts stylesheet. Browsers without it just run on one thread.
const ISOLATE = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless' };

const cam = { ip: process.env.CAM_IP || null, model: null, user: null, pass: null, channel: null,
              digest: null, nc: 0, saved: false, error: null, fails: 0 };

/* ---------------- saved login ---------------- */
function loadConfig() {
  if (process.env.CAM_PASS) return { user: process.env.CAM_USER || 'admin', pass: process.env.CAM_PASS, ip: process.env.CAM_IP };
  try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch (_) { return null; }
}
function saveConfig() {
  fs.writeFileSync(CONFIG, JSON.stringify({ user: cam.user, pass: cam.pass, ip: cam.ip, model: cam.model }, null, 2), { mode: 0o600 });
  try { fs.chmodSync(CONFIG, 0o600); } catch (_) {}
  cam.saved = true;
}
function forgetConfig() { try { fs.unlinkSync(CONFIG); } catch (_) {} cam.saved = false; }

/* ---------------- discovery (Hikvision SADP) ---------------- */
// one socket per network interface: a shared socket would race when switching the outgoing interface
function discover() {
  return new Promise(resolve => {
    const probe = `<?xml version="1.0" encoding="utf-8"?><Probe><Uuid>${crypto.randomUUID().toUpperCase()}</Uuid><Types>inquiry</Types></Probe>`;
    const locals = Object.values(os.networkInterfaces()).flat().filter(a => a && a.family === 'IPv4' && !a.internal).map(a => a.address);
    let found = null;
    const socks = locals.map(ip => {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      s.on('error', () => {});
      s.on('message', m => {
        const x = m.toString(), g = t => (x.match(new RegExp(`<${t}>([^<]*)</${t}>`)) || [])[1];
        if (!found && /ProbeMatch/i.test(x) && g('IPv4Address')) found = { ip: g('IPv4Address'), model: g('DeviceDescription') };
      });
      s.bind(37020, () => {
        try { s.addMembership('239.255.255.250', ip); s.setMulticastInterface(ip); } catch (_) {}
        const send = () => { try { s.send(probe, 37020, '239.255.255.250'); } catch (_) {} };
        send(); setTimeout(send, 800);
      });
      return s;
    });
    setTimeout(() => { for (const s of socks) { try { s.close(); } catch (_) {} } resolve(found); }, 3000);
  });
}
let scanning = null;
function findCamera() {
  if (process.env.CAM_IP) return Promise.resolve(cam.ip);    // address pinned by the user: no discovery
  scanning = scanning || discover().then(f => {
    if (f) {
      if (f.ip !== cam.ip) { cam.digest = null; console.log(`Camera found: ${f.model} at ${f.ip}`); }
      cam.ip = f.ip; cam.model = f.model;
    } else if (!cam.ip) console.log('No Hikvision camera found yet. Check its cable and power.');
    return cam.ip;
  }).finally(() => { scanning = null; });
  return scanning;
}

/* ---------------- HTTP Digest client ---------------- */
const agent = new http.Agent({ keepAlive: true, maxSockets: 2 });
const md5 = s => crypto.createHash('md5').update(s).digest('hex');
function camGet(uri) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (cam.digest && cam.user !== null) {
      const d = cam.digest, nc = (++cam.nc).toString(16).padStart(8, '0'), cnonce = crypto.randomBytes(8).toString('hex');
      const ha1 = md5(`${cam.user}:${d.realm}:${cam.pass}`), ha2 = md5(`GET:${uri}`);
      const resp = d.qop ? md5(`${ha1}:${d.nonce}:${nc}:${cnonce}:auth:${ha2}`) : md5(`${ha1}:${d.nonce}:${ha2}`);
      headers.Authorization = `Digest username="${cam.user}", realm="${d.realm}", nonce="${d.nonce}", uri="${uri}", response="${resp}"` +
        (d.qop ? `, qop=auth, nc=${nc}, cnonce="${cnonce}"` : '') + (d.opaque ? `, opaque="${d.opaque}"` : '');
    }
    const req = http.get({ host: cam.ip, port: 80, path: uri, headers, agent, timeout: 6000 }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'] || '', auth: res.headers['www-authenticate'] || '', body: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => req.destroy(new Error('camera did not answer')));
    req.on('error', reject);
  });
}
function parseDigest(h) {
  const v = k => (h.match(new RegExp(`${k}="?([^",]+)"?`, 'i')) || [])[1];
  return { realm: v('realm'), nonce: v('nonce'), opaque: v('opaque'), qop: /qop/i.test(h) };
}
// One request. On a first or stale-nonce challenge, retry once with the new nonce.
// A plain 401 with a valid nonce means a wrong password: no retry, so the camera doesn't lock the account.
async function camFetch(uri) {
  const had = !!cam.digest;
  let r = await camGet(uri);
  if (r.status === 401 && /digest/i.test(r.auth)) {
    const stale = /stale="?true/i.test(r.auth);
    cam.digest = parseDigest(r.auth); cam.nc = 0;
    if (!had || stale) r = await camGet(uri);
  }
  return r;
}

/* ---------------- login ---------------- */
async function login(user, pass, remember) {
  // never send an empty password: every refused try counts toward the camera's lockout
  if (!pass) return { ok: false, error: 'Enter the camera password.' };
  if (!cam.ip) await findCamera();
  if (!cam.ip) return { ok: false, error: 'No camera found. Check the Ethernet cable and the camera power.' };
  stopVideo(); live.refused = false;
  cam.user = user; cam.pass = pass; cam.digest = null; cam.channel = null;
  for (const ch of ['102', '101']) {               // sub-stream first, then main stream
    let r;
    try { r = await camFetch(`/ISAPI/Streaming/channels/${ch}/picture`); }
    catch (e) { return { ok: false, error: 'Camera not reachable: ' + e.message }; }
    if (r.status === 401) {
      cam.user = cam.pass = null; cam.digest = null;
      const locked = /lock/i.test(r.body.toString());
      console.log('Login refused' + (locked ? ' (account locked)' : ''));
      return { ok: false, error: locked ? 'The camera locked this login after too many wrong passwords. Wait 30 min or reboot the camera.'
                                        : 'Wrong user name or password. Careful: Hikvision locks the login after a few wrong tries.' };
    }
    if (r.status === 200 && /image/.test(r.type)) {
      cam.channel = ch; cam.error = null; cam.fails = 0;
      if (remember) saveConfig();
      console.log(`Logged in to ${cam.model || 'camera'} at ${cam.ip}, channel ${ch}${remember ? ', login saved' : ''}`);
      startVideo();
      return { ok: true, ip: cam.ip, model: cam.model };
    }
  }
  return { ok: false, error: 'Logged in, but the camera gave no snapshot picture.' };
}

// log in with the saved login; used at start and to recover after the camera drops
let autoLogging = null;
function autoLogin() {
  const c = loadConfig();
  if (!c || !c.pass) return Promise.resolve(false);
  cam.saved = !process.env.CAM_PASS;
  autoLogging = autoLogging || (async () => {
    if (!cam.ip && c.ip) cam.ip = c.ip;
    await findCamera();
    const r = await login(c.user || 'admin', c.pass, false);
    if (!r.ok) {
      cam.error = r.error;
      // a refused saved password is never tried again by itself: that could lock the camera account
      if (/password|locked/i.test(r.error)) { forgetConfig(); console.log('Saved login refused and removed. Log in again from the page.'); }
    }
    return r.ok;
  })().finally(() => { autoLogging = null; });
  return autoLogging;
}

// frames: share one in-flight snapshot between page requests; after repeated failures, find the camera again
let busy = null;
async function snapshot() {
  busy = busy || camFetch(`/ISAPI/Streaming/channels/${cam.channel}/picture`).finally(() => { busy = null; });
  try {
    const r = await busy;
    if (r.status === 200) { cam.fails = 0; return r.body; }
    if (r.status === 401) { cam.channel = null; stopVideo(); autoLogin(); throw new Error('camera login expired, reconnecting'); }
    throw new Error('camera answered ' + r.status);
  } catch (e) {
    console.log(`[${new Date().toISOString()}] frame failed: ${e.message}`);
    if (++cam.fails === 3) { console.log('Camera not answering, searching again…'); findCamera().then(() => { cam.fails = 0; }); }
    throw e;
  }
}

/* ---------------- live video (RTSP -> ffmpeg -> JPEG frames) ---------------- */
// Snapshots top out near 2 fps. With ffmpeg installed, the camera's RTSP stream is decoded to JPEG
// frames (FPS, default 25) and pushed to the page as one MJPEG stream (/cam.mjpg).
// Without ffmpeg, /cam.mjpg is fed by snapshots instead. ffmpeg only starts after a login that worked,
// and a refused login is never retried by ffmpeg, so it cannot lock the camera account.
const FPS = +process.env.FPS || 25;
const SOI = Buffer.from([0xff, 0xd8]), EOI = Buffer.from([0xff, 0xd9]);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const live = { proc: null, started: 0, frame: null, at: 0, clients: new Set(), ffmpeg: undefined, refused: false };
const fresh = ms => live.frame && Date.now() - live.at < ms;

function findFfmpeg() {
  if (live.ffmpeg !== undefined) return live.ffmpeg;
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const dirs = (process.env.PATH || '').split(path.delimiter).concat(process.platform === 'win32'
    ? ['C:\\ffmpeg\\bin', 'C:\\Program Files\\ffmpeg\\bin', 'C:\\Program Files\\Badlion Client']
    : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']);
  live.ffmpeg = process.env.FFMPEG || dirs.map(d => path.join(d, exe)).find(f => { try { return fs.statSync(f).isFile(); } catch (_) { return false; } }) || null;
  console.log(live.ffmpeg ? `Live video: ffmpeg at ${live.ffmpeg}, ${FPS} fps`
                          : 'Live video: ffmpeg not found, using snapshots (about 2 fps). Install ffmpeg for smooth video.');
  return live.ffmpeg;
}

function pushFrame(jpg) {
  live.frame = jpg; live.at = Date.now();
  const head = `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.length}\r\n\r\n`;
  for (const res of live.clients) {
    if (res.writableLength > 1e6) continue;          // slow page: skip frames instead of queueing them
    res.write(head); res.write(jpg); res.write('\r\n');
  }
}

function startVideo() {
  if (live.proc || live.refused || !cam.channel || !findFfmpeg()) return;
  const url = `rtsp://${encodeURIComponent(cam.user)}:${encodeURIComponent(cam.pass)}@${cam.ip}:554/Streaming/Channels/${cam.channel}`;
  const p = live.proc = spawn(live.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', url,
    '-an', '-r', String(FPS), '-f', 'mjpeg', '-q:v', '5', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  live.started = Date.now();
  let buf = Buffer.alloc(0), err = '';
  p.stdout.on('data', d => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    for (;;) {                                        // cut the byte stream into whole JPEGs
      const s = buf.indexOf(SOI); if (s < 0) { buf = Buffer.alloc(0); break; }
      const e = buf.indexOf(EOI, s + 2); if (e < 0) { buf = buf.subarray(s); break; }
      pushFrame(Buffer.from(buf.subarray(s, e + 2))); buf = buf.subarray(e + 2);
    }
  });
  p.stderr.on('data', d => { err = (err + d).slice(-500); });
  p.on('error', e => { console.log('Live video: ffmpeg could not start: ' + e.message); live.ffmpeg = null; });
  p.on('close', code => {
    if (live.proc === p) live.proc = null;
    if (/401|unauthorized/i.test(err)) { live.refused = true; console.log('Live video: the camera refused the login, using snapshots.'); return; }
    if (cam.channel && live.ffmpeg) {
      console.log(`[${new Date().toISOString()}] live video stopped (${err.trim().split('\n').pop() || 'exit ' + code}), restarting`);
      setTimeout(startVideo, 2000);
    }
  });
}
function stopVideo() { if (live.proc) { const p = live.proc; live.proc = null; p.kill(); } }
// ffmpeg can hang without exiting when the cable is pulled: restart it when frames stop
setInterval(() => { if (live.proc && Date.now() - Math.max(live.at, live.started) > 8000) { console.log('Live video: no frames for 8 s, restarting'); live.proc.kill(); } }, 2000);

// keeps /cam.mjpg pages fed from snapshots while ffmpeg is missing, starting or stalled
let pumping = false;
async function pump() {
  if (pumping) return; pumping = true;
  while (live.clients.size) {
    if (live.proc && fresh(3000)) { await sleep(500); continue; }
    if (!cam.channel) { await sleep(1000); continue; }
    try { pushFrame(await snapshot()); } catch (_) { await sleep(1000); }
  }
  pumping = false;
}

/* ---------------- web server ---------------- */
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const readBody = req => new Promise(ok => { let b = ''; req.on('data', c => { b += c; if (b.length > 4096) req.destroy(); }); req.on('end', () => { try { ok(JSON.parse(b)); } catch (_) { ok({}); } }); });

// Multi-camera counts: each camera's browser posts its own count for the spot it feeds, and reads back the
// counts of the other cameras on that spot. Each camera counts only its own zone, so the sum is not doubled.
const counts = {};            // spot -> camera code -> { n, t }
function postCount(u) {
  const cam = String(u.cam || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6), spot = Number(u.spot), n = Number(u.n);
  if (cam && Number.isInteger(spot) && spot >= 0 && spot < 100 && Number.isFinite(n) && n >= 0 && n <= 1000)
    (counts[spot] ||= {})[cam] = { n: Math.round(n), t: Date.now() };
  const old = Date.now() - 60000;
  for (const s in counts) for (const c in counts[s]) if (counts[s][c].t < old) delete counts[s][c];
  return counts;
}

http.createServer(async (req, res) => {
  const p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/counts') {
    if (PUBLIC_DEMO) return json(res, 403, { error: 'Camera features are disabled in the public demo.' });
    return json(res, 200, req.method === 'POST' ? postCount(await readBody(req)) : counts);
  }
  if (PUBLIC_DEMO && ['/cam/login', '/cam/forget', '/cam.jpg', '/cam.mjpg'].includes(p)) {
    return json(res, 403, { error: 'Camera features are disabled in the public demo.' });
  }
  if (p === '/cam/status') {
    if (PUBLIC_DEMO) return json(res, 200, { disabled: true, ip: null, loggedIn: false, saved: false, video: 'disabled' });
    if (!cam.ip || req.url.includes('rescan')) await findCamera();
    if (!cam.channel && autoLogging) await autoLogging;
    return json(res, 200, { ip: cam.ip, model: cam.model, loggedIn: !!cam.channel, saved: cam.saved, error: cam.error,
                            video: live.proc && fresh(3000) ? `rtsp ${FPS} fps` : 'snapshots' });
  }
  if (p === '/cam/login' && req.method === 'POST') {
    const u = await readBody(req);
    return json(res, 200, await login(String(u.user || 'admin'), String(u.pass || ''), u.remember !== false));
  }
  if (p === '/cam/forget' && req.method === 'POST') { forgetConfig(); return json(res, 200, { ok: true }); }
  if (p === '/cam.jpg') {
    if (!cam.channel) { if (autoLogging) await autoLogging; if (!cam.channel) return json(res, 409, { error: 'not logged in' }); }
    try { const jpg = live.proc && fresh(1000) ? live.frame : await snapshot(); res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' }); return res.end(jpg); }
    catch (e) { return json(res, 502, { error: e.message }); }
  }
  if (p === '/cam.mjpg') {                          // live video: one JPEG after another on one connection
    if (!cam.channel) { if (autoLogging) await autoLogging; if (!cam.channel) return json(res, 409, { error: 'not logged in' }); }
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame', 'Cache-Control': 'no-store', Connection: 'close' });
    live.clients.add(res); req.on('close', () => live.clients.delete(res));
    startVideo(); pump(); return;
  }
  // static files of the app; the saved login and this plugin's code are never served
  const file = path.join(ROOT, p === '/' ? 'index.html' : p);
  if (!file.startsWith(ROOT + path.sep) || file === CONFIG || file.startsWith(__dirname + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    // the model and runtime are big and never change: let the browser keep them
    const cache = /[\\/]vendor[\\/]/.test(file) ? 'max-age=86400' : 'no-store';
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': cache, ...ISOLATE });
    res.end(data);
  });
}).on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is busy: Queue Watch is probably already running. Open http://localhost:${PORT}` : e.message);
  process.exit(1);
}).listen(PORT, '0.0.0.0', async () => {
  console.log(`Queue Watch: http://localhost:${PORT}   (Ctrl+C to stop)`);
  if (PUBLIC_DEMO) console.log('Public demo mode: camera controls and network discovery are disabled.');
  else if (!(await autoLogin())) await findCamera();
});
