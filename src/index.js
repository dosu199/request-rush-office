// Request Rush: tiny multiplayer room on Cloudflare Workers + one Durable Object.
// The Worker serves public/index.html and forwards /ws to a single "office" room.
// The room relays movement and game events between players and keeps the leaderboard
// in its built-in SQLite storage.
import { DurableObject } from "cloudflare:workers";

const TOOLS = new Set(["wrench", "screw", "hammer", "thermos"]);
const EVENTS = new Set(["fixing", "idle", "fixed", "finish", "reset"]);
const DESKS = 10;
const STEAL_SHIELD = 5000; // after the duck changes hands, it can't be stolen for 5 s
const STEAL_REACH = 90;   // how close the thief must stand to the holder
// Same list as DUCK_SPOTS in public/index.html (where the duck can hide).
const DUCK_SPOTS = [[100, 1010], [1690, 1005], [1210, 66], [90, 740], [1695, 460], [930, 1005], [1700, 660], [420, 335]];

const str = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max) : "");
const num = (v, fallback, min = 0, max = 2000) => (Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback);
const color = (v) => (typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v) ? v : "#2560D6");

// What other players are allowed to see about someone (never the private pid).
const pub = (a) => ({ id: a.id, name: a.name, kind: a.kind, color: a.color, tool: a.tool, x: a.x, y: a.y, d: a.d, u: a.u, w: false, dr: false, f: a.f, fixing: a.fixing, duck: !!a.duck, ready: !!a.ready });

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS scores (pid TEXT PRIMARY KEY, name TEXT, time INTEGER, tool TEXT, at INTEGER)");
    // Added later for the podium (the table may already exist without these columns).
    for (const col of ["kind", "color"]) {
      try { ctx.storage.sql.exec(`ALTER TABLE scores ADD COLUMN ${col} TEXT`); } catch (e) { /* already there */ }
    }
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)");
  }

  board() {
    return this.ctx.storage.sql.exec("SELECT name, time, tool, kind, color FROM scores ORDER BY time ASC LIMIT 100").toArray();
  }

  // The duck: one hiding spot per game, and whoever found it first.
  getDuck() {
    if (!this.duck) {
      const row = this.ctx.storage.sql.exec("SELECT v FROM meta WHERE k = 'duck'").toArray()[0];
      try { this.duck = row ? JSON.parse(row.v) : null; } catch (e) { this.duck = null; }
      if (!this.duck) this.newDuck();
    }
    return this.duck;
  }

  newDuck() {
    this.duck = { spot: Math.floor(Math.random() * DUCK_SPOTS.length), finder: null };
    this.ctx.storage.sql.exec("INSERT INTO meta (k, v) VALUES ('duck', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(this.duck));
  }

  // The round: "lobby" (players get ready) or "playing" (clock started by the host at startAt).
  getRound() {
    if (!this.round) {
      const row = this.ctx.storage.sql.exec("SELECT v FROM meta WHERE k = 'round'").toArray()[0];
      try { this.round = row ? JSON.parse(row.v) : null; } catch (e) { this.round = null; }
      if (!this.round) this.round = { phase: "lobby", startAt: 0 };
    }
    return this.round;
  }

  // Clear the leaderboard, hide a new duck and send everyone back to the lobby.
  async resetAll() {
    this.ctx.storage.sql.exec("DELETE FROM scores");
    this.newDuck();
    for (const s of this.ctx.getWebSockets()) {
      const o = s.deserializeAttachment();
      if (o && o.duck) { o.duck = false; s.serializeAttachment(o); }
    }
    this.broadcast({ t: "board", board: [], duck: this.duckPub() });
    await this.toLobby();
  }

  async toLobby() {
    for (const p of this.players()) { Object.assign(p.a, { ready: false, f: 0, fixing: null }); p.ws.serializeAttachment(p.a); }
    await this.ctx.storage.deleteAlarm();
    this.setRound({ phase: "lobby", startAt: 0 });
  }

  // End the round: clocks stop, desks lock, and everyone sees the podium.
  endRound(at) {
    const r = this.getRound();
    if (r.phase !== "playing") return;
    this.setRound({ ...r, phase: "ended", endedAt: at || Date.now() });
    this.broadcast({ t: "podium" });
  }

  // Fires when the optional time limit runs out.
  async alarm() {
    const r = this.getRound();
    if (r.phase === "playing" && r.limit && Date.now() >= r.startAt + r.limit - 100) this.endRound(r.startAt + r.limit);
  }

  setRound(r) {
    this.round = r;
    this.ctx.storage.sql.exec("INSERT INTO meta (k, v) VALUES ('round', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(r));
    this.broadcast({ t: "round", phase: r.phase, startAt: r.startAt, endedAt: r.endedAt || 0, limit: r.limit || 0, now: Date.now() });
  }

  roundPub() {
    const r = this.getRound();
    return { phase: r.phase, startAt: r.startAt, endedAt: r.endedAt || 0, limit: r.limit || 0, now: Date.now() };
  }

  players(except) {
    const out = [];
    for (const s of this.ctx.getWebSockets()) {
      if (s === except) continue;
      const o = s.deserializeAttachment();
      if (o && o.joined && !o.admin) out.push({ ws: s, a: o });
    }
    return out;
  }

  duckPub() {
    const d = this.getDuck();
    const f = d.finder;
    return { spot: d.spot, finder: f ? { name: f.name, kind: f.kind, color: f.color, tool: f.tool } : null, safeUntil: (d.since || 0) + STEAL_SHIELD, now: Date.now() };
  }

  broadcast(msg, except) {
    const text = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      const a = ws.deserializeAttachment();
      if (!a || !a.joined) continue;
      try { ws.send(text); } catch (e) { /* socket closing */ }
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/admin/reset") {
      await this.resetAll();
      return new Response("Leaderboard cleared, a new duck is hidden and everyone is back in the lobby.\n");
    }
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    server.serializeAttachment({ id: crypto.randomUUID().slice(0, 8), joined: false, local });
    server.send(JSON.stringify({ t: "board", board: this.board(), duck: this.duckPub() }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 2000) return;
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m !== "object") return;
    const a = ws.deserializeAttachment() || {};

    if (m.t === "hello") {
      const first = !a.joined;
      Object.assign(a, {
        joined: true,
        pid: str(m.pid, 64) || a.id,
        name: str(m.name, 24) || "Player",
        kind: m.kind === "f" ? "f" : "m",
        color: color(m.color),
        tool: TOOLS.has(m.tool) ? m.tool : "wrench",
        x: num(m.x, 930), y: num(m.y, 535), d: m.d === -1 ? -1 : 1, u: !!m.u,
        f: num(m.f, 0, 0, DESKS), fixing: null, ready: false, admin: false,
      });
      const d = this.getDuck();
      a.duck = !!(d.finder && d.finder.pid === a.pid);
      ws.serializeAttachment(a);
      const others = this.players(ws).map((p) => pub(p.a));
      ws.send(JSON.stringify({ t: "welcome", id: a.id, players: others, board: this.board(), duck: this.duckPub(), mine: a.duck, round: this.roundPub() }));
      if (first) this.broadcast({ t: "join", p: pub(a) }, ws);
      return;
    }
    // The host: watches everyone, has no character, starts rounds.
    if (m.t === "admin") {
      if (a.joined) return; // already in the game
      const ok = a.local || (this.env.RESET_KEY && typeof m.key === "string" && m.key === this.env.RESET_KEY);
      if (!ok) {
        // An empty key is just "am I allowed?"; count only real wrong keys, and cut off after 5.
        if (m.key) { a.fails = (a.fails || 0) + 1; ws.serializeAttachment(a); }
        ws.send(JSON.stringify({ t: "adminFail", tried: !!m.key, left: Math.max(0, 5 - (a.fails || 0)) }));
        if ((a.fails || 0) >= 5) { try { ws.close(4003, "too many tries"); } catch (e) { /* closed */ } }
        return;
      }
      Object.assign(a, { joined: true, admin: true, name: "Host" });
      ws.serializeAttachment(a);
      const others = this.players(ws).map((p) => pub(p.a));
      ws.send(JSON.stringify({ t: "welcome", id: a.id, admin: true, players: others, board: this.board(), duck: this.duckPub(), round: this.roundPub() }));
      return;
    }
    if (!a.joined) return;

    if (a.admin) {
      if (m.t === "start") {
        const ps = this.players();
        const waiting = ps.filter((p) => !p.a.ready).map((p) => p.a.name);
        if (!ps.length) { ws.send(JSON.stringify({ t: "adminMsg", text: "Nobody has joined yet." })); return; }
        if (waiting.length) { ws.send(JSON.stringify({ t: "adminMsg", text: "Still waiting for: " + waiting.join(", ") })); return; }
        if (this.getRound().phase !== "lobby") { ws.send(JSON.stringify({ t: "adminMsg", text: "Go back to the lobby first." })); return; }
        const limit = [0, 5, 10, 15, 20].includes(m.limit) ? m.limit * 60000 : 0; // optional time limit in minutes
        const startAt = Date.now() + 5800; // 5 start lights, 1 per second
        this.setRound({ phase: "playing", startAt, limit });
        if (limit) await this.ctx.storage.setAlarm(startAt + limit);
      }
      if (m.t === "end") { await this.ctx.storage.deleteAlarm(); this.endRound(); }
      if (m.t === "lobby") await this.toLobby();
      if (m.t === "podium") this.broadcast({ t: "podium" });
      if (m.t === "reset") { await this.resetAll(); ws.send(JSON.stringify({ t: "adminMsg", text: "Leaderboard cleared and a new duck is hidden." })); }
      return;
    }

    if (m.t === "ready") {
      a.ready = !!m.v;
      ws.serializeAttachment(a);
      this.broadcast({ t: "ready", id: a.id, v: a.ready }, ws);
      return;
    }

    if (m.t === "move") {
      a.x = num(m.x, a.x); a.y = num(m.y, a.y); a.d = m.d === -1 ? -1 : 1; a.u = !!m.u;
      ws.serializeAttachment(a);
      this.broadcast({ t: "move", id: a.id, x: a.x, y: a.y, d: a.d, w: !!m.w, u: a.u, dr: !!m.dr, vx: num(m.vx, 0, -900, 900), vy: num(m.vy, 0, -900, 900) }, ws);
      return;
    }

    // Quick reactions ("Hi!", "GG", ...): at most one per 0.7 s per player.
    if (m.t === "react") {
      const r = num(m.r, -1, -1, 3);
      const now = Date.now();
      if (r < 0 || now - (a.lr || 0) < 700) return;
      a.lr = now;
      ws.serializeAttachment(a);
      this.broadcast({ t: "react", id: a.id, r }, ws);
      return;
    }

    // Duck hunt: the first player standing next to the duck gets it.
    if (m.t === "duck") {
      const d = this.getDuck();
      a.x = num(m.x, a.x); a.y = num(m.y, a.y);
      const [dx, dy] = DUCK_SPOTS[d.spot] || DUCK_SPOTS[0];
      if (d.finder || Math.hypot(a.x - dx, a.y - dy) > 90) {
        ws.send(JSON.stringify({ t: "board", board: this.board(), duck: this.duckPub() }));
        return;
      }
      d.finder = { pid: a.pid, name: a.name, kind: a.kind, color: a.color, tool: a.tool };
      d.since = Date.now();
      this.ctx.storage.sql.exec("INSERT INTO meta (k, v) VALUES ('duck', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(d));
      a.duck = true;
      ws.serializeAttachment(a);
      this.broadcast({ t: "duck", id: a.id, name: a.name, duck: this.duckPub() });
      return;
    }

    // Steal the duck: stand next to the holder and press E (only while a round is running).
    if (m.t === "steal") {
      const d = this.getDuck();
      const fail = (reason) => ws.send(JSON.stringify({ t: "stealFail", reason }));
      if (this.getRound().phase !== "playing") return fail("The duck can only be stolen during a round.");
      if (!d.finder || a.duck) return fail("Nobody to steal from.");
      if (Date.now() < (d.since || 0) + STEAL_SHIELD) return fail("The duck is protected for a moment.");
      a.x = num(m.x, a.x); a.y = num(m.y, a.y);
      const holder = this.players(ws).find((p) => p.a.duck && p.a.pid === d.finder.pid);
      if (!holder) return fail("The duck holder isn't here right now.");
      if (Math.hypot(holder.a.x - a.x, holder.a.y - a.y) > STEAL_REACH) return fail("Get closer to steal the duck.");
      holder.a.duck = false; holder.ws.serializeAttachment(holder.a);
      a.duck = true; ws.serializeAttachment(a);
      d.finder = { pid: a.pid, name: a.name, kind: a.kind, color: a.color, tool: a.tool };
      d.since = Date.now();
      this.ctx.storage.sql.exec("INSERT INTO meta (k, v) VALUES ('duck', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(d));
      this.broadcast({ t: "duck", id: a.id, name: a.name, from: holder.a.id, fromName: holder.a.name, duck: this.duckPub() });
      return;
    }

    if (m.t === "ev" && EVENTS.has(m.k)) {
      const out = { t: "ev", id: a.id, k: m.k, desk: str(m.desk, 40) };
      if (m.k === "fixing") a.fixing = out.desk || "a desk";
      else a.fixing = null;
      if (m.k === "fixed") a.f = num(m.n, a.f, 0, DESKS);
      if (m.k === "reset") a.f = 0;
      if (m.k === "finish") {
        const r = this.getRound();
        if (r.phase === "ended" && Date.now() > (r.endedAt || 0) + 2000) return; // too late, the round is over
        a.f = DESKS;
        out.time = num(m.time, 0, 1000, 3600000);
        this.ctx.storage.sql.exec(
          "INSERT INTO scores (pid, name, time, tool, at, kind, color) VALUES (?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(pid) DO UPDATE SET name = excluded.name, tool = excluded.tool, at = excluded.at, kind = excluded.kind, color = excluded.color, time = MIN(scores.time, excluded.time)",
          a.pid, a.name, out.time, a.tool, Date.now(), a.kind, a.color
        );
      }
      out.n = a.f;
      ws.serializeAttachment(a);
      this.broadcast(out, ws);
      if (m.k === "finish") this.broadcast({ t: "board", board: this.board(), duck: this.duckPub() });
    }
  }

  async webSocketClose(ws) { this.leave(ws); }
  async webSocketError(ws) { this.leave(ws); }

  leave(ws) {
    const a = ws.deserializeAttachment();
    try { ws.close(1000, "bye"); } catch (e) { /* already closed */ }
    if (a && a.joined) this.broadcast({ t: "leave", id: a.id }, ws);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/ws" || url.pathname === "/admin/reset") {
      // On your own computer (npm run dev) the reset needs no key; the live site always does.
      const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
      if (url.pathname === "/admin/reset" && !local && (!env.RESET_KEY || url.searchParams.get("key") !== env.RESET_KEY)) {
        return new Response("Not allowed\n", { status: 403 });
      }
      const room = env.ROOM.get(env.ROOM.idFromName("office"));
      return room.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};
