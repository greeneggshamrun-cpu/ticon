import "@ticon/ui/styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { TiconApp } from "@ticon/ui";

const API_BASE = import.meta.env.VITE_TICON_API_URL || window.location.origin;

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  });
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TiconApp apiBaseUrl={API_BASE} platform="web" />
  </StrictMode>
);
