import { DurableObject } from "cloudflare:workers";
import type { Env, TaskDTO, TaskEventType, TaskStatus } from "./types";

export type HubOutboundEvent =
  | { type: "task.created"; task: TaskDTO }
  | { type: "task.updated"; task: TaskDTO }
  | { type: "task.deleted"; taskId: string }
  | {
      type: "task.event";
      taskId: string;
      event: {
        id: string;
        sequence: number;
        event_type: TaskEventType;
        payload: Record<string, unknown>;
        created_at: string;
      };
    }
  | { type: "runner.status"; runnerId: string; status: "online" | "offline"; lastSeenAt: string };

type RunnerInboundMessage =
  | { type: "ping" }
  | {
      type: "task.event";
      taskId: string;
      eventType: TaskEventType;
      payload: Record<string, unknown>;
    }
  | {
      type: "task.status";
      taskId: string;
      status: TaskStatus;
      findingsSummary?: string;
    };

export class TaskHubDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const upgradeHeader = request.headers.get("Upgrade");
    if (upgradeHeader !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const role = url.searchParams.get("role") ?? "client";
    const entityId = url.searchParams.get("entityId") ?? "anonymous";

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    const tag = role === "runner" ? `runner:${entityId}` : `client:${entityId}`;
    this.ctx.acceptWebSocket(server, [tag, role]);
    server.serializeAttachment({ role, entityId });

    if (role === "runner") {
      const now = new Date().toISOString();
      await this.env.DB.prepare("UPDATE runners SET status = 'online', last_seen_at = ? WHERE id = ?")
        .bind(now, entityId)
        .run();
      await this.publishEvent({
        type: "runner.status",
        runnerId: entityId,
        status: "online",
        lastSeenAt: now,
      });
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async publishEvent(event: HubOutboundEvent): Promise<void> {
    const payload = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets("client")) {
      try {
        ws.send(payload);
      } catch {
        // Ignore stale sockets; close event will clean up
      }
    }
  }

  async dispatchTask(task: TaskDTO): Promise<boolean> {
    const runnerSockets = task.runner_id
      ? this.ctx.getWebSockets(`runner:${task.runner_id}`)
      : this.ctx.getWebSockets("runner");

    if (runnerSockets.length === 0) {
      return false;
    }

    const targetWs = runnerSockets[0];
    try {
      targetWs.send(JSON.stringify({ type: "task.dispatch", task }));
      return true;
    } catch {
      return false;
    }
  }

  async sendApprovalDecision(taskId: string, approved: boolean, note?: string): Promise<void> {
    const payload = JSON.stringify({ type: "task.approval", taskId, approved, note: note ?? "" });
    for (const ws of this.ctx.getWebSockets("runner")) {
      try {
        ws.send(payload);
      } catch {
        // ignore
      }
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    let parsed: RunnerInboundMessage;
    try {
      parsed = JSON.parse(message) as RunnerInboundMessage;
    } catch {
      return;
    }

    if (parsed.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      return;
    }

    const attachment = ws.deserializeAttachment() as { role?: string; entityId?: string } | null;
    if (attachment?.role !== "runner" || !attachment.entityId) return;

    const runnerId = attachment.entityId;
    const now = new Date().toISOString();
    await this.env.DB.prepare("UPDATE runners SET last_seen_at = ? WHERE id = ?")
      .bind(now, runnerId)
      .run();

    if (parsed.type === "task.event") {
      const seqRow = await this.env.DB.prepare(
        "SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM task_events WHERE task_id = ?"
      )
        .bind(parsed.taskId)
        .first<{ max_seq: number }>();

      const sequence = (seqRow?.max_seq ?? 0) + 1;
      const eventId = crypto.randomUUID();
      await this.env.DB.prepare(
        "INSERT INTO task_events (id, task_id, sequence, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
        .bind(eventId, parsed.taskId, sequence, parsed.eventType, JSON.stringify(parsed.payload), now)
        .run();

      await this.publishEvent({
        type: "task.event",
        taskId: parsed.taskId,
        event: {
          id: eventId,
          sequence,
          event_type: parsed.eventType,
          payload: parsed.payload,
          created_at: now,
        },
      });
      return;
    }

    if (parsed.type === "task.status") {
      const isTerminal = parsed.status === "completed" || parsed.status === "failed";
      await this.env.DB.prepare(
        `UPDATE tasks
         SET status = ?,
             findings_summary = COALESCE(?, findings_summary),
             updated_at = ?,
             completed_at = CASE WHEN ? THEN ? ELSE completed_at END
         WHERE id = ?`
      )
        .bind(
          parsed.status,
          parsed.findingsSummary ?? null,
          now,
          isTerminal ? 1 : 0,
          now,
          parsed.taskId
        )
        .run();

      const updated = await this.loadTaskById(parsed.taskId);
      if (updated) {
        await this.publishEvent({ type: "task.updated", task: updated });
      }
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const attachment = ws.deserializeAttachment() as { role?: string; entityId?: string } | null;
    if (attachment?.role === "runner" && attachment.entityId) {
      const remaining = this.ctx.getWebSockets(`runner:${attachment.entityId}`);
      if (remaining.length <= 1) {
        const now = new Date().toISOString();
        await this.env.DB.prepare("UPDATE runners SET status = 'offline', last_seen_at = ? WHERE id = ?")
          .bind(now, attachment.entityId)
          .run();
        await this.publishEvent({
          type: "runner.status",
          runnerId: attachment.entityId,
          status: "offline",
          lastSeenAt: now,
        });
      }
    }
  }

  private async loadTaskById(taskId: string): Promise<TaskDTO | null> {
    const row = await this.env.DB.prepare("SELECT * FROM tasks WHERE id = ?")
      .bind(taskId)
      .first<Omit<TaskDTO, "tags">>();
    if (!row) return null;

    const tags = await this.env.DB.prepare(
      `SELECT t.id, t.name, t.color, t.is_preset
       FROM tags t
       INNER JOIN task_tags tt ON tt.tag_id = t.id
       WHERE tt.task_id = ?
       ORDER BY t.name ASC`
    )
      .bind(taskId)
      .all<{ id: string; name: string; color: string; is_preset: number }>();

    return {
      ...row,
      tags: tags.results.map((t) => ({ ...t, is_preset: Boolean(t.is_preset) })),
    };
  }
}
