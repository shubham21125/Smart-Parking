import { BRAND_NAME, BRAND_TAGLINE, getBrandLogoSvg } from "../config.js";
import { html, raw } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { iconSvg } from "./icons.js";
import { renderStatusChip } from "./statusChip.js";
import { mountToastRegion } from "./toast.js";
import { initAmbientMesh } from "../animations/global.js";

export function mountAppShell(root, { store, routes, router }) {
  const navRoutes = routes.filter((r) => r.showInNav);
  const mobileRoutes = routes.filter((r) => r.showInMobile);

  setSafeHtml(
    root,
    html`<a href="#main-content" class="u-skip-link">Skip to content</a>
      <div class="sp-ambient-bg" aria-hidden="true"></div>
      <div class="sp-shell" id="sp-shell">
        <div class="sp-drawer-backdrop" id="sp-drawer-backdrop"></div>
        <aside class="sp-sidebar" id="sp-sidebar" aria-label="Primary navigation">
          <div class="sp-sidebar__brand">
            <a href="#/home" class="sp-sidebar__logo-link" aria-label="${BRAND_NAME} home">
              ${raw(getBrandLogoSvg(36))}
              <div class="sp-sidebar__brand-text">
                <span class="sp-sidebar__brand-name">${BRAND_NAME}</span>
                <span class="sp-sidebar__brand-tag">${BRAND_TAGLINE}</span>
              </div>
            </a>
            <button
              type="button"
              class="sp-sidebar__collapse-btn"
              id="sp-collapse-btn"
              aria-label="Toggle sidebar width"
              aria-expanded="true"
            >
              ${iconSvg("chevronLeft", { size: 18 })}
            </button>
          </div>
          <nav class="sp-sidebar__nav" aria-label="Main routes">
            ${navRoutes.map((r) => {
              const adminAttr = r.requiresAdmin ? raw(' data-nav-admin-only="true"') : "";
              const badgeHtml =
                r.badgeKey === "offers"
                  ? html`<span class="sp-nav-badge sp-nav-badge--inline" data-offers-badge hidden></span>`
                  : "";
              return html`<a href="#${r.path}" class="sp-sidebar__link" data-nav-path="${r.path}"${adminAttr}>
                ${iconSvg(r.icon, { size: 18 })}
                <span class="sp-sidebar__label">${r.navLabel}</span>
                ${badgeHtml}
              </a>`;
            })}
          </nav>
          <div class="sp-sidebar__footer" id="sp-sidebar-user"></div>
        </aside>

        <div class="sp-shell__workspace">
          <header class="sp-topbar">
            <div class="sp-topbar__left">
              <button
                type="button"
                class="sp-topbar__menu-btn"
                id="sp-mobile-menu-btn"
                aria-label="Open navigation menu"
                aria-expanded="false"
                aria-controls="sp-sidebar"
              >
                ${iconSvg("menu", { size: 20 })}
              </button>
              <span class="sp-topbar__title" id="sp-topbar-title">Home</span>
            </div>
            <div class="sp-topbar__right">
              <div class="sp-topbar__status" id="sp-backend-status" role="status" aria-live="polite">
                <span class="sp-topbar__status-dot" aria-hidden="true"></span>
                <span>API checking</span>
              </div>
              <div class="sp-topbar__user" id="sp-topbar-user"></div>
            </div>
          </header>

          <main id="main-content" class="sp-shell__main" tabindex="-1"></main>
        </div>

        <nav class="sp-mobile-tabs" aria-label="Quick navigation">
          ${mobileRoutes.map((r) => {
            const label = r.mobileLabel || r.navLabel;
            const badgeHtml =
              r.badgeKey === "offers"
                ? html`<span class="sp-nav-badge sp-nav-badge--corner" data-offers-badge hidden></span>`
                : "";
            return html`<a href="#${r.path}" class="sp-mobile-tabs__item" data-nav-path="${r.path}">
              <span class="sp-mobile-tabs__icon-wrap">
                ${iconSvg(r.icon, { size: 18 })}
                ${badgeHtml}
              </span>
              <span>${label}</span>
            </a>`;
          })}
          <button
            type="button"
            class="sp-mobile-tabs__item sp-mobile-tabs__more"
            id="sp-mobile-more-btn"
            aria-label="More routes: Home, Managed Lot, Gate Scanner, Exit & Pay, Admin"
            aria-expanded="false"
            aria-controls="sp-sidebar"
          >
            <span class="sp-mobile-tabs__icon-wrap">${iconSvg("moreHorizontal", { size: 18 })}</span>
            <span>More</span>
          </button>
        </nav>

      </div>
      <div class="sp-toast-region" id="sp-toast-region" aria-live="polite" aria-relevant="additions"></div>
      <div class="u-sr-only" id="sp-offers-aria-live" role="status" aria-live="polite" aria-atomic="true"></div>`
  );

  const shellEl = root.querySelector("#sp-shell");
  const sidebarEl = root.querySelector("#sp-sidebar");
  const backdropEl = root.querySelector("#sp-drawer-backdrop");
  const collapseBtn = root.querySelector("#sp-collapse-btn");
  const mobileMenuBtn = root.querySelector("#sp-mobile-menu-btn");
  const mobileMoreBtn = root.querySelector("#sp-mobile-more-btn");
  const topbarTitleEl = root.querySelector("#sp-topbar-title");
  const backendStatusEl = root.querySelector("#sp-backend-status");
  const topbarUserEl = root.querySelector("#sp-topbar-user");
  const sidebarUserEl = root.querySelector("#sp-sidebar-user");
  const mainEl = root.querySelector("#main-content");
  const toastRegionEl = root.querySelector("#sp-toast-region");
  const offersLiveEl = root.querySelector("#sp-offers-aria-live");
  const ambientEl = root.querySelector(".sp-ambient-bg");

  initAmbientMesh(ambientEl);
  const unsubscribeToasts = mountToastRegion(toastRegionEl, store);

  const renderUserControls = (auth) => {
    const user = auth?.user;
    const isAdmin = user?.role === "ADMIN";
    root.querySelectorAll('[data-nav-admin-only="true"]').forEach((el) => {
      el.hidden = !isAdmin;
    });
    if (user) {
      setSafeHtml(
        sidebarUserEl,
        html`<div class="sp-sidebar__user-card">
          <div class="sp-sidebar__user-top">
            <span class="sp-sidebar__user-name">${user.name}</span>
            ${renderStatusChip(user.role)}
          </div>
          <div class="sp-sidebar__user-mail">${user.email}</div>
        </div>`
      );
      setSafeHtml(
        topbarUserEl,
        html`<span class="sp-topbar__user-pill">
            <span class="sp-topbar__user-name" title="${user.name}">${user.name}</span>
            ${renderStatusChip(user.role)}
          </span>
          <button type="button" class="sp-btn sp-btn--sm" id="sp-logout-btn">Sign Out</button>`
      );
      topbarUserEl.querySelector("#sp-logout-btn")?.addEventListener("click", () => {
        store.clearAuth();
        store.pushToast({ title: "Signed out", message: "Session cleared.", tone: "info" });
        router.navigate("/home");
      });
    } else {
      setSafeHtml(
        sidebarUserEl,
        html`<div class="sp-sidebar__user-card">
          <div class="sp-sidebar__user-name">Guest Mode</div>
          <div class="sp-sidebar__user-mail">Sign in to reserve slots</div>
        </div>`
      );
      setSafeHtml(
        topbarUserEl,
        html`<a href="#/login" class="sp-btn sp-btn--primary sp-btn--sm">Sign In</a>`
      );
    }
  };

  const renderBackendStatus = (backend) => {
    const st = backend?.status || "checking";
    backendStatusEl.classList.toggle("sp-topbar__status--online", st === "online");
    backendStatusEl.classList.toggle("sp-topbar__status--offline", st === "offline");
    backendStatusEl.classList.toggle("sp-topbar__status--checking", st !== "online" && st !== "offline");
    const iconName = st === "online" ? "online" : st === "offline" ? "offline" : "clock";
    const text = st === "online" ? "API Online" : st === "offline" ? "API Offline" : "API Checking";
    setSafeHtml(
      backendStatusEl,
      html`<span class="sp-topbar__status-icon" aria-hidden="true">${iconSvg(iconName, { size: 16 })}</span>
        <span>${text}</span>`
    );
  };

  const syncState = (state) => {
    shellEl.classList.toggle("sp-shell--collapsed", Boolean(state.ui.sidebarCollapsed));
    collapseBtn.setAttribute("aria-expanded", state.ui.sidebarCollapsed ? "false" : "true");
    setSafeHtml(
      collapseBtn,
      iconSvg(state.ui.sidebarCollapsed ? "chevronRight" : "chevronLeft", { size: 18 })
    );

    const open = Boolean(state.ui.mobileNavOpen);
    sidebarEl.classList.toggle("sp-sidebar--mobile-open", open);
    backdropEl.classList.toggle("sp-drawer-backdrop--open", open);
    mobileMenuBtn.setAttribute("aria-expanded", open ? "true" : "false");
    mobileMoreBtn?.setAttribute("aria-expanded", open ? "true" : "false");
    mobileMoreBtn?.classList.toggle("sp-mobile-tabs__item--active", open);

    const unseen = Number(state.offersBadge?.unseenEvents || 0);
    const awaiting = Number(state.offersBadge?.awaitingAction || 0);
    const totalOffers = unseen + awaiting;
    root.querySelectorAll("[data-offers-badge]").forEach((badgeEl) => {
      if (totalOffers > 0) {
        badgeEl.hidden = false;
        badgeEl.textContent = totalOffers > 99 ? "99+" : String(totalOffers);
        badgeEl.classList.toggle("sp-nav-badge--urgent", awaiting > 0);
      } else {
        badgeEl.hidden = true;
        badgeEl.textContent = "";
      }
    });

    if (offersLiveEl && offersLiveEl.textContent !== (state.offersAnnouncement || "")) {
      offersLiveEl.textContent = state.offersAnnouncement || "";
    }

    renderUserControls(state.auth);
    renderBackendStatus(state.backend);
  };

  collapseBtn.addEventListener("click", () => store.toggleSidebarCollapsed());
  mobileMenuBtn.addEventListener("click", () =>
    store.setMobileNavOpen(!store.getState().ui.mobileNavOpen)
  );
  mobileMoreBtn?.addEventListener("click", () =>
    store.setMobileNavOpen(!store.getState().ui.mobileNavOpen)
  );
  backdropEl.addEventListener("click", () => store.setMobileNavOpen(false));

  const onEscape = (e) => {
    if (e.key === "Escape" && store.getState().ui.mobileNavOpen) {
      store.setMobileNavOpen(false);
    }
  };
  document.addEventListener("keydown", onEscape);

  syncState(store.getState());
  const unsubscribeStore = store.subscribe(syncState);

  return {
    outlet: mainEl,
    setRouteMeta({ route, path }) {
      topbarTitleEl.textContent = route?.title || "SmartPark";
      root.querySelectorAll("[data-nav-path]").forEach((el) => {
        const isMatch = el.getAttribute("data-nav-path") === path;
        if (el.classList.contains("sp-sidebar__link")) {
          el.classList.toggle("sp-sidebar__link--active", isMatch);
        }
        if (el.classList.contains("sp-mobile-tabs__item")) {
          el.classList.toggle("sp-mobile-tabs__item--active", isMatch);
        }
        if (isMatch) {
          el.setAttribute("aria-current", "page");
        } else {
          el.removeAttribute("aria-current");
        }
      });
    },
    destroy() {
      unsubscribeStore();
      unsubscribeToasts();
      document.removeEventListener("keydown", onEscape);
    },
  };
}
