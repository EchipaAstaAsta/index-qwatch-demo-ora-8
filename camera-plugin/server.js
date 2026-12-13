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
 *   QWATCH_LIVE_DEMO=1 requires QWATCH_LAN_IP (assigned private IPv4, or 127.0.0.1 for rehearsal).
 *   Only the loopback listener serves the organizer and camera. Live mode never discovers cameras.
 */
const http = require('http'), fs = require('fs'), path = require('path');
const crypto = require('crypto'), dgram = require('dgram'), os = require('os'), net = require('net');
const { spawn } = require('child_process');
const { createCampaign, CampaignError } = require('./campaign');

const ROOT = path.resolve(__dirname, '..');                       // the app folder
const CONFIG = path.resolve(process.env.CAM_CONFIG || path.join(ROOT, 'camera.config.json'));
const PINNED_IP = process.env.CAM_IP || null;
const LOOPBACK = '127.0.0.1';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json',
                '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
                '.mjs': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm', '.onnx': 'application/octet-stream' };
// Cross-origin isolation lets the YOLOX person detector (onnxruntime-web) use several CPU threads.
// "credentialless" still allows the Google Fonts stylesheet. Browsers without it just run on one thread.
const ISOLATE = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless' };

const cam = { ip: PINNED_IP, model: null, user: null, pass: null, channel: null,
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
function findCamera(liveDemo) {
  if (liveDemo || PINNED_IP) return Promise.resolve(PINNED_IP);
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
async function login(user, pass, remember, liveDemo) {
  if (liveDemo && !PINNED_IP) return { ok: false, error: 'No camera configured.' };
  // never send an empty password: every refused try counts toward the camera's lockout
  if (!pass) return { ok: false, error: 'Enter the camera password.' };
  if (!cam.ip) await findCamera(liveDemo);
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
      if (remember) {
        saveConfig();
        if (!process.env.CAM_PASS) savedLoginRefused = false;
      }
      console.log(`Logged in to ${cam.model || 'camera'} at ${cam.ip}, channel ${ch}${remember ? ', login saved' : ''}`);
      startVideo(liveDemo);
      return { ok: true, ip: cam.ip, model: cam.model };
    }
  }
  return { ok: false, error: 'Logged in, but the camera gave no snapshot picture.' };
}

// log in with the saved login; used at start and to recover after the camera drops
let autoLogging = null, savedLoginRefused = false;
function autoLogin(liveDemo) {
  if (savedLoginRefused || (liveDemo && !PINNED_IP)) return Promise.resolve(false);
  const c = loadConfig();
  if (!c || !c.pass || (liveDemo && c.ip !== PINNED_IP)) return Promise.resolve(false);
  cam.saved = !process.env.CAM_PASS;
  autoLogging = autoLogging || (async () => {
    if (!cam.ip && c.ip) cam.ip = c.ip;
    await findCamera(liveDemo);
    const r = await login(c.user || 'admin', c.pass, false, liveDemo);
    if (!r.ok) {
      cam.error = r.error;
      // a refused saved password is never tried again by itself: that could lock the camera account
      if (/password|locked/i.test(r.error)) {
        savedLoginRefused = true;
        forgetConfig();
        console.log('Saved login refused and removed. Log in again from the page.');
      }
    }
    return r.ok;
  })().finally(() => { autoLogging = null; });
  return autoLogging;
}

// frames: share one in-flight snapshot between page requests; after repeated failures, find the camera again
let busy = null;
async function snapshot(liveDemo) {
  if (liveDemo && !PINNED_IP) throw new Error('No camera configured.');
  busy = busy || camFetch(`/ISAPI/Streaming/channels/${cam.channel}/picture`).finally(() => { busy = null; });
  try {
    const r = await busy;
    if (r.status === 200 && /image/.test(r.type)) { cam.fails = 0; return r.body; }
    if (r.status === 401) { cam.channel = null; stopVideo(); autoLogin(liveDemo); throw new Error('camera login expired, reconnecting'); }
    throw new Error('camera answered ' + r.status);
  } catch (e) {
    console.log(`[${new Date().toISOString()}] camera frame failed`);
    if (!liveDemo && !PINNED_IP && ++cam.fails === 3) {
      console.log('Camera not answering, searching again…');
      findCamera(liveDemo).then(() => { cam.fails = 0; });
    }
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

function startVideo(liveDemo) {
  if ((liveDemo && !live.clients.size) || live.proc || live.refused || !cam.channel || !findFfmpeg()) return;
  const url = `rtsp://${encodeURIComponent(cam.user)}:${encodeURIComponent(cam.pass)}@${cam.ip}:554/Streaming/Channels/${cam.channel}`;
  const p = live.proc = spawn(live.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', url,
    '-an', '-r', String(FPS), '-f', 'mjpeg', '-q:v', '5', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  live.started = Date.now();
  let buf = Buffer.alloc(0), err = '';
  p.stdout.on('data', d => {
    if (live.proc !== p) return;
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    for (;;) {                                        // cut the byte stream into whole JPEGs
      const s = buf.indexOf(SOI); if (s < 0) { buf = Buffer.alloc(0); break; }
      const e = buf.indexOf(EOI, s + 2); if (e < 0) { buf = buf.subarray(s); break; }
      pushFrame(Buffer.from(buf.subarray(s, e + 2))); buf = buf.subarray(e + 2);
    }
  });
  p.stderr.on('data', d => { err = (err + d).slice(-500); });
  p.on('error', () => { console.log('Live video: ffmpeg could not start.'); live.ffmpeg = null; });
  p.on('close', code => {
    if (live.proc !== p) return;
    live.proc = null;
    if (/401|unauthorized/i.test(err)) { live.refused = true; console.log('Live video: the camera refused the login, using snapshots.'); return; }
    if (cam.channel && live.ffmpeg) {
      // ffmpeg diagnostics can contain the authenticated RTSP URL.
      console.log(`Live video stopped (exit ${code}), restarting`);
      setTimeout(startVideo, 2000, liveDemo);
    }
  });
}
function stopVideo() {
  live.frame = null; live.at = 0;
  if (live.proc) { const p = live.proc; live.proc = null; p.kill(); }
}
// ffmpeg can hang without exiting when the cable is pulled: restart it when frames stop.
function watchVideo() {
  if (live.proc && Date.now() - Math.max(live.at, live.started) > 8000) {
    console.log('Live video: no frames for 8 s, restarting');
    live.proc.kill();
  }
}

// keeps /cam.mjpg pages fed from snapshots while ffmpeg is missing, starting or stalled
let pumping = false;
async function pump(liveDemo) {
  if (pumping) return; pumping = true;
  while (live.clients.size) {
    if (live.proc && fresh(3000)) { await sleep(500); continue; }
    if (!cam.channel) { await sleep(1000); continue; }
    try {
      const jpg = await snapshot(liveDemo);
      if (live.clients.size) pushFrame(jpg);
    } catch (_) { await sleep(1000); }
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
const MOBILE_FILES = new Set(['/live/fan.html', '/live/merchant.html', '/live/client.js', '/brand/qwatch.css',
  '/brand/qwatch-mark.svg', '/games/arcade.html', '/vendor/qr/qrcode.js']);
const API_ROOT = '/live/api/';
const MOBILE_API = new Set(['offer', 'start', 'answer', 'pair', 'redeem']);
const OPERATOR_API = new Set(['operator', 'control', 'sample']);
const CAMERA_ROUTES = new Set(['/counts', '/cam/status', '/cam/login', '/cam/forget', '/cam.jpg', '/cam.mjpg']);
const token = () => crypto.randomBytes(16).toString('base64url');
const authority = (ip, port) => port === 80 ? ip : `${ip}:${port}`;
const invalid = () => { throw new CampaignError(400, 'invalid_request'); };
const forbidden = () => { throw new CampaignError(403, 'forbidden'); };
const wrongMethod = () => { throw new CampaignError(405, 'method_not_allowed'); };

function validateLiveConfig(env, interfaces = os.networkInterfaces()) {
  if (env.QWATCH_PUBLIC_DEMO === '1') throw new Error('QWATCH_LIVE_DEMO and QWATCH_PUBLIC_DEMO cannot both be enabled.');
  const ip = env.QWATCH_LAN_IP;
  const privateIP = net.isIPv4(ip) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);
  if (ip !== LOOPBACK && !(privateIP && Object.values(interfaces).some(entries =>
    entries?.some(a => (a.family === 'IPv4' || a.family === 4) && !a.internal && a.address === ip)))) {
    throw new Error('Set QWATCH_LAN_IP to one assigned private IPv4 address or 127.0.0.1 for rehearsal.');
  }
  if (env.CAM_IP && !net.isIPv4(env.CAM_IP)) throw new Error('CAM_IP must be a single IPv4 address in live mode.');
  const port = env.PORT ?? '8080';
  if (!/^\d+$/.test(port) || +port < 1 || +port > 65535) throw new Error('PORT must be an integer from 1 to 65535.');
  return { ip, port: +port };
}

function requestPath(url) {
  if (!url.startsWith('/') || url.includes('#')) invalid();
  const p = url.split('?', 1)[0];
  // Never let URL normalization turn a forbidden path into an allowed one.
  if (url.includes('%')) {
    try { decodeURIComponent(url); } catch { invalid(); }
    if (p.includes('%')) forbidden();
  }
  if (/[\\:\0]|\/[./]|[. ](?:\/|$)/.test(p) || path.posix.normalize(p) !== p) forbidden();
  return p;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
async function liveBody(req) {
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(req.headers['content-type'] || '')) invalid();
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes <= 4096) chunks.push(chunk);
  }
  if (bytes > 4096) throw new CampaignError(413, 'too_large');
  let body;
  try { body = JSON.parse(utf8.decode(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bytes))); }
  catch { invalid(); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) invalid();
  return body;
}

function session(req, name, issued) {
  if (!req.headers.cookie) return null;
  const prefix = name + '=';
  for (const field of req.headers.cookie.split(';')) {
    const cookie = field.trim();
    if (!cookie.startsWith(prefix)) continue;
    const value = cookie.slice(prefix.length);
    return issued.has(value) ? value : null;
  }
  return null;
}
function grant(res, name, issued) {
  const value = token();
  issued.add(value);
  res.setHeader('Set-Cookie', `${name}=${value}; Path=/live/; HttpOnly; SameSite=Strict`);
}

// A stalled stream must close admission even before the five-second ledger timeout.
function invalidateHik(campaign) {
  if (campaign.sensor === 'hik' && !fresh(3000)) return campaign.sample({ source: 'unavailable', count: null });
}

async function liveAPI(req, res, route, campaign, auth, links, origin) {
  const read = route === 'operator' || route === 'offer';
  if (req.method !== (read ? 'GET' : 'POST')) wrongMethod();
  if (!read && req.headers.origin !== origin) forbidden();
  const fan = route === 'offer' || route === 'start' || route === 'answer'
    ? session(req, 'qw_fan', auth.fans) : null;
  if ((route === 'start' || route === 'answer') && !fan) forbidden();
  if (route === 'redeem' && !session(req, 'qw_merchant', auth.merchants)) forbidden();
  if (req.url.includes('?')) invalid();
  const body = read ? null : await liveBody(req);

  // No asynchronous work between checking eligibility and reserving or releasing a place.
  if (route !== 'sample') invalidateHik(campaign);
  switch (route) {
    case 'operator': return { state: campaign.state(), ...links, pairingKey: auth.pairingKey };
    case 'offer': return campaign.offer(fan);
    case 'control': return campaign.control(body);
    case 'sample': {
      // Validate the shape and source lock in the ledger before reporting a missing picture.
      const result = campaign.sample(body);
      return invalidateHik(campaign) || result;
    }
    case 'start': return campaign.start(fan, body);
    case 'answer': return campaign.answer(fan, body);
    case 'pair': {
      if (Object.keys(body).length !== 1 || typeof body.key !== 'string' || !body.key) invalid();
      const key = Buffer.from(body.key), expected = Buffer.from(auth.pairingKey);
      if (key.length !== expected.length || !crypto.timingSafeEqual(key, expected)) forbidden();
      grant(res, 'qw_merchant', auth.merchants);
      return { paired: true };
    }
    case 'redeem': return campaign.redeem(body);
  }
}

async function cameraRoute(req, res, p, liveDemo, publicDemo, origin) {
  if (p === '/counts' && !publicDemo && !liveDemo) {
    return json(res, 200, req.method === 'POST' ? postCount(await readBody(req)) : counts);
  }
  if (p === '/counts') return json(res, 403, {error:'Camera sharing disabled'});
  if (publicDemo) {
    if (p === '/cam/status') return json(res, 200, { disabled: true, ip: null, loggedIn: false, saved: false, video: 'disabled' });
    return json(res, 403, { error: 'Camera features are disabled in the public demo.' });
  }
  const noHik = liveDemo && !PINNED_IP;
  if (p === '/cam/login' || p === '/cam/forget') {
    if (req.method !== 'POST') wrongMethod();
    if (noHik || (liveDemo && req.headers.origin !== origin)) forbidden();
    if (p === '/cam/forget') {
      if (liveDemo && Object.keys(await liveBody(req)).length) invalid();
      forgetConfig();
      return json(res, 200, { ok: true });
    }
    const u = liveDemo ? await liveBody(req) : await readBody(req);
    if (liveDemo && (Object.keys(u).length !== 3 || typeof u.user !== 'string' ||
        typeof u.pass !== 'string' || typeof u.remember !== 'boolean')) invalid();
    return json(res, 200, await login(String(u.user || 'admin'), String(u.pass || ''), u.remember !== false, liveDemo));
  }
  if (req.method !== 'GET') wrongMethod();
  if (p === '/cam/status') {
    if (noHik) return json(res, 200, { liveDemo: true, ip: null, model: null, loggedIn: false, saved: false, error: null, video: 'disabled' });
    const rescan = req.url === '/cam/status?rescan=1';
    if (!cam.ip || rescan) await findCamera(liveDemo);
    // In live mode the organizer's explicit Hikvision start requests the rescan.
    if (liveDemo && rescan && !cam.channel && !autoLogging) await autoLogin(liveDemo);
    if (!cam.channel && autoLogging) await autoLogging;
    return json(res, 200, { liveDemo: liveDemo || undefined, ip: cam.ip, model: cam.model, loggedIn: !!cam.channel,
      saved: cam.saved, error: cam.error, video: live.proc && fresh(3000) ? `rtsp ${FPS} fps` : 'snapshots' });
  }
  if (!noHik && !cam.channel && autoLogging) await autoLogging;
  if (noHik || !cam.channel) return json(res, 409, { error: 'not logged in' });
  if (p === '/cam.jpg') {
    try {
      const jpg = live.proc && fresh(1000) ? live.frame : await snapshot(liveDemo);
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      return res.end(jpg);
    } catch (e) { return json(res, 502, { error: e.message }); }
  }
  res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame', 'Cache-Control': 'no-store', Connection: 'close' });
  live.clients.add(res);
  res.on('close', () => {
    live.clients.delete(res);
    if (liveDemo && !live.clients.size) stopVideo();
  });
  startVideo(liveDemo);
  pump(liveDemo);
}

async function staticFile(req, res, p, liveDemo, auth) {
  if (req.method !== 'GET' && req.method !== 'HEAD') wrongMethod();
  const file = path.join(ROOT, p === '/' ? 'index.html' : p);
  if (!file.startsWith(ROOT + path.sep) || file === CONFIG ||
      /^\/(?:camera-plugin|camera\.config\.json|QWATCH-PLAN\.md|QWATCH_PROJECT_SKILLS_PLAN\.md)(?:\/|$)/i.test(p)) forbidden();
  let data, size;
  try {
    if (await fs.promises.realpath(file) !== file) forbidden(); // no aliases through symlinks
    if (req.method === 'HEAD') {
      const stat = await fs.promises.stat(file);
      if (!stat.isFile()) return json(res, 404, { error: 'not_found' });
      size = stat.size;
    } else {
      data = await fs.promises.readFile(file);
      size = data.length;
    }
  } catch (e) {
    if (e instanceof CampaignError) throw e;
    return json(res, 404, { error: 'not_found' });
  }
  if (req.method === 'GET' && p === '/live/fan.html' && !session(req, 'qw_fan', auth.fans)) grant(res, 'qw_fan', auth.fans);
  const cache = !liveDemo && p.startsWith('/vendor/') ? 'max-age=86400' : 'no-store';
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
    'Content-Length': size, 'Cache-Control': cache, ...ISOLATE });
  res.end(data);
}

function createHandler({ host, port, remote, liveDemo, publicDemo, campaign, auth, lanOrigin }) {
  // These are listener properties. Never infer them from the peer address or forwarded headers.
  const allowed = liveDemo ? new Set([authority(host, port)]) : null;
  if (liveDemo && !remote) allowed.add(authority('localhost', port));
  const links = liveDemo && !remote ? { fanUrl: `${lanOrigin}/live/fan.html`, merchantUrl: `${lanOrigin}/live/merchant.html` } : null;
  return async (req, res) => {
    try {
      let origin;
      if (liveDemo) {
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
        res.setHeader('X-Content-Type-Options', 'nosniff');
        const requested = port === 80 ? req.headers.host?.replace(/:80$/, '') : req.headers.host;
        if (!allowed.has(requested)) forbidden();
        // Node's parsed headers can silently discard a second Host.
        let hostCount = 0;
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          if (/^host$/i.test(req.rawHeaders[i])) hostCount++;
        }
        if (hostCount !== 1) forbidden();
        origin = `http://${requested}`;
      }
      const p = requestPath(req.url);
      if (!liveDemo && /^\/live(?:\/|$)/i.test(p)) return json(res, 404, { error: 'not_found' });
      const route = p.startsWith(API_ROOT) ? p.slice(API_ROOT.length) : null;
      if (remote && !MOBILE_FILES.has(p) && !MOBILE_API.has(route)) forbidden();
      if (route !== null) {
        if (!MOBILE_API.has(route) && !OPERATOR_API.has(route)) return json(res, 404, { error: 'not_found' });
        const result = await liveAPI(req, res, route, campaign, auth, links, origin);
        if (result.state && campaign.rehearsal) res.setHeader('X-Qwatch-Rehearsal', '1');
        return json(res, 200, result);
      }
      if (CAMERA_ROUTES.has(p)) return await cameraRoute(req, res, p, liveDemo, publicDemo, origin);
      return await staticFile(req, res, p, liveDemo, auth);
    } catch (e) {
      if (req.aborted || res.destroyed) return;
      if (e instanceof CampaignError) return json(res, e.status, { error: e.code });
      // Keep unexpected failures and any request credentials out of responses and logs.
      console.error('Queue Watch: request failed.');
      if (res.headersSent) return res.destroy();
      return json(res, 500, { error: 'internal_error' });
    }
  };
}

function boot() {
  const liveDemo = process.env.QWATCH_LIVE_DEMO === '1', publicDemo = process.env.QWATCH_PUBLIC_DEMO === '1';
  const { ip, port } = liveDemo ? validateLiveConfig(process.env) : { port: +process.env.PORT || 8080 };
  const shared = { port, liveDemo, publicDemo };
  if (liveDemo) {
    shared.lanOrigin = `http://${authority(ip, port)}`;
    shared.campaign = createCampaign();
    shared.auth = { pairingKey: token(), fans: new Set(), merchants: new Set() };
  }
  const hosts = liveDemo ? (ip === LOOPBACK ? [LOOPBACK] : [LOOPBACK, ip]) : ['0.0.0.0'];
  const servers = [];
  let ready = 0;
  for (const host of hosts) {
    const remote = liveDemo && host !== LOOPBACK;
    const server = http.createServer(createHandler({ ...shared, host, remote }));
    servers.push(server);
    server.on('error', e => {
      for (const sibling of servers) sibling.close();
      console.error(e.code === 'EADDRINUSE' ? `Port ${port} is busy.` : `Cannot start Queue Watch (${e.code}).`);
      process.exit(1);
    });
    server.listen(port, host, async () => {
      if (++ready !== hosts.length) return;
      console.log(`Queue Watch: http://${authority(liveDemo ? LOOPBACK : 'localhost', port)}   (Ctrl+C to stop)`);
      if (publicDemo) return console.log('Public demo mode: camera controls and network discovery are disabled.');
      if (!liveDemo || PINNED_IP) setInterval(watchVideo, 2000);
      if (!liveDemo && !(await autoLogin(liveDemo))) await findCamera(liveDemo);
    });
  }
}

module.exports = { createHandler, validateLiveConfig };
if (require.main === module) boot();
