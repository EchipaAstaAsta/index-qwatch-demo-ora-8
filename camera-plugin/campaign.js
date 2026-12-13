'use strict';
const { randomBytes, randomInt } = require('node:crypto');

const token = () => randomBytes(16).toString('base64url');
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const rewardLei = 4, budgetLei = 40;

class CampaignError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
function reject(status, code) { throw new CampaignError(status, code); }
function fields(body, ...keys) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== keys.length ||
      !keys.every(key => Object.hasOwn(body, key))) reject(400, 'invalid_request');
}

function createCampaign({ now = Date.now } = {}) {
  const codes = new Map(); // Keep terminal outcomes, not session bindings, across resets.
  const plays = new Map(), wins = new Map(), outstanding = new Set();
  let campaignId, status, selected, sensor, sampledAt, count, starts, redeemed, expired;
  function clearSample() { sensor = 'unavailable'; sampledAt = count = null; }
  function reset() {
    campaignId = token(); status = 'idle'; selected = 'camera';
    starts = redeemed = expired = 0;
    wins.clear(); clearSample();
  }
  reset();

  function advance() {
    const time = now();
    if (sampledAt !== null && time - sampledAt >= 5000) clearSample();
    for (const [session, play] of plays) if (time >= play.expiresAt) plays.delete(session);
    for (const voucher of outstanding) {
      if (time < voucher.expiresAt) continue;
      outstanding.delete(voucher);
      voucher.status = 'expired'; expired++;
    }
    return time;
  }
  function snapshot(serverNow) {
    const playing = plays.size, promises = playing + outstanding.size;
    const spentLei = redeemed * rewardLei, reservedLei = promises * rewardLei;
    const available = status !== 'armed' || count === null ? 0 : Math.max(0, Math.min(
      count - 2 - promises, 2 - promises, Math.floor((budgetLei - spentLei - reservedLei) / rewardLei)));
    const source = sensor === 'usb' || sensor === 'hik' ? 'camera' : sensor;
    return {campaignId, status, source, count, sampledAt, available, playing, issued:wins.size, redeemed,
      expired, spentLei, reservedLei, budgetLei, rewardLei, starts, serverNow};
  }
  function sample(body) {
    const time = advance();
    fields(body, 'source', 'count');
    const {source} = body;
    if (source === 'unavailable' && body.count === null) {
      clearSample();
      if (status === 'idle') selected = 'camera';
    } else {
      if (!['usb','hik','rehearsal'].includes(source) || !Number.isInteger(body.count) || body.count < 0 || body.count > 50)
        reject(400, 'invalid_request');
      const kind = source === 'rehearsal' ? 'rehearsal' : 'camera';
      if (kind !== selected && !(status === 'idle' && kind === 'rehearsal')) reject(409, 'invalid_state');
      selected = kind; sensor = source; count = body.count; sampledAt = time;
    }
    return {state:snapshot(time)};
  }
  function control(body) {
    const time = advance();
    fields(body, 'action');
    const {action} = body;
    if (!['arm','pause','end','reset'].includes(action)) reject(400, 'invalid_request');
    if (action === 'arm' && (status === 'idle' || status === 'paused')) status = 'armed';
    else if (action === 'pause' && status === 'armed') status = 'paused';
    else if (action === 'end' && (status === 'armed' || status === 'paused')) status = 'ended';
    else if (action === 'reset' && status === 'ended' && !plays.size && !outstanding.size) reset();
    else reject(409, 'invalid_state');
    return {state:snapshot(time)};
  }
  function offer(session) {
    const time = advance();
    return {state:snapshot(time), attempt:plays.get(session) || null, voucher:wins.get(session)?.voucher || null};
  }
  function checkSession(session, id) {
    if (!session) reject(403, 'forbidden');
    if (typeof id !== 'string' || !id) reject(400, 'invalid_request');
    if (id !== campaignId) reject(409, 'stale_attempt');
  }
  function start(session, body) {
    const time = advance();
    fields(body, 'campaignId');
    checkSession(session, body.campaignId);
    if (plays.has(session)) reject(409, 'in_progress');
    if (wins.has(session) || !snapshot(time).available) reject(409, 'unavailable');
    const attempt = {id:token(), sequence:`${randomInt(4)}${randomInt(4)}${randomInt(4)}`, expiresAt:time + 45000};
    plays.set(session, attempt); starts++;
    return {attempt};
  }
  function answer(session, body) {
    const time = advance();
    fields(body, 'campaignId', 'id', 'answer');
    checkSession(session, body.campaignId);
    const {id, answer} = body;
    if (typeof id !== 'string' || !id || typeof answer !== 'string' || !/^[0-3]{1,3}$/.test(answer)) reject(400, 'invalid_request');
    const previous = wins.get(session);
    if (previous?.id === id && previous.answer === answer) return {voucher:previous.voucher};
    const play = plays.get(session);
    if (!play || play.id !== id) reject(409, 'stale_attempt');
    plays.delete(session);
    if (answer !== play.sequence) reject(422, 'incorrect');
    let code;
    do { code = Array.from({length:10}, () => alphabet[randomInt(alphabet.length)]).join(''); } while (codes.has(code));
    const voucher = {code, status:'issued', expiresAt:time + 300000};
    codes.set(code, voucher); outstanding.add(voucher);
    wins.set(session, {id, answer, voucher});
    return {voucher};
  }
  function redeem(body) {
    const time = advance();
    fields(body, 'code');
    if (typeof body.code !== 'string' || !body.code.trim()) reject(400, 'invalid_request');
    const voucher = codes.get(body.code.trim().toUpperCase());
    if (!voucher) reject(404, 'unknown_code');
    if (voucher.status === 'redeemed') reject(409, 'already_redeemed');
    if (voucher.status === 'expired') reject(410, 'expired');
    outstanding.delete(voucher); voucher.status = 'redeemed'; redeemed++;
    return {status:'redeemed', rewardLei, redeemedAt:time};
  }
  return {state:() => snapshot(advance()), sample, control, offer, start, answer, redeem,
    get rehearsal() { return selected === 'rehearsal'; }, get sensor() { return sensor; }};
}
module.exports = { createCampaign, CampaignError };
