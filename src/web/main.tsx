import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { NeverBlank } from "./components/NeverBlank";

// A sign-in link opened by a device that was signed in already
if (location.hash.startsWith("#code=")) history.replaceState(null, "", location.pathname + location.search);

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <NeverBlank>
      <App />
    </NeverBlank>
  );
}

declare const __BOARD_DEMO__: boolean;

// The demo has none, so a visitor always has the newest page
if (!__BOARD_DEMO__ && "serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
