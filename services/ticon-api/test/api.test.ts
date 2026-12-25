import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { enforceDataRetention } from "../src/retention";
import type { Env as AppEnv } from "../src/types";

declare module "cloudflare:test" {
  interface ProvidedEnv extends AppEnv {}
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE,
  password_hash TEXT,
  github_id TEXT UNIQUE,
  display_name TEXT NOT NULL,
  retention_days INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS runners (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'offline',
  last_seen_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  runner_id TEXT REFERENCES runners(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  target TEXT NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'medium',
  findings_summary TEXT NOT NULL DEFAULT '',
  archived_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);
CREATE TABLE IF NOT EXISTS tags (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#22d3ee',
  is_preset INTEGER NOT NULL DEFAULT 0,
  UNIQUE(user_id, name)
);
CREATE TABLE IF NOT EXISTS task_tags (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, tag_id)
);
CREATE TABLE IF NOT EXISTS task_events (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

beforeAll(async () => {
  const statements = SCHEMA_SQL.split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const stmt of statements) {
    await env.DB.prepare(stmt).run();
  }
});

describe("ticon-api MVP", () => {
  it("registers a user, seeds preset tags, creates tagged tasks, and exports CSV safely", async () => {
    const regResp = await SELF.fetch("http://localhost/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "alice@example.com",
        password: "super-secret-password",
        display_name: "Alice",
      }),
    });
    expect(regResp.status).toBe(201);
    const regJson = (await regResp.json()) as { token: string; user: { email: string; retention_days: number | null } };
    expect(regJson.user.email).toBe("alice@example.com");
    expect(regJson.user.retention_days).toBeNull();

    const authHeaders = {
      Authorization: `Bearer ${regJson.token}`,
      "Content-Type": "application/json",
    };

    const tagsResp = await SELF.fetch("http://localhost/api/tags", { headers: authHeaders });
    expect(tagsResp.status).toBe(200);
    const tagsJson = (await tagsResp.json()) as { tags: Array<{ id: string; name: string }> };
    const networkTag = tagsJson.tags.find((t) => t.name === "network");
    expect(networkTag).toBeDefined();

    // Create task with formula-like findings summary to test CSV injection escaping
    const taskResp = await SELF.fetch("http://localhost/api/tasks", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "Enumerate staging subnet",
        prompt: "Scan 10.0.10.0/24 for exposed SSH and HTTP services",
        target: "10.0.10.0/24",
        mode: "red",
        priority: "high",
        tag_ids: [networkTag!.id],
      }),
    });
    expect(taskResp.status).toBe(201);
    const taskJson = (await taskResp.json()) as { task: { id: string; tags: Array<{ name: string }> } };
    expect(taskJson.task.tags.map((t) => t.name)).toContain("network");

    await SELF.fetch(`http://localhost/api/tasks/${taskJson.task.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        status: "completed",
        findings_summary: "=CMD|'/C calc'!A0",
      }),
    });

    const csvResp = await SELF.fetch("http://localhost/api/tasks/export.csv?tag=network", {
      headers: { Authorization: `Bearer ${regJson.token}` },
    });
    expect(csvResp.status).toBe(200);
    const csvText = await csvResp.text();
    expect(csvText).toContain("id,title,target,mode,status,priority,tags,created_at,completed_at,findings_summary");
    expect(csvText).toContain("'=CMD|'/C calc'!A0");
    expect(csvText).toContain("Enumerate staging subnet");
  });

  it("enforces configurable data retention while preserving indefinite users", async () => {
    const regResp = await SELF.fetch("http://localhost/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "bob@example.com",
        password: "super-secret-password",
      }),
    });
    const { token, user } = (await regResp.json()) as { token: string; user: { id: string } };

    // Set 30-day retention
    const retResp = await SELF.fetch("http://localhost/api/account/retention", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ retention_days: 30 }),
    });
    expect(retResp.status).toBe(200);

    // Insert an old completed task (45 days ago) directly in D1
    await env.DB.prepare(
      `INSERT INTO tasks (id, user_id, title, prompt, target, mode, status, priority, completed_at)
       VALUES ('old-task-1', ?, 'Old Scan', 'scan', '127.0.0.1', 'blue', 'completed', 'low', datetime('now', '-45 days'))`
    )
      .bind(user.id)
      .run();

    const result = await enforceDataRetention(env.DB);
    expect(result.deletedTasks).toBeGreaterThanOrEqual(1);

    const check = await env.DB.prepare("SELECT id FROM tasks WHERE id = 'old-task-1'").first();
    expect(check).toBeNull();
  });

  it("streams real-time task events from runner WebSocket to client WebSocket via TaskHubDO", async () => {
    const regResp = await SELF.fetch("http://localhost/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "carol@example.com",
        password: "super-secret-password",
      }),
    });
    const { token } = (await regResp.json()) as { token: string };

    const runnerResp = await SELF.fetch("http://localhost/api/runners", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "carol-runner" }),
    });
    expect(runnerResp.status).toBe(201);
    const { runner_token } = (await runnerResp.json()) as { runner_token: string };

    const clientWsResp = await SELF.fetch(`http://localhost/api/ws?token=${encodeURIComponent(token)}`, {
      headers: { Upgrade: "websocket" },
    });
    expect(clientWsResp.status).toBe(101);
    const clientWs = clientWsResp.webSocket!;
    clientWs.accept();

    const runnerWsResp = await SELF.fetch(
      `http://localhost/api/runners/ws?token=${encodeURIComponent(runner_token)}`,
      { headers: { Upgrade: "websocket" } }
    );
    expect(runnerWsResp.status).toBe(101);
    const runnerWs = runnerWsResp.webSocket!;
    runnerWs.accept();

    const received: Array<{ type: string; task?: { id: string } }> = [];
    clientWs.addEventListener("message", (ev) => {
      received.push(JSON.parse(String(ev.data)));
    });

    const dispatched: Array<{ type: string; task?: { id: string } }> = [];
    runnerWs.addEventListener("message", (ev) => {
      dispatched.push(JSON.parse(String(ev.data)));
    });

    const createResp = await SELF.fetch("http://localhost/api/tasks", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: "Live WS Scan",
        prompt: "Check port 443",
        target: "example.com",
        mode: "blue",
        priority: "medium",
      }),
    });
    expect(createResp.status).toBe(201);
    const { task } = (await createResp.json()) as { task: { id: string } };

    // Wait briefly for DO WebSocket delivery
    await new Promise((r) => setTimeout(r, 100));
    expect(dispatched.some((m) => m.type === "task.dispatch" && m.task?.id === task.id)).toBe(true);
    expect(received.some((m) => m.type === "task.created" && m.task?.id === task.id)).toBe(true);

    runnerWs.close();
    clientWs.close();
  });
});
