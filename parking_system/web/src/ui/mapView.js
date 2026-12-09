import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { escapeHtml, html } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import {
  projectToRadarOffsetsKm,
  unprojectRadarOffsetKm,
} from "../utils/location.js";
import { iconSvg } from "./icons.js";

const OSM_TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const OSM_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors';

const activeMapInstances = new Set();
let mapSeq = 0;
let totalMounted = 0;
let totalDestroyed = 0;

if (typeof window !== "undefined") {
  window.__SP_MAP_METRICS__ = () => ({
    activeMaps: activeMapInstances.size,
    totalMounted,
    totalDestroyed,
  });
}

function toFiniteCoord(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

export function createMapView(container, initialOptions = {}) {
  const instanceId = `sp-map-${++mapSeq}`;
  activeMapInstances.add(instanceId);
  totalMounted += 1;

  let destroyed = false;
  let mode = "leaflet"; // "leaflet" | "radar"
  let leafletMap = null;
  let tileLayer = null;
  let tileLoadCount = 0;
  let tileErrorCount = 0;
  let recentTileErrors = 0;
  let tileFallbackTimer = null;
  let noTileLoadedTimer = null;
  let postLayoutTimer = null;
  let resizeObserver = null;
  let userMarker = null;
  let accuracyCircle = null;
  let radiusCircle = null;
  let pinMarker = null;
  let spotMarkersLayer = null;
  let leafletMarkersById = new Map();
  let radarStatusNote = "";

  const state = {
    center: {
      lat: toFiniteCoord(initialOptions.center?.lat, 12.9716),
      lng: toFiniteCoord(initialOptions.center?.lng, 77.5946),
    },
    zoom: Number.isFinite(Number(initialOptions.zoom)) ? Number(initialOptions.zoom) : 14,
    radiusKm: Number.isFinite(Number(initialOptions.radiusKm)) ? Number(initialOptions.radiusKm) : 3,
    showRadiusCircle: Boolean(initialOptions.showRadiusCircle),
    userLocation: initialOptions.userLocation || null,
    interactivePin: Boolean(initialOptions.interactivePin),
    pin: initialOptions.pin
      ? {
          lat: toFiniteCoord(initialOptions.pin.lat, 12.9716),
          lng: toFiniteCoord(initialOptions.pin.lng, 77.5946),
          label: initialOptions.pin.label || "Selected spot",
        }
      : null,
    markers: Array.isArray(initialOptions.markers) ? initialOptions.markers : [],
    activeMarkerId: initialOptions.activeMarkerId ?? null,
    heightPx: Number.isFinite(Number(initialOptions.heightPx)) ? Number(initialOptions.heightPx) : 320,
    ariaLabel: initialOptions.ariaLabel || "Interactive parking location map",
    onPinMove: initialOptions.onPinMove || null,
    onMarkerSelect: initialOptions.onMarkerSelect || null,
    onMarkerHover: initialOptions.onMarkerHover || null,
    onModeChange: initialOptions.onModeChange || null,
  };

  setSafeHtml(
    container,
    html`<div class="sp-map" data-map-id="${instanceId}" data-map-mode="leaflet" style="--map-height: ${state.heightPx}px;">
      <div class="sp-map__stage" role="region" aria-label="${state.ariaLabel}">
        <div class="sp-map__leaflet" id="${instanceId}-leaflet"></div>
        <div class="sp-map__radar" id="${instanceId}-radar" hidden></div>
      </div>
      <div class="sp-map__hud">
        <span class="sp-map__badge" data-map-badge>Interactive Map</span>
        <span class="sp-map__coords u-mono" data-map-coords></span>
      </div>
    </div>`
  );

  const rootEl = container.querySelector(".sp-map");
  const stageEl = container.querySelector(".sp-map__stage");
  const leafletEl = container.querySelector(`#${instanceId}-leaflet`);
  const radarEl = container.querySelector(`#${instanceId}-radar`);
  const badgeEl = container.querySelector("[data-map-badge]");
  const coordsEl = container.querySelector("[data-map-coords]");

  const clearFallbackTimer = () => {
    if (tileFallbackTimer !== null) {
      window.clearTimeout(tileFallbackTimer);
      tileFallbackTimer = null;
    }
  };

  const clearNoTileTimer = () => {
    if (noTileLoadedTimer !== null) {
      window.clearTimeout(noTileLoadedTimer);
      noTileLoadedTimer = null;
    }
  };

  const clearPostLayoutTimer = () => {
    if (postLayoutTimer !== null) {
      window.clearTimeout(postLayoutTimer);
      postLayoutTimer = null;
    }
  };

  const updateHud = () => {
    if (destroyed || !rootEl) return;
    rootEl.setAttribute("data-map-mode", mode);
    if (badgeEl) {
      badgeEl.textContent = mode === "radar" ? "Radar Plot (Offline / Tile Fallback)" : "Map Tiles Active";
    }
    if (coordsEl) {
      const target = state.pin || state.center;
      coordsEl.textContent = `${target.lat.toFixed(5)}, ${target.lng.toFixed(5)}`;
    }
  };

  const buildPinDivIcon = (label = "Spot") =>
    L.divIcon({
      className: "sp-map__pin-wrap",
      html: `<div class="sp-map__pin" role="img" aria-label="${escapeHtml(String(label).replace(/"/g, ""))}"><span class="sp-map__pin-core"></span><span class="sp-map__pin-ring"></span></div>`,
      iconSize: [44, 44],
      iconAnchor: [22, 22],
    });

  const buildUserDivIcon = () =>
    L.divIcon({
      className: "sp-map__user-wrap",
      html: '<div class="sp-map__user-dot" role="img" aria-label="Your current location"><span class="sp-map__user-pulse" aria-hidden="true"></span></div>',
      iconSize: [44, 44],
      iconAnchor: [22, 22],
    });

  const buildSpotDivIcon = (marker, isActive) => {
    const tone = String(marker.status || "vacant").toLowerCase();
    return L.divIcon({
      className: "sp-map__spot-wrap",
      html: `<span class="sp-map__spot-chip sp-map__spot-chip--${tone} ${isActive ? "sp-map__spot-chip--active" : ""}" data-map-spot-id="${Number(marker.id)}"></span>`,
      iconSize: [72, 44],
      iconAnchor: [36, 22],
    });
  };

  const buildSpotTooltipDom = (marker) => {
    const wrap = document.createElement("div");
    wrap.className = "sp-map__tip-body";
    const titleEl = document.createElement("strong");
    titleEl.textContent = String(marker.title || marker.label || "");
    const metaEl = document.createElement("span");
    metaEl.textContent = [marker.locality, marker.priceText, marker.distanceText]
      .filter(Boolean)
      .join(" · ");
    wrap.append(titleEl, metaEl);
    return wrap;
  };

  const buildSpotPopupDom = (marker) => {
    const wrap = document.createElement("div");
    wrap.className = "sp-map__pop-body";

    const titleEl = document.createElement("div");
    titleEl.className = "sp-map__pop-title";
    titleEl.textContent = String(marker.title || marker.label || "");
    wrap.appendChild(titleEl);

    if (marker.locality) {
      const locEl = document.createElement("div");
      locEl.className = "sp-map__pop-loc";
      locEl.textContent = marker.city ? `${marker.locality}, ${marker.city}` : String(marker.locality);
      wrap.appendChild(locEl);
    }

    const metaParts = [marker.priceText, marker.distanceText, marker.walkText].filter(Boolean);
    if (metaParts.length) {
      const metaEl = document.createElement("div");
      metaEl.className = "sp-map__pop-meta";
      metaEl.textContent = metaParts.join(" · ");
      wrap.appendChild(metaEl);
    }

    if (marker.href) {
      const linkEl = document.createElement("a");
      linkEl.className = "sp-btn sp-btn--sm sp-btn--primary sp-map__pop-link";
      linkEl.href = String(marker.href);
      linkEl.textContent = "Inspect Spot";
      wrap.appendChild(linkEl);
    }
    return wrap;
  };

  const syncLeafletOverlays = () => {
    if (!leafletMap || destroyed) return;

    if (radiusCircle) {
      radiusCircle.remove();
      radiusCircle = null;
    }
    if (state.showRadiusCircle && state.radiusKm > 0) {
      const originPt = state.pin || state.center;
      radiusCircle = L.circle([originPt.lat, originPt.lng], {
        radius: Number(state.radiusKm) * 1000,
        className: "sp-map__radius-circle",
        interactive: false,
        stroke: true,
        weight: 1.5,
        dashArray: "6 5",
        color: "currentColor",
        fill: false,
      }).addTo(leafletMap);
    }

    if (accuracyCircle) {
      accuracyCircle.remove();
      accuracyCircle = null;
    }
    if (userMarker) {
      userMarker.remove();
      userMarker = null;
    }
    if (state.userLocation) {
      const { lat, lng, accuracyM } = state.userLocation;
      if (Number.isFinite(Number(accuracyM)) && Number(accuracyM) > 0) {
        accuracyCircle = L.circle([lat, lng], {
          radius: Number(accuracyM),
          className: "sp-map__accuracy-circle",
          stroke: true,
          weight: 1.5,
          color: "currentColor",
          fillColor: "currentColor",
          fillOpacity: 0.12,
        }).addTo(leafletMap);
      }
      userMarker = L.marker([lat, lng], {
        icon: buildUserDivIcon(),
        interactive: false,
        keyboard: false,
      }).addTo(leafletMap);
    }

    if (pinMarker) {
      pinMarker.remove();
      pinMarker = null;
    }
    if (state.pin) {
      pinMarker = L.marker([state.pin.lat, state.pin.lng], {
        icon: buildPinDivIcon(state.pin.label || "Listing pin"),
        draggable: state.interactivePin,
        zIndexOffset: -50,
      }).addTo(leafletMap);

      if (state.interactivePin) {
        pinMarker.on("dragend", () => {
          if (destroyed || !pinMarker) return;
          const pos = pinMarker.getLatLng();
          state.pin = { ...state.pin, lat: pos.lat, lng: pos.lng };
          updateHud();
          state.onPinMove?.({ lat: pos.lat, lng: pos.lng, source: "drag" });
        });
      }
    }

    if (!spotMarkersLayer) {
      spotMarkersLayer = L.layerGroup().addTo(leafletMap);
    } else {
      spotMarkersLayer.clearLayers();
    }
    leafletMarkersById.clear();

    for (const m of state.markers) {
      const isActive = m.id === state.activeMarkerId;
      const labelText = `${m.title || m.label || "Spot"} ${m.priceText || ""}`.trim();
      const lm = L.marker([m.lat, m.lng], {
        icon: buildSpotDivIcon(m, isActive),
        alt: labelText,
        zIndexOffset: isActive ? 400 : 10,
      }).addTo(spotMarkersLayer);

      const markerEl = lm.getElement();
      if (markerEl) {
        markerEl.setAttribute("aria-label", labelText);
      }
      const chipEl = markerEl?.querySelector(".sp-map__spot-chip");
      if (chipEl) {
        chipEl.textContent = String(m.priceText || m.label || `#${m.id}`);
      }

      if (m.title || m.label) {
        lm.bindTooltip(buildSpotTooltipDom(m), {
          direction: "top",
          offset: [0, -14],
          className: "sp-map__tooltip",
        });
        lm.bindPopup(buildSpotPopupDom(m), {
          className: "sp-map__popup",
          closeButton: true,
        });
      }

      lm.on("click", () => {
        state.activeMarkerId = m.id;
        syncLeafletMarkerClasses();
        m.onClick?.(m);
        state.onMarkerSelect?.(m);
      });
      lm.on("mouseover", () => {
        m.onHover?.(m);
        state.onMarkerHover?.(m);
      });
      lm.on("mouseout", () => {
        m.onHover?.(null);
        state.onMarkerHover?.(null);
      });
      leafletMarkersById.set(m.id, lm);
    }
  };

  const syncLeafletMarkerClasses = () => {
    if (!leafletMap || destroyed) return;
    for (const [id, lm] of leafletMarkersById.entries()) {
      const isAct = id === state.activeMarkerId;
      lm.setZIndexOffset(isAct ? 400 : 10);
      const chip = lm.getElement()?.querySelector(".sp-map__spot-chip");
      if (chip) {
        chip.classList.toggle("sp-map__spot-chip--active", isAct);
      }
    }
  };

  const syncRadarMarkerClasses = () => {
    if (!radarEl || destroyed) return;
    radarEl.querySelectorAll("[data-radar-marker-id]").forEach((el) => {
      const isAct =
        state.activeMarkerId != null &&
        String(el.getAttribute("data-radar-marker-id")) === String(state.activeMarkerId);
      el.classList.toggle("sp-radar__marker--active", isAct);
    });
  };

  const renderRadar = () => {
    if (destroyed || !radarEl) return;
    const maxKm = Math.max(0.5, state.radiusKm || 3);
    const ringKms = [maxKm * 0.33, maxKm * 0.66, maxKm].map((r) => Number(r.toFixed(1)));
    const radarRadiusPx = 104;
    const cx = 160;
    const cy = 128;

    const projectPx = (pt) => {
      const { dxKm, dyKm } = projectToRadarOffsetsKm(state.center, pt);
      const scale = radarRadiusPx / maxKm;
      const clampedX = Math.max(-138, Math.min(138, dxKm * scale));
      const clampedY = Math.max(-108, Math.min(108, -dyKm * scale));
      return { x: cx + clampedX, y: cy + clampedY };
    };

    const userPt = state.userLocation ? projectPx(state.userLocation) : null;
    const pinPt = state.pin ? projectPx(state.pin) : null;

    const spotNodes = state.markers.map((m, idx) => {
      const p = projectPx(m);
      return { m, idx, tx: p.x, ty: p.y, bx: p.x, by: p.y };
    });

    if (spotNodes.length > 1) {
      const minW = 62;
      const minH = 50;
      for (let pass = 0; pass < 10; pass += 1) {
        let moved = false;
        for (let i = 0; i < spotNodes.length; i += 1) {
          for (let j = i + 1; j < spotNodes.length; j += 1) {
            const a = spotNodes[i];
            const b = spotNodes[j];
            let dx = b.bx - a.bx;
            let dy = b.by - a.by;
            const ox = minW - Math.abs(dx);
            const oy = minH - Math.abs(dy);
            if (ox > 0 && oy > 0) {
              moved = true;
              if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) {
                const ang = ((i + j) * 2.399963) % (Math.PI * 2);
                dx = Math.cos(ang);
                dy = Math.sin(ang);
              }
              if (ox < oy) {
                const push = (ox / 2 + 1) * (dx >= 0 ? 1 : -1);
                a.bx = Math.max(38, Math.min(282, a.bx - push));
                b.bx = Math.max(38, Math.min(282, b.bx + push));
              } else {
                const push = (oy / 2 + 1) * (dy >= 0 ? 1 : -1);
                a.by = Math.max(36, Math.min(220, a.by - push));
                b.by = Math.max(36, Math.min(220, b.by + push));
              }
            }
          }
        }
        if (!moved) break;
      }
    }

    const spotSvgMarkersHtml = spotNodes.map((n) => {
      const shifted = Math.hypot(n.bx - n.tx, n.by - n.ty) > 4;
      return html`${shifted
        ? html`<line x1="${n.tx.toFixed(1)}" y1="${n.ty.toFixed(1)}" x2="${n.bx.toFixed(1)}" y2="${n.by.toFixed(1)}" class="sp-radar__leader" />`
        : ""}
      <circle cx="${n.tx.toFixed(1)}" cy="${n.ty.toFixed(1)}" r="3" class="sp-radar__spot-dot" />`;
    });

    const spotButtonsHtml = spotNodes.map(({ m, bx, by }) => {
      const leftPct = (bx / 320) * 100;
      const topPct = (by / 256) * 100;
      const isActive = m.id === state.activeMarkerId;
      const tone = String(m.status || "vacant").toLowerCase();
      return html`<button
        type="button"
        class="sp-radar__marker sp-radar__marker--${tone} ${isActive ? "sp-radar__marker--active" : ""}"
        style="left: ${leftPct.toFixed(2)}%; top: ${topPct.toFixed(2)}%;"
        data-radar-marker-id="${m.id}"
        aria-label="${m.title || m.label || `Spot ${m.id}`}"
        title="${m.title ? `${m.title} (${m.priceText || ""})` : ""}"
      >
        <span>${m.priceText || m.label || `#${m.id}`}</span>
      </button>`;
    });

    const ringRadiiPx = [radarRadiusPx * 0.33, radarRadiusPx * 0.66, radarRadiusPx];

    setSafeHtml(
      radarEl,
      html`<div class="sp-radar">
        <div class="sp-radar__bar">
          <div class="sp-radar__status">
            ${iconSvg("compass", { size: 15 })}
            <span>${radarStatusNote || "Map tiles unreachable — interactive compass radar active"}</span>
          </div>
          <button type="button" class="sp-btn sp-btn--sm" id="${instanceId}-retry-tiles" data-map-retry>
            ${iconSvg("refresh", { size: 14 })}
            <span>Retry map tiles</span>
          </button>
        </div>
        <div class="sp-radar__canvas-wrap">
          <div class="sp-radar__frame" data-radar-interactive="${state.interactivePin ? "true" : "false"}">
            <svg
              class="sp-radar__svg"
              viewBox="0 0 320 256"
              role="img"
              aria-label="Compass radar plot centered at ${state.center.lat.toFixed(4)}, ${state.center.lng.toFixed(4)}"
            >
              <circle cx="${cx}" cy="${cy}" r="${ringRadiiPx[2]}" class="sp-radar__ring sp-radar__ring--outer" />
              <circle cx="${cx}" cy="${cy}" r="${ringRadiiPx[1]}" class="sp-radar__ring" />
              <circle cx="${cx}" cy="${cy}" r="${ringRadiiPx[0]}" class="sp-radar__ring" />
              <line x1="${cx}" y1="${cy - radarRadiusPx - 10}" x2="${cx}" y2="${cy + radarRadiusPx + 10}" class="sp-radar__axis" />
              <line x1="${cx - radarRadiusPx - 10}" y1="${cy}" x2="${cx + radarRadiusPx + 10}" class="sp-radar__axis" />
              <text x="${cx}" y="15" text-anchor="middle" class="sp-radar__compass">N</text>
              <text x="${cx}" y="248" text-anchor="middle" class="sp-radar__compass">S</text>
              <text x="${cx - radarRadiusPx - 20}" y="${cy + 4}" text-anchor="middle" class="sp-radar__compass">W</text>
              <text x="${cx + radarRadiusPx + 20}" y="${cy + 4}" text-anchor="middle" class="sp-radar__compass">E</text>
              <text x="${cx + 4}" y="${cy - ringRadiiPx[0] + 11}" class="sp-radar__dist">${ringKms[0]} km</text>
              <text x="${cx + 4}" y="${cy - ringRadiiPx[1] + 11}" class="sp-radar__dist">${ringKms[1]} km</text>
              <text x="${cx + 4}" y="${cy - ringRadiiPx[2] + 11}" class="sp-radar__dist">${ringKms[2]} km</text>
              ${spotSvgMarkersHtml}
              ${userPt
                ? html`<circle cx="${userPt.x.toFixed(1)}" cy="${userPt.y.toFixed(1)}" r="6" class="sp-radar__user" />`
                : ""}
              ${pinPt
                ? html`<g class="sp-radar__pin" transform="translate(${pinPt.x.toFixed(1)}, ${pinPt.y.toFixed(1)})">
                    <circle r="11" class="sp-radar__pin-halo" />
                    <circle r="5.5" class="sp-radar__pin-dot" />
                  </g>`
                : ""}
            </svg>
            <div class="sp-radar__overlay">${spotButtonsHtml}</div>
          </div>
        </div>
        ${state.interactivePin
          ? html`<p class="sp-radar__hint">Click or tap anywhere on the radar grid to drop the spot pin.</p>`
          : ""}
      </div>`
    );

    radarEl.querySelector("[data-map-retry]")?.addEventListener("click", () => {
      controller.retryTiles();
    });

    radarEl.querySelectorAll("[data-radar-marker-id]").forEach((btn) => {
      const mid = btn.getAttribute("data-radar-marker-id");
      const markerObj = state.markers.find((m) => String(m.id) === String(mid));
      if (!markerObj) return;
      btn.addEventListener("click", () => {
        state.activeMarkerId = markerObj.id;
        syncRadarMarkerClasses();
        markerObj.onClick?.(markerObj);
        state.onMarkerSelect?.(markerObj);
      });
      btn.addEventListener("mouseenter", () => {
        markerObj.onHover?.(markerObj);
        state.onMarkerHover?.(markerObj);
      });
      btn.addEventListener("mouseleave", () => {
        markerObj.onHover?.(null);
        state.onMarkerHover?.(null);
      });
    });

    const stageFrame = radarEl.querySelector(".sp-radar__frame");
    const svgEl = radarEl.querySelector(".sp-radar__svg");
    if (state.interactivePin && stageFrame) {
      stageFrame.addEventListener("click", (e) => {
        if (e.target.closest("[data-radar-marker-id]")) return;
        let svgX;
        let svgY;
        const ctm = svgEl?.getScreenCTM?.();
        if (ctm && typeof DOMPoint !== "undefined") {
          const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(ctm.inverse());
          svgX = pt.x;
          svgY = pt.y;
        } else {
          const rect = stageFrame.getBoundingClientRect();
          if (!rect.width || !rect.height) return;
          svgX = ((e.clientX - rect.left) / rect.width) * 320;
          svgY = ((e.clientY - rect.top) / rect.height) * 256;
        }
        const scale = radarRadiusPx / maxKm;
        const dxKm = (svgX - cx) / scale;
        const dyKm = -(svgY - cy) / scale;
        const nextPos = unprojectRadarOffsetKm(state.center, dxKm, dyKm);
        state.pin = { ...(state.pin || {}), lat: nextPos.lat, lng: nextPos.lng };
        updateHud();
        renderRadar();
        state.onPinMove?.({ lat: nextPos.lat, lng: nextPos.lng, source: "radar-click" });
      });
    }
  };

  const destroyLeaflet = () => {
    clearFallbackTimer();
    clearNoTileTimer();
    clearPostLayoutTimer();
    if (resizeObserver) {
      try {
        resizeObserver.disconnect();
      } catch {
        // ignore
      }
      resizeObserver = null;
    }
    if (leafletMap) {
      try {
        leafletMap.off();
        leafletMap.remove();
      } catch {
        // ignore Leaflet cleanup edge cases on detached DOM
      }
      leafletMap = null;
    }
    tileLayer = null;
    userMarker = null;
    accuracyCircle = null;
    radiusCircle = null;
    pinMarker = null;
    spotMarkersLayer = null;
    leafletMarkersById.clear();
  };

  const switchToRadar = (reason = "") => {
    if (destroyed) return;
    radarStatusNote = reason || "Map tiles unavailable — interactive compass radar active";
    if (mode === "radar") {
      renderRadar();
      updateHud();
      return;
    }
    mode = "radar";
    destroyLeaflet();
    if (leafletEl) leafletEl.hidden = true;
    if (radarEl) {
      radarEl.hidden = false;
      renderRadar();
    }
    updateHud();
    state.onModeChange?.("radar");
  };

  const mountLeaflet = () => {
    if (destroyed || !leafletEl) return;
    destroyLeaflet();
    tileLoadCount = 0;
    tileErrorCount = 0;
    recentTileErrors = 0;
    mode = "leaflet";
    if (radarEl) radarEl.hidden = true;
    if (leafletEl) leafletEl.hidden = false;

    leafletMap = L.map(leafletEl, {
      center: [state.center.lat, state.center.lng],
      zoom: state.zoom,
      zoomControl: true,
      attributionControl: true,
    });
    leafletMap.attributionControl?.setPrefix(
      '<a href="https://leafletjs.com" title="A JavaScript library for interactive maps" target="_blank" rel="noopener noreferrer">Leaflet</a>'
    );

    tileLayer = L.tileLayer(OSM_TILE_URL, {
      attribution: OSM_ATTRIBUTION,
      maxZoom: 19,
    });

    tileLayer.on("tileload", () => {
      tileLoadCount += 1;
      recentTileErrors = 0;
      clearFallbackTimer();
      clearNoTileTimer();
    });

    tileLayer.on("tileerror", () => {
      tileErrorCount += 1;
      recentTileErrors += 1;
      if (recentTileErrors >= 3 || (tileLoadCount === 0 && tileErrorCount >= 2)) {
        switchToRadar("OSM map tiles failed to load — SVG Radar plot active");
      } else if (tileFallbackTimer === null) {
        tileFallbackTimer = window.setTimeout(() => {
          if (!destroyed && recentTileErrors > 0) {
            switchToRadar("OSM map tiles timed out — SVG Radar plot active");
          }
        }, 700);
      }
    });

    tileLayer.addTo(leafletMap);

    if (state.interactivePin) {
      leafletMap.on("click", (ev) => {
        if (destroyed) return;
        const { lat, lng } = ev.latlng;
        state.pin = { ...(state.pin || {}), lat, lng };
        syncLeafletOverlays();
        updateHud();
        state.onPinMove?.({ lat, lng, source: "map-click" });
      });
    }

    syncLeafletOverlays();
    updateHud();

    const tileTimeoutMs = Number.isFinite(Number(initialOptions.tileTimeoutMs))
      ? Math.max(500, Number(initialOptions.tileTimeoutMs))
      : 6000;

    leafletMap.whenReady(() => {
      if (destroyed || !leafletMap || mode !== "leaflet") return;
      leafletMap.invalidateSize(false);
      clearPostLayoutTimer();
      postLayoutTimer = window.setTimeout(() => {
        if (!destroyed && leafletMap && mode === "leaflet") {
          leafletMap.invalidateSize(false);
        }
      }, 420);

      clearNoTileTimer();
      noTileLoadedTimer = window.setTimeout(() => {
        if (!destroyed && mode === "leaflet" && tileLoadCount === 0) {
          switchToRadar("No map tiles loaded within 6 s — interactive compass radar active");
        }
      }, tileTimeoutMs);
    });

    if (typeof ResizeObserver !== "undefined" && (stageEl || leafletEl)) {
      resizeObserver = new ResizeObserver(() => {
        if (!destroyed && leafletMap && mode === "leaflet") {
          const rect = leafletEl.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            leafletMap.invalidateSize(false);
          }
        }
      });
      resizeObserver.observe(stageEl || leafletEl);
    }

    window.requestAnimationFrame(() => {
      if (!destroyed && leafletMap) leafletMap.invalidateSize(false);
    });
    state.onModeChange?.("leaflet");
  };

  const onWindowOffline = () => {
    switchToRadar("Browser is offline — SVG Radar plot active");
  };
  if (typeof window !== "undefined") {
    window.addEventListener("offline", onWindowOffline);
  }

  // Boot into radar directly when offline, otherwise mount Leaflet
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    switchToRadar("Browser is offline — SVG Radar plot active");
  } else {
    mountLeaflet();
  }

  const controller = {
    getMode() {
      return mode;
    },
    setCenter(nextCenter, nextZoom) {
      if (destroyed || !nextCenter) return;
      state.center = {
        lat: toFiniteCoord(nextCenter.lat, state.center.lat),
        lng: toFiniteCoord(nextCenter.lng, state.center.lng),
      };
      if (Number.isFinite(Number(nextZoom))) state.zoom = Number(nextZoom);
      if (mode === "leaflet" && leafletMap) {
        leafletMap.setView([state.center.lat, state.center.lng], state.zoom);
      } else if (mode === "radar") {
        renderRadar();
      }
      updateHud();
    },
    setPin(nextPin) {
      if (destroyed) return;
      state.pin = nextPin
        ? {
            lat: toFiniteCoord(nextPin.lat, state.center.lat),
            lng: toFiniteCoord(nextPin.lng, state.center.lng),
            label: nextPin.label || state.pin?.label || "Spot pin",
          }
        : null;
      if (mode === "leaflet") syncLeafletOverlays();
      else renderRadar();
      updateHud();
    },
    setUserLocation(loc) {
      if (destroyed) return;
      state.userLocation = loc || null;
      if (mode === "leaflet") syncLeafletOverlays();
      else renderRadar();
    },
    setMarkers(markers = []) {
      if (destroyed) return;
      state.markers = Array.isArray(markers) ? markers : [];
      if (mode === "leaflet") syncLeafletOverlays();
      else renderRadar();
    },
    setActiveMarker(markerId) {
      if (destroyed) return;
      state.activeMarkerId = markerId;
      if (mode === "leaflet") syncLeafletMarkerClasses();
      else syncRadarMarkerClasses();
    },
    focusMarker(markerId, { openPopup = false, pan = true } = {}) {
      if (destroyed) return;
      state.activeMarkerId = markerId;
      if (mode === "leaflet" && leafletMap) {
        syncLeafletMarkerClasses();
        const lm = leafletMarkersById.get(markerId);
        if (lm) {
          if (pan) {
            leafletMap.panTo(lm.getLatLng(), { animate: true });
          }
          if (openPopup && typeof lm.openPopup === "function") {
            lm.openPopup();
          }
        }
      } else if (mode === "radar") {
        syncRadarMarkerClasses();
      }
    },
    setRadiusKm(km) {
      if (destroyed) return;
      state.radiusKm = Math.max(0.5, Number(km) || 3);
      if (mode === "leaflet") syncLeafletOverlays();
      else if (mode === "radar") renderRadar();
    },
    retryTiles() {
      if (destroyed) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        switchToRadar("Still offline — Radar plot remains active");
        return;
      }
      mountLeaflet();
    },
    forceMode(targetMode, reason = "") {
      if (destroyed) return;
      if (targetMode === "radar") {
        switchToRadar(reason);
      } else {
        mountLeaflet();
      }
    },
    invalidateSize() {
      if (!destroyed && mode === "leaflet" && leafletMap) {
        leafletMap.invalidateSize(false);
      }
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (typeof window !== "undefined") {
        window.removeEventListener("offline", onWindowOffline);
      }
      destroyLeaflet();
      activeMapInstances.delete(instanceId);
      totalDestroyed += 1;
      setSafeHtml(container, "");
    },
  };

  return controller;
}
