(() => {
  'use strict';

  async function request(path, body, signal) {
    const options = {signal, credentials:'same-origin', cache:'no-store', redirect:'error', referrerPolicy:'no-referrer'};
    if (body !== undefined) {
      options.method = 'POST';
      options.headers = {'Content-Type':'application/json'};
      options.body = JSON.stringify(body);
    }
    const response = await fetch('/live/api/' + path, options);
    const data = await response.json();
    if (!response.ok) {
      const error = new Error(data.error);
      error.code = data.error;
      throw error;
    }
    data.rehearsal = response.headers.get('X-Qwatch-Rehearsal') === '1';
    return data;
  }

  // Cache by the generated node, not its host. Clearing a private QR releases its payload too.
  const encoded = new WeakMap();
  function qr(container, payload) {
    if (!payload) return container.replaceChildren();
    if (encoded.get(container.firstChild) === payload) return;
    try {
      const matrix = window.qrcode(0, 'M');
      matrix.addData(payload);
      matrix.make();
      const template = document.createElement('template');
      template.innerHTML = matrix.createSvgTag({cellSize:4, margin:16, scalable:true});
      const svg = template.content.firstElementChild;
      svg.setAttribute('aria-hidden', 'true');
      svg.style.cssText = 'display:block;width:100%;height:auto;background:white';
      container.replaceChildren(svg);
    } catch {
      container.textContent = 'QR unavailable. Use the text instead.';
    }
    encoded.set(container.firstChild, payload);
  }

  window.QWatchLive = {request, qr};
  const role = document.body.dataset.role;
  if (role !== 'fan' && role !== 'merchant') return;

  const byId = id => document.getElementById(id);
  const text = (node, value) => { if (node.textContent !== value) node.textContent = value; };
  const unknown = 'Result unknown — check before retrying';
  const campaignStatus = {idle:'Not yet open', armed:'Campaign open', paused:'Campaign paused', ended:'Campaign ended'};
  const connection = byId('connection');
  let flight, poll, away = false;
  const page = role === 'fan' ? fanPage() : merchantPage();

  function disconnected() {
    text(connection, 'Connection lost. Reconnecting…');
    connection.hidden = false;
    page.enable(false);
  }

  // A mutation supersedes an old read. Never retry a write; reconcile with a fresh offer.
  async function send(path = 'offer', body) {
    const writing = body !== undefined;
    if (away || (flight && (!writing || flight.writing))) return;
    clearTimeout(poll);
    flight?.controller.abort();
    const controller = new AbortController();
    flight = {controller, writing, path};
    if (writing) {
      page.enable(false);
      page.pending(path);
    }
    const timeout = setTimeout(() => controller.abort(), 6000);
    let data, failure;
    try {
      data = await request(path, body, controller.signal);
    } catch (error) {
      if (typeof error.code === 'string') failure = error.code;
    } finally {
      clearTimeout(timeout);
    }
    if (flight?.controller !== controller) return;
    flight = null;
    if (!data && !failure) disconnected();
    if (writing) {
      page.settle(path, data, failure);
      send();
      return;
    }
    if (data) {
      connection.hidden = true;
      byId('rehearsal').hidden = !data.rehearsal;
      page.receive(data);
      page.enable(true);
    } else if (failure) {
      disconnected();
      text(connection, 'Cannot read this campaign. Check your demo link.');
    }
    poll = setTimeout(send, 1000);
  }

  addEventListener('offline', disconnected);
  addEventListener('online', () => send());
  addEventListener('pagehide', () => {
    away = true;
    clearTimeout(poll);
    flight?.controller.abort();
    page.enable(false);
    if (flight?.writing) page.settle(flight.path);
    flight = null;
    page.close();
  });
  addEventListener('pageshow', event => {
    if (event.persisted) { away = false; send(); }
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) send(); });
  send();

  function fanPage() {
    const start = byId('start'), exit = byId('exit'), game = byId('game');
    const result = byId('play-result'), title = byId('voucher-title');
    const code = byId('voucher-code'), picture = byId('voucher-qr');
    const objective = byId('objective'), instructions = objective.textContent;
    let offer, serverOffset, pausedId, run, timer, uncertain, enabled = false;
    const now = () => performance.now() + serverOffset;
    const timeLeft = seconds => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

    function stopGame() {
      if (!run) return;
      removeEventListener('message', run.receive);
      run.frame.remove();
      run = null;
    }
    function leave() {
      if (!run) return;
      pausedId = run.id;
      text(result, 'Your place is held until the timer runs out.');
      render();
      start.focus();
    }
    exit.addEventListener('click', leave);
    addEventListener('keydown', event => { if (event.key === 'Escape') leave(); });

    function play({id, sequence, expiresAt}, campaignId) {
      if (run?.id === id) return;
      stopGame();
      const frame = document.createElement('iframe');
      frame.title = 'Simon BP';
      function receive(event) {
        if (event.origin !== location.origin || event.source !== frame.contentWindow || run?.frame !== frame ||
            id !== offer.attempt?.id || campaignId !== offer.state.campaignId) return;
        if (now() >= expiresAt) return render();
        const data = event.data;
        if (data?.type === 'arcade-exit') return leave();
        if (data?.type !== 'bp-quest' || data.game !== 6 || typeof data.won !== 'boolean' ||
            typeof data.answer !== 'string' || !/^[0-3]{1,3}$/.test(data.answer)) return;
        stopGame();
        send('answer', {campaignId, id, answer:data.answer});
      }
      run = {id, frame, receive};
      addEventListener('message', receive);
      frame.src = '/games/arcade.html?quest=6&sequence=' + sequence;
      game.replaceChildren(frame);
      frame.focus();
    }

    function enable(value) {
      enabled = value;
      start.disabled = !enabled || !!offer?.voucher || (offer?.attempt ? now() >= offer.attempt.expiresAt : !offer?.state.available);
    }
    start.addEventListener('click', () => {
      if (start.disabled) return;
      if (offer.attempt) {
        pausedId = null;
        text(result, '');
        render();
      } else send('start', {campaignId:offer.state.campaignId});
    });

    function clearCode() {
      if (!code.textContent) return;
      code.textContent = '';
      picture.replaceChildren();
      byId('expiry').textContent = '';
    }
    function showVoucher(voucher, seconds) {
      const issued = voucher.status === 'issued' && seconds > 0;
      byId('issued').hidden = !issued;
      if (issued) {
        text(title, 'Your voucher');
        if (code.textContent !== voucher.code) {
          code.textContent = voucher.code;
          qr(picture, location.origin + '/live/merchant.html#code=' + encodeURIComponent(voucher.code));
        }
        text(byId('expiry'), 'Expires in ' + timeLeft(seconds));
        text(byId('voucher-detail'), 'Valid once. The merchant must confirm redemption.');
      } else {
        clearCode();
        const redeemed = voucher.status === 'redeemed';
        text(title, redeemed ? 'Redeemed' : voucher.status === 'expired' ? 'Expired' : 'Checking status…');
        text(byId('voucher-detail'), redeemed ? 'Beach Bar confirmed your 4 lei demo voucher.' : 'This code can no longer be used.');
      }
    }

    function render() {
      clearTimeout(timer);
      const {state, attempt, voucher} = offer;
      const expiring = attempt || (voucher?.status === 'issued' && voucher);
      const ms = expiring ? Math.max(0, expiring.expiresAt - now()) : 0;
      const seconds = Math.ceil(ms / 1000);
      if (seconds) timer = setTimeout(render, ms - (seconds - 1) * 1000);
      const playing = !!attempt && seconds > 0 && pausedId !== attempt.id;
      const changed = byId('voucher').hidden && voucher;
      document.body.classList.toggle('live-playing', playing);
      byId('playbar').hidden = byId('play').hidden = !playing;
      byId('offer').hidden = playing || !!voucher;
      byId('voucher').hidden = !voucher;
      if (!playing) stopGame();
      if (!voucher) clearCode();
      enable(enabled);
      if (playing) {
        exit.disabled = false;
        text(byId('play-time'), timeLeft(seconds) + ' left');
        play(attempt, state.campaignId);
      } else if (voucher) {
        showVoucher(voucher, seconds);
        if (changed) title.focus();
      } else {
        text(byId('reward'), state.rewardLei + ' lei');
        text(start, attempt ? 'Resume Simon BP' : 'Play Simon BP');
        text(byId('places'), `${state.available} ${state.available === 1 ? 'place' : 'places'} available`);
        const queue = state.count === null ? 'Data unavailable' :
          offer.rehearsal ? `${state.count} synthetic at Live Kiosk` : `${state.count} detected at Live Kiosk`;
        text(byId('offer-status'), `${campaignStatus[state.status]} · ${queue}`);
        const held = seconds ? `Resume your game · ${timeLeft(seconds)} left` : 'Time’s up. Checking places…';
        text(objective, attempt ? held : instructions);
      }
    }

    function receive(next) {
      if (offer && next.state.campaignId !== offer.state.campaignId) {
        pausedId = null;
        text(result, '');
      } else if (offer?.attempt && !next.attempt && !next.voucher && next.state.serverNow >= offer.attempt.expiresAt) {
        text(result, 'Time’s up. Try again if a place opens.');
      } else if (uncertain) {
        if (next.attempt && next.attempt.id === pausedId) text(result, 'Your place is still held. Resume to try again.');
        else text(result, next.attempt || next.voucher ? '' : 'No active play or voucher. Try again if a place opens.');
      }
      if (next.state.available && result.dataset.reason === 'unavailable') {
        text(result, '');
        delete result.dataset.reason;
      }
      uncertain = false;
      offer = next;
      serverOffset = next.state.serverNow - performance.now();
      render();
    }
    function pending(path) {
      if (path === 'start') text(result, 'Reserving a place…');
      else {
        pausedId = offer.attempt.id;
        clearTimeout(timer);
        exit.disabled = true;
        text(game, 'Checking your answer…');
      }
    }
    function settle(path, data, failure) {
      if (data) {
        text(result, '');
        offer.attempt = data.attempt || null;
        offer.voucher = data.voucher || null;
        pausedId = null;
      } else {
        const reasons = {
          unavailable:'No place available. Check again in a moment.', in_progress:'Your game is already reserved.',
          incorrect:'Incorrect sequence. Try again if a place is available.', stale_attempt:'This play has ended. Check for a new place.',
          forbidden:'Session unavailable. Allow cookies and reopen the fan link.', invalid_request:'Invalid play. Reopen the fan link.'
        };
        uncertain = !failure;
        result.dataset.reason = failure || '';
        text(result, failure ? reasons[failure] || 'Play not accepted.' : unknown);
        if (failure === 'incorrect' || failure === 'stale_attempt') offer.attempt = null;
      }
      render();
      if (!data) result.focus();
    }
    function close() {
      clearTimeout(timer);
      stopGame();
      clearCode();
    }
    return {enable, receive, pending, settle, close};
  }

  function merchantPage() {
    const key = byId('pair-key'), code = byId('code'), pairing = byId('pairing');
    const pair = byId('pair'), redeem = byId('redeem');
    const paired = byId('pair-result'), redemption = byId('redemption');
    let submittedCode;
    function message(node, value, success = false) {
      node.classList.toggle('live-success', success);
      text(node, value);
    }
    function prefill() {
      if (!location.hash) return;
      const params = new URLSearchParams(location.hash.slice(1));
      history.replaceState(null, '', location.pathname);
      if (params.has('code')) {
        code.value = params.get('code');
        message(redemption, 'Check the code, then select Redeem.');
      }
      if (params.has('pair')) {
        key.value = params.get('pair');
        pairing.open = true;
        message(paired, 'Key received. Select Pair merchant to confirm.');
      }
    }
    prefill();
    addEventListener('hashchange', prefill);
    code.addEventListener('input', () => message(redemption, ''));
    key.addEventListener('input', () => message(paired, ''));
    byId('pair-form').addEventListener('submit', event => {
      event.preventDefault();
      if (!pair.disabled) send('pair', {key:key.value.trim()});
    });
    byId('redeem-form').addEventListener('submit', event => {
      event.preventDefault();
      if (!redeem.disabled) send('redeem', {code:code.value.trim().toUpperCase()});
    });

    function enable(value) { pair.disabled = redeem.disabled = !value; }
    function receive({state}) {
      text(byId('campaign-status'), `${state.rewardLei} lei demo voucher · ${campaignStatus[state.status]}`);
    }
    function pending(path) {
      code.readOnly = key.readOnly = true;
      if (path === 'pair') message(paired, 'Pairing…');
      else {
        submittedCode = code.value;
        message(redemption, 'Checking code…');
      }
    }
    function settle(path, data, failure) {
      code.readOnly = key.readOnly = false;
      if (path === 'pair') {
        if (data?.paired) {
          key.value = '';
          pairing.open = false;
          message(paired, 'Browser paired. Check the code before redeeming.', true);
          message(redemption, '');
          code.focus();
        } else message(paired, failure ? 'Pairing refused. Check the private key with the organizer.' : unknown);
        return;
      }
      // A second camera scan can change the fragment even while the input is read-only.
      const previous = code.value !== submittedCode ? 'Previous code: ' : '';
      if (data?.status === 'redeemed') {
        message(redemption, `${previous}Redeemed · ${data.rewardLei} lei confirmed at ${new Date(data.redeemedAt).toLocaleTimeString()}.`, true);
        return;
      }
      const reasons = {
        already_redeemed:'Already redeemed. Do not accept this code again.', expired:'Expired. This voucher is no longer valid.',
        unknown_code:'Unknown code. Check the voucher.', forbidden:'Not paired. Pair this browser, then check the code again.',
        invalid_request:'Enter a voucher code.'
      };
      message(redemption, previous + (failure ? reasons[failure] || 'Redemption refused.' : unknown));
      if (failure === 'forbidden') {
        message(paired, '');
        pairing.open = true;
        key.focus();
      }
    }
    return {enable, receive, pending, settle, close() { key.value = ''; }};
  }
})();
