import { useState } from "react";
import { TiconApp } from "@ticon/ui";
import { App as LocalWorkShell } from "./app";
import { nativeWindows, WindowCaption } from "./window-caption";

const TOKEN_STORAGE_KEY = "ticon-desktop-session-token-v1";
const API_URL_STORAGE_KEY = "ticon-desktop-api-url-v1";

function readStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

function readApiUrl(): string {
  const envUrl = import.meta.env.VITE_TICON_API_URL;
  if (typeof envUrl === "string" && envUrl.trim()) return envUrl.trim();
  try {
    return localStorage.getItem(API_URL_STORAGE_KEY) || "http://127.0.0.1:8787";
  } catch {
    return "http://127.0.0.1:8787";
  }
}

export function TiconDesktopShell() {
  const [surface, setSurface] = useState<"cloud" | "local">("cloud");
  const [token, setToken] = useState<string | null>(readStoredToken);
  const [apiBaseUrl] = useState<string>(readApiUrl);

  const handleTokenChange = (next: string | null) => {
    setToken(next);
    try {
      if (next) {
        localStorage.setItem(TOKEN_STORAGE_KEY, next);
      } else {
        localStorage.removeItem(TOKEN_STORAGE_KEY);
      }
    } catch {
      // ignore storage errors
    }
  };

  if (surface === "local") {
    return (
      <div>
        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            padding: "6px 12px",
            background: "#0b0f17",
            borderBottom: "1px solid rgba(148,163,184,0.14)",
          }}
        >
          <button type="button" className="ticon-btn" onClick={() => setSurface("cloud")}>
            Back to ticon Cloud
          </button>
        </div>
        <LocalWorkShell />
      </div>
    );
  }

  return (
    <TiconApp
      apiBaseUrl={apiBaseUrl}
      platform="desktop"
      initialToken={token}
      onTokenChange={handleTokenChange}
      headerSlot={
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          {nativeWindows ? <WindowCaption onError={() => undefined} /> : <span />}
          <button
            type="button"
            className="ticon-btn"
            style={{ fontSize: "0.78rem", padding: "5px 10px" }}
            onClick={() => setSurface("local")}
          >
            Local work_server
          </button>
        </div>
      }
    />
  );
}
