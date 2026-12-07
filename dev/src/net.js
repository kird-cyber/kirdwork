// ============================================================== ROOM PROTOCOL (no DOM)
// One room = one topic tree on the relay broker:  kwpg/v1/<CODE>/
//   room        retained · lobby/game state, written only by the host (ver increases on every change)
//   p/<id>      retained · presence {id,nick,on}; the broker writes {on:0} itself if a device drops (last will)
//   req         player -> host requests (join / team / tank / leave)
//   cmd         host -> players (kick / resync)
//   g/<gid>/in    TurnInputs (first one per turn number wins — the broker gives every device the same order)
//   g/<gid>/log   retained · every accepted TurnInput so far (late joiners and reconnects rebuild from it)
//   g/<gid>/live  the active player's partial turn (moves so far, aim, power) for spectators
//   g/<gid>/hash  per-turn state hash from each device; the host compares
const NET_PREFIX = 'kwpg/v1/';
const CODE_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function genCode(n) { let s = ''; for (let i = 0; i < (n || 5); i++) s += CODE_ABC[(Math.random() * CODE_ABC.length) | 0]; return s; }
function genId() { return genCode(10).toLowerCase(); }
function pickable(t) { return t === 'random' || !!CONFIG.tanks[t]; } // K 탱크(히든)도 직접 고를 수 있음 (2026-11, 시연용)
function teamCount(room, team) { return room.players.filter(p => p.team === team).length; }
// a newcomer goes to the smaller of red / blue (the usual two-team game); the third team (green) is filled by moving there,
// or by itself only once red and blue are both full
function autoTeam(room) { const T = CONFIG.turn.teamMax, r = teamCount(room, 'red'), b = teamCount(room, 'blue'); return r >= T && b >= T ? 'green' : r <= b ? 'red' : 'blue'; }
function watchersOf(room) { return (room && room.watchers) || []; } // 관전자: 게임에 참여하지 않고 보기·채팅만

// o: { code, url, myId, nick, tank, create, onChange, onStatus(kind, text), onGame(game), onInput(inp), onLive(live), onLog(log), onCmd(cmd), onKicked }
function createRoomLink(o) {
  const base = NET_PREFIX + o.code + '/';
  const r = {
    code: o.code, myId: o.myId, nick: o.nick, room: null, presence: {}, log: [], gid: null,
    status: 'connecting', mq: null, closed: false, joinSent: 0, kicked: false, hostWatch: 0, dropTimers: {}, hashes: {},
  };
  const cb = (name, ...a) => { if (o[name]) { try { o[name](...a); } catch (e) { console.error(e); } } };
  r.isHost = () => !!(r.room && r.room.host === r.myId);
  // host: put the room up again every 30 s, so a relay server that dropped the retained copy has it back for newcomers
  r.roomBeat = setInterval(() => { if (r.closed) { clearInterval(r.roomBeat); return; } if (r.isHost() && r.mq && r.mq.connected) pub('room', r.room, true); }, 30000);
  r.me = () => r.room && r.room.players.find(p => p.id === r.myId);
  r.meW = () => r.room && watchersOf(r.room).find(p => p.id === r.myId); // I am a spectator in this room
  r.watch = !!o.watch; // join as a spectator
  r.online = id => !!(r.presence[id] && r.presence[id].on);

  // QoS 1 (confirmed by the broker) for everything except the high-rate cosmetic feed
  function pub(sub, obj, retain, qos) { return r.mq && r.mq.publish(base + sub, obj === null ? '' : JSON.stringify(obj), retain, qos === undefined ? 1 : qos); }
  function publishRoom() { r.room.ver++; r.room.t = Date.now(); pub('room', r.room, true); cb('onChange', r.room); }
  r.publishRoom = publishRoom;

  async function connect() {
    if (r.closed) return;
    setStatus('connecting');
    const mq = createMqtt(o.url, {
      clientId: 'pg' + r.myId + Math.floor(Math.random() * 1e6), keepalive: 90,
      will: { topic: base + 'p/' + r.myId, payload: JSON.stringify({ id: r.myId, nick: r.nick, on: 0 }), retain: true },
    });
    r.mq = mq;
    mq.onMessage = onMessage;
    mq.onClose = () => { if (r.closed) return; setStatus('reconnecting'); setTimeout(connect, 1500); };
    try { await mq.ready; } catch (e) {
      if (r.closed) return;
      if (r.status === 'connecting' && !r.everConnected) { setStatus('failed'); return; }
      setStatus('reconnecting'); setTimeout(connect, 2500); return;
    }
    const again = r.everConnected;
    r.everConnected = true;
    mq.subscribe(base + '#');
    // back after a drop: inputs sent meanwhile were missed, ask the others for their logs
    if (again && r.gid) setTimeout(() => { pub('cmd', { type: 'logreq', gid: r.gid, from: r.myId }); setTimeout(flushOutbox, 700); }, 300);
    pub('p/' + r.myId, { id: r.myId, nick: r.nick, on: 1 }, true);
    if (o.create && !r.room) {
      r.room = { ver: 0, host: r.myId, map: 'temple', state: 'lobby', game: null, players: [{ id: r.myId, nick: r.nick, team: 'red', tank: o.tank }] };
      publishRoom();
    }
    setStatus('online');
    // The room normally arrives at once as a retained message. Public relay servers sometimes lose retained messages
    // (2026-12: a listed room could not be entered — "방을 찾지 못했습니다"), so if it has not come, ask the host for it
    // directly a few times before giving up. No answer after ~10 s = wrong or expired link, or the host is gone.
    if (!r.room) {
      for (const ms of [1200, 3500, 6500]) setTimeout(() => { if (!r.room && !r.closed && r.mq && r.mq.connected) pub('req', { type: 'roomreq', id: r.myId }); }, ms);
      setTimeout(() => { if (!r.room && !r.closed) cb('onStatus', 'noroom'); }, 10000);
    } else maybeJoin();
  }
  function setStatus(s) { r.status = s; cb('onStatus', s); }

  function onMessage(topic, payload) {
    if (!topic.startsWith(base)) return;
    const sub = topic.slice(base.length);
    let msg = null;
    if (payload) { try { msg = JSON.parse(payload); } catch (e) { return; } }
    if (sub === 'room') return msg && onRoom(msg);
    if (sub.startsWith('p/')) return onPresence(sub.slice(2), msg);
    if (sub === 'req') return msg && r.isHost() && onReq(msg);
    if (sub === 'chat') { if (msg && typeof msg.text === 'string') { const c = { from: msg.from, nick: String(msg.nick || '').slice(0, 8), team: msg.team, text: msg.text.slice(0, 80), emote: msg.emote || null }; r.chat.push(c); if (r.chat.length > 60) r.chat.shift(); cb('onChat', c); } return; }
    if (sub === 'cmd') {
      if (!msg) return;
      if (msg.type === 'kick' && msg.id === r.myId) { r.kicked = true; cb('onKicked'); return; }
      if (msg.type === 'logreq') { if (msg.gid === r.gid && msg.from !== r.myId && r.log.length) pub('g/' + r.gid + '/logx', r.log); return; }
      if (msg.type === 'need') { if (msg.gid === r.gid && msg.from !== r.myId) answerNeed(msg.turnNo); return; }
      return cb('onCmd', msg);
    }
    const g = sub.match(/^g\/([a-z0-9]+)\/(in|log|logx|live|hash)$/);
    if (g && msg && g[1] === r.gid) {
      if (g[2] === 'in') acceptInput(msg);
      else if (g[2] === 'log' || g[2] === 'logx') { if (Array.isArray(msg)) for (const x of msg) if (x) r.seenAt[x.turnNo] = Date.now(); mergeLog(msg); }
      else if (g[2] === 'live') { if (msg.from !== r.myId) cb('onLive', msg); }
      else if (g[2] === 'hash') onHash(msg);
    }
  }

  function onRoom(msg) {
    const cur = r.room;
    if (cur && (msg.ver < cur.ver || (msg.ver === cur.ver && msg.host >= cur.host && msg.host !== cur.host))) return;
    if (cur && msg.ver === cur.ver && msg.host === cur.host && msg.t === cur.t) return;
    const prevGid = cur && cur.game ? cur.game.gid : null;
    // late = we did not see this game start (page reload / joined mid-game): the device must catch up from the log first
    const late = !cur; // a game that started while we were connected (start or rematch) is not a late join
    r.room = msg;
    if (msg.state === 'game' && msg.game && msg.game.gid !== prevGid) {
      r.gid = msg.game.gid; r.log = []; r.hashes = {}; r.gameOver = false;
      cb('onGame', msg.game, late);
    }
    if (msg.state === 'lobby') r.gid = null;
    cb('onChange', msg);
    maybeJoin();
    watchHost();
  }
  function maybeJoin() {
    if (!r.room || r.kicked || r.me() || r.meW()) return;
    if (r.room.state !== 'lobby') return; // nobody new comes in while a game is running (players or spectators)
    if (Date.now() - r.joinSent < 2500) return;
    r.joinSent = Date.now();
    pub('req', { type: 'join', id: r.myId, nick: r.nick, tank: o.tank, watch: r.watch });
    setTimeout(maybeJoin, 2600);
  }

  function onPresence(id, msg) {
    if (!msg) delete r.presence[id]; else r.presence[id] = msg;
    cb('onChange', r.room);
    if (!r.room) return;
    watchHost();
    if (!r.isHost()) return;
    // host: a lobby player who stays offline for 12 s leaves the room (a page reload comes back well inside that)
    // host: a spectator who stays offline for 12 s leaves the spectator list (in any state)
    if (watchersOf(r.room).some(p => p.id === id) && id !== r.myId && !r.online(id)) {
      clearTimeout(r.dropTimers['w' + id]);
      r.dropTimers['w' + id] = setTimeout(() => {
        if (r.isHost() && !r.online(id) && watchersOf(r.room).some(p => p.id === id)) {
          r.room.watchers = watchersOf(r.room).filter(p => p.id !== id); publishRoom();
        }
      }, 12000);
    }
    const inRoom = r.room.players.some(p => p.id === id);
    if (inRoom && id !== r.myId && !r.online(id) && r.room.state === 'lobby') {
      clearTimeout(r.dropTimers[id]);
      r.dropTimers[id] = setTimeout(() => {
        if (r.isHost() && !r.online(id) && r.room.state === 'lobby' && r.room.players.some(p => p.id === id)) {
          r.room.players = r.room.players.filter(p => p.id !== id); publishRoom();
        }
      }, 12000);
    }
  }
  // host migration: the host has been offline for 6 s -> the first online player in join order takes over
  function watchHost() {
    if (!r.room || r.isHost()) return;
    const h = r.room.host;
    if (r.online(h)) { clearTimeout(r.hostWatch); r.hostWatch = 0; return; }
    if (r.hostWatch) return;
    r.hostWatch = setTimeout(() => {
      r.hostWatch = 0;
      if (!r.room || r.online(r.room.host) || r.closed) return;
      const next = r.room.players.concat(watchersOf(r.room)).find(p => p.id !== r.room.host && (r.online(p.id) || p.id === r.myId));
      if (next && next.id === r.myId) {
        r.room.host = r.myId;
        if (r.room.state === 'lobby') r.room.players = r.room.players.filter(p => r.online(p.id) || p.id === r.myId);
        r.room.watchers = watchersOf(r.room).filter(p => r.online(p.id) || p.id === r.myId);
        publishRoom();
        cb('onStatus', 'host');
      } else if (!next && !r.me() && !r.meW()) {
        // an old link: everybody is gone. Reopen the room with just me.
        r.room = { ver: r.room.ver, host: r.myId, map: r.room.map || 'temple', state: 'lobby', game: null, players: [{ id: r.myId, nick: r.nick, team: 'red', tank: o.tank }] };
        r.gid = null;
        publishRoom();
        cb('onStatus', 'host');
      } else watchHost();
    }, 6000);
  }

  // ---- host: lobby requests
  function onReq(q) {
    const room = r.room; if (!room) return;
    if (q.type === 'roomreq') { pub('room', room, true); return; } // someone did not get the room: send it again (same ver: no change for the others)
    const p = room.players.find(x => x.id === q.id), w = watchersOf(room).find(x => x.id === q.id);
    // tournament helpers (2026-11): a spectator pauses / resumes the game; anyone in the room sends everyone back to the
    // lobby once the game is over; anyone in the room picks the next map in the lobby (starting stays with the host)
    if (q.type === 'pause') { if (w && room.state === 'game') r.setPause(!!q.on, q.id, w.nick); return; }
    if (q.type === 'lobby') { if ((p || w) && room.state === 'game' && r.gameOver) r.backToLobby(); return; }
    if (q.type === 'map') { if ((p || w) && room.state === 'lobby' && CONFIG.maps[q.map] && room.map !== q.map) { room.map = q.map; publishRoom(); } return; }
    if (q.type === 'join' && q.watch) {
      if (p || r.banned[q.id] || room.state !== 'lobby') return;
      if (w) { if (w.nick !== q.nick) { w.nick = String(q.nick || '').slice(0, 8) || '관전자'; publishRoom(); } return; }
      if (watchersOf(room).length >= CONFIG.turn.maxWatchers) { pub('cmd', { type: 'wfull', id: q.id }); return; }
      room.watchers = watchersOf(room).concat([{ id: q.id, nick: String(q.nick || '').slice(0, 8) || '관전자' }]);
      publishRoom(); return;
    }
    if (q.type === 'leave' && w) { room.watchers = watchersOf(room).filter(x => x.id !== q.id); publishRoom(); return; }
    if (q.type === 'play' && w) { if (r.setRole(q.id, 'play', q.tank, true)) publishRoom(); return; }
    if (q.type === 'join') {
      if (w) return; // already watching: switching to a player goes through 'play'
      if (p) { if (p.nick !== q.nick) { p.nick = q.nick; publishRoom(); } return; }
      if (room.state !== 'lobby' || r.banned[q.id]) return;
      if (room.players.length >= CONFIG.turn.maxPlayers) { pub('cmd', { type: 'full', id: q.id }); return; }
      const team = autoTeam(room);
      room.players.push({ id: q.id, nick: String(q.nick || '').slice(0, 8) || '손님', team, tank: pickable(q.tank) ? q.tank : 'rookie' });
      publishRoom();
    } else if (!p || room.state !== 'lobby') return;
    else if (q.type === 'team') { if (r.setTeam(q.id, q.team, true)) publishRoom(); }
    else if (q.type === 'tank') { if (pickable(q.tank)) { p.tank = q.tank; publishRoom(); } }
    else if (q.type === 'leave') { room.players = room.players.filter(x => x.id !== q.id); publishRoom(); }
    else if (q.type === 'ready') { p.ready = !!q.ready; publishRoom(); }
    else if (q.type === 'watch') { if (r.setRole(q.id, 'watch', null, true)) publishRoom(); }
  }
  // lobby only: move someone between the players and the spectators (host applies)
  r.setRole = function (id, role, tank, noPublish) {
    const room = r.room; if (!room || room.state !== 'lobby') return false;
    const p = room.players.find(x => x.id === id), w = watchersOf(room).find(x => x.id === id);
    if (role === 'watch' && p) {
      if (watchersOf(room).length >= CONFIG.turn.maxWatchers) return false;
      room.players = room.players.filter(x => x.id !== id);
      room.watchers = watchersOf(room).concat([{ id, nick: p.nick }]);
    } else if (role === 'play' && w) {
      if (room.players.length >= CONFIG.turn.maxPlayers) return false;
      const team = autoTeam(room);
      room.watchers = watchersOf(room).filter(x => x.id !== id);
      room.players.push({ id, nick: w.nick, team, tank: pickable(tank) ? tank : 'rookie' });
    } else return false;
    if (!noPublish) publishRoom();
    return true;
  };
  r.setTeam = function (id, team, noPublish) {
    const p = r.room.players.find(x => x.id === id);
    if (!p || TEAM_KEYS.indexOf(team) < 0 || p.team === team || teamCount(r.room, team) >= CONFIG.turn.teamMax) return false;
    p.team = team; if (!noPublish) publishRoom(); return true;
  };

  // ---- player actions (host applies directly, others ask)
  r.requestRole = role => { r.watch = role === 'watch'; if (r.isHost()) return r.setRole(r.myId, role, o.tank); pub('req', { type: role, id: r.myId, tank: o.tank }); };
  r.requestTeam = team => { if (r.isHost()) return r.setTeam(r.myId, team); pub('req', { type: 'team', id: r.myId, team }); };
  r.requestTank = tank => { o.tank = tank; if (r.isHost()) { const p = r.me(); if (p) { p.tank = tank; publishRoom(); } return; } pub('req', { type: 'tank', id: r.myId, tank }); };
  r.setMap = map => { if (r.isHost() && CONFIG.maps[map]) { r.room.map = map; publishRoom(); } };
  r.requestMap = map => { if (r.isHost()) return r.setMap(map); if (r.me() || r.meW()) pub('req', { type: 'map', id: r.myId, map }); };
  // pause: kept in the room state (retained), so a reload or a late spectator sees it too. Only the host writes it.
  r.setPause = function (on, by, nick) { if (!r.isHost() || r.room.state !== 'game' || !!r.room.paused === !!on) return; r.room.paused = on ? { by, nick: String(nick || '').slice(0, 8), at: Date.now() } : null; publishRoom(); };
  r.canPause = () => !!r.room && r.room.state === 'game' && (!!r.meW() || r.isHost());
  r.requestPause = on => { if (!r.canPause()) return; if (r.isHost()) return r.setPause(on, r.myId, r.nick); pub('req', { type: 'pause', id: r.myId, on: !!on }); };
  r.gameOver = false; // set by the game screen when this device's match is over (the host needs it to accept a 'lobby' request)
  r.requestLobby = () => { if (r.isHost()) return r.backToLobby(); if (r.me() || r.meW()) pub('req', { type: 'lobby', id: r.myId }); };
  r.moveOther = (id, team) => r.isHost() && r.setTeam(id, team);
  r.banned = {};
  r.kick = id => { if (!r.isHost() || id === r.myId) return; r.banned[id] = 1; pub('cmd', { type: 'kick', id }); r.room.players = r.room.players.filter(p => p.id !== id); r.room.watchers = watchersOf(r.room).filter(p => p.id !== id); publishRoom(); };
  r.canStart = () => r.isHost() && r.room.state === 'lobby' && teamsOf(r.room.players).length >= 2; // two or three teams with someone in them
  r.start = function () {
    if (!r.canStart()) return false;
    const old = r.room.game;
    if (old) pub('g/' + old.gid + '/log', null, true); // clear the previous game's retained log
    r.room.game = {
      gid: genId(), seed: (Math.random() * 4294967296) >>> 0, mapId: r.room.map, at: Date.now(),
      players: r.room.players.map(p => ({ id: p.id, nick: p.nick, team: p.team, tankId: pickable(p.tank) && p.tank !== 'random' ? p.tank : rollRandomTank(Math.random) })), // the host rolls "?" once, everyone gets the result
    };
    r.room.state = 'game'; r.room.paused = null; r.gameOver = false;
    r.gid = r.room.game.gid; r.log = []; r.hashes = {}; r.myHash = {};
    publishRoom();
    cb('onGame', r.room.game, false); // our own echo is ignored, so start locally
    return true;
  };
  r.backToLobby = function () {
    if (!r.isHost() || r.room.state !== 'game') return;
    r.room.state = 'lobby'; r.room.paused = null;
    r.room.players = r.room.players.filter(p => r.online(p.id) || p.id === r.myId);
    r.room.watchers = watchersOf(r.room).filter(p => r.online(p.id) || p.id === r.myId);
    for (const p of r.room.players) p.ready = false;
    publishRoom();
  };
  // rematch: same teams, tanks and map, a new battlefield; players who left are dropped
  r.rematchPlayers = () => r.room.players.filter(p => r.online(p.id) || p.id === r.myId);
  r.canRematch = function () {
    if (!r.isHost() || r.room.state !== 'game') return false;
    const ps = r.rematchPlayers();
    return teamsOf(ps).length >= 2;
  };
  r.rematch = function () {
    if (!r.canRematch()) return false;
    r.room.players = r.rematchPlayers();
    r.room.state = 'lobby';
    return r.start();
  };
  // chat + emotes (not stored: late joiners only see what comes after them)
  r.chat = [];
  r.sendChat = (text, emote) => pub('chat', { from: r.myId, nick: r.nick, team: (r.me() || {}).team || '', text: String(text).slice(0, 80), emote: emote || null });
  r.setReady = v => { if (r.isHost()) { const p = r.me(); if (p) { p.ready = !!v; publishRoom(); } return; } pub('req', { type: 'ready', id: r.myId, ready: !!v }); };
  r.leave = function () {
    if (r.mq && r.mq.connected) {
      if (r.room && r.meW()) { // a spectator leaving (any state)
        if (r.isHost()) {
          const next = r.room.players.concat(watchersOf(r.room)).find(p => p.id !== r.myId && r.online(p.id));
          r.room.watchers = watchersOf(r.room).filter(p => p.id !== r.myId);
          if (next) { r.room.host = next.id; publishRoom(); }
          else pub('room', null, true);
        } else pub('req', { type: 'leave', id: r.myId });
      } else if (r.room && r.room.state === 'lobby' && r.me()) {
        if (r.isHost()) {
          // hand the room to the next player right away
          const next = r.room.players.concat(watchersOf(r.room)).find(p => p.id !== r.myId && r.online(p.id));
          r.room.players = r.room.players.filter(p => p.id !== r.myId);
          if (next) { r.room.host = next.id; publishRoom(); }
          else pub('room', null, true); // last one out: remove the room from the broker
        } else pub('req', { type: 'leave', id: r.myId });
      }
      pub('p/' + r.myId, null, true);
    }
    r.closed = true; clearInterval(r.roomBeat);
    setTimeout(() => r.mq && r.mq.close(), 150);
  };

  // ---- game traffic
  function acceptInput(inp) {
    if (typeof inp.turnNo !== 'number') return;
    if (r.log.some(x => x.turnNo === inp.turnNo)) return;
    r.log.push(inp);
    if (r.log.length > 1 && r.log[r.log.length - 2].turnNo > inp.turnNo) r.log.sort((a, b) => a.turnNo - b.turnNo);
    if (r.isHost()) pub('g/' + r.gid + '/log', r.log, true);
    cb('onInput', inp);
  }
  // fill gaps from another device's log (every device saw the same broker order, so entries agree)
  function mergeLog(list) {
    if (!Array.isArray(list)) return;
    const have = {}; for (const x of r.log) have[x.turnNo] = 1;
    let added = 0;
    for (const x of list) if (x && typeof x.turnNo === 'number' && !have[x.turnNo]) { r.log.push(x); have[x.turnNo] = 1; added++; }
    if (!added) return;
    r.log.sort((a, b) => a.turnNo - b.turnNo);
    if (r.isHost()) pub('g/' + r.gid + '/log', r.log, true);
    cb('onLog', r.log);
  }
  // inputs survive a short drop: kept until they show up in the log, resent after reconnecting
  r.outbox = [];
  r.sendInput = inp => { r.outbox.push({ gid: r.gid, inp }); pub('g/' + r.gid + '/in', inp); };
  function flushOutbox() {
    r.outbox = r.outbox.filter(o => o.gid === r.gid && !r.log.some(x => x.turnNo === o.inp.turnNo));
    for (const o of r.outbox) pub('g/' + o.gid + '/in', o.inp);
  }
  r.sendLive = live => pub('g/' + r.gid + '/live', Object.assign({ from: r.myId }, live), false, 0);
  r.sendHash = (turnNo, h) => pub('g/' + r.gid + '/hash', { id: r.myId, turnNo, h }, false, 0);
  // stall recovery: a device stuck waiting for a turn asks; whoever has it answers (one answer is enough)
  r.seenAt = {};
  r.requestTurn = turnNo => pub('cmd', { type: 'need', gid: r.gid, turnNo, from: r.myId });
  function answerNeed(turnNo) {
    const have = r.log.filter(x => x.turnNo >= turnNo);
    for (const o of r.outbox || []) if (o.gid === r.gid && o.inp.turnNo >= turnNo && !have.some(x => x.turnNo === o.inp.turnNo)) have.push(o.inp);
    have.sort((a, b) => a.turnNo - b.turnNo);
    if (!have.length) return;
    const asked = Date.now(), wait = r.isHost() ? 0 : 150 + Math.random() * 400;
    setTimeout(() => { if ((r.seenAt[turnNo] || 0) < asked) pub('g/' + r.gid + '/logx', have); }, wait);
  }
  r.myHash = {};
  function onHash(msg) {
    if (!r.isHost() || msg.id === r.myId) return;
    const mine = r.myHash[msg.turnNo];
    if (mine !== undefined && mine !== msg.h) pub('cmd', { type: 'resync', id: msg.id, turnNo: msg.turnNo });
    else if (mine === undefined) (r.hashes[msg.turnNo] = r.hashes[msg.turnNo] || []).push(msg);
  }
  r.noteMyHash = function (turnNo, h) {
    r.myHash[turnNo] = h;
    if (!r.isHost()) return;
    for (const msg of r.hashes[turnNo] || []) if (msg.h !== h) pub('cmd', { type: 'resync', id: msg.id, turnNo });
    delete r.hashes[turnNo];
  };
  r.resetGame = function () { r.log = []; r.myHash = {}; r.hashes = {}; };

  window.addEventListener('pagehide', () => { if (!r.closed && r.mq && r.mq.connected) pub('p/' + r.myId, { id: r.myId, nick: r.nick, on: 0 }, true); });
  Promise.resolve().then(connect); // callers get the object before the first callback fires
  return r;
}
