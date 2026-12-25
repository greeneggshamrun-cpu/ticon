import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { generateToken, hashPassword, sha256Hex, verifyPassword } from "./crypto";
import type { Env, UserRow } from "./types";

const SESSION_COOKIE = "ticon_session";
const OAUTH_STATE_COOKIE = "ticon_oauth_state";
const OAUTH_MODE_COOKIE = "ticon_oauth_mode";
const SESSION_TTL_DAYS = 30;

const PRESET_TAGS: Array<{ name: string; color: string }> = [
  { name: "network", color: "#22d3ee" },
  { name: "recon", color: "#38bdf8" },
  { name: "web", color: "#818cf8" },
  { name: "vuln", color: "#f43f5e" },
  { name: "hardening", color: "#10b981" },
  { name: "incident-response", color: "#f59e0b" },
];

export async function seedPresetTags(db: D1Database, userId: string): Promise<void> {
  const stmts = PRESET_TAGS.map((tag) =>
    db
      .prepare(
        "INSERT OR IGNORE INTO tags (id, user_id, name, color, is_preset) VALUES (?, ?, ?, ?, 1)"
      )
      .bind(crypto.randomUUID(), userId, tag.name, tag.color)
  );
  await db.batch(stmts);
}

async function createSession(
  c: Context<{ Bindings: Env }>,
  userId: string
): Promise<{ token: string; expiresAt: string }> {
  const token = generateToken(32);
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 86_400_000).toISOString();

  await c.env.DB.prepare(
    "INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)"
  )
    .bind(crypto.randomUUID(), userId, tokenHash, expiresAt)
    .run();

  const isSecure = new URL(c.req.url).protocol === "https:";
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: isSecure,
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_TTL_DAYS * 86_400,
  });

  return { token, expiresAt };
}

export function sanitizeUser(user: UserRow) {
  return {
    id: user.id,
    email: user.email,
    github_id: user.github_id,
    display_name: user.display_name,
    retention_days: user.retention_days,
    created_at: user.created_at,
  };
}

export async function resolveSessionUser(
  c: Context<{ Bindings: Env; Variables: { user: UserRow } }>
): Promise<UserRow | null> {
  const authHeader = c.req.header("Authorization");
  const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
  const cookieToken = getCookie(c, SESSION_COOKIE);
  const rawToken = bearer || cookieToken || new URL(c.req.url).searchParams.get("token");
  if (!rawToken) return null;

  const tokenHash = await sha256Hex(rawToken);
  const row = await c.env.DB.prepare(
    `SELECT u.*
     FROM sessions s
     INNER JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND datetime(s.expires_at) > datetime('now')`
  )
    .bind(tokenHash)
    .first<UserRow>();

  return row ?? null;
}

export const requireAuth: MiddlewareHandler<{
  Bindings: Env;
  Variables: { user: UserRow };
}> = async (c, next) => {
  const user = await resolveSessionUser(c);
  if (!user) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  c.set("user", user);
  await next();
};

export async function handleRegister(c: Context<{ Bindings: Env }>) {
  const body = await c.req.json<{
    email?: string;
    password?: string;
    display_name?: string;
  }>();

  const email = body.email?.trim().toLowerCase();
  const password = body.password ?? "";
  const displayName = body.display_name?.trim() || email?.split("@")[0] || "Operator";

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return c.json({ error: "Valid email is required" }, 400);
  }
  if (password.length < 8) {
    return c.json({ error: "Password must be at least 8 characters" }, 400);
  }

  const existing = await c.env.DB.prepare("SELECT id FROM users WHERE email = ?")
    .bind(email)
    .first<{ id: string }>();
  if (existing) {
    return c.json({ error: "An account with this email already exists" }, 409);
  }

  const userId = crypto.randomUUID();
  const passwordHash = await hashPassword(password);
  await c.env.DB.prepare(
    "INSERT INTO users (id, email, password_hash, display_name) VALUES (?, ?, ?, ?)"
  )
    .bind(userId, email, passwordHash, displayName)
    .run();

  await seedPresetTags(c.env.DB, userId);

  const user = await c.env.DB.prepare("SELECT * FROM users WHERE id = ?")
    .bind(userId)
    .first<UserRow>();
  if (!user) {
    return c.json({ error: "Failed to create user" }, 500);
  }

  const session = await createSession(c, userId);
  return c.json({ user: sanitizeUser(user), token: session.token }, 201);
}

export async function handleLogin(c: Context<{ Bindings: Env }>) {
  const body = await c.req.json<{ email?: string; password?: string }>();
  const email = body.email?.trim().toLowerCase();
  const password = body.password ?? "";

  if (!email || !password) {
    return c.json({ error: "Email and password are required" }, 400);
  }

  const user = await c.env.DB.prepare("SELECT * FROM users WHERE email = ?")
    .bind(email)
    .first<UserRow>();

  if (!user || !user.password_hash) {
    return c.json({ error: "Invalid email or password" }, 401);
  }

  const valid = await verifyPassword(password, user.password_hash);
  if (!valid) {
    return c.json({ error: "Invalid email or password" }, 401);
  }

  const session = await createSession(c, user.id);
  return c.json({ user: sanitizeUser(user), token: session.token });
}

export async function handleLogout(c: Context<{ Bindings: Env }>) {
  const authHeader = c.req.header("Authorization");
  const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
  const rawToken = bearer || getCookie(c, SESSION_COOKIE);
  if (rawToken) {
    const tokenHash = await sha256Hex(rawToken);
    await c.env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
  }
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
}

export async function handleGithubStart(c: Context<{ Bindings: Env }>) {
  if (!c.env.GITHUB_CLIENT_ID) {
    return c.json({ error: "GitHub OAuth is not configured on this server" }, 501);
  }
  const state = generateToken(16);
  const mode = c.req.query("mode") === "desktop" ? "desktop" : "web";
  const isSecure = new URL(c.req.url).protocol === "https:";

  setCookie(c, OAUTH_STATE_COOKIE, state, {
    httpOnly: true,
    secure: isSecure,
    sameSite: "Lax",
    path: "/",
    maxAge: 600,
  });
  setCookie(c, OAUTH_MODE_COOKIE, mode, {
    httpOnly: true,
    secure: isSecure,
    sameSite: "Lax",
    path: "/",
    maxAge: 600,
  });

  const redirectUri = `${new URL(c.req.url).origin}/api/auth/github/callback`;
  const params = new URLSearchParams({
    client_id: c.env.GITHUB_CLIENT_ID,
    redirect_uri: redirectUri,
    scope: "read:user user:email",
    state,
  });
  return c.redirect(`https://github.com/login/oauth/authorize?${params.toString()}`);
}

export async function handleGithubCallback(c: Context<{ Bindings: Env }>) {
  if (!c.env.GITHUB_CLIENT_ID || !c.env.GITHUB_CLIENT_SECRET) {
    return c.json({ error: "GitHub OAuth is not configured" }, 501);
  }

  const code = c.req.query("code");
  const state = c.req.query("state");
  const savedState = getCookie(c, OAUTH_STATE_COOKIE);
  const mode = getCookie(c, OAUTH_MODE_COOKIE) ?? "web";

  deleteCookie(c, OAUTH_STATE_COOKIE, { path: "/" });
  deleteCookie(c, OAUTH_MODE_COOKIE, { path: "/" });

  if (!code || !state || !savedState || state !== savedState) {
    return c.json({ error: "Invalid OAuth state" }, 400);
  }

  const tokenResp = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      client_id: c.env.GITHUB_CLIENT_ID,
      client_secret: c.env.GITHUB_CLIENT_SECRET,
      code,
    }),
  });
  const tokenJson = (await tokenResp.json()) as { access_token?: string };
  if (!tokenJson.access_token) {
    return c.json({ error: "Failed to exchange GitHub OAuth code" }, 401);
  }

  const ghUserResp = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${tokenJson.access_token}`,
      "User-Agent": "ticon-control-plane",
    },
  });
  const ghUser = (await ghUserResp.json()) as {
    id: number;
    login: string;
    name?: string | null;
    email?: string | null;
  };
  if (!ghUser?.id) {
    return c.json({ error: "Failed to fetch GitHub profile" }, 401);
  }

  const githubId = String(ghUser.id);
  let user = await c.env.DB.prepare("SELECT * FROM users WHERE github_id = ?")
    .bind(githubId)
    .first<UserRow>();

  if (!user && ghUser.email) {
    const byEmail = await c.env.DB.prepare("SELECT * FROM users WHERE email = ?")
      .bind(ghUser.email.toLowerCase())
      .first<UserRow>();
    if (byEmail) {
      await c.env.DB.prepare("UPDATE users SET github_id = ? WHERE id = ?")
        .bind(githubId, byEmail.id)
        .run();
      user = { ...byEmail, github_id: githubId };
    }
  }

  if (!user) {
    const userId = crypto.randomUUID();
    const displayName = ghUser.name?.trim() || ghUser.login;
    const email = ghUser.email ? ghUser.email.toLowerCase() : null;
    await c.env.DB.prepare(
      "INSERT INTO users (id, email, github_id, display_name) VALUES (?, ?, ?, ?)"
    )
      .bind(userId, email, githubId, displayName)
      .run();
    await seedPresetTags(c.env.DB, userId);
    user = await c.env.DB.prepare("SELECT * FROM users WHERE id = ?")
      .bind(userId)
      .first<UserRow>();
  }

  if (!user) {
    return c.json({ error: "Failed to provision user" }, 500);
  }

  const session = await createSession(c, user.id);
  if (mode === "desktop") {
    return c.redirect(`ticon://auth?token=${encodeURIComponent(session.token)}`);
  }
  return c.redirect(`${c.env.APP_ORIGIN}/#token=${encodeURIComponent(session.token)}`);
}

export async function handleUpdateRetention(
  c: Context<{ Bindings: Env; Variables: { user: UserRow } }>
) {
  const user = c.get("user");
  const body = await c.req.json<{ retention_days: number | null }>();
  const allowed = [null, 30, 90, 365];
  if (!allowed.includes(body.retention_days)) {
    return c.json({ error: "retention_days must be null, 30, 90, or 365" }, 400);
  }

  await c.env.DB.prepare("UPDATE users SET retention_days = ? WHERE id = ?")
    .bind(body.retention_days, user.id)
    .run();

  return c.json({ retention_days: body.retention_days });
}

export async function handleManualPurge(
  c: Context<{ Bindings: Env; Variables: { user: UserRow } }>
) {
  const user = c.get("user");
  const scope = c.req.query("scope") ?? "completed";
  const sql =
    scope === "all"
      ? "DELETE FROM tasks WHERE user_id = ?"
      : "DELETE FROM tasks WHERE user_id = ? AND status IN ('completed', 'failed')";

  const res = await c.env.DB.prepare(sql).bind(user.id).run();
  return c.json({ deleted: res.meta.changes ?? 0 });
}
