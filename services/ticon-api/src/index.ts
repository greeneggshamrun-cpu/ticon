import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  handleGithubCallback,
  handleGithubStart,
  handleLogin,
  handleLogout,
  handleManualPurge,
  handleRegister,
  handleUpdateRetention,
  requireAuth,
  resolveSessionUser,
  sanitizeUser,
} from "./auth";
import { sha256Hex } from "./crypto";
import { enforceDataRetention } from "./retention";
import { TaskHubDO } from "./task-hub-do";
import {
  handleApproveTask,
  handleCreateRunner,
  handleCreateTag,
  handleCreateTask,
  handleDeleteRunner,
  handleDeleteTag,
  handleDeleteTask,
  handleExportCsv,
  handleGetTask,
  handleListRunners,
  handleListTags,
  handleListTasks,
  handleSetTaskTags,
  handleUpdateTask,
} from "./tasks";
import type { Env, UserRow } from "./types";

export { TaskHubDO };

const app = new Hono<{ Bindings: Env; Variables: { user: UserRow } }>();

app.use(
  "/api/*",
  cors({
    origin: (origin, c) => {
      if (!origin) return c.env.APP_ORIGIN;
      if (
        origin === c.env.APP_ORIGIN ||
        origin.endsWith(".ticon-web.pages.dev") ||
        origin.startsWith("http://localhost:") ||
        origin.startsWith("http://127.0.0.1:") ||
        origin.startsWith("tauri://") ||
        origin.startsWith("https://tauri.localhost")
      ) {
        return origin;
      }
      return c.env.APP_ORIGIN;
    },
    credentials: true,
    allowMethods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
  })
);

app.get("/api/health", (c) => c.json({ ok: true, service: "ticon-api" }));

// Public Auth Routes
app.post("/api/auth/register", handleRegister);
app.post("/api/auth/login", handleLogin);
app.post("/api/auth/logout", handleLogout);
app.get("/api/auth/github", handleGithubStart);
app.get("/api/auth/github/callback", handleGithubCallback);

// WebSocket for Self-Hosted Decepticon Runners (authenticates via runner bearer token)
app.get("/api/runners/ws", async (c) => {
  const auth = c.req.header("Authorization");
  const token =
    (auth?.startsWith("Bearer ") ? auth.slice(7).trim() : null) ??
    c.req.query("token");

  if (!token) return c.json({ error: "Runner token required" }, 401);

  const tokenHash = await sha256Hex(token);
  const runner = await c.env.DB.prepare("SELECT id, user_id FROM runners WHERE token_hash = ?")
    .bind(tokenHash)
    .first<{ id: string; user_id: string }>();

  if (!runner) return c.json({ error: "Invalid runner token" }, 401);

  const hub = c.env.TASK_HUB.getByName(`user:${runner.user_id}`);
  const doUrl = new URL(c.req.url);
  doUrl.searchParams.set("role", "runner");
  doUrl.searchParams.set("entityId", runner.id);
  return hub.fetch(new Request(doUrl.toString(), c.req.raw));
});

// WebSocket for Authenticated Clients (Web / PWA / Tauri Desktop)
app.get("/api/ws", async (c) => {
  const user = await resolveSessionUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);

  const hub = c.env.TASK_HUB.getByName(`user:${user.id}`);
  const doUrl = new URL(c.req.url);
  doUrl.searchParams.set("role", "client");
  doUrl.searchParams.set("entityId", crypto.randomUUID());
  return hub.fetch(new Request(doUrl.toString(), c.req.raw));
});

// Protected API Routes
app.use("/api/auth/me", requireAuth);
app.get("/api/auth/me", (c) => c.json({ user: sanitizeUser(c.get("user")) }));

app.use("/api/account/*", requireAuth);
app.patch("/api/account/retention", handleUpdateRetention);
app.delete("/api/account/purge", handleManualPurge);

app.use("/api/tasks", requireAuth);
app.use("/api/tasks/*", requireAuth);
app.get("/api/tasks/export.csv", handleExportCsv);
app.get("/api/tasks", handleListTasks);
app.post("/api/tasks", handleCreateTask);
app.get("/api/tasks/:id", handleGetTask);
app.patch("/api/tasks/:id", handleUpdateTask);
app.post("/api/tasks/:id/approve", handleApproveTask);
app.delete("/api/tasks/:id", handleDeleteTask);
app.put("/api/tasks/:id/tags", handleSetTaskTags);

app.use("/api/tags", requireAuth);
app.use("/api/tags/*", requireAuth);
app.get("/api/tags", handleListTags);
app.post("/api/tags", handleCreateTag);
app.delete("/api/tags/:id", handleDeleteTag);

app.use("/api/runners", requireAuth);
app.use("/api/runners/*", requireAuth);
app.get("/api/runners", handleListRunners);
app.post("/api/runners", handleCreateRunner);
app.delete("/api/runners/:id", handleDeleteRunner);

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(enforceDataRetention(env.DB));
  },
};
