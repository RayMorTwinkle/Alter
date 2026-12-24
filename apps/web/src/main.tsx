import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { desktop } from "./desktop.ts";
import "./styles.css";

// The Mac app draws its own title bar area; styles key off this class.
if (desktop?.platform === "darwin") document.documentElement.classList.add("desktop");

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
