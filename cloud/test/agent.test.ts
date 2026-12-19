import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { cleanShape } from "../src/agent";
import { Client, api, signIn, type Who } from "./helpers";

/** A board as the app makes it: opened at once, with its first page "p1". */
async function newBoard(who: Who, title = "Plan", open = true) {
  const board = (await (await api(who, "POST", "/api/boards", { title })).json()) as { id: string };
  if (open) {
    const c = await Client.connect(who, board.id);
    c.send({ t: "ops", id: 1, put: [{ id: "~pages", pages: ["p1"] }] });
    await c.next((m) => m.t === "ack");
    c.close();
  }
  return board;
}

async function agentKey(who: Who, label = "Claude") {
  const res = await api(who, "POST", "/api/agents", { label });
  expect(res.status).toBe(201);
  const key = (await res.json()) as { id: string; token: string; label: string };
  return { ...key, agent: { ...who, token: key.token } as Who };
}

const call = (who: Who, tool: string, args: unknown = {}) => api(who, "POST", `/api/agent/${tool}`, args);

async function rpc(who: Who, body: unknown) {
  const res = await SELF.fetch("https://inkboard.test/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${who.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: res.status === 202 ? null : ((await res.json()) as any) };
}

describe("agent keys", () => {
  it("are listed, open only the agent endpoints, and can be removed", async () => {
    const ana = await signIn("ana-k@example.com", "Ana Rao");
    const { id, token, agent } = await agentKey(ana);
    expect(token).toMatch(/^ink_agent_/);
    const listed = (await (await api(ana, "GET", "/api/agents")).json()) as { keys: { id: string; label: string }[] };
    expect(listed.keys).toEqual([expect.objectContaining({ id, label: "Claude" })]);
    // The key cannot act as the person elsewhere.
    expect((await api(agent, "GET", "/api/boards")).status).toBe(403);
    expect((await api(agent, "POST", "/api/agents", {})).status).toBe(403);
    // A normal session cannot use the agent endpoints.
    expect((await call(ana, "list_boards")).status).toBe(403);
    expect((await call(agent, "list_boards")).status).toBe(200);
    expect((await api(ana, "DELETE", `/api/agents/${id}`)).status).toBe(200);
    expect((await call(agent, "list_boards")).status).toBe(401);
  });
});

describe("agent tools", () => {
  it("draw on a board live, under the agent's own name", async () => {
    const ana = await signIn("ana-a@example.com", "Ana Rao");
    const board = await newBoard(ana);
    const { agent } = await agentKey(ana);
    const a = await Client.connect(ana, board.id);

    const boards = (await (await call(agent, "list_boards")).json()) as { boards: { id: string; title: string }[] };
    expect(boards.boards.map((b) => b.id)).toContain(board.id);

    const added = await call(agent, "add_shapes", {
      board: board.id,
      shapes: [{ id: "n1", tool: "text", points: [[10, 20]], text: "Hi", color: "#ff0000" }, { id: "b1", tool: "rectangle", points: [[0, 0], [100, 50]] }],
    });
    expect(added.status).toBe(200);
    const out = (await added.json()) as { page: string; added: string[] };
    expect(out.added).toEqual(["n1", "b1"]);

    // Ana sees the agent arrive, its change and its cursor.
    const join = await a.next((m) => m.t === "join");
    expect(join).toMatchObject({ agent: true, user: { name: "Claude · Ana" } });
    const ops = await a.next((m) => m.t === "ops");
    expect(ops.by).toBe(join.user.id);
    const shapes = ops.items.filter((i: any) => i.s.shape).map((i: any) => i.s);
    expect(shapes[0]).toMatchObject({ id: `${out.page}/n1`, page: out.page, shape: { id: "n1", tool: "text", color: 0xffff0000 } });
    const presence = await a.next((m) => m.t === "presence" && m.conn === join.conn);
    expect(presence.tool).toBe(`${out.page}|agent`);
    expect(presence.cursor).toEqual([50, 25]);

    // It reads back what is there, who is here and what changed.
    const read = (await (await call(agent, "read_board", { board: board.id })).json()) as any;
    expect(read.total).toBe(2);
    expect(read.pages).toEqual([{ key: out.page, index: 0, shapes: 2 }]);
    expect(read.here.map((h: any) => h.name)).toEqual(expect.arrayContaining(["Ana Rao", "Claude · Ana"]));
    expect(read.recent[0].by).toBe("Claude · Ana");

    // Existing ids are refused for add, missing ones for update.
    expect((await call(agent, "add_shapes", { board: board.id, shapes: [{ id: "n1", tool: "text", points: [[0, 0]] }] })).status).toBe(400);
    expect((await call(agent, "update_shapes", { board: board.id, shapes: [{ id: "zz", tool: "text", points: [[0, 0]] }] })).status).toBe(400);
    expect((await call(agent, "update_shapes", { board: board.id, shapes: [{ id: "n1", tool: "text", points: [[0, 0]], text: "Bye" }] })).status).toBe(200);
    const del = (await (await call(agent, "delete_shapes", { board: board.id, ids: ["b1", "nope"] })).json()) as { deleted: string[] };
    expect(del.deleted).toEqual(["b1"]);

    // The board list shows who is on it and who edited it last.
    const list = (await (await api(ana, "GET", "/api/boards")).json()) as { boards: { id: string; here: string[]; editedBy: string }[] };
    const mine = list.boards.find((b) => b.id === board.id)!;
    expect(mine.here).toEqual(expect.arrayContaining(["Ana Rao", "Claude · Ana"]));
    expect(mine.editedBy).toBe("Claude · Ana");
    a.close();
  });

  it("respect the person's role and access", async () => {
    const ana = await signIn("ana-r@example.com", "Ana");
    const ben = await signIn("ben-r@example.com", "Ben");
    const board = await newBoard(ana);
    const { agent } = await agentKey(ben);
    const shapes = [{ id: "x", tool: "pen", points: [[0, 0], [1, 1]] }];
    expect((await call(agent, "read_board", { board: board.id })).status).toBe(403);
    await api(ana, "PUT", `/api/boards/${board.id}/members`, { email: ben.email, role: "viewer" });
    expect((await call(agent, "read_board", { board: board.id })).status).toBe(200);
    const refused = await call(agent, "add_shapes", { board: board.id, shapes });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toMatch(/view this board/);
  });

  it("speak MCP", async () => {
    const ana = await signIn("ana-m@example.com", "Ana");
    const board = await newBoard(ana);
    const { agent } = await agentKey(ana);
    const init = await rpc(agent, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect(init.body.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "inkboard" } });
    expect((await rpc(agent, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const tools = await rpc(agent, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(tools.body.result.tools.map((t: any) => t.name)).toEqual(["list_boards", "read_board", "add_shapes", "update_shapes", "delete_shapes"]);
    const add = await rpc(agent, {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "add_shapes", arguments: { board: board.id, shapes: [{ id: "a", tool: "arrow", points: [[0, 0], [40, 0]] }] } },
    });
    expect(add.body.result.structuredContent.added).toEqual(["a"]);
    const bad = await rpc(agent, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "add_shapes", arguments: { board: board.id, shapes: [{ id: "b", tool: "arrow", points: [[0, 0]] }] } } });
    expect(bad.body.result.isError).toBe(true);
    expect(bad.body.result.content[0].text).toMatch(/two points/);
    const unknown = await rpc(agent, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "nope", arguments: {} } });
    expect(unknown.body.error.code).toBe(-32602);
    // A response from the client gets no answer.
    expect((await rpc(agent, { jsonrpc: "2.0", id: 9, result: {} })).status).toBe(202);
    // Normal sessions are pointed at agent keys.
    expect((await rpc(ana, { jsonrpc: "2.0", id: 5, method: "tools/list" })).status).toBe(403);
  });

  it("never let two adds of one id both succeed", async () => {
    const ana = await signIn("ana-c@example.com", "Ana");
    const board = await newBoard(ana);
    const { agent } = await agentKey(ana);
    const add = (text: string) => call(agent, "add_shapes", { board: board.id, shapes: [{ id: "same", tool: "text", points: [[0, 0]], text }] });
    // Make the board's page first, so both adds race on the shape alone.
    expect((await call(agent, "add_shapes", { board: board.id, shapes: [{ id: "first", tool: "text", points: [[0, 0]] }] })).status).toBe(200);
    const results = await Promise.all([add("one"), add("two"), add("three")]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400, 400]);
    // Updating a shape deleted meanwhile is refused instead of bringing it back.
    await call(agent, "delete_shapes", { board: board.id, ids: ["same"] });
    expect((await call(agent, "update_shapes", { board: board.id, shapes: [{ id: "same", tool: "text", points: [[0, 0]] }] })).status).toBe(400);
  });

  it("summarise handwriting unless asked for every point", async () => {
    const ana = await signIn("ana-s@example.com", "Ana");
    const board = await newBoard(ana);
    const { agent } = await agentKey(ana);
    const stroke = Array.from({ length: 300 }, (_, i) => [i, i % 7]);
    await call(agent, "add_shapes", { board: board.id, shapes: [{ id: "ink", tool: "pen", points: stroke }, { id: "box", tool: "rectangle", points: [[0, 0], [5, 5]] }] });
    const brief = (await (await call(agent, "read_board", { board: board.id })).json()) as any;
    const ink = brief.shapes.find((s: any) => s.id === "ink");
    expect(ink).toMatchObject({ bounds: [0, 0, 299, 6], pointCount: 300 });
    expect(ink.points).toBeUndefined();
    expect(brief.shapes.find((s: any) => s.id === "box").points).toHaveLength(2);
    const full = (await (await call(agent, "read_board", { board: board.id, ids: ["ink"] })).json()) as any;
    expect(full.shapes).toHaveLength(1);
    expect(full.shapes[0].points).toHaveLength(300);
    expect(full.shapes[0].page).toBe(brief.page);
  });

  it("summarise a person's very long stroke", async () => {
    const ana = await signIn("ana-l@example.com", "Ana");
    const board = await newBoard(ana);
    const { agent } = await agentKey(ana);
    const a = await Client.connect(ana, board.id);
    const points = Array.from({ length: 150_000 }, (_, i) => [i % 1000, i % 3]);
    a.send({ t: "ops", id: 1, put: [{ id: "~pages", pages: ["p1"] }, { id: "p1/long", page: "p1", shape: { id: "long", tool: "pen", points } }] });
    await a.next((m) => m.t === "ack");
    a.close();
    const read = await call(agent, "read_board", { board: board.id });
    expect(read.status).toBe(200);
    expect(((await read.json()) as any).shapes[0]).toMatchObject({ bounds: [0, 0, 999, 2], pointCount: 150_000 });
    expect((await call(agent, "add_shapes", { board: board.id, page: "bad/page", shapes: [{ id: "q", tool: "text", points: [[0, 0]] }] })).status).toBe(400);
  });

  it("refuse sizes that would swamp every device", async () => {
    expect(() => cleanShape({ id: "t", tool: "text", points: [[0, 0]], fontSize: 1e9 })).toThrow(/up to 1000/);
    expect(() => cleanShape({ id: "p", tool: "pen", points: [[0, 0], [2e6, 0]] })).toThrow(/within/);
    expect(() => cleanShape({ id: "x".repeat(101), tool: "text", points: [[0, 0]] })).toThrow(/at most 100/);
  });

  it("tell apart one id on two pages", async () => {
    const ana = await signIn("ana-p@example.com", "Ana");
    const board = await newBoard(ana);
    const { agent } = await agentKey(ana);
    const first = (await (await call(agent, "add_shapes", { board: board.id, shapes: [{ id: "a", tool: "text", points: [[0, 0]] }] })).json()) as { page: string };
    // A person adds a second page with a shape of the same id.
    const a = await Client.connect(ana, board.id);
    a.send({ t: "ops", id: 1, put: [{ id: "~pages", pages: [first.page, "p2"] }, { id: "p2/a", page: "p2", shape: { id: "a", tool: "text", points: [[0, 0]] } }] });
    await a.next((m) => m.t === "ack");
    a.close();
    const vague = await call(agent, "update_shapes", { board: board.id, shapes: [{ id: "a", tool: "text", points: [[1, 1]] }] });
    expect(((await vague.json()) as { error: string }).error).toMatch(/several pages/);
    const exact = (await (await call(agent, "delete_shapes", { board: board.id, page: "p2", ids: ["a"] })).json()) as { deleted: string[] };
    expect(exact.deleted).toEqual(["a"]);
    const byPage = (await (await call(agent, "read_board", { board: board.id, page: first.page, ids: ["a"] })).json()) as any;
    expect(byPage.shapes.map((x: any) => x.page)).toEqual([first.page]);
    const read = (await (await call(agent, "read_board", { board: board.id })).json()) as any;
    expect(read.pages).toEqual([{ key: first.page, index: 0, shapes: 1 }, { key: "p2", index: 1, shapes: 0 }]);
  });

  it("leave a board's first page to the apps", async () => {
    const ana = await signIn("ana-f@example.com", "Ana");
    const board = await newBoard(ana, "Never opened", false);
    const { agent } = await agentKey(ana);
    const res = await call(agent, "add_shapes", { board: board.id, shapes: [{ id: "x", tool: "text", points: [[0, 0]] }] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/open it once in Inkboard/);
  });

  it("stop reading MCP bodies past 4 MB", async () => {
    const ana = await signIn("ana-z@example.com", "Ana");
    const { agent } = await agentKey(ana);
    // 1.5M three-byte characters: 4.5 MB, though only 1.5M string units.
    const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "\u20ac".repeat(1_500_000) } });
    const res = await SELF.fetch("https://inkboard.test/mcp", { method: "POST", headers: { authorization: `Bearer ${agent.token}` }, body: big });
    expect(res.status).toBe(413);
  });

  it("limit MCP batches", async () => {
    const ana = await signIn("ana-b@example.com", "Ana");
    const { agent } = await agentKey(ana);
    const batch = Array.from({ length: 11 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" }));
    expect((await rpc(agent, batch)).status).toBe(400);
    const ok = await rpc(agent, batch.slice(0, 3));
    expect(ok.body).toHaveLength(3);
  });

  it("publish a guide and a command-line client", async () => {
    const guide = await SELF.fetch("https://inkboard.test/agents");
    expect(guide.status).toBe(200);
    const text = await guide.text();
    expect(text).toContain("claude mcp add --transport http inkboard https://inkboard.test/mcp");
    expect(text).toContain("/api/agent/add_shapes");
    expect(await (await SELF.fetch("https://inkboard.test/cli.mjs")).text()).toContain("/api/agent/");
  });
});

describe("who is here", () => {
  it("drops people whose access was removed", async () => {
    const ana = await signIn("ana-h@example.com", "Ana");
    const ben = await signIn("ben-h@example.com", "Ben");
    const board = await newBoard(ana);
    await api(ana, "PUT", `/api/boards/${board.id}/members`, { email: ben.email, role: "editor" });
    const a = await Client.connect(ana, board.id);
    const b = await Client.connect(ben, board.id);
    const join = await a.next((m) => m.t === "join");
    const here = async () => ((await (await api(ana, "GET", "/api/boards")).json()) as { boards: { id: string; here: string[] }[] }).boards.find((x) => x.id === board.id)!.here;
    await expect.poll(here).toEqual(expect.arrayContaining(["Ana", "Ben"]));
    await api(ana, "DELETE", `/api/boards/${board.id}/members/${ben.email}`);
    expect((await a.next((m) => m.t === "leave")).conn).toBe(join.conn);
    await expect.poll(here).toEqual(["Ana"]);
    a.close();
    b.close();
  });
});

describe("cleanShape", () => {
  it("checks shapes the way the apps read them", () => {
    expect(cleanShape({ id: "t", tool: "text", points: [[1, 2]], color: "#00ff00", text: "x" })).toEqual({ id: "t", tool: "text", points: [[1, 2]], color: 0xff00ff00, text: "x" });
    expect(() => cleanShape({ id: "a/b", tool: "text", points: [[0, 0]] })).toThrow(/no "\/"/);
    expect(() => cleanShape({ id: "g", tool: "graph", points: [[0, 0], [1, 1]] })).toThrow(/tool must be/);
    expect(() => cleanShape({ id: "r", tool: "rectangle", points: [[0, 0]] })).toThrow(/two points/);
    expect(() => cleanShape({ id: "m", tool: "mindnode", points: [[0, 0], [0, 5]] })).toThrow(/opposite corners/);
    expect(() => cleanShape({ id: "p", tool: "pen", points: [[0, NaN]] })).toThrow(/finite/);
    expect(cleanShape({ id: "tb", tool: "table", points: [[0, 0], [9, 9]], rows: 2, cells: ["a"] })).toMatchObject({ rows: 2, columns: 3, cells: ["a"] });
  });
});
