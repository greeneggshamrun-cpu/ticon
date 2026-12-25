import type { Context } from "hono";
import { generateToken, sha256Hex } from "./crypto";
import { serializeTasksToCsv } from "./csv";
import type {
  Env,
  RunnerDTO,
  TagDTO,
  TaskDTO,
  TaskEventDTO,
  TaskMode,
  TaskPriority,
  TaskStatus,
  UserRow,
} from "./types";

type AuthedContext = Context<{ Bindings: Env; Variables: { user: UserRow } }>;

async function loadTasksWithTags(
  db: D1Database,
  userId: string,
  filters: {
    status?: string;
    mode?: string;
    tag?: string;
    q?: string;
    includeArchived?: boolean;
  }
): Promise<TaskDTO[]> {
  const conditions: string[] = ["t.user_id = ?"];
  const params: unknown[] = [userId];

  if (!filters.includeArchived) {
    conditions.push("t.archived_at IS NULL");
  }
  if (filters.status && filters.status !== "all") {
    conditions.push("t.status = ?");
    params.push(filters.status);
  }
  if (filters.mode && filters.mode !== "all") {
    conditions.push("t.mode = ?");
    params.push(filters.mode);
  }
  if (filters.q) {
    const pattern = `%${filters.q.trim()}%`;
    conditions.push("(t.title LIKE ? OR t.target LIKE ? OR t.prompt LIKE ? OR t.findings_summary LIKE ?)");
    params.push(pattern, pattern, pattern, pattern);
  }
  if (filters.tag) {
    const requestedTags = filters.tag
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const tagName of requestedTags) {
      conditions.push(
        `EXISTS (
          SELECT 1 FROM task_tags tt2
          INNER JOIN tags tg2 ON tg2.id = tt2.tag_id
          WHERE tt2.task_id = t.id AND tg2.name = ?
        )`
      );
      params.push(tagName);
    }
  }

  const tasksQuery = `
    SELECT t.*
    FROM tasks t
    WHERE ${conditions.join(" AND ")}
    ORDER BY t.created_at DESC
    LIMIT 200
  `;
  const taskRows = await db.prepare(tasksQuery).bind(...params).all<Omit<TaskDTO, "tags">>();
  if (taskRows.results.length === 0) return [];

  const taskIds = taskRows.results.map((r) => r.id);
  const placeholders = taskIds.map(() => "?").join(",");
  const tagRows = await db
    .prepare(
      `SELECT tt.task_id, tg.id, tg.name, tg.color, tg.is_preset
       FROM task_tags tt
       INNER JOIN tags tg ON tg.id = tt.tag_id
       WHERE tt.task_id IN (${placeholders})
       ORDER BY tg.name ASC`
    )
    .bind(...taskIds)
    .all<{ task_id: string; id: string; name: string; color: string; is_preset: number }>();

  const tagMap = new Map<string, TagDTO[]>();
  for (const row of tagRows.results) {
    const list = tagMap.get(row.task_id) ?? [];
    list.push({
      id: row.id,
      name: row.name,
      color: row.color,
      is_preset: Boolean(row.is_preset),
    });
    tagMap.set(row.task_id, list);
  }

  return taskRows.results.map((t) => ({
    ...t,
    tags: tagMap.get(t.id) ?? [],
  }));
}

async function loadSingleTask(db: D1Database, userId: string, taskId: string): Promise<TaskDTO | null> {
  const row = await db
    .prepare("SELECT * FROM tasks WHERE id = ? AND user_id = ?")
    .bind(taskId, userId)
    .first<Omit<TaskDTO, "tags">>();
  if (!row) return null;

  const tagRows = await db
    .prepare(
      `SELECT tg.id, tg.name, tg.color, tg.is_preset
       FROM task_tags tt
       INNER JOIN tags tg ON tg.id = tt.tag_id
       WHERE tt.task_id = ?
       ORDER BY tg.name ASC`
    )
    .bind(taskId)
    .all<{ id: string; name: string; color: string; is_preset: number }>();

  return {
    ...row,
    tags: tagRows.results.map((t) => ({ ...t, is_preset: Boolean(t.is_preset) })),
  };
}

export async function handleListTasks(c: AuthedContext) {
  const user = c.get("user");
  const tasks = await loadTasksWithTags(c.env.DB, user.id, {
    status: c.req.query("status"),
    mode: c.req.query("mode"),
    tag: c.req.query("tag"),
    q: c.req.query("q"),
    includeArchived: c.req.query("includeArchived") === "true",
  });
  return c.json({ tasks });
}

export async function handleExportCsv(c: AuthedContext) {
  const user = c.get("user");
  const tasks = await loadTasksWithTags(c.env.DB, user.id, {
    status: c.req.query("status"),
    mode: c.req.query("mode"),
    tag: c.req.query("tag"),
    q: c.req.query("q"),
    includeArchived: c.req.query("includeArchived") === "true",
  });
  const csv = serializeTasksToCsv(tasks);
  const stamp = new Date().toISOString().slice(0, 10);
  return new Response(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="ticon-tasks-${stamp}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}

export async function handleCreateTask(c: AuthedContext) {
  const user = c.get("user");
  const body = await c.req.json<{
    title?: string;
    prompt?: string;
    target?: string;
    mode?: TaskMode;
    priority?: TaskPriority;
    runner_id?: string | null;
    tag_ids?: string[];
  }>();

  const title = body.title?.trim();
  const prompt = body.prompt?.trim() || title || "";
  const target = body.target?.trim() || "unspecified";
  const mode: TaskMode = body.mode === "blue" ? "blue" : "red";
  const priority: TaskPriority =
    body.priority && ["low", "medium", "high", "critical"].includes(body.priority)
      ? body.priority
      : "medium";

  if (!title) {
    return c.json({ error: "Task title is required" }, 400);
  }

  const taskId = crypto.randomUUID();
  const now = new Date().toISOString();

  await c.env.DB.prepare(
    `INSERT INTO tasks (id, user_id, runner_id, title, prompt, target, mode, status, priority, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`
  )
    .bind(taskId, user.id, body.runner_id ?? null, title, prompt, target, mode, priority, now, now)
    .run();

  if (Array.isArray(body.tag_ids) && body.tag_ids.length > 0) {
    const stmts = body.tag_ids.map((tagId) =>
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO task_tags (task_id, tag_id)
         SELECT ?, id FROM tags WHERE id = ? AND user_id = ?`
      ).bind(taskId, tagId, user.id)
    );
    await c.env.DB.batch(stmts);
  }

  const task = await loadSingleTask(c.env.DB, user.id, taskId);
  if (!task) {
    return c.json({ error: "Failed to load created task" }, 500);
  }

  const hub = c.env.TASK_HUB.getByName(`user:${user.id}`);
  await hub.publishEvent({ type: "task.created", task });
  await hub.dispatchTask(task);

  return c.json({ task }, 201);
}

export async function handleGetTask(c: AuthedContext) {
  const user = c.get("user");
  const taskId = c.req.param("id") ?? "";
  const task = await loadSingleTask(c.env.DB, user.id, taskId);
  if (!task) return c.json({ error: "Task not found" }, 404);

  const eventsRows = await c.env.DB.prepare(
    "SELECT * FROM task_events WHERE task_id = ? ORDER BY sequence ASC LIMIT 500"
  )
    .bind(taskId)
    .all<{
      id: string;
      task_id: string;
      sequence: number;
      event_type: TaskEventDTO["event_type"];
      payload_json: string;
      created_at: string;
    }>();

  const events: TaskEventDTO[] = eventsRows.results.map((e) => ({
    id: e.id,
    task_id: e.task_id,
    sequence: e.sequence,
    event_type: e.event_type,
    payload: JSON.parse(e.payload_json) as Record<string, unknown>,
    created_at: e.created_at,
  }));

  return c.json({ task, events });
}

export async function handleUpdateTask(c: AuthedContext) {
  const user = c.get("user");
  const taskId = c.req.param("id") ?? "";
  const existing = await loadSingleTask(c.env.DB, user.id, taskId);
  if (!existing) return c.json({ error: "Task not found" }, 404);

  const body = await c.req.json<{
    title?: string;
    status?: TaskStatus;
    priority?: TaskPriority;
    findings_summary?: string;
  }>();

  const now = new Date().toISOString();
  const nextStatus = body.status ?? existing.status;
  const isTerminal = nextStatus === "completed" || nextStatus === "failed";

  await c.env.DB.prepare(
    `UPDATE tasks
     SET title = COALESCE(?, title),
         status = ?,
         priority = COALESCE(?, priority),
         findings_summary = COALESCE(?, findings_summary),
         updated_at = ?,
         completed_at = CASE WHEN ? AND completed_at IS NULL THEN ? ELSE completed_at END
     WHERE id = ? AND user_id = ?`
  )
    .bind(
      body.title?.trim() || null,
      nextStatus,
      body.priority ?? null,
      body.findings_summary ?? null,
      now,
      isTerminal ? 1 : 0,
      now,
      taskId,
      user.id
    )
    .run();

  const updated = await loadSingleTask(c.env.DB, user.id, taskId);
  if (updated) {
    const hub = c.env.TASK_HUB.getByName(`user:${user.id}`);
    await hub.publishEvent({ type: "task.updated", task: updated });
  }
  return c.json({ task: updated });
}

export async function handleApproveTask(c: AuthedContext) {
  const user = c.get("user");
  const taskId = c.req.param("id") ?? "";
  const existing = await loadSingleTask(c.env.DB, user.id, taskId);
  if (!existing) return c.json({ error: "Task not found" }, 404);

  const body = await c.req.json<{ approved?: boolean; note?: string }>();
  const approved = body.approved !== false;
  const nextStatus: TaskStatus = approved ? "running" : "failed";
  const now = new Date().toISOString();

  await c.env.DB.prepare(
    `UPDATE tasks
     SET status = ?,
         updated_at = ?,
         completed_at = CASE WHEN ? THEN ? ELSE completed_at END
     WHERE id = ? AND user_id = ?`
  )
    .bind(nextStatus, now, approved ? 0 : 1, now, taskId, user.id)
    .run();

  const updated = await loadSingleTask(c.env.DB, user.id, taskId);
  const hub = c.env.TASK_HUB.getByName(`user:${user.id}`);
  if (updated) {
    await hub.publishEvent({ type: "task.updated", task: updated });
    await hub.sendApprovalDecision(taskId, approved, body.note);
  }
  return c.json({ task: updated });
}

export async function handleDeleteTask(c: AuthedContext) {
  const user = c.get("user");
  const taskId = c.req.param("id") ?? "";
  const res = await c.env.DB.prepare("DELETE FROM tasks WHERE id = ? AND user_id = ?")
    .bind(taskId, user.id)
    .run();

  if ((res.meta.changes ?? 0) === 0) {
    return c.json({ error: "Task not found" }, 404);
  }

  const hub = c.env.TASK_HUB.getByName(`user:${user.id}`);
  await hub.publishEvent({ type: "task.deleted", taskId });
  return c.json({ ok: true });
}

export async function handleSetTaskTags(c: AuthedContext) {
  const user = c.get("user");
  const taskId = c.req.param("id") ?? "";
  const existing = await loadSingleTask(c.env.DB, user.id, taskId);
  if (!existing) return c.json({ error: "Task not found" }, 404);

  const body = await c.req.json<{ tag_ids?: string[] }>();
  const tagIds = Array.isArray(body.tag_ids) ? body.tag_ids : [];

  await c.env.DB.prepare("DELETE FROM task_tags WHERE task_id = ?").bind(taskId).run();
  if (tagIds.length > 0) {
    const stmts = tagIds.map((tagId) =>
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO task_tags (task_id, tag_id)
         SELECT ?, id FROM tags WHERE id = ? AND user_id = ?`
      ).bind(taskId, tagId, user.id)
    );
    await c.env.DB.batch(stmts);
  }

  const updated = await loadSingleTask(c.env.DB, user.id, taskId);
  if (updated) {
    const hub = c.env.TASK_HUB.getByName(`user:${user.id}`);
    await hub.publishEvent({ type: "task.updated", task: updated });
  }
  return c.json({ task: updated });
}

export async function handleListTags(c: AuthedContext) {
  const user = c.get("user");
  const rows = await c.env.DB.prepare(
    "SELECT id, name, color, is_preset FROM tags WHERE user_id = ? ORDER BY is_preset DESC, name ASC"
  )
    .bind(user.id)
    .all<{ id: string; name: string; color: string; is_preset: number }>();

  return c.json({
    tags: rows.results.map((r) => ({ ...r, is_preset: Boolean(r.is_preset) })),
  });
}

export async function handleCreateTag(c: AuthedContext) {
  const user = c.get("user");
  const body = await c.req.json<{ name?: string; color?: string }>();
  const name = body.name?.trim().toLowerCase().replace(/\s+/g, "-");
  const color = body.color && /^#[0-9a-fA-F]{6}$/.test(body.color) ? body.color : "#22d3ee";

  if (!name) return c.json({ error: "Tag name is required" }, 400);

  const id = crypto.randomUUID();
  try {
    await c.env.DB.prepare(
      "INSERT INTO tags (id, user_id, name, color, is_preset) VALUES (?, ?, ?, ?, 0)"
    )
      .bind(id, user.id, name, color)
      .run();
  } catch {
    return c.json({ error: "Tag already exists" }, 409);
  }

  return c.json({ tag: { id, name, color, is_preset: false } }, 201);
}

export async function handleDeleteTag(c: AuthedContext) {
  const user = c.get("user");
  const tagId = c.req.param("id");
  await c.env.DB.prepare("DELETE FROM tags WHERE id = ? AND user_id = ? AND is_preset = 0")
    .bind(tagId, user.id)
    .run();
  return c.json({ ok: true });
}

export async function handleListRunners(c: AuthedContext) {
  const user = c.get("user");
  const rows = await c.env.DB.prepare(
    "SELECT id, name, status, last_seen_at, created_at FROM runners WHERE user_id = ? ORDER BY created_at DESC"
  )
    .bind(user.id)
    .all<RunnerDTO>();
  return c.json({ runners: rows.results });
}

export async function handleCreateRunner(c: AuthedContext) {
  const user = c.get("user");
  const body = await c.req.json<{ name?: string }>();
  const name = body.name?.trim() || "local-decepticon";

  const id = crypto.randomUUID();
  const token = `ticon_run_${generateToken(24)}`;
  const tokenHash = await sha256Hex(token);

  await c.env.DB.prepare(
    "INSERT INTO runners (id, user_id, name, token_hash, status) VALUES (?, ?, ?, ?, 'offline')"
  )
    .bind(id, user.id, name, tokenHash)
    .run();

  return c.json(
    {
      runner: { id, name, status: "offline", last_seen_at: null, created_at: new Date().toISOString() },
      runner_token: token,
    },
    201
  );
}

export async function handleDeleteRunner(c: AuthedContext) {
  const user = c.get("user");
  const runnerId = c.req.param("id");
  await c.env.DB.prepare("DELETE FROM runners WHERE id = ? AND user_id = ?")
    .bind(runnerId, user.id)
    .run();
  return c.json({ ok: true });
}
