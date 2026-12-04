import { html, raw } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { renderTabs, bindTabs } from "./tabs.js";
import { renderButton } from "./button.js";
import { iconSvg } from "./icons.js";
import {
  decodeQrFromFile,
  decodeQrFromVideoFrame,
  isBarcodeDetectorAvailable,
} from "../utils/qrDecode.js";
import { initScannerViewportMotion } from "../animations/gateScanner.js";

const SCAN_INTERVAL_MS = 110; // ~9 fps for smooth CPU-friendly decoding
const DEFAULT_COOLDOWN_MS = 2500;

export function renderQrScannerShell({
  id = "scanner",
  activeTab = "camera",
  uploadAccept = "image/png,image/jpeg,image/webp,image/*",
} = {}) {
  return html`<div class="sp-scanner" data-scanner-id="${id}">
    ${renderTabs({
      id: `${id}-tabs`,
      activeId: activeTab,
      tabs: [
        { id: "camera", label: "Live Camera" },
        { id: "upload", label: "Upload QR Image" },
      ],
    })}
    <div data-scanner-panel="camera" ${activeTab !== "camera" ? "hidden" : ""}>
      <div class="sp-scanner__viewport" data-scanner-viewport>
        <video class="sp-scanner__video" data-scanner-video playsinline muted autoplay hidden></video>
        <div class="sp-scanner__hud">
          <span class="sp-scanner__badge" data-scanner-status-badge>
            <span class="sp-scanner__dot" data-scanner-dot></span>
            <span data-scanner-status-text>Starting camera...</span>
          </span>
          <span class="sp-scanner__badge" data-scanner-engine-badge>jsQR</span>
        </div>
        <div class="sp-scanner__scanline" data-scanner-scanline aria-hidden="true"></div>
        <div class="sp-scanner__bracket sp-scanner__bracket--tl" aria-hidden="true"></div>
        <div class="sp-scanner__bracket sp-scanner__bracket--tr" aria-hidden="true"></div>
        <div class="sp-scanner__bracket sp-scanner__bracket--bl" aria-hidden="true"></div>
        <div class="sp-scanner__bracket sp-scanner__bracket--br" aria-hidden="true"></div>
        <div class="sp-scanner__overlay" data-scanner-overlay hidden></div>
        <div class="sp-scanner__overlay sp-scanner__overlay--locked" data-scanner-locked-bar hidden>
          <span class="sp-scanner__overlay-desc" style="color: inherit;">QR captured — click "Scan next" to resume.</span>
        </div>
      </div>
      <div class="sp-scanner__controls" style="margin-top: 12px;">
        ${renderButton({
          label: "Start Camera",
          variant: "primary",
          size: "sm",
          icon: "camera",
          dataAttrs: { action: "start-camera" },
        })}
        ${renderButton({
          label: "Switch Camera",
          size: "sm",
          icon: "refresh",
          dataAttrs: { action: "switch-camera" },
        })}
        ${renderButton({
          label: "Torch",
          size: "sm",
          icon: "upi",
          dataAttrs: { action: "toggle-torch" },
        })}
      </div>
    </div>
    <div data-scanner-panel="upload" ${activeTab !== "upload" ? "hidden" : ""}>
      <label class="sp-scanner__dropzone" tabindex="0" data-scanner-dropzone>
        <input type="file" accept="${uploadAccept}" class="u-sr-only" data-action="upload-qr" />
        <span class="sp-scanner__drop-icon">${iconSvg("upload", { size: 22 })}</span>
        <strong>Drop a QR PNG / JPG here or click to browse</strong>
        <p class="sp-scanner__hint">
          Decoded locally (original -> 2x upscale -> contrast boost) before gate verification.
        </p>
      </label>
      <div class="sp-scanner__upload-meta" role="status" aria-live="polite" data-scanner-upload-status></div>
    </div>
  </div>`;
}

function classifyMediaError(err, secureOk) {
  if (!secureOk) {
    return {
      code: "insecure",
      title: "Camera Blocked on Insecure Connection",
      message:
        "HTTP on a LAN IP address blocks browser webcam access. Open this page over http://localhost or HTTPS, or switch to the Upload QR Image tab.",
    };
  }
  const name = err?.name || "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return {
      code: "permission-denied",
      title: "Camera Permission Denied",
      message:
        "Allow camera permission in your browser site settings and click Retry, or use Upload QR Image.",
    };
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") {
    return {
      code: "no-camera",
      title: "No Camera Detected",
      message:
        "No active webcam or rear camera was found on this device. Connect a camera or use Upload QR Image.",
    };
  }
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") {
    return {
      code: "camera-in-use",
      title: "Camera Is In Use",
      message:
        "The camera is already open in another app or browser tab. Close the other app and click Retry.",
    };
  }
  return {
    code: "camera-error",
    title: "Camera Unavailable",
    message: err?.message || "Could not start the camera stream. Use Upload QR Image instead.",
  };
}

export function mountQrScanner(
  mountEl,
  {
    id = "scanner",
    initialTab = "camera",
    autoStart = true,
    cooldownMs = DEFAULT_COOLDOWN_MS,
    forceJsQr = false,
    onDecode,
    onTabChange,
    onStatusChange,
  } = {}
) {
  setSafeHtml(mountEl, renderQrScannerShell({ id, activeTab: initialTab }));

  const root = mountEl.querySelector(`[data-scanner-id="${id}"]`);
  const tabsEl = root.querySelector(".sp-tabs");
  const cameraPanel = root.querySelector('[data-scanner-panel="camera"]');
  const uploadPanel = root.querySelector('[data-scanner-panel="upload"]');
  const viewportEl = root.querySelector("[data-scanner-viewport]");
  const videoEl = root.querySelector("[data-scanner-video]");
  const statusBadgeDot = root.querySelector("[data-scanner-dot]");
  const statusTextEl = root.querySelector("[data-scanner-status-text]");
  const engineBadgeEl = root.querySelector("[data-scanner-engine-badge]");
  const overlayEl = root.querySelector("[data-scanner-overlay]");
  const lockedBarEl = root.querySelector("[data-scanner-locked-bar]");
  const startStopBtn = root.querySelector('[data-action="start-camera"]');
  const switchBtn = root.querySelector('[data-action="switch-camera"]');
  const torchBtn = root.querySelector('[data-action="toggle-torch"]');
  const dropzoneEl = root.querySelector("[data-scanner-dropzone]");
  const fileInput = root.querySelector('[data-action="upload-qr"]');
  const uploadStatusEl = root.querySelector("[data-scanner-upload-status]");

  const viewportMotion = initScannerViewportMotion(viewportEl);
  const frameScratch = { canvas: null, ctx: null };

  let activeTab = initialTab;
  let destroyed = false;
  let locked = false;
  let stream = null;
  let streamSeq = 0;
  let scanTimer = null;
  let decodingFrame = false;
  let frameTick = 0;
  let devices = [];
  let activeDeviceIndex = -1;
  let preferredFacing = "environment";
  let torchEnabled = false;
  let torchSupported = false;
  let userStopped = false;

  // Same-token cooldown prevents continuous webcam frames from double-firing on a stationary QR
  let lastCameraToken = null;
  let lastCameraUnlockAt = 0;

  const setHudStatus = (text, dotTone = "idle") => {
    if (statusTextEl) statusTextEl.textContent = text;
    if (statusBadgeDot) {
      statusBadgeDot.className = "sp-scanner__dot";
      if (dotTone === "live" || dotTone === "locked" || dotTone === "error") {
        statusBadgeDot.classList.add(`sp-scanner__dot--${dotTone}`);
      }
    }
    if (typeof onStatusChange === "function") {
      onStatusChange({ text, tone: dotTone, locked, activeTab });
    }
  };

  const setUploadMessage = (text, isError = false) => {
    if (!uploadStatusEl) return;
    uploadStatusEl.textContent = text || "";
    uploadStatusEl.style.color = isError ? "var(--occupied-text)" : "var(--muted)";
  };

  const showOverlay = ({ code, title, message, showRetry = true } = {}) => {
    if (!overlayEl) return;
    overlayEl.setAttribute("data-camera-error-code", code || "error");
    overlayEl.hidden = false;
    setSafeHtml(
      overlayEl,
      html`<div class="sp-scanner__overlay-title">${title}</div>
        <p class="sp-scanner__overlay-desc">${message}</p>
        <div class="sp-scanner__overlay-actions">
          ${showRetry
            ? raw(
                '<button type="button" class="sp-btn sp-btn--primary sp-btn--sm" data-overlay-retry>Retry Camera</button>'
              )
            : ""}
          <button type="button" class="sp-btn sp-btn--sm" data-overlay-upload>Use Upload Tab</button>
        </div>`
    );
    overlayEl.querySelector("[data-overlay-retry]")?.addEventListener("click", () => {
      userStopped = false;
      startCamera();
    });
    overlayEl.querySelector("[data-overlay-upload]")?.addEventListener("click", () => {
      selectTab("upload");
    });
  };

  const hideOverlay = () => {
    if (!overlayEl) return;
    overlayEl.hidden = true;
    overlayEl.removeAttribute("data-camera-error-code");
    setSafeHtml(overlayEl, "");
  };

  const updateControlsUi = () => {
    const running = Boolean(stream && stream.getVideoTracks().some((t) => t.readyState === "live"));
    if (startStopBtn) {
      const labelSpan = startStopBtn.querySelector("span:last-child");
      if (labelSpan) {
        labelSpan.textContent = running ? "Stop Camera" : "Start Camera";
      }
      startStopBtn.classList.toggle("sp-btn--primary", !running);
    }
    if (switchBtn) {
      const canSwitch = running && (devices.length > 1 || Boolean(stream));
      switchBtn.disabled = !running || devices.length < 2;
      switchBtn.title =
        devices.length >= 2
          ? "Switch between available cameras"
          : canSwitch
            ? "Only one camera detected"
            : "Start camera to switch";
    }
    if (torchBtn) {
      torchBtn.disabled = !running || !torchSupported;
      torchBtn.setAttribute("aria-pressed", torchEnabled ? "true" : "false");
      torchBtn.classList.toggle("sp-btn--primary", torchEnabled && torchSupported);
      torchBtn.title = torchSupported
        ? torchEnabled
          ? "Turn torch off"
          : "Turn torch on"
        : "Torch not supported by this camera";
    }
    if (lockedBarEl) {
      lockedBarEl.hidden = !locked || activeTab !== "camera" || !running;
    }
    viewportMotion.setActive(running && !locked && activeTab === "camera" && !document.hidden);
  };

  const stopScanLoop = () => {
    if (scanTimer !== null) {
      clearTimeout(scanTimer);
      scanTimer = null;
    }
  };

  const stopCameraTracks = ({ reasonText = "Camera paused", dotTone = "idle" } = {}) => {
    streamSeq += 1;
    stopScanLoop();
    torchEnabled = false;
    torchSupported = false;

    const currentStream = stream;
    stream = null;
    if (currentStream) {
      currentStream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // ignore track stop failures
        }
      });
    }
    if (videoEl) {
      try {
        videoEl.pause();
      } catch {
        // ignore pause errors
      }
      videoEl.srcObject = null;
      videoEl.hidden = true;
    }
    if (!destroyed) {
      setHudStatus(locked ? "Locked — waiting for Scan next" : reasonText, locked ? "locked" : dotTone);
      updateControlsUi();
    }
  };

  const refreshDevices = async () => {
    if (!navigator.mediaDevices?.enumerateDevices) {
      devices = [];
      return;
    }
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      devices = list.filter((d) => d.kind === "videoinput");
    } catch {
      devices = [];
    }
  };

  const emitDecoded = (token, meta) => {
    if (destroyed || locked) return false;
    locked = true;
    setHudStatus("QR captured — verifying", "locked");
    updateControlsUi();
    if (typeof onDecode === "function") {
      onDecode(token, meta);
    }
    return true;
  };

  const scheduleNextFrame = () => {
    stopScanLoop();
    if (destroyed || activeTab !== "camera" || !stream || document.hidden) return;
    scanTimer = setTimeout(runCameraTick, SCAN_INTERVAL_MS);
  };

  const runCameraTick = async () => {
    scanTimer = null;
    if (destroyed || activeTab !== "camera" || !stream || document.hidden) return;

    if (!locked && !decodingFrame) {
      decodingFrame = true;
      frameTick += 1;
      try {
        const result = await decodeQrFromVideoFrame(videoEl, frameScratch, {
          forceJsQr: Boolean(forceJsQr || window.__SP_FORCE_JSQR__),
          boostContrast: frameTick % 2 === 0,
          maxDim: 640,
        });
        if (result?.token && !destroyed && !locked) {
          const now = Date.now();
          const inCooldown =
            result.token === lastCameraToken && now - lastCameraUnlockAt < cooldownMs;
          if (inCooldown) {
            setHudStatus("Cooldown active — present next QR", "locked");
          } else {
            lastCameraToken = result.token;
            if (engineBadgeEl) {
              engineBadgeEl.textContent =
                result.engine === "barcode_detector" ? "BarcodeDetector" : "jsQR";
            }
            emitDecoded(result.token, { source: "camera", engine: result.engine, pass: result.pass });
          }
        }
      } catch {
        // Ignore single-frame read failures during teardown or seek
      } finally {
        decodingFrame = false;
      }
    }

    scheduleNextFrame();
  };

  const startCamera = async ({ deviceId = null } = {}) => {
    if (destroyed) return;
    const seq = ++streamSeq;
    stopScanLoop();
    hideOverlay();

    const secureOk = Boolean(window.isSecureContext);
    const hasGetUserMedia = Boolean(navigator.mediaDevices?.getUserMedia);
    if (!secureOk || !hasGetUserMedia) {
      stopCameraTracks({ reasonText: "Camera unavailable", dotTone: "error" });
      showOverlay(classifyMediaError(new Error("Insecure context"), false));
      return;
    }

    // Check explicit browser permission state if supported
    if (navigator.permissions?.query) {
      try {
        const perm = await navigator.permissions.query({ name: "camera" });
        if (destroyed || seq !== streamSeq) return;
        if (perm.state === "denied") {
          stopCameraTracks({ reasonText: "Permission denied", dotTone: "error" });
          showOverlay(
            classifyMediaError({ name: "NotAllowedError" }, true)
          );
          return;
        }
      } catch {
        // Safari/Firefox or unsupported permission name — proceed to getUserMedia directly
      }
    }

    setHudStatus("Requesting camera...", "idle");

    // Pre-check enumerated devices only if any labels already exposed cleanly
    await refreshDevices();
    if (destroyed || seq !== streamSeq) return;

    const constraints = deviceId
      ? { video: { deviceId: { exact: deviceId } }, audio: false }
      : { video: { facingMode: { ideal: preferredFacing } }, audio: false };

    let nextStream = null;
    try {
      nextStream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      // Retry without exact/ideal facing constraint once if OverconstrainedError
      if (err?.name === "OverconstrainedError" && deviceId) {
        try {
          nextStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        } catch (fallbackErr) {
          if (destroyed || seq !== streamSeq) return;
          stopCameraTracks({ reasonText: "Camera error", dotTone: "error" });
          showOverlay(classifyMediaError(fallbackErr, true));
          return;
        }
      } else {
        if (destroyed || seq !== streamSeq) return;
        stopCameraTracks({ reasonText: "Camera unavailable", dotTone: "error" });
        showOverlay(classifyMediaError(err, true));
        return;
      }
    }

    // Abort cleanly if caller navigated away / hid tab / toggled off while awaiting getUserMedia
    if (destroyed || seq !== streamSeq || activeTab !== "camera" || document.hidden || userStopped) {
      nextStream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          // ignore
        }
      });
      return;
    }

    // Stop any previous stream before binding the new one
    if (stream) {
      stream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          // ignore
        }
      });
    }

    stream = nextStream;
    videoEl.srcObject = stream;
    videoEl.hidden = false;
    try {
      await videoEl.play();
    } catch {
      // Autoplay handled by muted + playsinline
    }

    if (destroyed || seq !== streamSeq || activeTab !== "camera") {
      stopCameraTracks();
      return;
    }

    await refreshDevices();
    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      const settings = videoTrack.getSettings?.() || {};
      if (settings.deviceId) {
        const idx = devices.findIndex((d) => d.deviceId === settings.deviceId);
        if (idx >= 0) activeDeviceIndex = idx;
      }
      const caps = typeof videoTrack.getCapabilities === "function" ? videoTrack.getCapabilities() : {};
      torchSupported = Boolean(caps?.torch);
      torchEnabled = false;
    }

    const bdAvailable = !forceJsQr && (await isBarcodeDetectorAvailable());
    if (engineBadgeEl) {
      engineBadgeEl.textContent = bdAvailable ? "BarcodeDetector + jsQR" : "jsQR";
    }

    hideOverlay();
    setHudStatus(locked ? "Locked — waiting for Scan next" : "Live Camera", locked ? "locked" : "live");
    updateControlsUi();
    scheduleNextFrame();
  };

  const processUploadFile = async (file) => {
    if (!file || destroyed) return;
    if (locked) {
      setUploadMessage("Scanner is waiting for the current result. Click \"Scan next\" first.", true);
      return;
    }
    setUploadMessage(`Decoding "${file.name}"...`, false);
    try {
      const res = await decodeQrFromFile(file, {
        forceJsQr: Boolean(forceJsQr || window.__SP_FORCE_JSQR__),
      });
      if (destroyed) return;
      if (!res?.token) {
        setUploadMessage(
          `No QR code found in "${file.name}". Ensure the QR is clear and high-contrast, then try again.`,
          true
        );
        return;
      }
      setUploadMessage(`Decoded QR via ${res.engine} (${res.pass}). Verifying...`, false);
      emitDecoded(res.token, {
        source: "upload",
        engine: res.engine,
        pass: res.pass,
        filename: file.name,
      });
    } catch (err) {
      setUploadMessage(err?.message || "Failed to read image file.", true);
    }
  };

  const selectTab = (tabId) => {
    if (tabId !== "camera" && tabId !== "upload") return;
    activeTab = tabId;

    // Sync UI tabs
    tabsEl?.querySelectorAll("[role='tab']").forEach((b) => {
      const match = b.getAttribute("data-tab-id") === tabId;
      b.classList.toggle("sp-tabs__tab--active", match);
      b.setAttribute("aria-selected", match ? "true" : "false");
      b.setAttribute("tabindex", match ? "0" : "-1");
    });

    if (cameraPanel) cameraPanel.hidden = tabId !== "camera";
    if (uploadPanel) uploadPanel.hidden = tabId !== "upload";

    if (tabId === "upload") {
      stopCameraTracks({ reasonText: "Upload mode active", dotTone: "idle" });
    } else if (!userStopped && !document.hidden) {
      startCamera();
    }

    updateControlsUi();
    if (typeof onTabChange === "function") {
      onTabChange(tabId);
    }
  };

  bindTabs(tabsEl, selectTab);

  startStopBtn?.addEventListener("click", () => {
    if (stream) {
      userStopped = true;
      stopCameraTracks({ reasonText: "Camera stopped", dotTone: "idle" });
    } else {
      userStopped = false;
      startCamera();
    }
  });

  switchBtn?.addEventListener("click", async () => {
    if (devices.length < 2) return;
    activeDeviceIndex = (activeDeviceIndex + 1) % devices.length;
    const nextDev = devices[activeDeviceIndex];
    preferredFacing = preferredFacing === "environment" ? "user" : "environment";
    if (nextDev?.deviceId) {
      await startCamera({ deviceId: nextDev.deviceId });
    } else {
      await startCamera();
    }
  });

  torchBtn?.addEventListener("click", async () => {
    const videoTrack = stream?.getVideoTracks?.()[0];
    if (!videoTrack || !torchSupported) return;
    const nextTorch = !torchEnabled;
    try {
      await videoTrack.applyConstraints({ advanced: [{ torch: nextTorch }] });
      torchEnabled = nextTorch;
      updateControlsUi();
    } catch {
      torchSupported = false;
      updateControlsUi();
    }
  });

  fileInput?.addEventListener("change", async (e) => {
    const file = e.target?.files?.[0];
    if (fileInput) fileInput.value = "";
    if (file) {
      await processUploadFile(file);
    }
  });

  dropzoneEl?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fileInput?.click();
    }
  });

  dropzoneEl?.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzoneEl.classList.add("sp-scanner__dropzone--dragover");
  });

  dropzoneEl?.addEventListener("dragleave", () => {
    dropzoneEl.classList.remove("sp-scanner__dropzone--dragover");
  });

  dropzoneEl?.addEventListener("drop", async (e) => {
    e.preventDefault();
    dropzoneEl.classList.remove("sp-scanner__dropzone--dragover");
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      await processUploadFile(file);
    }
  });

  const onVisibilityChange = () => {
    if (destroyed) return;
    if (document.hidden) {
      stopCameraTracks({ reasonText: "Paused (tab hidden)", dotTone: "idle" });
    } else if (activeTab === "camera" && !userStopped && autoStart) {
      startCamera();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  updateControlsUi();
  if (activeTab === "camera" && autoStart && !document.hidden) {
    startCamera();
  }

  return {
    lock() {
      locked = true;
      setHudStatus("Locked — waiting for Scan next", "locked");
      updateControlsUi();
    },
    unlock() {
      locked = false;
      lastCameraUnlockAt = Date.now();
      setUploadMessage("", false);
      if (stream) {
        setHudStatus("Live Camera", "live");
      } else {
        setHudStatus(activeTab === "upload" ? "Upload mode active" : "Ready", "idle");
      }
      updateControlsUi();
    },
    isLocked() {
      return locked;
    },
    selectTab,
    startCamera,
    stopCamera: () => {
      userStopped = true;
      stopCameraTracks({ reasonText: "Camera stopped", dotTone: "idle" });
    },
    setUploadStatus: setUploadMessage,
    hasActiveStream() {
      return Boolean(stream && stream.getTracks().some((t) => t.readyState === "live"));
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      stopCameraTracks();
      viewportMotion.destroy();
      frameScratch.canvas = null;
      frameScratch.ctx = null;
    },
  };
}
