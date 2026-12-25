#!/usr/bin/env node
import { spawn } from "node:child_process";

interface DispatchedTask {
  id: string;
  title: string;
  prompt: string;
  target: string;
  mode: "red" | "blue";
}

function parseArgs(argv: string[]) {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--dry-run") {
      args.dryRun = true;
    } else if (token.startsWith("--") && i + 1 < argv.length) {
      args[token.slice(2)] = argv[++i];
    }
  }
  return {
    url: String(args.url || process.env.TICON_API_URL || "ws://127.0.0.1:8787").replace(/\/+$/, ""),
    token: String(args.token || process.env.TICON_RUNNER_TOKEN || ""),
    cmd: String(args.cmd || process.env.DECEPTICON_CMD || "decepticon"),
    dryRun: Boolean(args.dryRun),
  };
}

function sendJson(ws: WebSocket, payload: unknown) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

async function runDryTask(ws: WebSocket, task: DispatchedTask) {
  sendJson(ws, { type: "task.status", taskId: task.id, status: "running" });
  const steps = [
    `[dry-run] Initializing ${task.mode.toUpperCase()} engagement for target ${task.target}`,
    `[dry-run] Executing prompt: ${task.prompt}`,
    `[dry-run] Completed simulated security checks on ${task.target}`,
  ];
  for (const message of steps) {
    sendJson(ws, { type: "task.event", taskId: task.id, eventType: "log", payload: { message } });
    await new Promise((r) => setTimeout(r, 400));
  }
  sendJson(ws, {
    type: "task.status",
    taskId: task.id,
    status: "completed",
    findingsSummary: `Dry-run completed for ${task.target} (${task.mode} mode).`,
  });
}

function runCommandTask(ws: WebSocket, cmd: string, task: DispatchedTask) {
  sendJson(ws, { type: "task.status", taskId: task.id, status: "running" });
  sendJson(ws, {
    type: "task.event",
    taskId: task.id,
    eventType: "log",
    payload: { message: `Starting ${cmd} against ${task.target} (${task.mode} mode)...` },
  });

  const child = spawn(cmd, ["run", "--mode", task.mode, "--target", task.target, "--prompt", task.prompt], {
    env: {
      ...process.env,
      TICON_TASK_ID: task.id,
      TICON_TARGET: task.target,
      TICON_MODE: task.mode,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const outputLines: string[] = [];
  const forwardChunk = (chunk: Buffer) => {
    const lines = chunk.toString("utf8").split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      outputLines.push(line);
      if (outputLines.length > 50) outputLines.shift();
      sendJson(ws, { type: "task.event", taskId: task.id, eventType: "log", payload: { message: line } });
    }
  };

  child.stdout.on("data", forwardChunk);
  child.stderr.on("data", forwardChunk);

  child.on("error", (err) => {
    sendJson(ws, {
      type: "task.status",
      taskId: task.id,
      status: "failed",
      findingsSummary: `Failed to launch ${cmd}: ${err.message}`,
    });
  });

  child.on("close", (code) => {
    const tail = outputLines.slice(-5).join(" | ");
    sendJson(ws, {
      type: "task.status",
      taskId: task.id,
      status: code === 0 ? "completed" : "failed",
      findingsSummary: tail || `Runner exited with code ${code ?? -1}`,
    });
  });
}

function main() {
  const cfg = parseArgs(process.argv.slice(2));
  if (!cfg.token) {
    console.error("Usage: ticon-agent connect --url wss://<api> --token <runner_token> [--dry-run]");
    process.exit(1);
  }

  const wsUrl = `${cfg.url}/api/runners/ws?token=${encodeURIComponent(cfg.token)}`;

  const connect = () => {
    console.log(`[ticon-agent] Connecting to ${cfg.url}...`);
    const ws = new WebSocket(wsUrl);
    let pingTimer: ReturnType<typeof setInterval> | null = null;

    ws.addEventListener("open", () => {
      console.log("[ticon-agent] Connected and awaiting dispatched tasks.");
      pingTimer = setInterval(() => sendJson(ws, { type: "ping" }), 25_000);
    });

    ws.addEventListener("message", (event) => {
      let msg: { type?: string; task?: DispatchedTask };
      try {
        msg = JSON.parse(String(event.data)) as { type?: string; task?: DispatchedTask };
      } catch {
        return;
      }

      if (msg.type === "task.dispatch" && msg.task) {
        console.log(`[ticon-agent] Received task ${msg.task.id}: ${msg.task.title}`);
        if (cfg.dryRun) {
          void runDryTask(ws, msg.task);
        } else {
          runCommandTask(ws, cfg.cmd, msg.task);
        }
      }
    });

    ws.addEventListener("close", () => {
      if (pingTimer) clearInterval(pingTimer);
      console.log("[ticon-agent] Disconnected. Reconnecting in 3s...");
      setTimeout(connect, 3000);
    });

    ws.addEventListener("error", () => {
      ws.close();
    });
  };

  connect();
}

main();
