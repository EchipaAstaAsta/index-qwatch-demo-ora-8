'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { createCampaign, CampaignError } = require('./campaign');

// Never use a developer's saved login or camera settings in this test worker.
const settings = ['CAM_IP', 'CAM_PASS', 'CAM_USER', 'CAM_CONFIG', 'QWATCH_LIVE_DEMO', 'QWATCH_PUBLIC_DEMO'];
const saved = new Map(settings.map(key => [key, process.env[key]]));
for (const key of settings) delete process.env[key];
process.env.CAM_CONFIG = join(tmpdir(), `qwatch-test-${randomBytes(16).toString('hex')}.json`);
after(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
const { createHandler, validateLiveConfig } = require('./server');

const epoch = 1_800_000_000_000;
const token = /^[A-Za-z0-9_-]{22}$/;
const codePattern = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{10}$/;
const solution = (campaignId, attempt) => ({ campaignId, id: attempt.id, answer: attempt.sequence });

function fixture() {
  let time = epoch;
  const campaign = createCampaign({ now: () => time });
  const { campaignId } = campaign.state();
  return {
    campaign, campaignId,
    advance(ms) { time += ms; },
    control: action => campaign.control({ action }).state,
    sample: (count, source = 'usb') => campaign.sample({ source, count }).state,
    start: session => campaign.start(session, { campaignId }).attempt,
    solve: (session, attempt) => campaign.answer(session, solution(campaignId, attempt)).voucher
  };
}
function fields(actual, expected) {
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(actual[key], value, key);
}
function rejects(operation, status, code) {
  assert.throws(operation, err => err instanceof CampaignError && err.status === status && err.code === code);
}

test('A camera sample of zero is not a missing sample. Only fresh counts open places.', () => {
  const { campaign, campaignId, sample, control, advance, start } = fixture();
  assert.match(campaignId, token);
  assert.deepEqual(campaign.state(), {
    campaignId, status: 'idle', source: 'unavailable', count: null, sampledAt: null,
    available: 0, playing: 0, issued: 0, redeemed: 0, expired: 0, spentLei: 0,
    reservedLei: 0, budgetLei: 40, rewardLei: 4, starts: 0, serverNow: epoch
  });
  assert.equal(control('arm').available, 0);
  rejects(() => sample(3, 'rehearsal'), 409, 'invalid_state');
  fields(sample(0), { source: 'camera', count: 0, sampledAt: epoch, available: 0 });
  assert.equal(sample(2).available, 0);
  rejects(() => start('a'), 409, 'unavailable');
  assert.equal(sample(3, 'hik').available, 1);
  assert.equal(sample(50).available, 2);
  advance(4999);
  fields(campaign.state(), { sampledAt: epoch, serverNow: epoch + 4999, available: 2 });
  advance(1);
  rejects(() => start('a'), 409, 'unavailable');
  fields(campaign.state(), { source: 'unavailable', sampledAt: null, count: null, available: 0 });
  assert.equal(sample(4).available, 2);
  assert.equal(sample(null, 'unavailable').available, 0);
  rejects(() => sample(4, 'rehearsal'), 409, 'invalid_state');
});

test('Only an idle campaign can change sensor type; pause, loss and resume keep the lock', () => {
  const { campaign, sample, control, start } = fixture();
  const invalid = (...actions) => {
    for (const action of actions) rejects(() => control(action), 409, 'invalid_state');
  };
  invalid('pause', 'end', 'reset');
  assert.equal(sample(4, 'rehearsal').available, 0);
  sample(null, 'unavailable');
  assert.equal(sample(3).source, 'camera');
  sample(4, 'rehearsal');
  fields(control('arm'), { status: 'armed', source: 'rehearsal', available: 2 });
  invalid('arm', 'reset');
  start('a');
  fields(control('pause'), { status: 'paused', available: 0, reservedLei: 4 });
  invalid('pause', 'reset');
  rejects(() => start('b'), 409, 'unavailable');
  sample(null, 'unavailable');
  rejects(() => sample(4), 409, 'invalid_state');
  assert.equal(sample(4, 'rehearsal').available, 0);
  assert.equal(control('arm').available, 1);
  assert.equal(control('end').available, 0);
  invalid('end', 'arm', 'pause', 'reset');
  assert.equal(campaign.state().playing, 1);
});

test('Falling counts, sensor loss, pause and end do not cancel promises; reset waits for settlement', () => {
  const { campaign, campaignId, sample, start, solve, advance, control } = fixture();
  sample(4, 'rehearsal');
  control('arm');
  const a = start('a'), b = start('b');
  assert.notEqual(a.id, b.id);
  rejects(() => start('c'), 409, 'unavailable');
  for (const count of [3, 0]) fields(sample(count, 'rehearsal'), { playing: 2, reservedLei: 8, available: 0 });
  sample(null, 'unavailable');
  control('pause');
  const first = solve('a', a);
  fields(control('end'), { status: 'ended', playing: 1, issued: 1, reservedLei: 8, spentLei: 0 });
  rejects(() => control('reset'), 409, 'invalid_state');
  const second = solve('b', b);
  assert.notEqual(first.code, second.code);
  assert.deepEqual(campaign.redeem({ code: first.code }), { status: 'redeemed', rewardLei: 4, redeemedAt: epoch });
  fields(campaign.state(), { issued: 2, playing: 0, redeemed: 1, reservedLei: 4, spentLei: 4 });
  rejects(() => control('reset'), 409, 'invalid_state');
  advance(300000);
  const reset = control('reset');
  assert.notEqual(reset.campaignId, campaignId);
  fields(reset, { status: 'idle', source: 'unavailable', starts: 0, issued: 0, expired: 0,
    redeemed: 0, spentLei: 0, reservedLei: 0 });
  assert.deepEqual(campaign.offer('a'), { state: reset, attempt: null, voucher: null });
  rejects(() => campaign.redeem({ code: first.code }), 409, 'already_redeemed');
  rejects(() => campaign.redeem({ code: second.code }), 410, 'expired');
  sample(3);
  control('arm');
  rejects(() => solve('a', a), 409, 'stale_attempt');
  rejects(() => start('a'), 409, 'stale_attempt');
  const next = campaign.start('a', { campaignId: reset.campaignId }).attempt;
  assert.notEqual(next.id, a.id);
});

test('An incorrect pad sequence releases the place. Malformed or foreign answers do not consume it.', () => {
  const { campaign, campaignId, sample, start, control, solve } = fixture();
  sample(3);
  control('arm');
  rejects(() => start(null), 403, 'forbidden');
  const a = start('a');
  assert.match(a.id, token);
  assert.match(a.sequence, /^[0-3]{3}$/);
  assert.equal(a.expiresAt, epoch + 45000);
  rejects(() => start('a'), 409, 'in_progress');
  rejects(() => solve('b', a), 409, 'stale_attempt');
  rejects(() => solve('a', { ...a, id: 'other' }), 409, 'stale_attempt');
  const submit = answer => campaign.answer('a', { campaignId, id: a.id, answer });
  for (const answer of ['', 123, null, [0], '0000', '4', ' 0']) rejects(() => submit(answer), 400, 'invalid_request');
  rejects(() => campaign.answer('a', { ...solution(campaignId, a), won: true }), 400, 'invalid_request');
  assert.deepEqual(campaign.offer('a').attempt, a);
  rejects(() => submit(a.sequence.slice(0, 2)), 422, 'incorrect');
  rejects(() => solve('a', a), 409, 'stale_attempt');
  fields(campaign.state(), { playing: 0, issued: 0, available: 1, reservedLei: 0, starts: 1 });
  const b = start('a');
  const wrong = String((Number(b.sequence[0]) + 1) % 4) + b.sequence.slice(1);
  rejects(() => solve('a', { ...b, sequence: wrong }), 422, 'incorrect');
  const c = start('a');
  const voucher = solve('a', c);
  assert.match(voucher.code, codePattern);
  assert.equal(solve('a', c).code, voucher.code);
  rejects(() => solve('a', { ...c, sequence: '0' }), 409, 'stale_attempt');
  fields(campaign.state(), { playing: 0, starts: 3, issued: 1, reservedLei: 4, spentLei: 0 });
  sample(4);
  rejects(() => start('a'), 409, 'unavailable');
});

test('At 45 s a play expires; at 5 min a voucher expires without spend or another win', () => {
  const { campaign, sample, start, solve, control, advance } = fixture();
  sample(3);
  control('arm');
  const a = start('a');
  advance(44999);
  assert.deepEqual(campaign.offer('a').attempt, a);
  sample(3);
  advance(1);
  rejects(() => solve('a', a), 409, 'stale_attempt');
  fields(campaign.state(), { playing: 0, expired: 0, available: 1, reservedLei: 0 });
  const b = start('b');
  advance(44999);
  const { code, expiresAt } = solve('b', b);
  assert.equal(expiresAt, epoch + 45000 + 44999 + 300000);
  advance(299999);
  assert.equal(campaign.offer('b').voucher.status, 'issued');
  assert.equal(sample(3).available, 0);
  advance(1);
  rejects(() => campaign.redeem({ code }), 410, 'expired');
  fields(campaign.state(), { issued: 1, expired: 1, available: 1, reservedLei: 0, spentLei: 0 });
  assert.deepEqual(solve('b', b), { code, expiresAt, status: 'expired' });
  rejects(() => start('b'), 409, 'unavailable');
  assert.equal(campaign.offer('b').voucher.status, 'expired');
});

test('The budget includes open reservations. Ten redemptions exhaust it; reset never recycles a code.', () => {
  const { campaign, sample, control } = fixture();
  const codes = new Set();
  for (let round = 0; round < 2; round++) {
    sample(50);
    const { campaignId } = control('arm');
    const start = session => campaign.start(session, { campaignId }).attempt;
    for (let i = 0; i < 10; i++) {
      const session = `fan-${i}`;
      const attempt = start(session);
      fields(campaign.state(), { available: i === 9 ? 0 : 1, reservedLei: 4, spentLei: 4 * i });
      if (i === 9) rejects(() => start('extra'), 409, 'unavailable');
      const { code } = campaign.answer(session, solution(campaignId, attempt)).voucher;
      assert.match(code, codePattern);
      assert.equal(codes.has(code), false);
      codes.add(code);
      if (i === 9) rejects(() => start('extra'), 409, 'unavailable');
      campaign.redeem({ code });
      rejects(() => campaign.redeem({ code }), 409, 'already_redeemed');
      rejects(() => start(session), 409, 'unavailable');
    }
    fields(campaign.state(), { available: 0, issued: 10, redeemed: 10, starts: 10, reservedLei: 0, spentLei: 40 });
    rejects(() => start('extra'), 409, 'unavailable');
    control('end');
    control('reset');
  }
});

const loopback = '127.0.0.1';
const lan = '192.168.10.17';
const port = 5018;
const address = (host, number) => number === 80 ? host : `${host}:${number}`;

test('Live configuration requires loopback or one assigned private IPv4 address and a valid port', () => {
  const config = (ip, options = {}, addresses = [ip]) => validateLiveConfig({
    QWATCH_LIVE_DEMO: '1', QWATCH_LAN_IP: ip, ...options
  }, { demo: addresses.map(address => ({ family: 'IPv4', address, internal: false })) });
  assert.deepEqual(config(loopback, {}, []), { ip: loopback, port: 8080 });
  for (const ip of ['10.0.0.5', '172.16.0.1', '172.31.255.14', lan]) {
    assert.deepEqual(config(ip, { PORT: '65535' }), { ip, port: 65535 });
  }
  for (const ip of [undefined, '', 'localhost', '::1', '0.0.0.0', '127.0.0.2', '169.254.1.1',
    '172.15.0.1', '172.32.0.1', '192.169.1.2', '10.1.2.256', '10.0.0.1,10.0.0.2']) {
    assert.throws(() => config(ip));
  }
  assert.throws(() => config(lan, {}, ['192.168.10.18']));
  for (const PORT of ['0', '-1', '65536', '1.5', '80abc']) assert.throws(() => config(lan, { PORT }));
  assert.throws(() => config(loopback, { QWATCH_PUBLIC_DEMO: '1' }));
});

test('The executable rejects simultaneous live and public modes before serving', () => {
  const child = spawnSync(process.execPath, [require.resolve('./server')], {
    env: { QWATCH_LIVE_DEMO: '1', QWATCH_PUBLIC_DEMO: '1', QWATCH_LAN_IP: loopback },
    encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL'
  });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /QWATCH_(?:PUBLIC|LIVE)_DEMO/);
});

// Both logical listeners run on ephemeral loopback sockets. Only the HTTP Host and
// Origin carry the configured demo address, including in the simulated LAN tests.
async function listen(t, options = {}) {
  const config = { host: loopback, port, remote: false, publicDemo: false, liveDemo: false, ...options };
  const host = address(config.host, config.port);
  const server = http.createServer(createHandler(config));
  server.listen(0, loopback);
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const get = async (path, { method = 'GET', cookie, headers, origin = `http://${host}`, raw, chunked, drop } = {}) => {
    const req = http.request({
      host: loopback, port: server.address().port, path, method, agent: false, signal: AbortSignal.timeout(3000),
      headers: { Host: host, ...(cookie && { Cookie: cookie }),
        ...(method === 'POST' && { 'Content-Type': 'application/json', ...(origin && { Origin: origin }) }), ...headers }
    });
    const response = once(req, 'response');
    if (chunked) {
      req.write(raw.slice(0, 2048));
      req.end(raw.slice(2048));
    } else req.end(raw);
    const [res] = await response;
    // Lose the result after the server commits, without racing the request body.
    if (drop) { res.destroy(); return; }
    let body = '';
    const json = res.headers['content-type']?.startsWith('application/json');
    if (json) res.setEncoding('utf8');
    for await (const chunk of res) if (json) body += chunk;
    return { path, status: res.statusCode, headers: res.headers, body: body ? JSON.parse(body) : undefined };
  };
  const post = (route, body, cookie, options) => get(`/live/api/${route}`, {
    method: 'POST', raw: JSON.stringify(body), cookie, ...options
  });
  return { get, post };
}

async function live(t, number = port) {
  const { campaign, advance } = fixture();
  const auth = { pairingKey: randomBytes(16).toString('base64url'), fans: new Set(), merchants: new Set() };
  const lanOrigin = `http://${address(lan, number)}`;
  const options = { campaign, auth, lanOrigin, liveDemo: true, port: number };
  const local = await listen(t, options);
  const phone = await listen(t, { ...options, host: lan, remote: true });
  return { local, phone, advance, lanOrigin };
}
function api(response, status = 200, error) {
  assert.equal(response.status, status, response.path);
  assert.match(response.headers['content-type'], /^application\/json\b/);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['access-control-allow-origin'], undefined);
  if (error) {
    assert.deepEqual(response.body, { error });
    assert.equal(response.headers['set-cookie'], undefined);
  }
  return response.body;
}
function cookieFor(response, name) {
  const cookies = response.headers['set-cookie'];
  assert.equal(cookies?.length, 1);
  const [cookie, ...attrs] = cookies[0].split(/;\s*/);
  assert.equal(cookie.split('=')[0], name);
  assert.match(cookie.slice(name.length + 1), token);
  const flags = attrs.map(s => s.toLowerCase());
  for (const flag of ['httponly', 'samesite=strict', 'path=/live/']) assert.ok(flags.includes(flag), flag);
  assert.ok(!flags.some(s => /^(?:domain|expires|max-age)=/.test(s)));
  return cookie;
}
async function fan(phone) {
  const page = await phone.get('/live/fan.html');
  assert.equal(page.status, 200);
  return cookieFor(page, 'qw_fan');
}
async function pair(phone, key) {
  const response = await phone.post('pair', { key });
  assert.deepEqual(api(response), { paired: true });
  return cookieFor(response, 'qw_merchant');
}
const offer = async (phone, cookie) => api(await phone.get('/live/api/offer', { cookie }));
const operator = async local => api(await local.get('/live/api/operator'));

test('Normal and public servers keep the arcade, hide live routes and never serve private files', async t => {
  const normal = await listen(t);
  const publicServer = await listen(t, { publicDemo: true });
  const { local, phone } = await live(t);
  for (const server of [normal, publicServer, local]) {
    for (const path of ['/', '/games/arcade.html']) assert.equal((await server.get(path)).status, 200, path);
    assert.equal((await server.get('/brand/qwatch.css', { method: 'POST' })).status, 405);
  }
  for (const server of [normal, publicServer]) {
    for (const path of ['/live', '/live/', '/live/fan.html', '/live/merchant.html', '/live/client.js', '/live/api/offer']) {
      assert.equal((await server.get(path)).status, 404, path);
    }
  }
  for (const server of [normal, publicServer, local, phone]) {
    for (const path of ['/camera-plugin/server.js', '/camera.config.json', '/QWATCH-PLAN.md', '/QWATCH_PROJECT_SKILLS_PLAN.md',
      '/.agents/skills/qwatch-layout/SKILL.md', '/%2eagents/skills/LICENSE', '/.git/config', '/games/../index.html',
      '/brand/%2e%2e/index.html', '/./index.html', '/live//fan.html', '/live%2Ffan.html', '/live/%66an.html',
      '/live%5cfan.html', '/live/fan.html%00']) assert.equal((await server.get(path)).status, 403, path);
    for (const path of ['/%', '/%zz', '/%C3%28', '/live/fan.html#fragment', 'http://example.test/live/fan.html']) {
      assert.equal((await server.get(path)).status, 400, path);
    }
  }
  const status = api(await publicServer.get('/cam/status?rescan=1'));
  fields(status, { disabled: true, ip: null, loggedIn: false });
  for (const path of ['/cam.jpg', '/cam.mjpg', '/cam/login', '/cam/forget']) {
    const method = path.startsWith('/cam/') ? 'POST' : 'GET';
    assert.equal((await publicServer.get(path, { method })).status, 403, path);
  }
});

test('The LAN listener serves only phone assets and APIs, regardless of forwarded headers', async t => {
  const { local, phone, lanOrigin } = await live(t);
  const { fanUrl, merchantUrl, pairingKey } = await operator(local);
  assert.equal(fanUrl, `${lanOrigin}/live/fan.html`);
  assert.equal(merchantUrl, `${lanOrigin}/live/merchant.html`);
  assert.match(pairingKey, token);
  for (const path of ['/live/fan.html', '/live/merchant.html', '/live/client.js', '/brand/qwatch.css',
    '/brand/qwatch-mark.svg', '/games/arcade.html?quest=6&sequence=012', '/vendor/qr/qrcode.js']) {
    const page = await phone.get(path);
    assert.equal(page.status, 200, path);
    assert.equal(page.headers['cross-origin-opener-policy'], 'same-origin');
    assert.equal(page.headers['cross-origin-embedder-policy'], 'credentialless');
    if (path.startsWith('/live/')) {
      assert.equal(page.headers['cache-control'], 'no-store');
      if (path.endsWith('.html')) assert.equal(page.headers['referrer-policy'], 'no-referrer');
    }
    if (path !== '/live/fan.html') assert.equal(page.headers['set-cookie'], undefined);
  }
  const head = await phone.get('/live/fan.html', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers['set-cookie'], undefined);
  assert.equal((await phone.get('/live/fan.html', { method: 'POST' })).status, 405);
  const headers = { 'X-Forwarded-For': loopback, 'X-Forwarded-Host': `${loopback}:${port}`, Forwarded: `for=${loopback}` };
  for (const path of ['/', '/index.html', '/cam/status?rescan=1', '/cam.jpg', '/cam.mjpg', '/cam/login', '/cam/forget',
    '/camera.config.json', '/live/', '/live/api/operator', '/live/api/other', '/vendor/qr/LICENSE', '/README.md']) {
    assert.equal((await phone.get(path, { headers })).status, 403, path);
  }
  for (const route of ['control', 'sample']) {
    assert.equal((await phone.post(route, { action: 'arm' }, null, { headers })).status, 403);
  }
  const anonymous = await phone.get('/live/api/offer');
  assert.equal(anonymous.headers['set-cookie'], undefined);
  assert.deepEqual(api(anonymous), { state: (await operator(local)).state, attempt: null, voucher: null });
});

test('Host and Origin must match the logical listener, not a proxy or a different port', async t => {
  const { local, phone } = await live(t);
  for (const Host of [lan, `localhost:${port}`, `${loopback}:${port}`, `${lan}:80`, 'example.test:5018']) {
    assert.equal((await phone.get('/live/api/offer', { headers: { Host } })).status, 403);
  }
  assert.equal((await local.get('/live/api/operator', { headers: { Host: `${lan}:${port}` } })).status, 403);
  const arm = { action: 'arm' };
  for (const origin of [null, 'null', `http://${lan}:${port}`, `http://localhost:${port}`, `https://${loopback}:${port}`,
    `http://${loopback}`, `http://${loopback}:5019`]) {
    api(await local.post('control', arm, null, { origin, headers: { 'X-Forwarded-Host': `${loopback}:${port}` } }), 403, 'forbidden');
  }
  const alias = `localhost:${port}`;
  const response = await local.post('control', arm, null, { headers: { Host: alias }, origin: `http://${alias}` });
  assert.equal(api(response).state.status, 'armed');
  const standard = await live(t, 80);
  assert.equal((await operator(standard.local)).fanUrl, `http://${lan}/live/fan.html`);
  assert.equal(api(await standard.local.post('control', arm)).state.status, 'armed');
});

test('JSON mutations enforce methods, shapes and byte limits before changing the campaign', async t => {
  const { local, phone } = await live(t);
  for (const route of ['control', 'sample', 'start', 'answer', 'pair', 'redeem']) {
    api(await local.get(`/live/api/${route}`), 405, 'method_not_allowed');
  }
  for (const route of ['operator', 'offer']) api(await local.post(route, {}), 405, 'method_not_allowed');
  const arm = { action: 'arm' };
  const json = JSON.stringify(arm);
  for (const raw of ['', '{', '[]', 'null', 'true', '42', '"arm"', '{}', '{"action":"stop"}', '{"action":"arm","count":3}']) {
    api(await local.post('control', null, null, { raw }), 400, 'invalid_request');
  }
  for (const type of ['text/plain', 'application/jsonp', 'application/x-www-form-urlencoded']) {
    api(await local.post('control', arm, null, { headers: { 'Content-Type': type } }), 400, 'invalid_request');
  }
  for (const count of [null, -1, 51, 2.5, '3', true]) {
    api(await local.post('sample', { source: 'usb', count }), 400, 'invalid_request');
  }
  for (const data of [{ source: 'camera', count: 3 }, { source: 'unavailable', count: 0 },
    { source: 'usb', count: 3, sampledAt: epoch }, { count: 3 }]) api(await local.post('sample', data), 400, 'invalid_request');
  const multiByte = JSON.stringify({ action: 'é' }).padEnd(4096);
  for (const raw of [json.padEnd(4097), multiByte]) {
    api(await local.post('control', null, null, { raw, chunked: true }), 413, 'too_large');
  }
  assert.equal((await operator(local)).state.status, 'idle');
  const accepted = await local.post('control', null, null, {
    raw: json.padEnd(4096), headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
  assert.equal(api(accepted).state.status, 'armed');
  api(await local.post('control', arm), 409, 'invalid_state');
  // Unauthorized clients must not learn which malformed input failed validation.
  for (const route of ['start', 'answer', 'redeem']) {
    api(await phone.post(route, null, null, { raw: '{' }), 403, 'forbidden');
  }
});

test('Live mode without a pinned camera ignores saved logins and rejects stale Hik counts', async t => {
  const { local } = await live(t);
  fields(api(await local.get('/cam/status?rescan=1')), { liveDemo: true, ip: null, loggedIn: false, saved: false });
  for (const path of ['/cam/login', '/cam/forget']) {
    assert.equal((await local.get(path, { method: 'POST', raw: '{}' })).status, 403);
  }
  for (const path of ['/cam.jpg', '/cam.mjpg']) assert.equal((await local.get(path)).status, 409);
  api(await local.post('control', { action: 'arm' }));
  assert.equal(api(await local.post('sample', { source: 'usb', count: 3 })).state.available, 1);
  const stale = api(await local.post('sample', { source: 'hik', count: 4 })).state;
  fields(stale, { source: 'unavailable', sampledAt: null, count: null, available: 0 });
});

test('Rehearsal remains labeled after the heartbeat stops, but stale data cannot admit a fan', async t => {
  const { local, phone, advance } = await live(t);
  const session = await fan(phone);
  const sample = count => local.post('sample', { source: 'rehearsal', count });
  const control = action => local.post('control', { action });
  const labeled = result => {
    assert.equal(result.headers['x-qwatch-rehearsal'], '1');
    return api(result).state;
  };
  labeled(await sample(0));
  fields(labeled(await control('arm')), { count: 0, source: 'rehearsal', available: 0 });
  const { campaignId } = labeled(await sample(3));
  advance(4999);
  assert.equal(labeled(await phone.get('/live/api/offer')).available, 1);
  advance(1);
  for (const response of [await local.get('/live/api/operator'), await phone.get('/live/api/offer')]) {
    fields(labeled(response), { source: 'unavailable', count: null, sampledAt: null, available: 0 });
  }
  api(await phone.post('start', { campaignId }, session), 409, 'unavailable');
  api(await local.post('sample', { source: 'usb', count: 4 }), 409, 'invalid_state');
  assert.equal(labeled(await sample(3)).available, 1);
  labeled(await control('end'));
  const reset = await control('reset');
  assert.equal(api(reset).state.status, 'idle');
  assert.notEqual(reset.headers['x-qwatch-rehearsal'], '1');
});

test('Two phones race for one place; the loser cannot see, answer or redeem the winner’s offer', async t => {
  const { local, phone } = await live(t);
  const sessions = [await fan(phone), await fan(phone)];
  assert.notEqual(sessions[0], sessions[1]);
  const { campaignId } = api(await local.post('control', { action: 'arm' })).state;
  const sample = count => local.post('sample', { source: 'usb', count });
  api(await sample(2));
  api(await phone.post('start', { campaignId }, sessions[0]), 409, 'unavailable');
  api(await sample(3));
  const results = await Promise.all(sessions.map(session => phone.post('start', { campaignId }, session)));
  const index = results.findIndex(r => r.status === 200);
  assert.notEqual(index, -1);
  const winner = sessions[index], other = sessions[1 - index];
  const { attempt } = api(results[index]);
  api(results[1 - index], 409, 'unavailable');
  const current = await offer(phone, winner);
  fields(current.state, { playing: 1, starts: 1, reservedLei: 4, spentLei: 0, available: 0 });
  assert.deepEqual(current.attempt, attempt);
  assert.deepEqual(await offer(phone, other), { state: current.state, attempt: null, voucher: null });
  const answer = solution(campaignId, attempt);
  api(await phone.post('answer', answer, other), 409, 'stale_attempt');
  api(await phone.post('start', { campaignId }, winner), 409, 'in_progress');
  api(await phone.post('answer', { ...answer, won: true }, winner), 400, 'invalid_request');
  api(await phone.post('answer', { ...answer, answer: attempt.sequence[0] }, winner), 422, 'incorrect');
  api(await phone.post('answer', answer, winner), 409, 'stale_attempt');
  const retry = api(await phone.post('start', { campaignId }, winner)).attempt;
  const { voucher } = api(await phone.post('answer', solution(campaignId, retry), winner));
  const { state } = await operator(local);
  fields(state, { playing: 0, starts: 2, issued: 1, redeemed: 0, reservedLei: 4, spentLei: 0 });
  assert.deepEqual(Object.keys(state).sort(), [
    'campaignId', 'status', 'source', 'count', 'sampledAt', 'available', 'playing', 'issued', 'redeemed',
    'expired', 'spentLei', 'reservedLei', 'budgetLei', 'rewardLei', 'starts', 'serverNow'
  ].sort());
  for (const cookie of [other, undefined]) {
    assert.deepEqual(await offer(phone, cookie), { state, attempt: null, voucher: null });
    api(await phone.post('redeem', { code: voucher.code }, cookie), 403, 'forbidden');
  }
  api(await phone.post('redeem', { code: voucher.code }, winner.replace('qw_fan=', 'qw_merchant=')), 403, 'forbidden');
});

test('A dropped start, answer or redemption can be reconciled without a duplicate voucher or charge', async t => {
  const { local, phone, advance } = await live(t);
  const session = await fan(phone);
  const { pairingKey } = await operator(local);
  api(await phone.post('pair', { key: 'wrong' }), 403, 'forbidden');
  api(await phone.post('pair', { key: pairingKey, extra: true }), 400, 'invalid_request');
  api(await phone.post('pair', { key: pairingKey }, null, { origin: null }), 403, 'forbidden');
  const merchant = await pair(phone, pairingKey);
  const { campaignId } = api(await local.post('control', { action: 'arm' })).state;
  api(await local.post('sample', { source: 'usb', count: 4 }));
  api(await phone.post('start', { campaignId }, merchant.replace('qw_merchant=', 'qw_fan=')), 403, 'forbidden');
  api(await phone.post('start', { campaignId, rewardLei: 40 }, session), 400, 'invalid_request');
  await phone.post('start', { campaignId }, session, { drop: true });
  const { attempt } = await offer(phone, session);
  assert.equal(attempt.expiresAt, epoch + 45000);
  const answer = solution(campaignId, attempt);
  await phone.post('answer', answer, session, { drop: true });
  const reload = await phone.get('/live/fan.html', { cookie: session });
  assert.equal(reload.status, 200);
  if (reload.headers['set-cookie']) assert.equal(cookieFor(reload, 'qw_fan'), session);
  const { voucher } = await offer(phone, session);
  assert.match(voucher.code, codePattern);
  assert.deepEqual(api(await phone.post('answer', answer, session)), { voucher });
  for (const code of ['', ' ', null, 123]) api(await phone.post('redeem', { code }, merchant), 400, 'invalid_request');
  api(await phone.post('redeem', { code: 'unknown' }, merchant), 404, 'unknown_code');
  const payload = { code: ` ${voucher.code.toLowerCase()} ` };
  api(await phone.post('redeem', payload, merchant, { origin: 'https://example.test' }), 403, 'forbidden');
  const before = await offer(phone, merchant);
  assert.equal(before.voucher, null);
  fields(before.state, { starts: 1, issued: 1, reservedLei: 4, spentLei: 0, redeemed: 0 });
  advance(299999);
  await phone.post('redeem', payload, merchant, { drop: true });
  api(await phone.post('redeem', payload, merchant), 409, 'already_redeemed');
  const final = await offer(phone, session);
  assert.deepEqual(final.voucher, { ...voucher, status: 'redeemed' });
  fields(final.state, { issued: 1, redeemed: 1, reservedLei: 0, spentLei: 4, budgetLei: 40 });
  assert.deepEqual(api(await phone.post('answer', answer, session)), { voucher: final.voucher });
  const restarted = await live(t);
  api(await restarted.phone.post('redeem', payload, merchant), 403, 'forbidden');
  api(await restarted.phone.post('start', { campaignId }, session), 403, 'forbidden');
});

test('Voucher terminal states and merchant pairing survive reset, but old attempts do not', async t => {
  const { local, phone, advance } = await live(t);
  const session = await fan(phone);
  const merchant = await pair(phone, (await operator(local)).pairingKey);
  const control = async action => api(await local.post('control', { action })).state;
  const arm = async () => {
    api(await local.post('sample', { source: 'usb', count: 3 }));
    return (await control('arm')).campaignId;
  };
  const campaignId = await arm();
  const { attempt } = api(await phone.post('start', { campaignId }, session));
  await control('end');
  const answer = solution(campaignId, attempt);
  const { voucher } = api(await phone.post('answer', answer, session));
  api(await local.post('control', { action: 'reset' }), 409, 'invalid_state');
  advance(300000);
  const expired = { code: voucher.code };
  api(await phone.post('redeem', expired, merchant), 410, 'expired');
  fields((await offer(phone, session)).state, { expired: 1, redeemed: 0, reservedLei: 0, spentLei: 0 });
  await control('reset');
  const nextId = await arm();
  api(await phone.post('redeem', expired, merchant), 410, 'expired');
  api(await phone.post('answer', answer, session), 409, 'stale_attempt');
  const next = api(await phone.post('start', { campaignId: nextId }, session)).attempt;
  const won = api(await phone.post('answer', solution(nextId, next), session)).voucher;
  assert.deepEqual(api(await phone.post('redeem', { code: won.code }, merchant)), {
    status: 'redeemed', rewardLei: 4, redeemedAt: epoch + 300000
  });
});
