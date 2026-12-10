import "@fontsource/inter/latin-300.css";
import "@fontsource/inter/latin-400.css";
import "@fontsource/inter/latin-500.css";
import "@fontsource/inter/latin-600.css";
import "@fontsource/inter/latin-700.css";
import "@fontsource/jetbrains-mono/latin-400.css";
import "@fontsource/jetbrains-mono/latin-500.css";
import "@fontsource/jetbrains-mono/latin-600.css";
import "@fontsource/jetbrains-mono/latin-700.css";
import "./styles/main.scss";

import { store } from "./store.js";
import { ROUTES, createRouter } from "./router.js";
import { mountAppShell } from "./ui/appShell.js";
import { getHealth } from "./api/vision.js";
import { getMe } from "./api/auth.js";
import { getPublicConfig } from "./api/config.js";
import { getNegotiationSummary } from "./api/negotiations.js";
import { createVisibilityPoller } from "./utils/poller.js";

const OFFERS_POLL_INTERVAL_MS = 8000;

async function bootstrap() {
  const root = document.getElementById("app");
  if (!root) return;

  let router = null;
  const shell = mountAppShell(root, {
    store,
    routes: ROUTES,
    router: {
      navigate: (...args) => router?.navigate(...args),
    },
  });

  router = createRouter({
    outlet: shell.outlet,
    store,
    onRouteChange: (meta) => shell.setRouteMeta(meta),
  });

  router.start();

  // Load runtime marketplace & negotiation config safely
  getPublicConfig()
    .then((cfg) => store.setPublicConfig(cfg))
    .catch(() => {});

  // Poll GET /negotiations/summary every 8s while signed in & tab visible
  let baselineEventId = null;
  const summaryPoller = createVisibilityPoller(
    async (signal) => {
      if (!store.getState().auth?.token) return;
      const summary = await getNegotiationSummary(signal);
      if (!summary || !store.getState().auth?.token) return;

      store.setOffersBadge({
        unseenEvents: summary.unseen_events,
        awaitingAction: summary.awaiting_my_action,
      });

      const latestId = Number(summary.latest_event_id || 0);
      if (baselineEventId === null) {
        baselineEventId = latestId;
      } else if (latestId > baselineEventId) {
        baselineEventId = latestId;
        if (Number(summary.unseen_events || 0) > 0) {
          const msg = summary.latest_event_preview || "New update on an offer thread.";
          store.pushToast({
            title: "Offer update",
            message: msg,
            tone: "info",
          });
          store.setOffersAnnouncement(msg);
        }
      }

      window.dispatchEvent(new CustomEvent("sp:offers-summary", { detail: summary }));
    },
    OFFERS_POLL_INTERVAL_MS,
    null,
    { name: "offersSummaryPoller", routeScoped: false }
  );

  let activeAuthToken = store.getState().auth?.token || null;
  const syncAuthPolling = (state) => {
    const nextToken = state.auth?.token || null;
    if (nextToken && !summaryPoller.isActive()) {
      baselineEventId = null;
      summaryPoller.start();
    } else if (!nextToken && (activeAuthToken || summaryPoller.isActive())) {
      baselineEventId = null;
      summaryPoller.pause();
    }
    activeAuthToken = nextToken;
  };
  store.subscribe(syncAuthPolling);
  window.addEventListener("sp:offers-seen-sync", (ev) => {
    const eid = Number(ev?.detail?.latestEventId || 0);
    if (baselineEventId === null || eid > baselineEventId) {
      baselineEventId = eid;
    }
  });

  // Check backend health cleanly on startup
  try {
    await getHealth();
  } catch {
    // status already updated to offline inside apiFetch
  }

  // Validate persisted sessionStorage JWT against /auth/me if present
  if (store.getState().auth.token) {
    try {
      const user = await getMe();
      store.setAuth({ token: store.getState().auth.token, user });
    } catch {
      // 401 handled inside apiFetch; offline errors leave state untouched
    }
  }
  syncAuthPolling(store.getState());
}

bootstrap();
