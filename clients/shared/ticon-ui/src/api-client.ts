import type { HubEvent, Runner, Tag, Task, TaskEvent, TaskMode, TaskPriority, TaskStatus, UserProfile } from "./types";

export interface TaskFilters {
  status?: TaskStatus | "all";
  mode?: TaskMode | "all";
  tags?: string[];
  q?: string;
}

export class TiconApiClient {
  private baseUrl: string;
  private token: string | null = null;

  constructor(baseUrl: string, initialToken?: string | null) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = initialToken ?? null;
  }

  setToken(token: string | null) {
    this.token = token;
  }

  getToken(): string | null {
    return this.token;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    if (this.token) {
      headers.set("Authorization", `Bearer ${this.token}`);
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers,
      credentials: "include",
    });

    if (!res.ok) {
      const text = await res.text();
      let message = `Request failed (${res.status})`;
      try {
        const parsed = JSON.parse(text) as { error?: string };
        if (parsed.error) message = parsed.error;
      } catch {
        if (text) message = text;
      }
      throw new Error(message);
    }

    return (await res.json()) as T;
  }

  async register(email: string, password: string, displayName?: string) {
    const res = await this.request<{ user: UserProfile; token: string }>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email, password, display_name: displayName }),
    });
    this.token = res.token;
    return res;
  }

  async login(email: string, password: string) {
    const res = await this.request<{ user: UserProfile; token: string }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
    this.token = res.token;
    return res;
  }

  async logout() {
    await this.request<{ ok: boolean }>("/api/auth/logout", { method: "POST" });
    this.token = null;
  }

  async me() {
    return this.request<{ user: UserProfile }>("/api/auth/me");
  }

  getGithubAuthUrl(mode: "web" | "desktop" = "web") {
    return `${this.baseUrl}/api/auth/github?mode=${mode}`;
  }

  async updateRetention(retentionDays: number | null) {
    return this.request<{ retention_days: number | null }>("/api/account/retention", {
      method: "PATCH",
      body: JSON.stringify({ retention_days: retentionDays }),
    });
  }

  async purgeData(scope: "completed" | "all" = "completed") {
    return this.request<{ deleted: number }>(`/api/account/purge?scope=${scope}`, {
      method: "DELETE",
    });
  }

  private buildFilterQuery(filters: TaskFilters): string {
    const params = new URLSearchParams();
    if (filters.status && filters.status !== "all") params.set("status", filters.status);
    if (filters.mode && filters.mode !== "all") params.set("mode", filters.mode);
    if (filters.tags && filters.tags.length > 0) params.set("tag", filters.tags.join(","));
    if (filters.q?.trim()) params.set("q", filters.q.trim());
    const qs = params.toString();
    return qs ? `?${qs}` : "";
  }

  async listTasks(filters: TaskFilters = {}) {
    return this.request<{ tasks: Task[] }>(`/api/tasks${this.buildFilterQuery(filters)}`);
  }

  async createTask(input: {
    title: string;
    prompt: string;
    target: string;
    mode: TaskMode;
    priority: TaskPriority;
    runner_id?: string | null;
    tag_ids?: string[];
  }) {
    return this.request<{ task: Task }>("/api/tasks", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  async getTask(id: string) {
    return this.request<{ task: Task; events: TaskEvent[] }>(`/api/tasks/${id}`);
  }

  async updateTask(
    id: string,
    patch: { title?: string; status?: TaskStatus; priority?: TaskPriority; findings_summary?: string }
  ) {
    return this.request<{ task: Task }>(`/api/tasks/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  async approveTask(id: string, approved: boolean, note?: string) {
    return this.request<{ task: Task }>(`/api/tasks/${id}/approve`, {
      method: "POST",
      body: JSON.stringify({ approved, note }),
    });
  }

  async deleteTask(id: string) {
    return this.request<{ ok: boolean }>(`/api/tasks/${id}`, { method: "DELETE" });
  }

  async setTaskTags(id: string, tagIds: string[]) {
    return this.request<{ task: Task }>(`/api/tasks/${id}/tags`, {
      method: "PUT",
      body: JSON.stringify({ tag_ids: tagIds }),
    });
  }

  async listTags() {
    return this.request<{ tags: Tag[] }>("/api/tags");
  }

  async createTag(name: string, color: string) {
    return this.request<{ tag: Tag }>("/api/tags", {
      method: "POST",
      body: JSON.stringify({ name, color }),
    });
  }

  async deleteTag(id: string) {
    return this.request<{ ok: boolean }>(`/api/tags/${id}`, { method: "DELETE" });
  }

  async listRunners() {
    return this.request<{ runners: Runner[] }>("/api/runners");
  }

  async createRunner(name: string) {
    return this.request<{ runner: Runner; runner_token: string }>("/api/runners", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
  }

  async deleteRunner(id: string) {
    return this.request<{ ok: boolean }>(`/api/runners/${id}`, { method: "DELETE" });
  }

  async downloadCsv(filters: TaskFilters = {}): Promise<Blob> {
    const headers = new Headers();
    if (this.token) headers.set("Authorization", `Bearer ${this.token}`);
    const res = await fetch(`${this.baseUrl}/api/tasks/export.csv${this.buildFilterQuery(filters)}`, {
      headers,
      credentials: "include",
    });
    if (!res.ok) throw new Error(`CSV export failed (${res.status})`);
    return res.blob();
  }

  connectWebSocket(
    onEvent: (event: HubEvent) => void,
    onStateChange?: (connected: boolean) => void
  ): () => void {
    let closed = false;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closed) return;
      const wsBase = this.baseUrl.replace(/^http/, "ws");
      const tokenParam = this.token ? `?token=${encodeURIComponent(this.token)}` : "";
      ws = new WebSocket(`${wsBase}/api/ws${tokenParam}`);

      ws.onopen = () => onStateChange?.(true);
      ws.onmessage = (msg) => {
        try {
          const parsed = JSON.parse(String(msg.data)) as HubEvent;
          onEvent(parsed);
        } catch {
          // ignore malformed frames
        }
      };
      ws.onclose = () => {
        onStateChange?.(false);
        if (!closed) {
          retryTimer = setTimeout(connect, 2500);
        }
      };
      ws.onerror = () => {
        ws?.close();
      };
    };

    connect();

    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      ws?.close();
    };
  }
}
