// Online play straight between browsers (WebRTC), for a copy of the game hosted anywhere outside Claude.
// Same calls as link.js. One player hosts and gets a five-letter code; up to three others join with the code or a link that holds it.
// PeerJS and its free server only introduce the browsers to each other, the game itself never passes through it.
// Every guest has two channels to the host: "sure" (in order, nothing lost) and "loose" (newest wins).
(() => {
  "use strict";
  const V = "sumo-smash-1", LETTERS = "abcdefghjkmnpqrstuvwxyz23456789", CHUNK = 15000, SILENCE = 12000;
  const PING = 0, MORE = 1, LAST = 2, BYE = 3;                 // first byte on the sure channel
  const NO_SERVER = "The service that connects players did not answer. Try again in a moment.";
  const NO_WAY = "Could not connect. Some school and office networks block this.";
  let peer = null, game = null, out = [], why = "", ticked = performance.now();
  const now = () => performance.now();
  const random = n => crypto.getRandomValues(new Uint32Array(n));
  const able = () => typeof RTCPeerConnection === "function" && typeof window.peerjs === "object";
  const encode = b => { let s = ""; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(s); };
  const decode = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

  function clean(code) {
    const s = String(code ?? ""), m = /[?&]g=([a-z0-9]+)/i.exec(s);
    return (m ? m[1] : s).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 5);
  }

  // ---- getting in and out
  function open(g, id) {
    close();
    why = ""; game = g; g.links = new Map(); g.gone = new Set(); g.tries = 0;
    peer = new window.peerjs.Peer(id, { debug: 0, ...window.SumoPeerServer });
    peer.on("error", e => { if (game === g) trouble(g, e.type); });
    peer.on("disconnected", () => { if (game === g && g.ready) setTimeout(() => again(g), 1500 * Math.min(++g.tries, 10)); });
    peer.on("open", () => { if (game === g) { g.tries = 0; g.ready = true; } });
  }

  function again(g) {
    if (game === g && peer && peer.disconnected && !peer.destroyed) peer.reconnect();
  }

  function trouble(g, type) {
    if (type === "unavailable-id") { if (g.host && !g.ready) host(); return; }   // somebody has that code already
    if (type === "peer-unavailable") { if (!g.host) fail(g, "No open game has that code."); return; }
    if (g.ready && g.links.size) return;                                          // the players are already connected to each other
    if (["network", "server-error", "socket-error", "socket-closed", "ssl-unavailable"].includes(type)) { if (!g.ready) fail(g, NO_SERVER); return; }
    if (!g.host) fail(g, NO_WAY);
  }

  function fail(g, text) {
    if (game !== g || g.up) return;
    why = text;
    if (!g.host) out.push("-1");
  }

  function host() {
    if (!able()) return false;
    let c = "";
    for (const n of random(5)) c += LETTERS[n % LETTERS.length];
    const g = { host: true, code: c, id: 1 };
    open(g, "sumosmash-" + c);
    peer.on("connection", conn => {
      const m = conn.metadata || {}, id = m.i;
      if (game !== g || m.v !== V || !Number.isInteger(id) || id < 2 || id > 2147483647 || g.links.has(id) || g.gone.has(id) || g.links.size >= 6) { conn.on("open", () => conn.close()); return; }
      wire(g, id, conn);
    });
    return true;
  }

  function join(code) {
    const c = clean(code);
    if (!able() || c.length !== 5) return 0;
    const g = { host: false, code: c, id: 2 + random(1)[0] % 2147480000 };
    open(g, "sumosmash-guest-" + [...random(4)].map(n => n.toString(36)).join(""));
    peer.on("open", () => {
      if (game !== g || g.links.size) return;
      const conn = peer.connect("sumosmash-" + c, { reliable: true, serialization: "raw", metadata: { v: V, i: g.id } });
      if (conn) wire(g, 1, conn);
    });
    return g.id;
  }

  function close() {
    const p = peer;
    game = null; peer = null; out = [];
    if (p) p.destroy();
  }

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
    });
    conn.on("data", d => { if (game === g && d instanceof ArrayBuffer) sure(id, l, new Uint8Array(d)); });
    conn.on("close", () => { if (game === g) drop(id, l); });
    conn.on("error", () => { if (game === g && !l.up) { if (g.host) drop(id, l); else fail(g, NO_WAY); } });
  }

  function drop(id, l) {
    if (game.links.get(id) !== l) return;
    game.links.delete(id);
    if (l.up) out.push("-" + id);
    l.up = false;
    l.conn.close();
  }

  // ---- hearing the others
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
    give(id, 1, b[1], whole);
  }

  function loose(id, l, b) {
    l.seen = now();
    if (b.length < 5) return;
    const q = new DataView(b.buffer, b.byteOffset).getUint32(1);
    if (q <= (l.got.get(b[0]) ?? -1)) return;                  // late: something newer has been here already
    l.got.set(b[0], q);
    give(id, 0, b[0], b.subarray(5));
  }

  function give(id, sure, ch, bytes) {
    if (out.length < 4000) out.push(id + " " + sure + " " + ch + " " + encode(bytes));
  }

  // ---- talking to the others
  function send(to, sure, ch, data) {
    if (!game) return;
    let parts = null;
    for (const [id, l] of game.links) {
      if (!l.up || !(to === id || to === 0 || (to < 0 && to !== -id))) continue;
      const b = parts ? null : decode(data);
      if (!parts) {
        parts = [];
        if (!sure) { const p = new Uint8Array(b.length + 5); p[0] = ch; p.set(b, 5); parts.push(p); }
        else for (let i = 0; i < b.length || i === 0; i += CHUNK) {
          const c = b.subarray(i, i + CHUNK), p = new Uint8Array(c.length + 2);
          p[0] = i + CHUNK >= b.length ? LAST : MORE; p[1] = ch; p.set(c, 2); parts.push(p);
        }
      }
      if (sure) { for (const p of parts) l.conn.send(p.buffer); continue; }
      if (l.loose.readyState !== "open" || l.loose.bufferedAmount > 40000) continue;   // a slow line skips states instead of falling behind
      new DataView(parts[0].buffer).setUint32(1, l.sent++);
      try { l.loose.send(parts[0]); } catch { /* closing */ }
    }
  }

  function kick(id) {
    const l = game && game.links.get(id);
    if (!l) return;
    game.gone.add(id);
    game.links.delete(id);
    if (l.up) { l.conn.send(new Uint8Array([BYE, 0]).buffer); out.push("-" + id); }
    l.up = false;
    setTimeout(() => l.conn.close(), 500);
  }

  setInterval(() => {
    const t = now(), slept = t - ticked > 4000;                // this page was asleep, so silence proves nothing
    ticked = t;
    if (!game) return;
    for (const [id, l] of [...game.links]) {
      if (!l.up) continue;
      if (slept) l.seen = t;
      if (t - l.seen > SILENCE) drop(id, l);
      else l.conn.send(new Uint8Array([PING]).buffer);
    }
  }, 1000);

  // Called by the engine every frame: hands over what came in, one item per line.
  function take() {
    if (!out.length) return "";
    const s = out.join("\n");
    out = [];
    return s;
  }

  // The link that brings a friend straight into this game. Empty inside another site's frame, where such a link would not arrive.
  function invite() {
    return game && game.host && game.ready && window.top === window ? location.origin + location.pathname + "?g=" + game.code : "";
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
    code: () => game && game.host && game.ready ? game.code : "", why: () => why, asked: () => clean(new URLSearchParams(location.search).get("g")),
    eager: () => /[?&](g=|online)/.test(location.search),       // opened to play online, so the game starts on that page
  };
})();
