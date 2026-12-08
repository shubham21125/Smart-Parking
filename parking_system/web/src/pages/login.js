import { BRAND_NAME, BRAND_TAGLINE, getBrandLogoSvg } from "../config.js";
import { html, raw } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { sanitizeNextRoute } from "../router.js";
import { loginUser, registerUser } from "../api/auth.js";
import {
  parseFastApi422,
  validateLoginFields,
  validateRegisterFields,
} from "../utils/validators.js";
import { renderPageHeader } from "../ui/pageHeader.js";
import { renderTabs, bindTabs } from "../ui/tabs.js";
import { iconSvg } from "../ui/icons.js";
import { renderAlertHead } from "../ui/alert.js";

let mounted = false;
let cleanupFns = [];

function renderPasswordField({ id, name, label, autocomplete, placeholder, shown, error }) {
  const errId = `${id}-err`;
  return html`<div class="sp-field">
    <label class="sp-field__label" for="${id}">${label}</label>
    <div class="sp-input-wrap">
      <input
        id="${id}"
        name="${name}"
        type="${shown ? "text" : "password"}"
        class="sp-input sp-input--with-action ${error ? "sp-input--error" : ""}"
        autocomplete="${autocomplete}"
        placeholder="${placeholder}"
        aria-invalid="${error ? "true" : "false"}"
        ${error ? raw(`aria-describedby="${errId}"`) : ""}
      />
      <button
        type="button"
        class="sp-input__toggle"
        data-toggle-pass="${id}"
        aria-label="${shown ? "Hide password" : "Show password"}"
        aria-pressed="${shown ? "true" : "false"}"
      >
        ${iconSvg(shown ? "eyeOff" : "eye", { size: 18 })}
      </button>
    </div>
    ${error ? html`<span class="sp-field__error" id="${errId}" role="alert">${error}</span>` : ""}
  </div>`;
}

export function mount(container, ctx) {
  mounted = true;
  cleanupFns = [];

  const nextRoute = sanitizeNextRoute(ctx.query?.next, "/home");
  let activeTab = ctx.query?.tab === "register" ? "register" : "login";
  let submitting = false;
  let showLoginPass = false;
  let showRegPass = false;

  let formBanner = null; // { tone, title, detail }
  let fieldErrors = {};
  const draft = {
    loginEmail: "",
    loginPassword: "",
    regName: "",
    regEmail: "",
    regPassword: "",
  };

  const captureInputs = () => {
    const lEmail = container.querySelector("#login-email");
    const lPass = container.querySelector("#login-password");
    const rName = container.querySelector("#reg-name");
    const rEmail = container.querySelector("#reg-email");
    const rPass = container.querySelector("#reg-password");
    if (lEmail) draft.loginEmail = lEmail.value;
    if (lPass) draft.loginPassword = lPass.value;
    if (rName) draft.regName = rName.value;
    if (rEmail) draft.regEmail = rEmail.value;
    if (rPass) draft.regPassword = rPass.value;
  };

  const restoreInputs = () => {
    const lEmail = container.querySelector("#login-email");
    const lPass = container.querySelector("#login-password");
    const rName = container.querySelector("#reg-name");
    const rEmail = container.querySelector("#reg-email");
    const rPass = container.querySelector("#reg-password");
    if (lEmail) lEmail.value = draft.loginEmail;
    if (lPass) lPass.value = draft.loginPassword;
    if (rName) rName.value = draft.regName;
    if (rEmail) rEmail.value = draft.regEmail;
    if (rPass) rPass.value = draft.regPassword;
  };

  const focusFirstError = () => {
    const firstErrInput = container.querySelector("[aria-invalid='true']");
    if (firstErrInput) {
      firstErrInput.focus();
      return;
    }
    const alertEl = container.querySelector("#auth-form-alert");
    if (alertEl) alertEl.focus();
  };

  const renderPanel = () => {
    if (!mounted) return;
    const currentUser = ctx.store.getState().auth.user;

    setSafeHtml(
      container,
      html`${renderPageHeader({
        title: activeTab === "register" ? "Create Driver Account" : "Account Sign In",
        subtitle:
          nextRoute !== "/home"
            ? `Sign in to continue to ${nextRoute}.`
            : "Sign in with your driver account or administrator credentials.",
        icon: "user",
      })}
      <div class="sp-auth-wrap">
        <section class="sp-auth-card" data-animate-section>
          <div class="sp-auth-card__brand">
            ${raw(getBrandLogoSvg(40))}
            <div>
              <h2 class="sp-auth-card__title">${BRAND_NAME}</h2>
              <div class="sp-auth-card__tagline">${BRAND_TAGLINE}</div>
            </div>
          </div>

          ${currentUser
            ? html`<div class="sp-alert sp-alert--info" style="margin-bottom: var(--sp-4);" role="status">
                ${renderAlertHead("info", html`Already signed in as ${currentUser.name}`)}
                <div class="sp-alert__detail">${currentUser.email} (${currentUser.role})</div>
                <div class="sp-alert__actions">
                  <button type="button" class="sp-btn sp-btn--primary sp-btn--sm" id="auth-continue-btn">
                    <span>Continue to ${nextRoute}</span>
                  </button>
                  <button type="button" class="sp-btn sp-btn--sm" id="auth-signout-btn">
                    <span>Sign Out</span>
                  </button>
                </div>
              </div>`
            : ""}

          <div class="sp-auth-card__tabs">
            ${renderTabs({
              id: "auth-tabs",
              activeId: activeTab,
              tabs: [
                { id: "login", label: "Sign In" },
                { id: "register", label: "Register" },
              ],
            })}
          </div>

          ${formBanner
            ? html`<div
                class="sp-alert sp-alert--${formBanner.tone || "error"}"
                id="auth-form-alert"
                role="alert"
                tabindex="-1"
                style="margin-bottom: var(--sp-4);"
              >
                ${renderAlertHead(formBanner.tone || "error", formBanner.title)}
                ${formBanner.detail ? html`<div class="sp-alert__detail">${formBanner.detail}</div>` : ""}
              </div>`
            : ""}

          ${activeTab === "login"
            ? html`<form class="sp-auth-card__form" id="auth-login-form" novalidate>
                <div class="sp-field">
                  <label class="sp-field__label" for="login-email">Email or Admin Username</label>
                  <input
                    id="login-email"
                    name="username"
                    type="text"
                    class="sp-input ${fieldErrors.email ? "sp-input--error" : ""}"
                    autocomplete="username"
                    placeholder="driver@example.com or admin"
                    aria-invalid="${fieldErrors.email ? "true" : "false"}"
                    ${fieldErrors.email ? raw('aria-describedby="login-email-err"') : ""}
                  />
                  ${fieldErrors.email
                    ? html`<span class="sp-field__error" id="login-email-err" role="alert">${fieldErrors.email}</span>`
                    : ""}
                </div>

                ${renderPasswordField({
                  id: "login-password",
                  name: "password",
                  label: "Password",
                  autocomplete: "current-password",
                  placeholder: "Enter password",
                  shown: showLoginPass,
                  error: fieldErrors.password,
                })}

                <button
                  type="submit"
                  class="sp-btn sp-btn--primary sp-btn--block"
                  id="login-submit-btn"
                  ${submitting ? "disabled" : ""}
                >
                  ${iconSvg("user", { size: 17 })}
                  <span>${submitting ? "Signing in..." : "Sign In"}</span>
                </button>
              </form>`
            : html`<form class="sp-auth-card__form" id="auth-register-form" novalidate>
                <div class="sp-field">
                  <label class="sp-field__label" for="reg-name">Full Name</label>
                  <input
                    id="reg-name"
                    name="name"
                    type="text"
                    class="sp-input ${fieldErrors.name ? "sp-input--error" : ""}"
                    autocomplete="name"
                    maxlength="255"
                    placeholder="Priya Nair"
                    aria-invalid="${fieldErrors.name ? "true" : "false"}"
                    ${fieldErrors.name ? raw('aria-describedby="reg-name-err"') : ""}
                  />
                  ${fieldErrors.name
                    ? html`<span class="sp-field__error" id="reg-name-err" role="alert">${fieldErrors.name}</span>`
                    : html`<span class="sp-field__hint">1–255 characters.</span>`}
                </div>

                <div class="sp-field">
                  <label class="sp-field__label" for="reg-email">Email Address</label>
                  <input
                    id="reg-email"
                    name="email"
                    type="email"
                    class="sp-input ${fieldErrors.email ? "sp-input--error" : ""}"
                    autocomplete="email"
                    maxlength="255"
                    placeholder="driver@example.com"
                    aria-invalid="${fieldErrors.email ? "true" : "false"}"
                    ${fieldErrors.email ? raw('aria-describedby="reg-email-err"') : ""}
                  />
                  ${fieldErrors.email
                    ? html`<span class="sp-field__error" id="reg-email-err" role="alert">${fieldErrors.email}</span>`
                    : ""}
                </div>

                ${renderPasswordField({
                  id: "reg-password",
                  name: "new-password",
                  label: "Password",
                  autocomplete: "new-password",
                  placeholder: "Minimum 6 characters",
                  shown: showRegPass,
                  error: fieldErrors.password,
                })}

                <button
                  type="submit"
                  class="sp-btn sp-btn--primary sp-btn--block"
                  id="reg-submit-btn"
                  ${submitting ? "disabled" : ""}
                >
                  ${iconSvg("check", { size: 17 })}
                  <span>${submitting ? "Creating account..." : "Create Account"}</span>
                </button>
              </form>`}

          <p class="sp-auth-card__hint">
            JWT sessions persist across tab reloads via <code class="u-mono">sessionStorage</code> and clear automatically on sign out or token expiry.
          </p>
        </section>
      </div>`
    );

    restoreInputs();
    bindPanelEvents();
  };

  const handleServerError = (err, mode) => {
    const status = err?.status || 0;
    const detail = err?.detail || "Authentication failed.";

    if (status === 401) {
      formBanner = {
        tone: "error",
        title: "Invalid email/username or password.",
        detail,
      };
      fieldErrors = { email: "Check your email or admin username.", password: "Check your password." };
    } else if (status === 409) {
      formBanner = {
        tone: "error",
        title: "An account with this email already exists.",
        detail,
      };
      fieldErrors = { email: "This email is already registered. Sign in or choose another." };
    } else if (status === 422) {
      const parsed = parseFastApi422(err?.raw);
      fieldErrors = parsed.fieldErrors;
      formBanner = {
        tone: "error",
        title: "Please fix the highlighted validation errors.",
        detail: parsed.summary,
      };
    } else {
      formBanner = {
        tone: "error",
        title: status === 0 ? "Cannot reach SmartPark backend." : `Sign-${mode === "register" ? "up" : "in"} error (HTTP ${status}).`,
        detail,
      };
      fieldErrors = {};
    }
    renderPanel();
    focusFirstError();
  };

  const onLoginSubmit = async (e) => {
    e.preventDefault();
    if (submitting) return;
    captureInputs();

    const errors = validateLoginFields({
      email: draft.loginEmail,
      password: draft.loginPassword,
    });
    if (Object.keys(errors).length > 0) {
      fieldErrors = errors;
      formBanner = {
        tone: "error",
        title: "Please enter your credentials.",
      };
      renderPanel();
      focusFirstError();
      return;
    }

    submitting = true;
    fieldErrors = {};
    formBanner = null;
    renderPanel();

    try {
      const res = await loginUser(
        {
          email: draft.loginEmail.trim(),
          password: draft.loginPassword,
        },
        ctx.signal
      );
      if (!mounted) return;
      ctx.store.setAuth({ token: res.access_token, user: res.user });
      ctx.store.pushToast({
        title: "Signed in",
        message: `Welcome back, ${res.user.name}.`,
        tone: "success",
      });
      ctx.router.navigate(nextRoute);
    } catch (err) {
      if (!mounted || err?.name === "AbortError") return;
      submitting = false;
      handleServerError(err, "login");
    }
  };

  const onRegisterSubmit = async (e) => {
    e.preventDefault();
    if (submitting) return;
    captureInputs();

    const errors = validateRegisterFields({
      name: draft.regName,
      email: draft.regEmail,
      password: draft.regPassword,
    });
    if (Object.keys(errors).length > 0) {
      fieldErrors = errors;
      formBanner = {
        tone: "error",
        title: "Please fix the highlighted fields.",
      };
      renderPanel();
      focusFirstError();
      return;
    }

    submitting = true;
    fieldErrors = {};
    formBanner = null;
    renderPanel();

    try {
      const res = await registerUser(
        {
          name: draft.regName.trim(),
          email: draft.regEmail.trim().toLowerCase(),
          password: draft.regPassword,
        },
        ctx.signal
      );
      if (!mounted) return;
      ctx.store.setAuth({ token: res.access_token, user: res.user });
      ctx.store.pushToast({
        title: "Account created",
        message: `Welcome to ${BRAND_NAME}, ${res.user.name}.`,
        tone: "success",
      });
      ctx.router.navigate(nextRoute);
    } catch (err) {
      if (!mounted || err?.name === "AbortError") return;
      submitting = false;
      handleServerError(err, "register");
    }
  };

  const bindPanelEvents = () => {
    const tabsRoot = container.querySelector("[data-tabs-id='auth-tabs']");
    if (tabsRoot) {
      bindTabs(tabsRoot, (tabId) => {
        captureInputs();
        activeTab = tabId;
        fieldErrors = {};
        formBanner = null;
        renderPanel();
      });
    }

    container.querySelectorAll("[data-toggle-pass]").forEach((btn) => {
      btn.addEventListener("click", () => {
        captureInputs();
        const targetId = btn.getAttribute("data-toggle-pass");
        if (targetId === "login-password") showLoginPass = !showLoginPass;
        if (targetId === "reg-password") showRegPass = !showRegPass;
        renderPanel();
        container.querySelector(`#${targetId}`)?.focus();
      });
    });

    container.querySelector("#auth-login-form")?.addEventListener("submit", onLoginSubmit);
    container.querySelector("#auth-register-form")?.addEventListener("submit", onRegisterSubmit);

    container.querySelector("#auth-continue-btn")?.addEventListener("click", () => {
      ctx.router.navigate(nextRoute);
    });
    container.querySelector("#auth-signout-btn")?.addEventListener("click", () => {
      ctx.store.clearAuth();
      ctx.store.pushToast({ title: "Signed out", message: "Session cleared.", tone: "info" });
      renderPanel();
    });
  };

  renderPanel();
}

export function unmount() {
  mounted = false;
  cleanupFns.forEach((fn) => fn());
  cleanupFns = [];
}
