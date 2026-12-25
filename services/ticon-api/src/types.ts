import type { TaskHubDO } from "./task-hub-do";

export interface Env {
  DB: D1Database;
  TASK_HUB: DurableObjectNamespace<TaskHubDO>;
  APP_ORIGIN: string;
  SESSION_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
}

export type TaskMode = "red" | "blue";
export type TaskStatus = "queued" | "running" | "needs_approval" | "completed" | "failed";
export type TaskPriority = "low" | "medium" | "high" | "critical";
export type TaskEventType = "log" | "status" | "approval_request" | "finding";

export interface UserRow {
  id: string;
  email: string | null;
  password_hash: string | null;
  github_id: string | null;
  display_name: string;
  retention_days: number | null;
  created_at: string;
}

export interface TagDTO {
  id: string;
  name: string;
  color: string;
  is_preset: boolean;
}

export interface TaskDTO {
  id: string;
  user_id: string;
  runner_id: string | null;
  title: string;
  prompt: string;
  target: string;
  mode: TaskMode;
  status: TaskStatus;
  priority: TaskPriority;
  findings_summary: string;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  tags: TagDTO[];
}

export interface TaskEventDTO {
  id: string;
  task_id: string;
  sequence: number;
  event_type: TaskEventType;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface RunnerDTO {
  id: string;
  name: string;
  status: "online" | "offline";
  last_seen_at: string | null;
  created_at: string;
}
