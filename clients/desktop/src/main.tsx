import "@ticon/ui/styles.css";
import React from "react";
import { createRoot } from "react-dom/client";
import { TiconDesktopShell } from "./ticon-shell";
import "./glass/glass.css";
import "./style.css";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <TiconDesktopShell />
  </React.StrictMode>
);
