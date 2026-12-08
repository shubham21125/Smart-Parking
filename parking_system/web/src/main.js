import "@fontsource/inter/300.css";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/jetbrains-mono/600.css";
import "@fontsource/jetbrains-mono/700.css";
import "./styles/main.scss";

import { store } from "./store.js";
import { ROUTES, createRouter } from "./router.js";
import { mountAppShell } from "./ui/appShell.js";
import { getHealth } from "./api/vision.js";
import { getMe } from "./api/auth.js";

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
}

bootstrap();
