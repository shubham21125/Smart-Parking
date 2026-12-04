const EARTH_KM_PER_DEG_LAT = 111.32;

export function formatAccuracyText(accuracyM) {
  const num = Number(accuracyM);
  if (!Number.isFinite(num) || num <= 0) return "";
  return `Accuracy about ${Math.round(num)} m`;
}

export function isLowAccuracy(accuracyM, thresholdM = 1000) {
  const num = Number(accuracyM);
  return Number.isFinite(num) && num > thresholdM;
}

export function formatDistance(distanceM) {
  const d = Number(distanceM);
  if (!Number.isFinite(d) || d < 0) return "—";
  if (d < 1000) {
    return `${Math.round(d)} m`;
  }
  return `${(d / 1000).toFixed(1)} km`;
}

export function walkMinutesFromDistanceM(distanceM) {
  const d = Number(distanceM);
  if (!Number.isFinite(d) || d <= 0) return 0;
  return Math.ceil(d / 80);
}

export function formatWalkApprox(walkMinutes) {
  const m = Number(walkMinutes);
  if (!Number.isFinite(m) || m < 0) return "—";
  if (m === 0) return "< 1 min walk (approx)";
  return `~${Math.round(m)} min walk (approx)`;
}

export function projectToRadarOffsetsKm(origin, target) {
  const latRad = (Number(origin.lat) * Math.PI) / 180;
  const kmPerDegLng = Math.max(1e-4, EARTH_KM_PER_DEG_LAT * Math.cos(latRad));
  const dxKm = (Number(target.lng) - Number(origin.lng)) * kmPerDegLng;
  const dyKm = (Number(target.lat) - Number(origin.lat)) * EARTH_KM_PER_DEG_LAT;
  return { dxKm, dyKm, distKm: Math.hypot(dxKm, dyKm) };
}

export function unprojectRadarOffsetKm(origin, dxKm, dyKm) {
  const latRad = (Number(origin.lat) * Math.PI) / 180;
  const kmPerDegLng = Math.max(1e-4, EARTH_KM_PER_DEG_LAT * Math.cos(latRad));
  return {
    lat: Math.max(-89.9, Math.min(89.9, Number(origin.lat) + Number(dyKm) / EARTH_KM_PER_DEG_LAT)),
    lng: Math.max(-179.9, Math.min(179.9, Number(origin.lng) + Number(dxKm) / kmPerDegLng)),
  };
}

export function sanitizeLocationPayload(loc) {
  if (!loc || typeof loc !== "object") return null;
  const lat = Number(loc.lat);
  const lng = Number(loc.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return null;
  }
  const accRaw = loc.accuracyM ?? loc.accuracy_m;
  const accuracyM = accRaw != null && Number.isFinite(Number(accRaw)) ? Math.max(0, Math.round(Number(accRaw))) : null;
  return {
    lat: Number(lat.toFixed(6)),
    lng: Number(lng.toFixed(6)),
    label: typeof loc.label === "string" && loc.label.trim() ? loc.label.trim().slice(0, 120) : "Selected location",
    source: typeof loc.source === "string" ? loc.source : "pin",
    accuracyM,
    savedAt: typeof loc.savedAt === "string" ? loc.savedAt : new Date().toISOString(),
  };
}

export function classifyGeolocationError(err) {
  const code = Number(err?.code);
  if (code === 1) {
    return {
      ok: false,
      reason: "denied",
      title: "Location Permission Denied",
      detail: "Browser permission was denied. Choose Demo Location, search a Bengaluru locality, or click the map to drop a pin.",
    };
  }
  if (code === 2) {
    return {
      ok: false,
      reason: "unavailable",
      title: "Position Unavailable",
      detail: "Your device could not determine its coordinates right now. Pick Demo Location, search a locality, or drop a pin.",
    };
  }
  if (code === 3) {
    return {
      ok: false,
      reason: "timeout",
      title: "Location Request Timed Out",
      detail: "GPS lookup took longer than 10 seconds. Retry, use Demo Location, or pick a locality / drop a pin on the map.",
    };
  }
  return {
    ok: false,
    reason: "error",
    title: "Could Not Read Location",
    detail: err?.message || "Use Demo Location, locality search, or drop a pin on the map instead.",
  };
}

export function requestBrowserLocation({
  enableHighAccuracy = false,
  timeout = 10000,
  maximumAge = 60000,
} = {}) {
  if (typeof window !== "undefined" && window.isSecureContext === false) {
    return Promise.resolve({
      ok: false,
      reason: "insecure",
      title: "HTTPS or Localhost Required for GPS",
      detail: "Browser geolocation only works over HTTPS or localhost. Use Demo Location, search a locality, or drop a pin.",
    });
  }
  if (typeof navigator === "undefined" || !navigator.geolocation || typeof navigator.geolocation.getCurrentPosition !== "function") {
    return Promise.resolve({
      ok: false,
      reason: "unsupported",
      title: "Geolocation Not Supported",
      detail: "This browser does not expose geolocation. Use Demo Location, locality search, or map pin placement.",
    });
  }

  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const lat = Number(pos?.coords?.latitude);
        const lng = Number(pos?.coords?.longitude);
        const accuracyM = Number.isFinite(Number(pos?.coords?.accuracy))
          ? Math.max(0, Math.round(Number(pos.coords.accuracy)))
          : null;
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
          resolve(classifyGeolocationError({ code: 2 }));
          return;
        }
        resolve({
          ok: true,
          lat,
          lng,
          accuracyM,
        });
      },
      (err) => resolve(classifyGeolocationError(err)),
      { enableHighAccuracy, timeout, maximumAge }
    );
  });
}
