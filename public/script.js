// Let's Play A Game Dammit - client
// The server holds all lobby state and pushes it here (Server-Sent Events).
// This file just renders that state and posts actions back.

const $ = sel => document.querySelector(sel);
const $$ = sel => document.querySelectorAll(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// One id per browser tab: it is how the server knows which player you are.
const clientId = sessionStorage.getItem('lpagd.clientId') ||
  (crypto.randomUUID?.() || Math.random().toString(36).slice(2) + Date.now().toString(36));
sessionStorage.setItem('lpagd.clientId', clientId);

let me = null;          // signed-in Steam user, or null
let lobbyCode = null;
let state = null;       // latest lobby state from the server
let events = null;      // EventSource
let clockOffset = 0;    // server time minus local time
let autoJoinTried = false;
let lastNoticeId = null;

/* ---------------- Helpers ---------------- */

async function api(url, body) {
  const res = await fetch(url, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong.'), { code: data.code });
  return data;
}

const act = (action, body = {}) =>
  api(`/api/lobbies/${lobbyCode}/${action}`, body).catch(err => { toast(err.message); throw err; });

function show(id) {
  for (const s of $$('main > section')) s.hidden = s.id !== id;
}

let toastTimer;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

const avatar = m => m.avatar
  ? `<img class="avatar" src="${esc(m.avatar)}" alt="">`
  : `<span class="avatar">${esc((m.name || '?')[0].toUpperCase())}</span>`;

const fmtTime = ms => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

// Remember Steam IDs typed before, offered as suggestions next time
const savedIds = () => JSON.parse(localStorage.getItem('lpagd.steamIds') || '[]');
function saveId(id) {
  const ids = [id, ...savedIds().filter(x => x !== id)].slice(0, 10);
  localStorage.setItem('lpagd.steamIds', JSON.stringify(ids));
  renderSavedIds();
}
function renderSavedIds() {
  $('#savedIds').innerHTML = savedIds().map(id => `<option value="${esc(id)}">`).join('');
}

/* ---------------- Player form (no-login join / add local player) ---------------- */

function mountPlayerForm(slot, { submitLabel, onSubmit }) {
  const form = $('#playerFormTpl').content.firstElementChild.cloneNode(true);
  form.querySelector('button[type=submit]').textContent = submitLabel;
  const error = form.querySelector('.error');

  form.addEventListener('change', e => {
    if (e.target.name !== 'src') return;
    form.querySelectorAll('[data-src]').forEach(el => { el.hidden = el.dataset.src !== e.target.value; });
  });

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const src = form.src.value;
    const body = { name: form.name.value.trim() };
    if (src === 'steamId') body.steamId = form.steamId.value.trim();
    else body.list = form.list.value;
    if (!body.steamId && !body.list) { error.textContent = 'Enter a Steam ID or paste a game list.'; return; }

    const button = form.querySelector('button[type=submit]');
    button.disabled = true;
    error.textContent = '';
    try {
      await onSubmit(body);
      if (body.steamId) saveId(body.steamId);
      form.reset();
      form.querySelectorAll('[data-src]').forEach(el => { el.hidden = el.dataset.src !== 'steamId'; });
    } catch (err) {
      error.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  });

  slot.replaceChildren(form);
  return form;
}

/* ---------------- Home ---------------- */

function renderAccount() {
  $('#account').innerHTML = me
    ? `<div class="account">${avatar(me)}<div><div class="muted small">Signed in as</div><b>${esc(me.name)}</b></div>
       <a class="btn link" href="/auth/logout">Sign out</a></div>`
    : `<a class="btn steam block" href="/auth/steam?next=${encodeURIComponent(location.pathname + location.search)}">Sign in with Steam</a>
       <p class="muted small center">Recommended. No need to look up your Steam ID.</p>`;
}

function goHome(message) {
  events?.close();
  events = null;
  state = null;
  lobbyCode = null;
  document.title = 'LPAGD';
  if (location.pathname + location.search !== '/') history.pushState(null, '', '/');
  renderAccount();
  $('#homeError').textContent = message || '';
  show('home');
}

$('#createBtn').addEventListener('click', async () => {
  try {
    const { code } = await api('/api/lobbies', {});
    openLobby(code);
  } catch (err) {
    $('#homeError').textContent = err.message;
  }
});

$('#joinForm').addEventListener('submit', e => {
  e.preventDefault();
  const code = $('#joinCode').value.trim().toUpperCase();
  if (code) openLobby(code);
});

/* ---------------- Lobby connection ---------------- */

async function openLobby(code) {
  code = code.toUpperCase();
  try {
    await api(`/api/lobbies/${encodeURIComponent(code)}`);
  } catch (err) {
    return goHome(err.message);
  }
  lobbyCode = code;
  autoJoinTried = false;
  if (new URLSearchParams(location.search).get('lobby') !== code) history.pushState(null, '', `/?lobby=${code}`);
  connect();
}

function connect() {
  events?.close();
  events = new EventSource(`/api/lobbies/${lobbyCode}/events?clientId=${encodeURIComponent(clientId)}`);
  events.onmessage = e => {
    const next = JSON.parse(e.data);
    clockOffset = next.now - Date.now();
    const prev = state;
    state = next;
    render(prev);
  };
  events.onerror = () => {
    if (events.readyState !== EventSource.CLOSED) return; // the browser is already retrying
    // The server refused the stream: the lobby may be gone (e.g. after a server restart)
    api(`/api/lobbies/${lobbyCode}`)
      .then(() => setTimeout(connect, 2000))
      .catch(() => goHome('That lobby has closed.'));
  };
}

async function leave() {
  await act('leave').catch(() => {});
  goHome();
}
$('#leaveBtn').addEventListener('click', leave);
$('#leaveBtn2').addEventListener('click', leave);

$('#copyBtn').addEventListener('click', async () => {
  const link = `${location.origin}/?lobby=${lobbyCode}`;
  try {
    await navigator.clipboard.writeText(link);
    toast('Invite link copied');
  } catch {
    prompt('Copy this link:', link);
  }
});

// Buttons with data-act="action" (votes, start, reroll...) post that action.
// data-confirm="question" asks first.
document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (el && (!el.dataset.confirm || confirm(el.dataset.confirm))) {
    const { act: action, yes, member } = el.dataset;
    act(action, { yes: yes === undefined ? undefined : yes === 'true', memberId: member }).catch(() => {});
  }
  if (e.target.closest('[data-nav=home]')) goHome();
});

/* ---------------- Rendering ---------------- */

function render(prev) {
  document.body.classList.toggle('is-host', state.isHost);
  $$('.lobby-code-inline').forEach(el => { el.textContent = state.code; });

  if (!state.you) return renderJoin(prev);
  if (state.phase === 'lobby') return renderLobby();
  renderGame(prev);
}

function renderJoin(prev) {
  // You were in this lobby and got removed (or timed out)
  if (prev?.you) toast('You are no longer in the lobby.');

  if (me) {
    $('#joinMain').innerHTML = `<div class="account">${avatar(me)}<b>${esc(me.name)}</b></div>
      <button class="btn primary block" id="joinSteamBtn">Join as ${esc(me.name)}</button>
      <p class="error" id="joinError"></p>`;
    $('#joinSteamBtn').onclick = joinWithSteam;
    if (!autoJoinTried) { autoJoinTried = true; joinWithSteam(); }
  } else {
    $('#joinMain').innerHTML = `<a class="btn steam block" href="/auth/steam?next=${encodeURIComponent('/?lobby=' + state.code)}">Sign in with Steam</a>
      <p class="muted small center">You'll come straight back here.</p>`;
  }
  if (!$('#joinAlt .player-form')) {
    mountPlayerForm($('#joinAlt .slot'), { submitLabel: 'Join', onSubmit: body => api(`/api/lobbies/${lobbyCode}/join`, body) });
  }
  $('#joinAlt summary').textContent = me ? 'Use a different Steam ID or a game list' : 'Join without signing in';
  show('join');
}

async function joinWithSteam() {
  const button = $('#joinSteamBtn');
  button.disabled = true;
  try {
    await api(`/api/lobbies/${lobbyCode}/join`, {});
  } catch (err) {
    $('#joinError').textContent = err.message;
    if (err.code === 'private') {
      // Library is private: offer the paste-a-list option right away
      $('#joinAlt').open = true;
      $('#joinAlt input[value=list]').click();
    }
  } finally {
    button.disabled = false;
  }
}

function memberItem(m, removable) {
  const tags = [
    m.host && '<span class="tag">host</span>',
    m.id === state.you && '<span class="tag you">you</span>',
    m.local && '<span class="tag">local</span>',
    !m.online && '<span class="tag off">reconnecting…</span>',
  ].filter(Boolean).join('');
  return `<li>${avatar(m)}<div class="who"><b>${esc(m.name)}</b>${tags}<div class="muted small">${m.gameCount.toLocaleString()} games</div></div>
    ${removable && m.id !== state.you ? `<button class="icon-btn" data-act="remove" data-member="${esc(m.id)}" title="Remove">✕</button>` : ''}</li>`;
}

function renderLobby() {
  const n = state.members.length;
  $('#playerCount').textContent = `(${n})`;
  $('#players').innerHTML = state.members.map(m => memberItem(m, state.isHost)).join('');
  $('#commonInfo').innerHTML = n < 2
    ? `<b>${state.commonCount.toLocaleString()}</b> games<span class="muted small">Invite friends with the code above</span>`
    : `<b>${state.commonCount.toLocaleString()}</b> games everyone owns`;
  $('[data-act=start]').disabled = !state.commonCount;

  if (!$('#addLocal .player-form')) {
    mountPlayerForm($('#addLocal .slot'), {
      submitLabel: 'Add player',
      onSubmit: body => api(`/api/lobbies/${lobbyCode}/local`, body),
    });
  }
  document.title = `Lobby ${state.code} · LPAGD`;
  show('lobby');
}

function renderGame(prev) {
  const { game, phase, votes } = state;
  const n = state.members.length;
  $('#gamePlayers').textContent = `${n} player${n === 1 ? '' : 's'}`;
  const { veto } = state;
  $('#vetoStatus').textContent = !veto ? ''
    : veto.available ? 'Your veto: ready'
    : `Your veto: back in ${veto.gamesLeft} game${veto.gamesLeft === 1 ? '' : 's'}`;
  $('#vetoStatus').classList.toggle('ready', !!veto?.available);

  // Things everyone should see: a veto, a "no" vote, a host reroll
  const banner = $('#noticeBanner');
  banner.hidden = !state.notice;
  if (state.notice && state.notice.id !== lastNoticeId) {
    lastNoticeId = state.notice.id;
    banner.textContent = state.notice.text;
    banner.classList.remove('flash');
    void banner.offsetWidth; // restart the animation
    banner.classList.add('flash');
  }

  $('#gameMembers').innerHTML = state.members.map(m =>
    `<li title="${esc(m.name)}">${avatar(m)}<span>${esc(m.name)}</span></li>`).join('');

  $('#gameCard').hidden = !game;
  if (game) {
    const img = game.appid ? `https://cdn.cloudflare.steamstatic.com/steam/apps/${game.appid}/header.jpg` : '';
    if ($('#gameImg').dataset.src !== img) {
      $('#gameImg').dataset.src = img;
      $('#gameImg').hidden = !img;
      if (img) $('#gameImg').src = img;
    }
    $('#gameName').textContent = game.name || `App ${game.appid}`;
    $('#gameLink').href = game.appid
      ? `https://store.steampowered.com/app/${game.appid}`
      : `https://store.steampowered.com/search/?term=${encodeURIComponent(game.name)}`;
    $('#gameLink').hidden = false;
  }

  const tally = `<p class="tally">${votes.yes} of ${votes.needed} voted yes</p>`;
  const voteButtons = votes.mine
    ? `<p class="muted">You voted yes. Waiting for everyone else…</p>`
    : `<div class="vote"><button class="btn primary big" data-act="vote" data-yes="true">Yes</button>
       <button class="btn ghost big" data-act="vote" data-yes="false">No</button></div>`;

  let html = '';
  if (phase === 'roll') {
    html = `<h3>Does this game support ${n} player${n === 1 ? '' : 's'}?</h3>
      <p class="muted small">Check the store page. One "no" rolls a new game. Votes are anonymous.</p>
      ${voteButtons}${tally}`;
  } else if (phase === 'veto') {
    let choice;
    if (votes.mine) {
      choice = `<p class="muted">Waiting for everyone else…</p>`;
    } else if (veto?.available) {
      choice = `<div class="vote"><button class="btn veto big" data-act="veto"
          data-confirm="Use your veto on this game? You get it back after ${state.vetoRecharge} fully played games.">Veto it</button>
        <button class="btn primary big" data-act="vote" data-yes="true">Let's play</button></div>`;
    } else {
      // Players without a veto get the same prompt, so nobody can tell who has one
      choice = `<p class="muted small">You don't have a veto right now (back in ${veto?.gamesLeft ?? '?'} game${veto?.gamesLeft === 1 ? '' : 's'}).</p>
        <div class="vote"><button class="btn primary big" data-act="vote" data-yes="true">Let's play</button></div>`;
    }
    html = `<h3>Last chance: veto this game?</h3>
      <p class="muted small">Everyone has 1 veto. It's anonymous and skips this game. It comes back after ${state.vetoRecharge} fully played games.</p>
      ${choice}<p class="tally">${votes.yes} of ${votes.needed} ready</p>`;
  } else if (phase === 'play') {
    html = `<p class="eyebrow">${state.round > 1 ? `Round ${state.round} · ` : ''}Everyone play for ${state.playMinutes} minutes</p>
      <div class="timer" id="timer">${fmtTime(state.endsAt - Date.now() - clockOffset)}</div>
      <p class="muted small">You'll vote on whether to keep going when the timer runs out.</p>`;
  } else if (phase === 'continue') {
    html = `<h3>Time's up!</h3>
      <p class="muted small">Play another ${state.playMinutes} minutes? One "no" moves on to a new game. Votes are anonymous.</p>
      ${voteButtons}${tally}`;
  } else if (phase === 'empty') {
    html = `<h3>That's every game you all own.</h3>
      <p class="muted">Nothing left to roll.</p>
      <button class="btn primary host-only" data-act="start">Start over</button>`;
  }
  $('#phaseBox').innerHTML = html;

  if (prev?.phase === 'play' && phase === 'continue') {
    $('#alarmSound').play().catch(() => {});
  }
  if (phase !== 'play') document.title = `${game?.name || 'Lobby ' + state.code} · LPAGD`;
  show('game');
}

// Countdown tick
setInterval(() => {
  if (state?.phase !== 'play') return;
  const left = fmtTime(state.endsAt - Date.now() - clockOffset);
  const el = $('#timer');
  if (el) el.textContent = left;
  document.title = `${left} · ${state.game?.name || 'LPAGD'}`;
}, 250);

/* ---------------- Start ---------------- */

async function init() {
  renderSavedIds();
  me = await api('/api/me').catch(() => null);
  const params = new URLSearchParams(location.search);
  if (params.get('login') === 'failed') toast('Steam sign-in failed. Please try again.');
  const code = params.get('lobby');
  if (code) openLobby(code);
  else goHome();
}

window.addEventListener('popstate', () => {
  const code = new URLSearchParams(location.search).get('lobby');
  if (code && code !== lobbyCode) openLobby(code);
  else if (!code && lobbyCode) goHome();
});

init();
