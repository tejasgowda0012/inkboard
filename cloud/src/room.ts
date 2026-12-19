// One Durable Object per board. It is the single source of truth for the
// board's shapes: every change gets the next revision number, is stored in
// the object's SQLite database and is sent to everyone else on the board.
// Shapes are opaque JSON here; the apps own their format.
//
// Wire protocol (JSON text frames):
//   app  -> room  {t:"hello", rev, epoch}       after connecting
//   room -> app   {t:"welcome", epoch, rev, full, you, peers, people}
//                 {t:"sync", items, del}         zero or more chunks
//                 {t:"synced", rev}
//   app  -> room  {t:"ops", id, put:[shape], del:[id]}
//   room -> app   {t:"ack", id, rev, at}         to the sender
//                 {t:"ops", rev, by, at, items, del} to everyone else
//   app  -> room  {t:"presence", cursor:[x,y]|null, sel:[id], tool, view:[l,t,r,b]}
//   room -> app   {t:"presence", conn, user, ...}, {t:"join", conn, user}, {t:"leave", conn}
//                 {t:"error", code, message}
// An item is {s: shape, c: createdBy, e: editedBy, at: editedAt}.
//
// Agents (MCP clients, see src/mcp.ts) have no socket. The Worker calls
// /internal/ops for them, and the room shows them to everyone as a peer
// with conn "agent-…" that joins on its first change, points its cursor at
// what it last changed and leaves after AGENT_IDLE_MS without changes.

import { DurableObject } from "cloudflare:workers";
import type { Env, Person, Role } from "./env";

/** The record that lists a board's pages in order. */
const PAGES_ID = "~pages";
const CHUNK_BYTES = 512 << 10;
const MAX_ID = 128;
const MAX_SHAPE_BYTES = 4 << 20;
const MAX_SELECTION = 500;
const TOUCH_MS = 15_000;
const AGENT_IDLE_MS = 60_000;
/** While anyone is connected, the board list hears who is here this often. */
const LIVE_REFRESH_MS = 5 * 60_000;

interface Attachment {
  conn: string;
  /** Closed by the room; gone even before its close handshake ends. */
  gone?: boolean;
  user: Person;
  role: Role;
  presence: Presence | null;
  /** Presence frames allowed in the current second. */
  budget: [number, number];
}

interface Presence {
  cursor: [number, number] | null;
  sel: string[];
  tool: string;
  view: [number, number, number, number] | null;
}

type Row = {
  id: string;
  data: string | null;
  rev: number;
  deleted: number;
  created_by: string;
  edited_by: string;
  edited_at: number;
};

interface AgentPeer {
  conn: string;
  user: Person;
  presence: Presence;
  until: number;
}

export class BoardRoom extends DurableObject<Env> {
  private sql: SqlStorage;
  private lastTouch = 0;
  private lastEditor = "";
  private liveAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS shapes (
        id TEXT PRIMARY KEY, data TEXT, rev INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL, edited_by TEXT NOT NULL, edited_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS shapes_rev ON shapes(rev);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agents (conn TEXT PRIMARY KEY, data TEXT NOT NULL, until INTEGER NOT NULL);
    `);
    if (this.meta("epoch") === null) {
      this.setMeta("epoch", crypto.randomUUID());
      this.setMeta("rev", "0");
    }
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }

  private meta(k: string): string | null {
    const rows = this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray();
    return rows.length ? rows[0].v : null;
  }

  private setMeta(k: string, v: string) {
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
  }

  private get rev(): number {
    return Number(this.meta("rev") ?? 0);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    // Identity and role were checked by the Worker, which strips these
    // headers from anything the app sends.
    const user = JSON.parse(req.headers.get("x-ink-user") ?? "null") as Person | null;
    const role = req.headers.get("x-ink-role") as Role | null;
    const board = req.headers.get("x-ink-board");
    if (board && this.meta("board") === null) this.setMeta("board", board);

    if (url.pathname.endsWith("/socket")) {
      if (req.headers.get("upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
      if (!user || !role) return new Response("Forbidden", { status: 403 });
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, [user.id, user.email]);
      const att: Attachment = { conn: crypto.randomUUID().slice(0, 8), user, role, presence: null, budget: [0, 0] };
      server.serializeAttachment(att);
      this.remember(user);
      // The web app sends its token as a subprotocol and needs one picked.
      const offered = (req.headers.get("sec-websocket-protocol") ?? "").split(",").map((p) => p.trim());
      const headers = offered.includes("inkboard") ? { "sec-websocket-protocol": "inkboard" } : undefined;
      return new Response(null, { status: 101, webSocket: client, headers });
    }
    if (url.pathname === "/internal/revalidate" && req.method === "POST") {
      const { emails, all, code } = (await req.json()) as { emails?: string[]; all?: boolean; code?: number };
      const wanted = new Set((emails ?? []).map((e) => e.toLowerCase()));
      const closed = new Set<WebSocket>();
      for (const ws of this.ctx.getWebSockets()) {
        const att = ws.deserializeAttachment() as Attachment;
        if (all || wanted.has(att.user.email.toLowerCase())) {
          att.gone = true;
          ws.serializeAttachment(att);
          ws.close(code ?? 4001, "Access changed");
          closed.add(ws);
          // Closing from here does not always reach webSocketClose.
          this.broadcast({ t: "leave", conn: att.conn }, ws);
        }
      }
      if (closed.size) await this.writeLive(closed);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/internal/snapshot") {
      return Response.json({ epoch: this.meta("epoch"), rev: this.rev, items: this.items(0).items, people: this.people() });
    }
    if (url.pathname === "/internal/ops" && req.method === "POST") {
      if (!user || role === "viewer" || !role) return new Response("Forbidden", { status: 403 });
      const body = (await req.json()) as {
        put?: unknown[]; del?: unknown[]; page?: string; cursor?: [number, number] | null;
        /** Record ids that must not exist, or must exist, for the change to apply. */
        absent?: string[]; present?: string[];
      };
      // Checked and applied with no await between, so nothing changes in between.
      const conflict = this.precondition(body.absent ?? [], body.present ?? []);
      if (conflict) return Response.json({ error: conflict }, { status: 409 });
      const agent = req.headers.get("x-ink-agent");
      if (agent) this.remember(user);
      const result = this.apply(user, body.put ?? [], body.del ?? [], null);
      if (typeof result === "string") return Response.json({ error: result }, { status: 400 });
      if (agent) await this.agentActed(agent, user, String(body.page ?? ""), body.cursor ?? null);
      await this.touch(user);
      return Response.json({ rev: result.rev });
    }
    if (url.pathname === "/internal/presence") {
      return Response.json(this.peers(null));
    }
    return new Response("Not found", { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const att = ws.deserializeAttachment() as Attachment;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
    } catch {
      return this.send(ws, { t: "error", code: "bad_message", message: "Messages must be JSON" });
    }
    switch (msg.t) {
      case "hello":
        return this.hello(ws, att, msg);
      case "ops": {
        if (att.role === "viewer") {
          return this.send(ws, { t: "error", code: "read_only", message: "You can view this board but not edit it", id: msg.id });
        }
        const result = this.apply(att.user, msg.put, msg.del, ws);
        if (typeof result === "string") return this.send(ws, { t: "error", code: "bad_ops", message: result, id: msg.id });
        this.send(ws, { t: "ack", id: msg.id, rev: result.rev, at: result.at });
        await this.touch(att.user);
        return;
      }
      case "presence":
        return this.presence(ws, att, msg);
      case "ping":
        return this.send(ws, { t: "pong" });
      default:
        return this.send(ws, { t: "error", code: "unknown", message: `Unknown message ${String(msg.t)}` });
    }
  }

  async webSocketClose(ws: WebSocket, code: number) {
    this.left(ws);
    try {
      ws.close(code === 1005 ? 1000 : code, "Closed");
    } catch {
      // Already closed.
    }
  }

  async webSocketError(ws: WebSocket) {
    this.left(ws);
  }

  private left(ws: WebSocket) {
    const att = ws.deserializeAttachment() as Attachment;
    this.broadcast({ t: "leave", conn: att.conn }, ws);
    this.ctx.waitUntil(this.writeLive(new Set([ws])));
  }

  private precondition(absent: string[], present: string[]): string | null {
    const live = (id: string) => this.sql.exec("SELECT 1 FROM shapes WHERE id = ? AND deleted = 0", id).toArray().length > 0;
    const taken = absent.find(live);
    if (taken === PAGES_ID) return "Someone else just started this board; read it again and retry";
    if (taken) return `Shape ${taken.split("/").slice(1).join("/")} already exists; use update_shapes to change it`;
    const gone = present.find((id) => !live(id));
    if (gone) return `Shape ${gone.split("/").slice(1).join("/")} does not exist; use add_shapes to add it`;
    return null;
  }

  private remember(user: Person) {
    this.sql.exec(
      "INSERT INTO people (id, name, color) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, color = excluded.color",
      user.id, user.name, user.color,
    );
  }

  /** Agents changed something recently enough to count as here. */
  private agents(): AgentPeer[] {
    const t = Date.now();
    return this.sql.exec<{ data: string; until: number }>("SELECT data, until FROM agents").toArray()
      .filter((r) => r.until > t)
      .map((r) => JSON.parse(r.data) as AgentPeer);
  }

  /** Shows an agent as on the board, pointing at what it just changed. */
  private async agentActed(key: string, user: Person, page: string, cursor: [number, number] | null) {
    const conn = `agent-${key.slice(0, 8)}`;
    const existing = this.sql.exec<{ until: number }>("SELECT until FROM agents WHERE conn = ?", conn).toArray()[0];
    const fresh = !existing || existing.until <= Date.now();
    const presence: Presence = { cursor, sel: [], tool: `${page}|agent`, view: null };
    const peer: AgentPeer = { conn, user, presence, until: Date.now() + AGENT_IDLE_MS };
    this.sql.exec(
      "INSERT INTO agents (conn, data, until) VALUES (?, ?, ?) ON CONFLICT(conn) DO UPDATE SET data = excluded.data, until = excluded.until",
      conn, JSON.stringify(peer), peer.until,
    );
    if (fresh) {
      this.broadcast({ t: "join", conn, user, role: "editor", agent: true, ...presence }, null);
      await this.writeLive(null);
    }
    this.broadcast({ t: "presence", conn, user: user.id, ...presence }, null);
    await this.scheduleLeave();
  }

  /** The next alarm: an agent leaving, or refreshing who is here. */
  private async scheduleLeave() {
    const leave = this.sql.exec<{ until: number | null }>("SELECT MIN(until) AS until FROM agents").toArray()[0]?.until;
    const refresh = this.ctx.getWebSockets().length ? Date.now() + LIVE_REFRESH_MS : null;
    const next = Math.min(leave ? leave + 500 : Infinity, refresh ?? Infinity);
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next);
  }

  /** Agents that stopped changing things leave. */
  async alarm() {
    const t = Date.now();
    const gone = this.sql.exec<{ conn: string }>("SELECT conn FROM agents WHERE until <= ?", t).toArray();
    this.sql.exec("DELETE FROM agents WHERE until <= ?", t);
    for (const g of gone) this.broadcast({ t: "leave", conn: g.conn }, null);
    // Rewritten even with no change, so a list that outlives a lost room expires.
    await this.writeLive(null);
    await this.scheduleLeave();
  }

  /** Writes who is on the board to the board list, leaving out `closing`.
   * An older write that lands late never replaces a newer one. */
  private async writeLive(closing: Set<WebSocket> | null) {
    const board = this.meta("board");
    if (!board) return;
    const at = Math.max(Date.now(), this.liveAt + 1);
    this.liveAt = at;
    const names: string[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (closing?.has(ws)) continue;
      const att = ws.deserializeAttachment() as Attachment;
      if (att.gone) continue;
      const name = att.user.name;
      if (!names.includes(name)) names.push(name);
    }
    for (const a of this.agents()) if (!names.includes(a.user.name)) names.push(a.user.name);
    try {
      await this.env.DB.prepare("UPDATE boards SET live = ?, live_at = ? WHERE id = ? AND live_at < ?").bind(JSON.stringify(names.slice(0, 20)), at, board, at).run();
    } catch {
      // The list is cosmetic; the next join or leave writes it again.
    }
  }

  private send(ws: WebSocket, msg: unknown) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // The socket is closing; its close handler cleans up.
    }
  }

  private broadcast(msg: unknown, except: WebSocket | null) {
    const text = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try {
        ws.send(text);
      } catch {
        // Ignore sockets that are going away.
      }
    }
  }

  private people(): Record<string, { name: string; color: string }> {
    const out: Record<string, { name: string; color: string }> = {};
    for (const p of this.sql.exec<{ id: string; name: string; color: string }>("SELECT id, name, color FROM people")) {
      out[p.id] = { name: p.name, color: p.color };
    }
    return out;
  }

  private peers(except: WebSocket | null) {
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      const a = ws.deserializeAttachment() as Attachment;
      if (a.gone) continue;
      out.push({ conn: a.conn, user: a.user, role: a.role, ...(a.presence ?? {}) });
    }
    for (const a of this.agents()) out.push({ conn: a.conn, user: a.user, role: "editor", agent: true, ...a.presence });
    return out;
  }

  /** Shapes changed after `since`, as items and deleted ids. */
  private items(since: number) {
    const items: unknown[] = [];
    const del: string[] = [];
    for (const r of this.sql.exec<Row>("SELECT * FROM shapes WHERE rev > ? ORDER BY rev", since)) {
      if (r.deleted) del.push(r.id);
      else items.push({ s: JSON.parse(r.data!), c: r.created_by, e: r.edited_by, at: r.edited_at });
    }
    return { items, del };
  }

  private hello(ws: WebSocket, att: Attachment, msg: Record<string, unknown>) {
    const epoch = this.meta("epoch")!;
    const rev = this.rev;
    const known = typeof msg.rev === "number" && msg.epoch === epoch && msg.rev <= rev ? msg.rev : 0;
    const full = known === 0;
    this.send(ws, {
      t: "welcome",
      epoch,
      rev,
      full,
      you: { conn: att.conn, user: att.user, role: att.role },
      peers: this.peers(ws),
      people: this.people(),
    });
    const { items, del } = this.items(known);
    // Large boards go out in several frames.
    let chunk: unknown[] = [];
    let bytes = 0;
    for (const item of items) {
      const size = JSON.stringify(item).length;
      if (chunk.length && bytes + size > CHUNK_BYTES) {
        this.send(ws, { t: "sync", items: chunk, del: [] });
        chunk = [];
        bytes = 0;
      }
      chunk.push(item);
      bytes += size;
    }
    this.send(ws, { t: "sync", items: chunk, del: full ? [] : del });
    this.send(ws, { t: "synced", rev });
    this.broadcast({ t: "join", conn: att.conn, user: att.user, role: att.role }, ws);
    this.ctx.waitUntil(this.writeLive(null).then(() => this.scheduleLeave()));
  }

  /** Stores a batch under one new revision and tells everyone except `from`. */
  private apply(user: Person, put: unknown, del: unknown, from: WebSocket | null): { rev: number; at: number } | string {
    const puts = Array.isArray(put) ? put : [];
    const dels = Array.isArray(del) ? del : [];
    for (const s of puts) {
      if (typeof s !== "object" || s === null || Array.isArray(s)) return "Each shape must be an object";
      const id = (s as { id?: unknown }).id;
      if (typeof id !== "string" || !id || id.length > MAX_ID) return "Each shape needs a string id";
    }
    for (const id of dels) if (typeof id !== "string" || !id || id.length > MAX_ID) return "Deleted ids must be strings";
    if (!puts.length && !dels.length) return { rev: this.rev, at: Date.now() };

    const rev = this.rev + 1;
    const at = Date.now();
    const items: unknown[] = [];
    const removed: string[] = [];
    this.ctx.storage.transactionSync(() => {
      for (const s of puts as { id: string }[]) {
        const data = JSON.stringify(s);
        if (data.length > MAX_SHAPE_BYTES) continue;
        const prev = this.sql.exec<{ created_by: string; deleted: number }>("SELECT created_by, deleted FROM shapes WHERE id = ?", s.id).toArray()[0];
        const createdBy = prev && !prev.deleted ? prev.created_by : user.id;
        this.sql.exec(
          `INSERT INTO shapes (id, data, rev, deleted, created_by, edited_by, edited_at) VALUES (?, ?, ?, 0, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET data = excluded.data, rev = excluded.rev, deleted = 0,
             created_by = excluded.created_by, edited_by = excluded.edited_by, edited_at = excluded.edited_at`,
          s.id, data, rev, createdBy, user.id, at,
        );
        items.push({ s, c: createdBy, e: user.id, at });
      }
      for (const id of dels as string[]) {
        const cur = this.sql.exec("UPDATE shapes SET data = NULL, deleted = 1, rev = ?, edited_by = ?, edited_at = ? WHERE id = ? AND deleted = 0", rev, user.id, at, id);
        if (cur.rowsWritten > 0) removed.push(id);
      }
      this.setMeta("rev", String(rev));
    });
    this.broadcast({ t: "ops", rev, by: user.id, at, items, del: removed }, from);
    return { rev, at };
  }

  private presence(ws: WebSocket, att: Attachment, msg: Record<string, unknown>) {
    const second = Math.floor(Date.now() / 1000);
    if (att.budget[0] !== second) att.budget = [second, 0];
    if (++att.budget[1] > 40) return;
    const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
    const cursor = Array.isArray(msg.cursor) && msg.cursor.length === 2 && msg.cursor.every(finite) ? (msg.cursor as [number, number]) : null;
    const view = Array.isArray(msg.view) && msg.view.length === 4 && msg.view.every(finite) ? (msg.view as Presence["view"]) : null;
    const sel = Array.isArray(msg.sel) ? msg.sel.filter((id): id is string => typeof id === "string" && id.length <= MAX_ID).slice(0, MAX_SELECTION) : [];
    const tool = typeof msg.tool === "string" ? msg.tool.slice(0, 24) : "";
    att.presence = { cursor, sel, tool, view };
    ws.serializeAttachment(att);
    this.broadcast({ t: "presence", conn: att.conn, user: att.user.id, cursor, sel, tool, view }, ws);
  }

  /** Keeps the board list's "last edited" time and editor roughly current. */
  private async touch(by: Person) {
    const board = this.meta("board");
    if (!board || (Date.now() - this.lastTouch < TOUCH_MS && this.lastEditor === by.name)) return;
    this.lastTouch = Date.now();
    this.lastEditor = by.name;
    try {
      await this.env.DB.prepare("UPDATE boards SET updated_at = ?, edited_by = ? WHERE id = ?").bind(this.lastTouch, by.name, board).run();
    } catch {
      // The list time is cosmetic; a failed update is retried on the next edit.
    }
  }
}
