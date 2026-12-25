export type TaskMode = "red" | "blue";
export type TaskStatus = "queued" | "running" | "needs_approval" | "completed" | "failed";
export type TaskPriority = "low" | "medium" | "high" | "critical";
export type TaskEventType = "log" | "status" | "approval_request" | "finding";

export interface UserProfile {
  id: string;
  email: string | null;
  github_id: string | null;
  display_name: string;
  retention_days: number | null;
  created_at: string;
}

export interface Tag {
  id: string;
  name: string;
  color: string;
  is_preset: boolean;
}

export interface Task {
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
  tags: Tag[];
}

export interface TaskEvent {
  id: string;
  task_id?: string;
  sequence: number;
  event_type: TaskEventType;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface Runner {
  id: string;
  name: string;
  status: "online" | "offline";
  last_seen_at: string | null;
  created_at: string;
}

export type HubEvent =
  | { type: "task.created"; task: Task }
  | { type: "task.updated"; task: Task }
  | { type: "task.deleted"; taskId: string }
  | { type: "task.event"; taskId: string; event: TaskEvent }
  | { type: "runner.status"; runnerId: string; status: "online" | "offline"; lastSeenAt: string };
