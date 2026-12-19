import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { cleanShape } from "../src/agent";
import { Client, api, signIn, type Who } from "./helpers";

async function newBoard(who: Who, title = "Plan") {
  return (await (await api(who, "POST", "/api/boards", { title })).json()) as { id: string };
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
    expect(ops.items.some((i: any) => i.s.id === "~pages")).toBe(true);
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
    // Normal sessions are pointed at agent keys.
    expect((await rpc(ana, { jsonrpc: "2.0", id: 5, method: "tools/list" })).status).toBe(403);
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
