// Online play over the page's live room. One player hosts, up to three join.
// Everything travels as presence: one object per page, replaced whole about 28 times a second.
//   lobby presence  g = {v, c: game code, n: host name, k: players, o: 1 while open}
//   game presence   p = {v, c, i: my id, q: counter, u: [[to, channel, data]], l: {id: {a, b, r}}}
// u holds packets that may get lost. l holds, per player, the next chunk I expect (a) and numbered
// chunks for them (r), sent again until they are confirmed.
(() => {
  "use strict";
  const HOME = "https://psalmer-balanza.github.io/sumo-smash/?online";   // the copy that anyone can play online
  const V = "sumo-smash-1", LIMIT = 3800, CHUNK = 900, GAP = 36, GRACE = 3500, SILENCE = 45000, AGAIN = 260;
  let use = null, room = null, state = 0;        // 0 connecting, 1 ready, 2 not available
  let game = null;                               // the game this page is in
  let looking = false, stopLobby = null, lobbyPeers = [];
  let out = [];                                  // events for the engine
  const now = () => performance.now();
  const text = (x, n) => String(x ?? "").replace(/[^\p{L}\p{N}\p{P}\p{Zs}]/gu, "").slice(0, n);
  const quiet = () => {};

  function start(getRoom) {
    use = getRoom;
    Promise.resolve().then(use).then(r => {
      if (!r) { state = 2; return; }
      room = r;
      stopLobby = r.onPeers(c => { lobbyPeers = c.peers; if (game && !game.own) hear(c.peers); }, () => { state = 2; });
      r.onConnection(on => { if (state !== 2) state = on ? 1 : 0; }, () => { state = 2; });
    }).catch(() => { state = 2; });
  }

  // ---- the list of open games
  function games() {
    const a = [];
    for (const p of lobbyPeers) {
      const g = p.presence && p.presence.g;
      if (!g || p.sameTab || g.v !== V || !g.o || !/^[a-z0-9]{6}$/.test(g.c)) continue;
      a.push({ c: g.c, n: text(g.n, 16) || "Game", k: Math.max(1, Math.min(4, g.k | 0)), h: p.peer });
    }
    return JSON.stringify(a);
  }

  function card(name, count, open) {
    if (!room || !game || !game.host) return;
    game.card = { v: V, c: game.code, n: text(name, 16), k: count, o: open ? 1 : 0, t: 0 };
    game.told = -1e9;
  }

  // ---- getting in and out
  function enter(g) {
    game = g;
    g.links = new Map(); g.loose = []; g.q = 0; g.sent = 0; g.dirty = true; g.gone = new Set(); g.card = null; g.channel = null; g.own = null;
    out = [];
    room.join("g-" + g.code).then(r => {
      if (game !== g) { r.leave().catch(quiet); return; }
      g.own = g.channel = r;
      r.onPeers(c => { if (game === g) hear(c.peers); }, () => { if (game === g) lost(g); });
    }).catch(() => { if (game === g) g.channel = room; });   // no separate rooms here: share the lobby
  }

  function host() {
    if (state !== 1 || !room) return false;
    close();
    let c = "";
    for (const b of crypto.getRandomValues(new Uint8Array(6))) c += "abcdefghjkmnpqrstuvwxyz23456789"[b % 31];
    enter({ host: true, code: c, id: 1 });
    return true;
  }

  function join(code) {
    if (state !== 1 || !room) return 0;
    const g = JSON.parse(games()).find(x => x.c === code);
    if (!g) return 0;
    close();
    const id = 2 + crypto.getRandomValues(new Uint32Array(1))[0] % 2147480000;
    enter({ host: false, code, id, hostPeer: g.h });
    link(1, g.h);
    return id;
  }

  function close() {
    const g = game;
    game = null; out = [];
    if (!g || !room) return;
    room.presence({ g: null }).catch(quiet);
    if (!g.channel) return;
    const r = g.channel;
    r.presence({ p: { v: V, c: g.code, i: g.id, bye: 1 } }).catch(quiet);
    setTimeout(() => { if (g.own) r.leave().catch(quiet); else if (!game) r.presence({ p: null }).catch(quiet); }, 400);
  }

  function lost(g) {
    for (const [id, l] of g.links) if (l.up) out.push("-" + id);
    g.links.clear();
  }

  function link(id, peer) {
    const l = { peer, up: false, a: 0, b: 0, r: [], early: new Map(), part: "", q: -1, seen: now(), gone: 0, kick: 0 };
    game.links.set(id, l);
    return l;
  }

  function drop(id) {
    const l = game.links.get(id);
    if (!l) return;
    game.links.delete(id);
    if (l.up) out.push("-" + id);
  }

  // ---- hearing the others
  function hear(peers) {
    const g = game, here = new Set();
    for (const p of peers) {
      if (p.sameTab) continue;
      const f = p.presence && p.presence.p;
      if (!f || f.v !== V || f.c !== g.code || !Number.isInteger(f.i)) continue;
      if (g.host ? f.i < 2 : (f.i !== 1 || p.peer !== g.hostPeer)) continue;
      let l = g.links.get(f.i);
      if (f.bye) { if (l && l.peer === p.peer) drop(f.i); continue; }
      const mine = f.l && f.l[g.id];
      if (!l) {
        if (!g.host || g.links.size >= 6 || mine || g.gone.has(f.i)) continue;   // someone who thinks we already know them is from an old game
        l = link(f.i, p.peer);
      }
      if (l.peer !== p.peer) continue;
      here.add(f.i);
      l.gone = 0;
      if (f.q === l.q) continue;
      const fresh = f.q > l.q;
      l.q = f.q; l.seen = now();
      if (!fresh) continue;
      if (!g.host && (mine ? mine.k : l.up)) { drop(1); continue; }   // sent away, or the host has given up on us
      if (!l.up && (g.host || mine)) { l.up = true; out.push("+" + f.i); g.dirty = true; }
      if (mine) reliable(f.i, l, mine);
      if (l.up && Array.isArray(f.u)) for (const u of f.u) if (Array.isArray(u) && (u[0] === g.id || u[0] === 0 || (u[0] < 0 && u[0] !== -g.id))) give(f.i, 0, u[1], u[2]);
    }
    for (const [id, l] of g.links) if (!here.has(id) && !l.gone) l.gone = now();
  }

  function reliable(id, l, m) {
    while (l.r.length && l.b < m.a) { l.r.shift(); l.b++; }
    if (!Array.isArray(m.r)) return;
    for (const c of m.r) if (Array.isArray(c) && c[0] >= l.a && c[0] < l.a + 400) l.early.set(c[0], c);
    if (m.r.length) game.dirty = true;                // confirm, even if it is a repeat
    for (let c; (c = l.early.get(l.a)); l.a++) {
      l.early.delete(l.a);
      l.part += c[3];
      if (l.part.length > 400000) l.part = "";
      if (c[1]) { give(id, 1, c[2], l.part); l.part = ""; }
    }
  }

  function give(id, sure, ch, data) {
    if (typeof data === "string" && /^[A-Za-z0-9+/=]*$/.test(data) && out.length < 4000) out.push(id + " " + sure + " " + (ch | 0) + " " + data);
  }

  // ---- talking to the others
  function send(to, sure, ch, data) {
    const g = game;
    if (!g) return;
    g.dirty = true;
    if (!sure) { g.loose.push([to, ch, data]); if (g.loose.length > 24) g.loose.shift(); return; }
    for (const [id, l] of g.links) {
      if (!l.up || !(to === id || to === 0 || (to < 0 && to !== -id))) continue;
      for (let i = 0; i < data.length || i === 0; i += CHUNK) l.r.push({ last: i + CHUNK >= data.length ? 1 : 0, ch, d: data.slice(i, i + CHUNK), t: -1e9 });
    }
  }

  function kick(id) {
    const l = game && game.links.get(id);
    if (l) { game.gone.add(id); l.kick = now(); if (l.up) { l.up = false; out.push("-" + id); } game.dirty = true; }
  }

  function flush() {
    const g = game, t = now();
    if (!g) return;
    for (const [id, l] of g.links) {
      if (l.kick) { g.dirty = true; if (t - l.kick > 2000) g.links.delete(id); continue; }
      if ((l.gone && t - l.gone > GRACE && l.up) || (l.up && t - l.seen > SILENCE && document.visibilityState !== "hidden" && t - g.woke > SILENCE)) drop(id);
    }
    if (g.card && t - g.told > (g.card.t < 4 ? 300 : 2000)) { g.told = t; g.card.t++; room.presence({ g: { ...g.card } }).catch(quiet); }
    if (!g.links.size && !g.host) return;
    if (!g.channel || t - g.sent < GAP || !(g.dirty || t - g.sent > (g.host || g.links.get(1).up ? 1000 : 150))) return;
    g.sent = t; g.dirty = false;
    const f = { v: V, c: g.code, i: g.id, q: ++g.q, l: {}, u: [] };
    let size = 120;
    const waiting = [];
    for (const [id, l] of g.links) {
      if (!g.host && !l.up) continue;             // a plain knock on the door
      const s = f.l[id] = l.kick ? { k: 1, a: 0, r: [] } : { a: l.a, r: [] };
      size += 50;
      if (!l.kick && l.r.length) waiting.push([s, l]);
    }
    const room4loose = waiting.length ? LIMIT - 980 : LIMIT;
    for (let i = g.loose.length - 1; i >= 0; i--) {   // the newest first, older ones only if they fit
      const n = g.loose[i][2].length + 30;
      if (size + n > room4loose && (f.u.length || size + n > LIMIT)) break;
      size += n; f.u.unshift(g.loose[i]);
    }
    g.loose = [];
    waiting.sort((x, y) => x[1].r[0].t - y[1].r[0].t);   // whoever waited longest goes first
    for (const [s, l] of waiting) {
      for (let i = 0; i < l.r.length && i < 300; i++) {
        const c = l.r[i], n = c.d.length + 30;
        if (t - c.t < AGAIN) continue;
        if (size + n > LIMIT) break;
        s.r.push([l.b + i, c.last, c.ch, c.d]); size += n; c.t = t;
      }
      g.dirty = true;                                 // more to come, or to repeat
    }
    g.channel.presence({ p: f }).catch(quiet);
  }

  // Called by the engine every frame: sends what is due and hands over what came in, one item per line.
  function take() {
    const t = now();
    if (game && !(t - game.polled < 1500)) game.woke = t;
    if (game) game.polled = t;
    flush();
    if (!out.length) return "";
    const s = out.join("\n");
    out = [];
    return s;
  }

  addEventListener("pagehide", close);
  window.SumoRoom = { kind: () => "room", home: () => HOME, busy: () => !!game, start, state: () => state, games, host, join, card, close, send, kick, take };
})();
