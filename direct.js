// Online play between browsers, for a copy of the game hosted anywhere outside Claude.
// Same calls as link.js. One player hosts and gets a five-letter code; up to three others join with the code or a link that holds it.
// A guest first tries a direct line (WebRTC; PeerJS and its free server only introduce the browsers to each other). Many home and
// mobile networks refuse direct lines, so a few seconds later the guest also asks through a relay, itty.ws, a free message service
// that works wherever web pages do. Whichever answers first carries the game.
//   direct line  two channels: "sure" (in order, nothing lost) and "loose" (newest wins)
//   relay        JSON of at most 100,000 letters: {v, f: from, p: {to: [next chunk I expect, number of the first chunk here, chunks]}, u: [[to, channel, data]]},
//                about 30 a second at most, chunks sent again until confirmed; {hi}, {yo: guest}, {bye: whom, 0 = all} to meet and part
(() => {
  "use strict";
  const V = "sumo-smash-1", LETTERS = "abcdefghjkmnpqrstuvwxyz23456789", CHUNK = 15000, SILENCE = 12000;
  const PING = 0, MORE = 1, LAST = 2, BYE = 3;                 // first byte on the sure channel
  const RELAY = window.SumoRelay || "wss://itty.ws/c/", GAP = 32, PIECE = 30000, FULL = 75000, HEAD_START = 3000, PATIENCE = 28000;
  const ICE = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }];
  const NO_SERVER = "The service that connects players did not answer. Try again in a moment.";
  const NO_WAY = "Could not get through to that game. Try again, or let the other player host.";
  const NOBODY = "No open game has that code.";
  const ASLEEP = "The host's game did not answer. Ask the host to look at the game, then try again.";
  let peer = null, game = null, out = [], why = "", ticked = performance.now();
  const now = () => performance.now();
  const random = n => crypto.getRandomValues(new Uint32Array(n));
  const able = () => typeof WebSocket === "function";
  const encode = b => { let s = ""; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(s); };
  const decode = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

  function clean(code) {
    const s = String(code ?? ""), m = /[?&]g=([a-z0-9]+)/i.exec(s);
    return (m ? m[1] : s).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 5);
  }

  // ---- getting in and out
  function open(g, id) {
    close();
    why = ""; game = g; g.links = new Map(); g.gone = new Set(); g.asked = new Set(); g.loose = []; g.age = 0; g.tries = g.dials = 0;
    dial(g);
    if (typeof RTCPeerConnection !== "function" || !window.peerjs) { g.broken = true; return; }
    peer = new window.peerjs.Peer(id, { debug: 0, config: { iceServers: ICE }, ...window.SumoPeerServer });
    peer.on("error", e => { if (game === g) trouble(g, e.type); });
    peer.on("disconnected", () => { if (game === g && (g.host || g.known)) setTimeout(() => again(g), 1500 * Math.min(++g.tries, 10)); });
    peer.on("open", () => { if (game === g) { g.tries = 0; g.known = true; } });
  }

  function again(g) {
    if (game === g && peer && peer.disconnected && !peer.destroyed) peer.reconnect();
  }

  function trouble(g, type) {
    if (type === "unavailable-id") { if (g.host && !ready()) host(); return; }   // somebody has that code already
    if (type === "peer-unavailable") g.nobody = true;
    if (type !== "webrtc" || !g.host) g.broken = true;                           // no direct line, so the relay need not wait
  }

  /** The code is safe to show once either service knows it; the relay alone only counts when the other one stays silent. */
  function ready() {
    const g = game;
    return !!g && (g.known || (g.wired && (g.broken || g.age > 5000)));
  }

  function fail(g, text) {
    if (game !== g || g.up || why) return;
    why = text;
    if (!g.host) out.push("-1");
  }

  function host() {
    if (!able()) return false;
    let c = "";
    for (const n of random(5)) c += LETTERS[n % LETTERS.length];
    const g = { host: true, code: c, id: 1 };
    open(g, "sumosmash-" + c);
    if (peer) peer.on("connection", conn => {
      const m = conn.metadata || {}, id = m.i;
      if (game !== g || m.v !== V || !Number.isInteger(id) || id < 2 || id > 2147483647 || g.links.has(id) || g.gone.has(id) || g.links.size >= 6) { conn.on("open", () => conn.close()); return; }
      wire(g, id, conn);
    });
    return true;
  }

  function join(code) {
    const c = clean(code);
    if (!able() || c.length !== 5) return 0;
    const g = { host: false, code: c, id: 2 + random(1)[0] % 2147480000, askedAt: -1 };
    open(g, "sumosmash-guest-" + [...random(4)].map(n => n.toString(36)).join(""));
    if (peer) peer.on("open", () => {
      if (game !== g || g.up || g.links.size) return;
      const conn = peer.connect("sumosmash-" + c, { reliable: true, serialization: "raw", metadata: { v: V, i: g.id } });
      if (conn) wire(g, 1, conn);
    });
    return g.id;
  }

  function close() {
    const p = peer, g = game;
    if (g) hangUp(g, true);
    game = null; peer = null; out = [];
    if (p) p.destroy();
  }

  function drop(id, l) {
    if (game.links.get(id) !== l) return;
    game.links.delete(id);
    if (l.up) out.push("-" + id);
    l.up = false;
    if (l.conn) l.conn.close(); else game.asked.delete(id);
  }

  function kick(id) {
    const l = game && game.links.get(id);
    if (!l) return;
    game.gone.add(id); game.asked.delete(id); game.links.delete(id);
    if (l.up) out.push("-" + id);
    if (!l.conn) { flush(true, id, l); say({ bye: id }); return; }
    if (l.up) l.conn.send(new Uint8Array([BYE, 0]).buffer);
    l.up = false;
    setTimeout(() => l.conn.close(), 500);
  }

  // ---- the direct line
  function wire(g, id, conn) {
    const l = { conn, loose: null, up: false, seen: now(), part: [], size: 0, sent: 0, got: new Map() };
    g.links.set(id, l);
    conn.on("open", () => {
      if (game !== g || g.links.get(id) !== l) { conn.close(); return; }
      const d = l.loose = conn.peerConnection.createDataChannel("loose", { negotiated: true, id: 101, ordered: false, maxRetransmits: 0 });
      d.binaryType = "arraybuffer";
      d.onmessage = e => { if (game === g && l.up) loose(id, l, new Uint8Array(e.data)); };
      l.up = g.up = true; l.seen = now();
      out.push("+" + id);
      if (!g.host) hangUp(g, false);
    });
    conn.on("data", d => { if (game === g && d instanceof ArrayBuffer) sure(id, l, new Uint8Array(d)); });
    conn.on("close", () => { if (game === g) { drop(id, l); g.broken = true; } });
    conn.on("error", () => { if (game === g && !l.up) { drop(id, l); g.broken = true; } });
  }

  function sure(id, l, b) {
    l.seen = now();
    if (!l.up || b.length < 1 || b[0] === PING) return;
    if (b[0] === BYE) { drop(id, l); return; }
    l.part.push(b.subarray(2)); l.size += b.length - 2;
    if (l.size > 600000) { drop(id, l); return; }
    if (b[0] !== LAST) return;
    const whole = new Uint8Array(l.size);
    let at = 0;
    for (const p of l.part) { whole.set(p, at); at += p.length; }
    l.part = []; l.size = 0;
    give(id, 1, b[1], encode(whole));
  }

  function loose(id, l, b) {
    l.seen = now();
    if (b.length < 5) return;
    const q = new DataView(b.buffer, b.byteOffset).getUint32(1);
    if (q <= (l.got.get(b[0]) ?? -1)) return;                  // late: something newer has been here already
    l.got.set(b[0], q);
    give(id, 0, b[0], encode(b.subarray(5)));
  }

  function give(id, sure, ch, data) {
    if (out.length < 4000) out.push(id + " " + sure + " " + ch + " " + data);
  }

  // ---- the relay
  function dial(g) {
    if (game !== g || g.quiet) return;
    let ws;
    try { ws = g.ws = new WebSocket(RELAY + "sumosmash-" + g.code); } catch { return; }
    ws.onopen = () => { if (game === g && g.ws === ws) { g.wired = true; g.dials = 0; g.dirty = true; } };
    ws.onmessage = e => { if (game === g && g.ws === ws) hear(g, e.data); };
    ws.onclose = () => {
      if (game !== g || g.ws !== ws) return;
      g.wired = false;
      setTimeout(() => dial(g), 800 * Math.min(++g.dials, 8));
    };
  }

  function hangUp(g, bye) {
    if (bye && g.wired && [...g.links.values()].some(l => l.up && !l.conn)) say({ bye: g.host ? 0 : 1 });
    g.quiet = true; g.wired = false;
    if (g.ws) g.ws.close();
  }

  function say(m) {
    if (game && game.wired) game.ws.send(JSON.stringify({ v: V, f: game.id, ...m }));
  }

  function relayed(g, id) {
    const l = { conn: null, up: true, seen: now(), a: 0, b: 0, r: [], next: 0, moved: now(), part: "" };
    g.links.set(id, l); g.up = g.dirty = true;
    out.push("+" + id);
    return l;
  }

  function hear(g, raw) {
    let m;
    try { m = JSON.parse(raw).message; } catch { return; }
    if (!m || m.v !== V || !Number.isInteger(m.f) || m.f === g.id) return;
    let l = g.links.get(m.f);
    if (g.host) {
      if (m.f < 2 || m.f > 2147483647 || g.gone.has(m.f)) return;
      if (m.hi) { if (l || g.links.size < 6) { g.asked.add(m.f); say({ yo: m.f }); } return; }
      if (m.bye) { if (l && !l.conn) drop(m.f, l); return; }
      if (!m.p || !g.asked.has(m.f)) return;
      if (l && l.conn) { drop(m.f, l); l = null; }   // the guest took the relay, so the direct line is over
      if (!l) l = relayed(g, m.f);
    } else {
      if (m.f !== 1) return;
      if (m.yo === g.id && !g.up) { if (l) { g.links.delete(1); l.conn.close(); } relayed(g, 1); return; }
      if (!l || l.conn) return;
      if (m.bye === 0 || m.bye === g.id) { drop(1, l); return; }
    }
    const p = m.p && m.p[g.id];
    if (Array.isArray(p) && Number.isInteger(p[0]) && Number.isInteger(p[1]) && Array.isArray(p[2])) {
      l.seen = now();
      while (l.r.length && l.b < p[0]) { l.r.shift(); l.b++; l.next = Math.max(0, l.next - 1); l.moved = now(); }
      if (p[2].length) g.dirty = true;                                  // confirm, even if it is a repeat
      p[2].forEach((c, i) => {
        if (p[1] + i !== l.a || !Array.isArray(c) || !fine(c[2])) return;
        l.a++; l.part += c[2];
        if (l.part.length > 800000) l.part = "";
        if (c[0]) { give(m.f, 1, c[1] | 0, l.part); l.part = ""; }
      });
    }
    if (Array.isArray(m.u)) for (const u of m.u) if (Array.isArray(u) && fine(u[2]) && (u[0] === g.id || u[0] === 0 || (u[0] < 0 && u[0] !== -g.id))) give(m.f, 0, u[1] | 0, u[2]);
  }

  const fine = d => typeof d === "string" && /^[A-Za-z0-9+/=]*$/.test(d);

  function flush(at_once, only, link) {
    const g = game, t = now();
    if (!g || !g.wired || !(g.dirty || at_once) || (t - g.flushed < GAP && !at_once) || g.ws.bufferedAmount > 200000) return;
    const p = {};
    let size = 100, any = false, more = false;
    for (const [id, l] of only ? [[only, link]] : g.links) {
      if (l.conn || !l.up) continue;
      any = true;
      if (l.r.length && l.next && t - l.moved > 1500) { l.next = 0; l.moved = t; }   // no word for a while: send them again
      const first = l.b + l.next, c = [];
      while (l.next < l.r.length && size + l.r[l.next][2].length < FULL) { const x = l.r[l.next++]; size += x[2].length + 20; c.push(x); }
      if (l.next < l.r.length) more = true;
      p[id] = [l.a, first, c];
    }
    if (!any) { g.loose = []; g.dirty = false; return; }
    const u = g.ws.bufferedAmount > 40000 ? [] : g.loose;             // a slow line skips states instead of falling behind
    g.loose = []; g.flushed = t; g.dirty = more;
    say({ p, u });
  }

  // ---- talking to the others
  function send(to, sure, ch, data) {
    const g = game;
    if (!g) return;
    let parts = null, relay = false;
    for (const [id, l] of g.links) {
      if (!l.up || !(to === id || to === 0 || (to < 0 && to !== -id))) continue;
      if (!l.conn) {
        relay = true;
        if (!sure) continue;
        if (!l.r.length) l.moved = now();
        for (let i = 0; i < data.length || i === 0; i += PIECE) l.r.push([i + PIECE >= data.length ? 1 : 0, ch, data.slice(i, i + PIECE)]);
        continue;
      }
      if (!parts) {
        const b = decode(data);
        parts = [];
        if (!sure) { const p = new Uint8Array(b.length + 5); p[0] = ch; p.set(b, 5); parts.push(p); }
        else for (let i = 0; i < b.length || i === 0; i += CHUNK) {
          const c = b.subarray(i, i + CHUNK), p = new Uint8Array(c.length + 2);
          p[0] = i + CHUNK >= b.length ? LAST : MORE; p[1] = ch; p.set(c, 2); parts.push(p);
        }
      }
      if (sure) { for (const p of parts) l.conn.send(p.buffer); continue; }
      if (l.loose.readyState !== "open" || l.loose.bufferedAmount > 40000) continue;
      new DataView(parts[0].buffer).setUint32(1, l.sent++);
      try { l.loose.send(parts[0]); } catch { /* closing */ }
    }
    if (relay) {
      g.dirty = true;
      if (!sure) { g.loose.push([to, ch, data]); if (g.loose.length > 6) g.loose.shift(); }
    }
  }

  setInterval(() => {
    const t = now(), gap = t - ticked, slept = gap > 4000, g = game;   // this page was asleep, so silence proves nothing
    ticked = t;
    if (!g) return;
    g.age += Math.min(gap, 1500);                              // a page too busy to listen has not waited
    for (const [id, l] of [...g.links]) {
      if (!l.up) continue;
      if (slept) l.seen = t;
      if (t - l.seen > SILENCE) drop(id, l);
      else if (l.conn) l.conn.send(new Uint8Array([PING]).buffer);
      else g.dirty = true;
    }
    flush();
    if (g.host) { if (!ready() && g.age > 10000) fail(g, NO_SERVER); return; }
    if (g.up) return;
    if (g.wired && (g.broken || g.age > HEAD_START)) { say({ hi: 1 }); if (g.askedAt < 0) g.askedAt = g.age; }
    if (g.nobody && g.askedAt >= 0 && g.age - g.askedAt > 5000) fail(g, NOBODY);
    else if (g.broken && !g.known && !g.wired && g.age > 10000) fail(g, NO_SERVER);
    else if (g.age > PATIENCE) fail(g, NO_WAY);
  }, 1000);

  // Called by the engine every frame: sends what is due on the relay and hands over what came in, one item per line.
  function take() {
    flush();
    if (!out.length) return "";
    const s = out.join("\n");
    out = [];
    return s;
  }

  // The link that brings a friend straight into this game. Empty inside another site's frame, where such a link would not arrive.
  function invite() {
    return game && game.host && ready() && window.top === window ? location.origin + location.pathname + "?g=" + game.code : "";
  }

  function copy(text) {
    const old = () => {
      const a = document.createElement("textarea");
      a.value = text; a.style.position = "fixed"; a.style.opacity = "0";
      document.body.append(a); a.select();
      try { document.execCommand("copy"); } catch { /* the text stays readable on the screen */ }
      a.remove(); document.getElementById("canvas").focus();
    };
    if (navigator.clipboard) navigator.clipboard.writeText(text).catch(old); else old();
  }

  addEventListener("pagehide", close);
  window.SumoDirect = {
    kind: () => "direct", state: () => able() ? 1 : 2, games: () => "[]", card() {}, host, join, close, send, kick, take, invite, copy,
    busy: () => !!game, home: () => "", code: () => game && game.host && ready() ? game.code : "", why: () => why || (game && game.up && !game.host ? ASLEEP : ""),
    way: () => game ? [...game.links.values()].map(l => l.conn ? "direct" : "relay").join(",") : "",
    asked: () => clean(new URLSearchParams(location.search).get("g")),
    eager: () => /[?&](g=|online)/.test(location.search),       // opened to play online, so the game starts on that page
  };
})();
