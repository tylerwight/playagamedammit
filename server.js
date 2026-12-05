// Let's Play A Game Dammit - server
//
// Everything lives in memory (lobbies, votes, timers). On Cloud Run deploy with a
// single instance so every player talks to the same server, and a long request
// timeout so live updates are not cut off often (browsers reconnect automatically):
//   gcloud run deploy ... --max-instances=1 --timeout=3600
//
// Env vars:
//   STEAM_API_KEY   required, https://steamcommunity.com/dev/apikey
//   PORT            set by Cloud Run (defaults to 8080)
//   SESSION_SECRET  optional, signs the login cookie (derived from STEAM_API_KEY if unset)
//   BASE_URL        optional, e.g. https://lpagd.example.com (detected from the request if unset)
//   PLAY_MINUTES    optional, length of a round (default 20)

import dotenv from 'dotenv';
import express from 'express';
import crypto from 'crypto';
import path from 'path';
import fetch from 'node-fetch';
import SteamAuth from 'node-steam-openid';
import cookieSession from 'cookie-session';
import { fileURLToPath } from 'url';

dotenv.config();

const PORT = process.env.PORT || 8080;
const STEAM_API_KEY = process.env.STEAM_API_KEY;
const SESSION_SECRET = process.env.SESSION_SECRET ||
  crypto.createHash('sha256').update('lpagd:' + (STEAM_API_KEY || crypto.randomUUID())).digest('hex');
const PLAY_MS = (Number(process.env.PLAY_MINUTES) || 20) * 60 * 1000;
const MAX_PLAYERS = 16;
const VETO_RECHARGE_GAMES = 4;      // fully played games before a used veto comes back
const LEAVE_GRACE_MS = 90 * 1000;    // how long a disconnected player keeps their seat
const LOBBY_IDLE_MS = 60 * 60 * 1000; // empty lobbies are deleted after this

const app = express();
app.set('trust proxy', true);         // Cloud Run terminates HTTPS in front of us
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), 'public')));

class UserError extends Error {
  constructor(message, status = 400, code) { super(message); this.status = status; this.code = code; }
}
const wrap = fn => (req, res) => fn(req, res).catch(err => {
  if (!(err instanceof UserError)) console.error(err);
  res.status(err.status || 500).json({ error: err instanceof UserError ? err.message : 'Something went wrong.', code: err.code });
});

/* ---------------- Steam Web API ---------------- */

async function steamApi(endpoint, params) {
  if (!STEAM_API_KEY) throw new UserError('The server is missing its STEAM_API_KEY.', 500);
  const url = `https://api.steampowered.com/${endpoint}?` + new URLSearchParams({ key: STEAM_API_KEY, ...params });
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Steam API ${endpoint} returned ${res.status}`);
  return res.json();
}

async function fetchOwnedGames(steamId) {
  const data = await steamApi('IPlayerService/GetOwnedGames/v1/', {
    steamid: steamId, include_appinfo: 'true', include_played_free_games: 'true',
  });
  return (data.response?.games || []).map(g => ({ appid: g.appid, name: g.name }));
}

async function fetchProfile(steamId) {
  const data = await steamApi('ISteamUser/GetPlayerSummaries/v2/', { steamids: steamId });
  const p = data.response?.players?.[0];
  return p ? { name: p.personaname, avatar: p.avatarmedium } : {};
}

// Accepts a SteamID64, a profile URL, or a custom URL name.
async function resolveSteamId(input) {
  const text = String(input).trim();
  let m = text.match(/(?:^|profiles\/)(\d{17})\b/);
  if (m) return m[1];
  m = text.match(/\/id\/([^/?#]+)/) || text.match(/^([\w-]{2,32})$/);
  if (m) {
    const data = await steamApi('ISteamUser/ResolveVanityURL/v1/', { vanityurl: m[1] });
    if (data.response?.success === 1) return data.response.steamid;
  }
  throw new UserError(`Couldn't find a Steam account for "${text.slice(0, 60)}".`);
}

const appNames = new Map();
async function fetchAppName(appid) {
  if (appNames.has(appid)) return appNames.get(appid);
  try {
    const res = await fetch(`https://store.steampowered.com/api/appdetails?appids=${appid}&filters=basic`);
    const name = (await res.json())?.[appid]?.data?.name || null;
    if (name) appNames.set(appid, name);
    return name;
  } catch { return null; }
}

/* ---------------- Game lists ---------------- */

const normName = s => String(s).toLowerCase().replace(/[™®©]/g, '').replace(/[^a-z0-9]+/g, '');
const gameKey = g => g.appid ? `a${g.appid}` : `n${normName(g.name)}`;

// Understands the JSON from store.steampowered.com/dynamicstore/userdata/,
// GetOwnedGames JSON, or plain text with one game name / app ID / store URL per line.
function parseGameList(text) {
  text = String(text || '').trim();
  try {
    const json = JSON.parse(text);
    const list = json.rgOwnedApps || json.response?.games || json.games || json;
    if (Array.isArray(list)) {
      return list.map(g => typeof g === 'object'
        ? { appid: Number(g.appid) || null, name: g.name || null }
        : { appid: Number(g) || null, name: Number(g) ? null : String(g) })
        .filter(g => g.appid || g.name).slice(0, 50000);
    }
  } catch { /* not JSON, treat as lines */ }
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(0, 50000).map(line => {
    const m = line.match(/^(\d{1,9})$/) || line.match(/\/app\/(\d+)/);
    return m ? { appid: Number(m[1]), name: null } : { appid: null, name: line.slice(0, 200) };
  }).filter(g => g.appid || normName(g.name));
}

// Games every list has in common. Matches on app ID, or on name when an ID is missing.
function commonGames(lists) {
  if (!lists.length) return [];
  let common = lists[0];
  for (const list of lists.slice(1)) {
    const byId = new Map(), byName = new Map();
    for (const g of list) {
      if (g.appid) byId.set(g.appid, g);
      if (g.name) byName.set(normName(g.name), g);
    }
    common = common.flatMap(g => {
      const match = (g.appid && byId.get(g.appid)) || (g.name && byName.get(normName(g.name)));
      return match ? [{ appid: g.appid || match.appid, name: g.name || match.name }] : [];
    });
  }
  const seen = new Set();
  return common.filter(g => !seen.has(gameKey(g)) && seen.add(gameKey(g)));
}

/* ---------------- Steam login ---------------- */

// node-steam-openid does the OpenID handshake with Steam; cookie-session keeps
// the signed-in user in a signed cookie, so no session store is needed.
app.use(cookieSession({
  name: 'lpagd_session', keys: [SESSION_SECRET], maxAge: 30 * 24 * 3600 * 1000, sameSite: 'lax', httpOnly: true,
}));
app.use((req, res, next) => { req.sessionOptions.secure = req.secure; next(); });

const baseUrl = req => process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
const safeNext = next => (typeof next === 'string' && /^\/(?!\/)/.test(next) ? next : '/');
const steamAuths = new Map();
function steamAuth(req) {
  const base = baseUrl(req);
  if (!steamAuths.has(base)) {
    steamAuths.set(base, new SteamAuth({ realm: base, returnUrl: `${base}/auth/steam/return`, apiKey: STEAM_API_KEY }));
  }
  return steamAuths.get(base);
}
const sessionSteamId = req => req.session?.user?.steamId || null;

app.get('/auth/steam', wrap(async (req, res) => {
  req.session.next = safeNext(req.query.next);
  res.redirect(await steamAuth(req).getRedirectUrl());
}));

app.get('/auth/steam/return', async (req, res) => {
  const next = safeNext(req.session.next);
  req.session.next = null;
  try {
    const user = await steamAuth(req).authenticate(req);
    req.session.user = { steamId: user.steamid, name: user.username, avatar: user.avatar.medium };
    res.redirect(next);
  } catch (err) {
    console.error('Steam login failed:', err?.message || err);
    res.redirect(next + (next.includes('?') ? '&' : '?') + 'login=failed');
  }
});

app.get('/auth/logout', (req, res) => {
  req.session = null;
  res.redirect('/');
});

app.get('/api/me', (req, res) => res.json(req.session?.user || null));

/* ---------------- Lobbies ---------------- */

const lobbies = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newId = () => crypto.randomBytes(6).toString('base64url');

function getLobby(code) {
  const lobby = lobbies.get(String(code).toUpperCase());
  if (!lobby) throw new UserError('That lobby does not exist (or has closed).', 404);
  return lobby;
}

const voters = lobby => lobby.members.filter(m => !m.local);
const pool = lobby => lobby.common.filter(g => !lobby.excluded.has(gameKey(g)));

function view(lobby, clientId) {
  const me = lobby.members.find(m => m.clientId === clientId);
  return {
    code: lobby.code,
    phase: lobby.phase,
    now: Date.now(),
    playMinutes: PLAY_MS / 60000,
    vetoRecharge: VETO_RECHARGE_GAMES,
    you: me?.id || null,
    isHost: lobby.hostClientId === clientId,
    members: lobby.members.map(m => ({
      id: m.id, name: m.name, avatar: m.avatar, gameCount: m.games.length, local: m.local,
      online: m.local || m.online, host: !m.local && m.clientId === lobby.hostClientId,
    })),
    commonCount: lobby.common.length,
    remaining: pool(lobby).length,
    game: lobby.game,
    endsAt: lobby.endsAt,
    round: lobby.round,
    votes: { yes: lobby.votes.size, needed: voters(lobby).length, mine: lobby.votes.has(clientId) },
    // Only you see your own veto status, so nobody can work out who used theirs
    veto: me && !me.local ? { available: me.veto, gamesLeft: VETO_RECHARGE_GAMES - me.vetoGames } : null,
    notice: lobby.notice,
  };
}

function broadcast(lobby) {
  lobby.lastActive = Date.now();
  for (const [clientId, conns] of lobby.conns) {
    const data = `data: ${JSON.stringify(view(lobby, clientId))}\n\n`;
    for (const res of conns) res.write(data);
  }
}

const setNotice = (lobby, text) => { lobby.notice = text ? { id: newId(), text } : null; };

function setPhase(lobby, phase) {
  clearTimeout(lobby.timer);
  lobby.phase = phase;
  lobby.votes.clear();
}

function roll(lobby, notice) {
  setPhase(lobby, 'roll');
  setNotice(lobby, notice);
  const games = pool(lobby);
  if (!games.length) {
    lobby.phase = 'empty';
    lobby.game = null;
    return;
  }
  const pick = games[Math.floor(Math.random() * games.length)];
  lobby.game = { ...pick };
  lobby.round = 1;
  lobby.gameFinished = false;
  if (!pick.name && pick.appid) {
    fetchAppName(pick.appid).then(name => {
      if (name && lobby.game?.appid === pick.appid) { lobby.game.name = name; broadcast(lobby); }
    });
  }
}

function startPlay(lobby) {
  setPhase(lobby, 'play');
  setNotice(lobby, null);
  lobby.endsAt = Date.now() + PLAY_MS;
  lobby.timer = setTimeout(() => {
    setPhase(lobby, 'continue');
    if (!lobby.gameFinished) {
      // A game counts once toward veto recharge, however many extra rounds it gets
      lobby.gameFinished = true;
      for (const m of voters(lobby)) {
        if (!m.veto && ++m.vetoGames >= VETO_RECHARGE_GAMES) { m.veto = true; m.vetoGames = 0; }
      }
    }
    broadcast(lobby);
  }, PLAY_MS);
}

// roll (supports X players?) -> veto (anyone want to veto?) -> play
// continue (another round?) -> play
function checkVotes(lobby) {
  if (!['roll', 'veto', 'continue'].includes(lobby.phase)) return;
  const needed = voters(lobby);
  if (!needed.length || !needed.every(m => lobby.votes.has(m.clientId))) return;
  if (lobby.phase === 'roll' && needed.some(m => m.veto)) {
    // Everyone, veto or not, has to answer the veto prompt, so nobody can tell who has one
    setPhase(lobby, 'veto');
    return;
  }
  if (lobby.phase === 'continue') lobby.round++;
  startPlay(lobby);
}

function useVeto(lobby, member) {
  if (lobby.phase !== 'veto') throw new UserError('You can only veto a game right after it is picked.');
  if (!member.veto) throw new UserError('You have already used your veto.');
  member.veto = false;
  member.vetoGames = 0;
  lobby.excluded.add(gameKey(lobby.game));
  roll(lobby, 'Someone used their veto! Rolled a new game.');
}

function vote(lobby, clientId, yes) {
  if (!['roll', 'veto', 'continue'].includes(lobby.phase)) throw new UserError('There is nothing to vote on right now.');
  if (lobby.phase === 'veto' && !yes) throw new UserError('Use the veto button to veto.');
  if (yes) {
    lobby.votes.add(clientId);
    checkVotes(lobby);
  } else {
    // One "no" is enough to move on
    lobby.excluded.add(gameKey(lobby.game));
    roll(lobby, lobby.phase === 'roll'
      ? 'Someone said that one doesn\'t work. Rolled a new game.'
      : 'Someone voted to move on. Rolled a new game.');
  }
}

function membersChanged(lobby) {
  lobby.common = commonGames(lobby.members.map(m => m.games));
  checkVotes(lobby);
}

function removeMember(lobby, member) {
  clearTimeout(member.leaveTimer);
  lobby.members = lobby.members.filter(m => m !== member);
  lobby.votes.delete(member.clientId);
  if (!member.local && member.clientId === lobby.hostClientId) {
    lobby.hostClientId = voters(lobby)[0]?.clientId || null;
  }
  membersChanged(lobby);
}

async function buildPlayer(req, body, fallbackName, useLogin) {
  const loginId = useLogin ? sessionSteamId(req) : null;
  let steamId = loginId, games;
  if (body.list) {
    games = parseGameList(body.list);
    if (!games.length) throw new UserError('Couldn\'t find any games in that list.');
  } else {
    if (body.steamId) steamId = await resolveSteamId(body.steamId);
    if (!steamId) throw new UserError('Sign in with Steam, enter a Steam ID, or paste a game list.');
    games = await fetchOwnedGames(steamId);
    if (!games.length) {
      throw new UserError('Steam returned no games for that account. Its "Game details" are probably private: set them to Public in Steam\'s privacy settings, or paste a game list instead.', 400, 'private');
    }
  }
  const profile = steamId ? await fetchProfile(steamId).catch(() => ({})) : {};
  const name = String(body.name || '').trim().slice(0, 32) || profile.name || fallbackName;
  return { id: newId(), name, avatar: profile.avatar || null, games };
}

const validClientId = id => typeof id === 'string' && /^[\w-]{8,64}$/.test(id);

app.post('/api/lobbies', wrap(async (req, res) => {
  if (!validClientId(req.body.clientId)) throw new UserError('Missing client id.');
  let code;
  do {
    code = Array.from(crypto.randomBytes(5), b => CODE_CHARS[b % CODE_CHARS.length]).join('');
  } while (lobbies.has(code));
  lobbies.set(code, {
    code, hostClientId: req.body.clientId, members: [], phase: 'lobby', game: null, endsAt: null,
    round: 0, votes: new Set(), excluded: new Set(), common: [], notice: null, timer: null,
    conns: new Map(), lastActive: Date.now(),
  });
  res.json({ code });
}));

app.get('/api/lobbies/:code', wrap(async (req, res) => {
  res.json({ code: getLobby(req.params.code).code });
}));

// Live updates: the full lobby state is pushed whenever anything changes
app.get('/api/lobbies/:code/events', wrap(async (req, res) => {
  const lobby = getLobby(req.params.code);
  const { clientId } = req.query;
  if (!validClientId(clientId)) throw new UserError('Missing client id.');

  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  if (!lobby.conns.has(clientId)) lobby.conns.set(clientId, new Set());
  lobby.conns.get(clientId).add(res);

  const member = () => lobby.members.find(m => m.clientId === clientId);
  if (member()) { clearTimeout(member().leaveTimer); member().online = true; }
  broadcast(lobby);

  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(ping);
    const conns = lobby.conns.get(clientId);
    conns?.delete(res);
    if (conns?.size) return;
    lobby.conns.delete(clientId);
    const m = member();
    if (m) {
      m.online = false;
      m.leaveTimer = setTimeout(() => { removeMember(lobby, m); broadcast(lobby); }, LEAVE_GRACE_MS);
    }
    broadcast(lobby);
  });
}));

app.post('/api/lobbies/:code/:action', wrap(async (req, res) => {
  const lobby = getLobby(req.params.code);
  const { clientId } = req.body;
  if (!validClientId(clientId)) throw new UserError('Missing client id.');
  const me = () => lobby.members.find(m => m.clientId === clientId);
  const requireHost = () => {
    if (lobby.hostClientId !== clientId) throw new UserError('Only the host can do that.', 403);
  };
  const requireRoom = () => {
    if (lobby.members.length >= MAX_PLAYERS) throw new UserError(`Lobbies are limited to ${MAX_PLAYERS} players.`);
  };

  switch (req.params.action) {
    case 'join': {
      if (me()) break;
      requireRoom();
      const player = await buildPlayer(req, req.body, `Player ${lobby.members.length + 1}`, true);
      if (me()) break; // double click while we were waiting on Steam
      lobby.members.push({ ...player, clientId, local: false, online: lobby.conns.has(clientId), veto: true, vetoGames: 0 });
      if (!lobby.hostClientId) lobby.hostClientId = clientId;
      membersChanged(lobby);
      break;
    }
    case 'local': { // a player without their own device; the host votes for them
      requireHost();
      requireRoom();
      const player = await buildPlayer(req, req.body, `Player ${lobby.members.length + 1}`, false);
      lobby.members.push({ ...player, clientId: null, local: true, online: true });
      membersChanged(lobby);
      break;
    }
    case 'remove': {
      requireHost();
      const target = lobby.members.find(m => m.id === req.body.memberId);
      if (target) removeMember(lobby, target);
      break;
    }
    case 'leave':
      if (me()) removeMember(lobby, me());
      break;
    case 'start':
      requireHost();
      if (!lobby.common.length) throw new UserError('There are no games that everyone owns.');
      lobby.excluded.clear();
      roll(lobby);
      break;
    case 'vote':
      if (!me()) throw new UserError('Join the lobby to vote.');
      vote(lobby, clientId, req.body.yes === true);
      break;
    case 'veto':
      if (!me() || me().local) throw new UserError('Join the lobby to veto.');
      useVeto(lobby, me());
      break;
    case 'reroll':
      requireHost();
      if (lobby.game) lobby.excluded.add(gameKey(lobby.game));
      roll(lobby, 'The host rolled a new game.');
      break;
    case 'lobby':
      requireHost();
      setPhase(lobby, 'lobby');
      setNotice(lobby, null);
      lobby.game = null;
      break;
    default:
      throw new UserError('Unknown action.', 404);
  }
  broadcast(lobby);
  res.json({ ok: true });
}));

// Clean up lobbies nobody is connected to
setInterval(() => {
  for (const [code, lobby] of lobbies) {
    if (!lobby.conns.size && Date.now() - lobby.lastActive > LOBBY_IDLE_MS) {
      clearTimeout(lobby.timer);
      lobby.members.forEach(m => clearTimeout(m.leaveTimer));
      lobbies.delete(code);
    }
  }
}, 5 * 60 * 1000).unref();

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server is running on port ${PORT}`);
});
