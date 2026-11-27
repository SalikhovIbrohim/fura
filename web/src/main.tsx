import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./index.css";
import { pendingInvite } from "./invite-code";
import { startTheme } from "./theme";

const container = document.getElementById("root");
if (!container) {
  throw new Error("#root element is missing from index.html");
}

startTheme();
// Before anything is shown: an invite code leaves the address bar at once.
pendingInvite();

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
