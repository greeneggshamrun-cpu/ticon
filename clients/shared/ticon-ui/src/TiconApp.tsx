import { useEffect, useMemo, useRef, useState } from "react";
import type { TaskFilters } from "./api-client";
import { TiconApiClient } from "./api-client";
import type { Runner, Tag, Task, TaskEvent, TaskMode, TaskPriority, TaskStatus, UserProfile } from "./types";

export interface TiconAppProps {
  apiBaseUrl: string;
  platform?: "web" | "desktop";
  initialToken?: string | null;
  onTokenChange?: (token: string | null) => void;
  onExportCsvBlob?: (blob: Blob, filename: string) => Promise<void> | void;
  headerSlot?: React.ReactNode;
}

type NavTab = "tasks" | "runners" | "settings";

const STATUS_LABELS: Record<TaskStatus, string> = {
  queued: "Queued",
  running: "Running",
  needs_approval: "Needs Approval",
  completed: "Completed",
  failed: "Failed",
};

export function TiconApp({
  apiBaseUrl,
  platform = "web",
  initialToken = null,
  onTokenChange,
  onExportCsvBlob,
  headerSlot,
}: TiconAppProps) {
  const client = useMemo(() => new TiconApiClient(apiBaseUrl, initialToken), [apiBaseUrl]);

  const [user, setUser] = useState<UserProfile | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authMode, setAuthMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [authError, setAuthError] = useState("");
  const [authBusy, setAuthBusy] = useState(false);

  const [tab, setTab] = useState<NavTab>("tasks");
  const [wsOnline, setWsOnline] = useState(false);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [runners, setRunners] = useState<Runner[]>([]);
  const [filters, setFilters] = useState<TaskFilters>({ status: "all", mode: "all", tags: [], q: "" });

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedEvents, setSelectedEvents] = useState<TaskEvent[]>([]);
  const [newRunnerToken, setNewRunnerToken] = useState<string | null>(null);
  const [runnerName, setRunnerName] = useState("local-decepticon");
  const [customTagName, setCustomTagName] = useState("");
  const [customTagColor, setCustomTagColor] = useState("#22d3ee");
  const [bannerError, setBannerError] = useState("");
  const [statusMessage, setStatusMessage] = useState("");

  // New Task modal state
  const newTaskDialogRef = useRef<HTMLDialogElement>(null);
  const detailDialogRef = useRef<HTMLDialogElement>(null);
  const purgeDialogRef = useRef<HTMLDialogElement>(null);

  const [newTitle, setNewTitle] = useState("");
  const [newTarget, setNewTarget] = useState("");
  const [newPrompt, setNewPrompt] = useState("");
  const [newMode, setNewMode] = useState<TaskMode>("red");
  const [newPriority, setNewPriority] = useState<TaskPriority>("medium");
  const [newRunnerId, setNewRunnerId] = useState<string>("");
  const [newTagIds, setNewTagIds] = useState<string[]>([]);

  // Check URL hash token from GitHub OAuth redirect on web/PWA
  useEffect(() => {
    if (typeof window !== "undefined" && window.location.hash.startsWith("#token=")) {
      const hashToken = decodeURIComponent(window.location.hash.slice("#token=".length));
      if (hashToken) {
        client.setToken(hashToken);
        onTokenChange?.(hashToken);
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      }
    } else if (initialToken) {
      client.setToken(initialToken);
    }

    client
      .me()
      .then((res) => setUser(res.user))
      .catch(() => setUser(null))
      .finally(() => setAuthReady(true));
  }, [client, initialToken, onTokenChange]);

  // Load workspace data + connect real-time Durable Object WebSocket
  useEffect(() => {
    if (!user) return;
    let active = true;

    Promise.all([client.listTasks(filters), client.listTags(), client.listRunners()])
      .then(([taskRes, tagRes, runnerRes]) => {
        if (!active) return;
        setTasks(taskRes.tasks);
        setTags(tagRes.tags);
        setRunners(runnerRes.runners);
      })
      .catch((err: unknown) => {
        if (active) setBannerError(err instanceof Error ? err.message : String(err));
      });

    return () => {
      active = false;
    };
  }, [client, user, filters]);

  useEffect(() => {
    if (!user) return;
    const disconnect = client.connectWebSocket(
      (event) => {
        if (event.type === "task.created") {
          setTasks((prev) => [event.task, ...prev.filter((t) => t.id !== event.task.id)]);
        } else if (event.type === "task.updated") {
          setTasks((prev) => prev.map((t) => (t.id === event.task.id ? event.task : t)));
        } else if (event.type === "task.deleted") {
          setTasks((prev) => prev.filter((t) => t.id !== event.taskId));
          if (selectedTaskId === event.taskId) {
            setSelectedTaskId(null);
            detailDialogRef.current?.close();
          }
        } else if (event.type === "task.event") {
          if (selectedTaskId === event.taskId) {
            setSelectedEvents((prev) => [...prev, event.event]);
          }
        } else if (event.type === "runner.status") {
          setRunners((prev) =>
            prev.map((r) =>
              r.id === event.runnerId ? { ...r, status: event.status, last_seen_at: event.lastSeenAt } : r
            )
          );
        }
      },
      setWsOnline
    );
    return disconnect;
  }, [client, user, selectedTaskId]);

  const selectedTask = useMemo(
    () => tasks.find((t) => t.id === selectedTaskId) ?? null,
    [tasks, selectedTaskId]
  );

  async function handleAuthSubmit(e: React.FormEvent) {
    e.preventDefault();
    setAuthError("");
    setAuthBusy(true);
    try {
      const res =
        authMode === "login"
          ? await client.login(email, password)
          : await client.register(email, password, displayName);
      onTokenChange?.(res.token);
      setUser(res.user);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleLogout() {
    await client.logout().catch(() => undefined);
    onTokenChange?.(null);
    setUser(null);
    setTasks([]);
    setTags([]);
    setRunners([]);
  }

  async function openTaskDetail(task: Task) {
    setSelectedTaskId(task.id);
    setSelectedEvents([]);
    detailDialogRef.current?.showModal();
    try {
      const res = await client.getTask(task.id);
      setSelectedEvents(res.events);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCreateTask(e: React.FormEvent) {
    e.preventDefault();
    if (!newTitle.trim()) return;
    try {
      const res = await client.createTask({
        title: newTitle.trim(),
        target: newTarget.trim() || "unspecified",
        prompt: newPrompt.trim() || newTitle.trim(),
        mode: newMode,
        priority: newPriority,
        runner_id: newRunnerId || null,
        tag_ids: newTagIds,
      });
      setTasks((prev) => [res.task, ...prev.filter((t) => t.id !== res.task.id)]);
      setNewTitle("");
      setNewTarget("");
      setNewPrompt("");
      setNewTagIds([]);
      newTaskDialogRef.current?.close();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleExportCsv() {
    try {
      const blob = await client.downloadCsv(filters);
      const filename = `ticon-tasks-${new Date().toISOString().slice(0, 10)}.csv`;
      if (onExportCsvBlob) {
        await onExportCsvBlob(blob, filename);
      } else {
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.click();
        URL.revokeObjectURL(url);
      }
      setStatusMessage("Exported tasks to CSV.");
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCreateTag(e: React.FormEvent) {
    e.preventDefault();
    if (!customTagName.trim()) return;
    try {
      const res = await client.createTag(customTagName.trim(), customTagColor);
      setTags((prev) => [...prev, res.tag]);
      setCustomTagName("");
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  }

  async function toggleTaskTag(task: Task, tagId: string) {
    const hasTag = task.tags.some((t) => t.id === tagId);
    const nextIds = hasTag ? task.tags.filter((t) => t.id !== tagId).map((t) => t.id) : [...task.tags.map((t) => t.id), tagId];
    const res = await client.setTaskTags(task.id, nextIds);
    setTasks((prev) => prev.map((t) => (t.id === res.task.id ? res.task : t)));
  }

  async function handleCreateRunner(e: React.FormEvent) {
    e.preventDefault();
    try {
      const res = await client.createRunner(runnerName.trim() || "local-decepticon");
      setRunners((prev) => [res.runner, ...prev]);
      setNewRunnerToken(res.runner_token);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRetentionChange(days: number | null) {
    const res = await client.updateRetention(days);
    setUser((prev) => (prev ? { ...prev, retention_days: res.retention_days } : prev));
    setStatusMessage(
      res.retention_days === null ? "Data retention set to indefinite." : `Data retention set to ${res.retention_days} days.`
    );
  }

  async function handlePurgeCompleted() {
    const res = await client.purgeData("completed");
    purgeDialogRef.current?.close();
    setTasks((prev) => prev.filter((t) => t.status !== "completed" && t.status !== "failed"));
    setStatusMessage(`Purged ${res.deleted} completed task(s).`);
  }

  if (!authReady) {
    return (
      <div className="ticon-auth-wrap">
        <div className="ticon-auth-card">Loading ticon workspace...</div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="ticon-auth-wrap">
        <div className="ticon-auth-card">
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div className="ticon-brand-mark">T</div>
            <div>
              <h1 style={{ margin: 0, fontSize: "1.25rem" }}>ticon</h1>
              <p className="ticon-subtitle" style={{ margin: 0 }}>
                Security Operations Control Plane
              </p>
            </div>
          </div>

          {authError && <div className="ticon-error">{authError}</div>}

          <form className="ticon-form-grid" onSubmit={handleAuthSubmit}>
            {authMode === "register" && (
              <label className="ticon-field">
                Display Name
                <input
                  className="ticon-input"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Operator"
                />
              </label>
            )}
            <label className="ticon-field">
              Email
              <input
                className="ticon-input"
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="operator@example.com"
              />
            </label>
            <label className="ticon-field">
              Password
              <input
                className="ticon-input"
                type="password"
                required
                minLength={8}
                autoComplete={authMode === "login" ? "current-password" : "new-password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
              />
            </label>
            <button className="ticon-btn ticon-btn-primary" type="submit" disabled={authBusy}>
              {authBusy ? "Authenticating..." : authMode === "login" ? "Sign In" : "Create Account"}
            </button>
          </form>

          <a
            className="ticon-btn"
            href={client.getGithubAuthUrl(platform)}
            style={{ textDecoration: "none" }}
          >
            Continue with GitHub
          </a>

          <button
            type="button"
            className="ticon-nav-btn"
            style={{ justifyContent: "center" }}
            onClick={() => {
              setAuthMode((m) => (m === "login" ? "register" : "login"));
              setAuthError("");
            }}
          >
            {authMode === "login" ? "Need an account? Register" : "Already have an account? Sign in"}
          </button>
        </div>
      </div>
    );
  }

  const toggleFilterTag = (tagName: string) => {
    setFilters((prev) => {
      const current = prev.tags ?? [];
      const next = current.includes(tagName) ? current.filter((t) => t !== tagName) : [...current, tagName];
      return { ...prev, tags: next };
    });
  };

  return (
    <div className="ticon-shell">
      <aside className="ticon-sidebar">
        <div>
          <div className="ticon-brand">
            <div className="ticon-brand-mark">T</div>
            <span>ticon</span>
          </div>
          <nav className="ticon-nav" aria-label="Primary navigation">
            <button className="ticon-nav-btn" data-active={tab === "tasks"} onClick={() => setTab("tasks")}>
              Tasks
            </button>
            <button className="ticon-nav-btn" data-active={tab === "runners"} onClick={() => setTab("runners")}>
              Runners ({runners.filter((r) => r.status === "online").length})
            </button>
            <button className="ticon-nav-btn" data-active={tab === "settings"} onClick={() => setTab("settings")}>
              Retention &amp; Settings
            </button>
          </nav>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ fontSize: "0.8rem", color: "var(--text-secondary)", padding: "0 8px" }}>
            Signed in as <strong style={{ color: "var(--text-primary)" }}>{user.display_name}</strong>
          </div>
          <button className="ticon-btn" onClick={handleLogout}>
            Sign Out
          </button>
        </div>
      </aside>

      <main className="ticon-main">
        {headerSlot}

        <header className="ticon-header">
          <div>
            <h1 className="ticon-title">
              {tab === "tasks" ? "Security Tasks" : tab === "runners" ? "Self-Hosted Runners" : "Data Retention & Export"}
            </h1>
            <p className="ticon-subtitle">
              {tab === "tasks"
                ? "Real-time task tracking with tags across your connected Decepticon agents."
                : tab === "runners"
                  ? "Pair your local or VPS Decepticon runtime with this cloud workspace."
                  : "Manage retention windows, purge completed history, or export CSV reports."}
            </p>
          </div>
          <div className="ticon-actions">
            <span className="ticon-live-pill" data-online={wsOnline}>
              <span className="ticon-live-dot" />
              {wsOnline ? "Live Sync" : "Reconnecting"}
            </span>
            {tab === "tasks" && (
              <>
                <button className="ticon-btn" onClick={handleExportCsv}>
                  Export CSV
                </button>
                <button className="ticon-btn ticon-btn-primary" onClick={() => newTaskDialogRef.current?.showModal()}>
                  + New Task
                </button>
              </>
            )}
          </div>
        </header>

        {bannerError && (
          <div className="ticon-error" role="alert">
            {bannerError}{" "}
            <button
              type="button"
              onClick={() => setBannerError("")}
              style={{ marginLeft: 8, background: "none", border: "none", color: "inherit", cursor: "pointer" }}
            >
              Dismiss
            </button>
          </div>
        )}

        {statusMessage && (
          <div
            className="ticon-card"
            style={{ borderColor: "rgba(16, 185, 129, 0.35)", color: "#6ee7b7", fontSize: "0.875rem" }}
          >
            {statusMessage}
          </div>
        )}

        {tab === "tasks" && (
          <>
            <section className="ticon-card ticon-filters" aria-label="Task filters">
              <div className="ticon-filter-row">
                <input
                  className="ticon-input"
                  style={{ flex: "1 1 220px" }}
                  type="search"
                  placeholder="Search title, target IP/host, or findings..."
                  value={filters.q ?? ""}
                  onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value }))}
                />
                <select
                  className="ticon-select"
                  style={{ width: 160 }}
                  aria-label="Filter by mode"
                  value={filters.mode ?? "all"}
                  onChange={(e) => setFilters((f) => ({ ...f, mode: e.target.value as TaskMode | "all" }))}
                >
                  <option value="all">All Modes</option>
                  <option value="red">Red Team</option>
                  <option value="blue">Blue Team</option>
                </select>
                <select
                  className="ticon-select"
                  style={{ width: 180 }}
                  aria-label="Filter by status"
                  value={filters.status ?? "all"}
                  onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value as TaskStatus | "all" }))}
                >
                  <option value="all">All Statuses</option>
                  <option value="queued">Queued</option>
                  <option value="running">Running</option>
                  <option value="needs_approval">Needs Approval</option>
                  <option value="completed">Completed</option>
                  <option value="failed">Failed</option>
                </select>
              </div>

              <div className="ticon-tag-bar">
                <span style={{ fontSize: "0.78rem", color: "var(--text-muted)" }}>Tags:</span>
                {tags.map((tag) => {
                  const selected = filters.tags?.includes(tag.name) ?? false;
                  return (
                    <button
                      key={tag.id}
                      type="button"
                      className="ticon-tag-chip"
                      data-selected={selected}
                      onClick={() => toggleFilterTag(tag.name)}
                    >
                      <span className="ticon-tag-dot" style={{ background: tag.color }} />
                      {tag.name}
                    </button>
                  );
                })}
              </div>
            </section>

            <section className="ticon-task-list" aria-label="Security tasks">
              {tasks.length === 0 ? (
                <div className="ticon-card" style={{ color: "var(--text-secondary)", textAlign: "center", padding: 36 }}>
                  No tasks match the current filters. Click <strong>+ New Task</strong> to queue a security task.
                </div>
              ) : (
                tasks.map((task) => (
                  <article key={task.id} className="ticon-task-card" onClick={() => openTaskDetail(task)}>
                    <div className="ticon-task-top">
                      <div>
                        <h2 className="ticon-task-title">{task.title}</h2>
                        <div className="ticon-task-meta" style={{ marginTop: 6 }}>
                          <span className={`ticon-badge ticon-badge-${task.mode}`}>{task.mode}</span>
                          <span className={`ticon-badge ticon-badge-${task.status}`}>{STATUS_LABELS[task.status]}</span>
                          <span className="ticon-mono">{task.target}</span>
                          <span>• Priority: {task.priority}</span>
                        </div>
                      </div>
                      <span style={{ fontSize: "0.78rem", color: "var(--text-muted)" }}>
                        {new Date(task.created_at).toLocaleString()}
                      </span>
                    </div>

                    {task.tags.length > 0 && (
                      <div className="ticon-tag-bar">
                        {task.tags.map((tag) => (
                          <span key={tag.id} className="ticon-tag-chip" style={{ cursor: "default" }}>
                            <span className="ticon-tag-dot" style={{ background: tag.color }} />
                            {tag.name}
                          </span>
                        ))}
                      </div>
                    )}
                  </article>
                ))
              )}
            </section>
          </>
        )}

        {tab === "runners" && (
          <section className="ticon-form-grid">
            <form className="ticon-card ticon-filter-row" onSubmit={handleCreateRunner}>
              <input
                className="ticon-input"
                style={{ flex: "1 1 240px" }}
                value={runnerName}
                onChange={(e) => setRunnerName(e.target.value)}
                placeholder="Runner name (e.g. kali-lab-vm)"
              />
              <button className="ticon-btn ticon-btn-primary" type="submit">
                Generate Runner Token
              </button>
            </form>

            {newRunnerToken && (
              <div className="ticon-card" style={{ borderColor: "rgba(34, 211, 238, 0.4)" }}>
                <p style={{ margin: "0 0 8px", fontSize: "0.88rem" }}>
                  Copy this runner token now (shown once). Start your local Decepticon bridge with:
                </p>
                <pre className="ticon-log-box" style={{ margin: 0 }}>
                  {`npx ticon-agent connect --url ${apiBaseUrl.replace(/^http/, "ws")} --token ${newRunnerToken}`}
                </pre>
              </div>
            )}

            <div className="ticon-task-list">
              {runners.map((runner) => (
                <div key={runner.id} className="ticon-card ticon-task-top">
                  <div>
                    <div style={{ fontWeight: 600 }}>{runner.name}</div>
                    <div className="ticon-task-meta" style={{ marginTop: 4 }}>
                      <span className="ticon-live-pill" data-online={runner.status === "online"}>
                        <span className="ticon-live-dot" />
                        {runner.status}
                      </span>
                      <span className="ticon-mono">{runner.id}</span>
                      {runner.last_seen_at && <span>Last seen: {new Date(runner.last_seen_at).toLocaleString()}</span>}
                    </div>
                  </div>
                  <button
                    className="ticon-btn ticon-btn-danger"
                    onClick={async () => {
                      await client.deleteRunner(runner.id);
                      setRunners((prev) => prev.filter((r) => r.id !== runner.id));
                    }}
                  >
                    Revoke
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        {tab === "settings" && (
          <section className="ticon-form-grid">
            <div className="ticon-card ticon-form-grid">
              <h2 style={{ margin: 0, fontSize: "1.05rem" }}>Data Retention Policy</h2>
              <p className="ticon-subtitle" style={{ margin: 0 }}>
                Completed and failed task logs are retained indefinitely by default, or auto-purged after your chosen window.
              </p>
              <div className="ticon-actions">
                {[
                  { label: "Indefinite", value: null },
                  { label: "30 Days", value: 30 },
                  { label: "90 Days", value: 90 },
                  { label: "365 Days", value: 365 },
                ].map((opt) => (
                  <button
                    key={String(opt.value)}
                    type="button"
                    className={`ticon-btn ${user.retention_days === opt.value ? "ticon-btn-primary" : ""}`}
                    onClick={() => handleRetentionChange(opt.value)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="ticon-card ticon-form-grid">
              <h2 style={{ margin: 0, fontSize: "1.05rem" }}>Custom Tags</h2>
              <form className="ticon-filter-row" onSubmit={handleCreateTag}>
                <input
                  className="ticon-input"
                  style={{ flex: "1 1 200px" }}
                  value={customTagName}
                  onChange={(e) => setCustomTagName(e.target.value)}
                  placeholder="New tag name (e.g. active-directory)"
                />
                <input
                  type="color"
                  aria-label="Tag color"
                  value={customTagColor}
                  onChange={(e) => setCustomTagColor(e.target.value)}
                  style={{ width: 44, height: 38, background: "transparent", border: "none", cursor: "pointer" }}
                />
                <button className="ticon-btn" type="submit">
                  Add Tag
                </button>
              </form>
            </div>

            <div className="ticon-card ticon-actions" style={{ justifyContent: "space-between" }}>
              <div>
                <strong>Export &amp; Cleanup</strong>
                <p className="ticon-subtitle">Download all retained tasks as CSV or purge completed task history.</p>
              </div>
              <div className="ticon-actions">
                <button className="ticon-btn" onClick={handleExportCsv}>
                  Export All to CSV
                </button>
                <button className="ticon-btn ticon-btn-danger" onClick={() => purgeDialogRef.current?.showModal()}>
                  Purge Completed
                </button>
              </div>
            </div>
          </section>
        )}
      </main>

      <nav className="ticon-mobile-nav" aria-label="Mobile navigation">
        <button className="ticon-nav-btn" data-active={tab === "tasks"} onClick={() => setTab("tasks")}>
          Tasks
        </button>
        <button className="ticon-nav-btn" data-active={tab === "runners"} onClick={() => setTab("runners")}>
          Runners
        </button>
        <button className="ticon-nav-btn" data-active={tab === "settings"} onClick={() => setTab("settings")}>
          Settings
        </button>
      </nav>

      {/* New Task Dialog */}
      <dialog ref={newTaskDialogRef} className="ticon-dialog" aria-labelledby="new-task-title">
        <h1 id="new-task-title" style={{ margin: "0 0 14px", fontSize: "1.15rem" }}>
          New Security Task
        </h1>
        <form className="ticon-form-grid" onSubmit={handleCreateTask}>
          <label className="ticon-field">
            Title
            <input
              className="ticon-input"
              required
              autoFocus
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder="External perimeter port & TLS audit"
            />
          </label>
          <label className="ticon-field">
            Target (Host, URL, or CIDR)
            <input
              className="ticon-input ticon-mono"
              value={newTarget}
              onChange={(e) => setNewTarget(e.target.value)}
              placeholder="10.0.10.0/24 or staging.example.com"
            />
          </label>
          <div className="ticon-filter-row">
            <label className="ticon-field" style={{ flex: 1 }}>
              Mode
              <select className="ticon-select" value={newMode} onChange={(e) => setNewMode(e.target.value as TaskMode)}>
                <option value="red">Red Team</option>
                <option value="blue">Blue Team</option>
              </select>
            </label>
            <label className="ticon-field" style={{ flex: 1 }}>
              Priority
              <select
                className="ticon-select"
                value={newPriority}
                onChange={(e) => setNewPriority(e.target.value as TaskPriority)}
              >
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
                <option value="critical">Critical</option>
              </select>
            </label>
          </div>
          {runners.length > 0 && (
            <label className="ticon-field">
              Assign Runner
              <select className="ticon-select" value={newRunnerId} onChange={(e) => setNewRunnerId(e.target.value)}>
                <option value="">Any online runner</option>
                {runners.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} ({r.status})
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="ticon-field">
            Task Prompt / Instructions
            <textarea
              className="ticon-textarea"
              rows={3}
              value={newPrompt}
              onChange={(e) => setNewPrompt(e.target.value)}
              placeholder="Enumerate open services, check TLS ciphers, and summarize exposures."
            />
          </label>
          <div className="ticon-tag-bar">
            {tags.map((tag) => {
              const selected = newTagIds.includes(tag.id);
              return (
                <button
                  key={tag.id}
                  type="button"
                  className="ticon-tag-chip"
                  data-selected={selected}
                  onClick={() =>
                    setNewTagIds((ids) => (ids.includes(tag.id) ? ids.filter((x) => x !== tag.id) : [...ids, tag.id]))
                  }
                >
                  <span className="ticon-tag-dot" style={{ background: tag.color }} />
                  {tag.name}
                </button>
              );
            })}
          </div>
          <div className="ticon-actions" style={{ justifyContent: "flex-end", marginTop: 6 }}>
            <button type="button" className="ticon-btn" onClick={() => newTaskDialogRef.current?.close()}>
              Cancel
            </button>
            <button type="submit" className="ticon-btn ticon-btn-primary">
              Queue Task
            </button>
          </div>
        </form>
      </dialog>

      {/* Task Detail Dialog */}
      <dialog ref={detailDialogRef} className="ticon-dialog" aria-labelledby="detail-task-title">
        {selectedTask && (
          <div className="ticon-form-grid">
            <div className="ticon-task-top">
              <div>
                <h1 id="detail-task-title" style={{ margin: 0, fontSize: "1.15rem" }}>
                  {selectedTask.title}
                </h1>
                <div className="ticon-task-meta" style={{ marginTop: 6 }}>
                  <span className={`ticon-badge ticon-badge-${selectedTask.mode}`}>{selectedTask.mode}</span>
                  <span className={`ticon-badge ticon-badge-${selectedTask.status}`}>
                    {STATUS_LABELS[selectedTask.status]}
                  </span>
                  <span className="ticon-mono">{selectedTask.target}</span>
                </div>
              </div>
              <button type="button" className="ticon-btn" onClick={() => detailDialogRef.current?.close()}>
                Close
              </button>
            </div>

            <div className="ticon-tag-bar">
              {tags.map((tag) => {
                const active = selectedTask.tags.some((t) => t.id === tag.id);
                return (
                  <button
                    key={tag.id}
                    type="button"
                    className="ticon-tag-chip"
                    data-selected={active}
                    onClick={() => toggleTaskTag(selectedTask, tag.id)}
                  >
                    <span className="ticon-tag-dot" style={{ background: tag.color }} />
                    {tag.name}
                  </button>
                );
              })}
            </div>

            {selectedTask.status === "needs_approval" && (
              <div className="ticon-card ticon-actions" style={{ borderColor: "rgba(245, 158, 11, 0.45)" }}>
                <span style={{ fontSize: "0.88rem", color: "#fcd34d" }}>Runner is awaiting your approval:</span>
                <button
                  className="ticon-btn ticon-btn-primary"
                  onClick={() => client.approveTask(selectedTask.id, true)}
                >
                  Approve
                </button>
                <button
                  className="ticon-btn ticon-btn-danger"
                  onClick={() => client.approveTask(selectedTask.id, false)}
                >
                  Reject
                </button>
              </div>
            )}

            <div>
              <div style={{ fontSize: "0.82rem", color: "var(--text-secondary)", marginBottom: 6 }}>Live Event Stream</div>
              <div className="ticon-log-box">
                {selectedEvents.length === 0 ? (
                  <span style={{ color: "var(--text-muted)" }}>Waiting for runner events...</span>
                ) : (
                  selectedEvents.map((ev) => (
                    <div key={ev.id}>
                      <span style={{ color: "var(--text-muted)" }}>[{ev.sequence}]</span>{" "}
                      <span style={{ color: "var(--accent-cyan)" }}>{ev.event_type}</span>:{" "}
                      {typeof ev.payload.message === "string"
                        ? ev.payload.message
                        : JSON.stringify(ev.payload)}
                    </div>
                  ))
                )}
              </div>
            </div>

            {selectedTask.findings_summary && (
              <div className="ticon-card">
                <div style={{ fontSize: "0.82rem", color: "var(--text-secondary)", marginBottom: 4 }}>
                  Findings Summary
                </div>
                <div style={{ fontSize: "0.9rem", whiteSpace: "pre-wrap" }}>{selectedTask.findings_summary}</div>
              </div>
            )}
          </div>
        )}
      </dialog>

      {/* Purge Confirmation Dialog */}
      <dialog ref={purgeDialogRef} className="ticon-dialog" aria-labelledby="purge-title">
        <h1 id="purge-title" style={{ margin: "0 0 8px", fontSize: "1.1rem" }}>
          Purge completed tasks?
        </h1>
        <p className="ticon-subtitle" style={{ margin: "0 0 16px" }}>
          This permanently deletes all completed and failed tasks and their logs. Export to CSV first if you need a backup.
        </p>
        <div className="ticon-actions" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="ticon-btn" autoFocus onClick={() => purgeDialogRef.current?.close()}>
            Cancel
          </button>
          <button type="button" className="ticon-btn ticon-btn-danger" onClick={handlePurgeCompleted}>
            Purge Completed
          </button>
        </div>
      </dialog>
    </div>
  );
}
