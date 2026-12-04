import jsQR from "jsqr";

let detectorCheckPromise = null;
let cachedDetector = null;
let detectorSupported = false;

export async function isBarcodeDetectorAvailable() {
  if (detectorCheckPromise) {
    return detectorCheckPromise;
  }
  detectorCheckPromise = (async () => {
    if (typeof window === "undefined" || typeof window.BarcodeDetector !== "function") {
      detectorSupported = false;
      return false;
    }
    try {
      if (typeof window.BarcodeDetector.getSupportedFormats === "function") {
        const formats = await window.BarcodeDetector.getSupportedFormats();
        if (Array.isArray(formats) && !formats.includes("qr_code")) {
          detectorSupported = false;
          return false;
        }
      }
      cachedDetector = new window.BarcodeDetector({ formats: ["qr_code"] });
      detectorSupported = true;
      return true;
    } catch {
      cachedDetector = null;
      detectorSupported = false;
      return false;
    }
  })();
  return detectorCheckPromise;
}

async function detectWithBarcodeDetector(source) {
  const available = await isBarcodeDetectorAvailable();
  if (!available || !cachedDetector) return null;
  try {
    const codes = await cachedDetector.detect(source);
    if (!Array.isArray(codes) || codes.length === 0) return null;
    for (const code of codes) {
      if (code && typeof code.rawValue === "string" && code.rawValue.trim()) {
        return code.rawValue.trim();
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function decodeImageDataWithJsQr(imageData, { inversionAttempts = "attemptBoth" } = {}) {
  if (!imageData || !imageData.data || !imageData.width || !imageData.height) {
    return null;
  }
  try {
    const result = jsQR(imageData.data, imageData.width, imageData.height, {
      inversionAttempts,
    });
    if (result && typeof result.data === "string" && result.data.trim()) {
      return result.data.trim();
    }
    return null;
  } catch {
    return null;
  }
}

function getQrPaperColor() {
  if (typeof window !== "undefined" && typeof getComputedStyle === "function" && document.documentElement) {
    const val = getComputedStyle(document.documentElement).getPropertyValue("--qr-paper").trim();
    if (val) return val;
  }
  return "white";
}

function createWorkingCanvas(width, height, fillWhite = true) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (fillWhite && ctx) {
    ctx.fillStyle = getQrPaperColor();
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  return { canvas, ctx };
}

export function applyContrastBoostToImageData(imageData) {
  const src = imageData.data;
  const out = new Uint8ClampedArray(src.length);

  let minLum = 255;
  let maxLum = 0;
  for (let i = 0; i < src.length; i += 4) {
    const lum = 0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2];
    if (lum < minLum) minLum = lum;
    if (lum > maxLum) maxLum = lum;
  }

  const span = Math.max(1, maxLum - minLum);
  const mid = (minLum + maxLum) * 0.5;
  for (let i = 0; i < src.length; i += 4) {
    const lum = 0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2];
    // Stretch full dynamic range and apply sharp S-push around midpoint
    const norm = ((lum - minLum) / span) * 255;
    const boosted = norm < mid ? Math.max(0, norm - 45) : Math.min(255, norm + 45);
    const val = boosted >= 128 ? 255 : 0;
    out[i] = val;
    out[i + 1] = val;
    out[i + 2] = val;
    out[i + 3] = 255;
  }

  return new ImageData(out, imageData.width, imageData.height);
}

async function tryCanvasDecode(canvas, ctx, { useDetector, passName, boostContrast = false }) {
  if (!canvas || !ctx) return null;

  if (boostContrast) {
    const raw = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const boosted = applyContrastBoostToImageData(raw);
    ctx.putImageData(boosted, 0, 0);
  }

  if (useDetector) {
    const detected = await detectWithBarcodeDetector(canvas);
    if (detected) {
      return { token: detected, engine: "barcode_detector", pass: passName };
    }
  }

  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const jsqrToken = decodeImageDataWithJsQr(imgData, { inversionAttempts: "attemptBoth" });
  if (jsqrToken) {
    return { token: jsqrToken, engine: "jsqr", pass: passName };
  }

  return null;
}

/**
 * Decode a QR image element / canvas / bitmap in three progressive passes:
 * 1) Original image dimensions
 * 2) 2x nearest-neighbor upscale (+ clean quiet-zone margin for borderless crops)
 * 3) 2x contrast-boosted / thresholded copy (+ smoothed binary fallback)
 */
export async function decodeQrFromImageSource(
  source,
  {
    forceJsQr = false,
    onlyBarcodeDetector = false,
    targetWidth = null,
    targetHeight = null,
  } = {}
) {
  const natW = Number(targetWidth || source?.naturalWidth || source?.videoWidth || source?.width || 0);
  const natH = Number(targetHeight || source?.naturalHeight || source?.videoHeight || source?.height || 0);
  if (!natW || !natH) {
    return null;
  }

  const useDetector = !forceJsQr && (await isBarcodeDetectorAvailable());

  if (onlyBarcodeDetector) {
    if (!useDetector) return null;
    const { canvas, ctx } = createWorkingCanvas(natW, natH, true);
    ctx.drawImage(source, 0, 0, natW, natH);
    const detected = await detectWithBarcodeDetector(canvas);
    return detected ? { token: detected, engine: "barcode_detector", pass: "original" } : null;
  }

  // Pass 1: Original image
  const pass1 = createWorkingCanvas(natW, natH, true);
  pass1.ctx.drawImage(source, 0, 0, natW, natH);
  const res1 = await tryCanvasDecode(pass1.canvas, pass1.ctx, {
    useDetector,
    passName: "original",
  });
  if (res1) return res1;

  // Pass 2: 2x upscale (with 16px quiet border to rescue tightly cropped QRs)
  const margin = 16;
  const upW = natW * 2;
  const upH = natH * 2;
  const pass2 = createWorkingCanvas(upW + margin * 2, upH + margin * 2, true);
  pass2.ctx.imageSmoothingEnabled = false;
  pass2.ctx.drawImage(pass1.canvas, margin, margin, upW, upH);
  const res2 = await tryCanvasDecode(pass2.canvas, pass2.ctx, {
    useDetector,
    passName: "upscale_2x",
  });
  if (res2) return res2;

  // Pass 3: Contrast-boosted / binarized copy of the 2x image
  const res3 = await tryCanvasDecode(pass2.canvas, pass2.ctx, {
    useDetector,
    passName: "contrast_boost",
    boostContrast: true,
  });
  if (res3) return res3;

  // Pass 3b: Smoothed 2x upscale + binarization if nearest-neighbor hit gray-edge rounding
  const pass3b = createWorkingCanvas(upW + margin * 2, upH + margin * 2, true);
  pass3b.ctx.imageSmoothingEnabled = true;
  pass3b.ctx.imageSmoothingQuality = "high";
  pass3b.ctx.drawImage(pass1.canvas, margin, margin, upW, upH);
  return tryCanvasDecode(pass3b.canvas, pass3b.ctx, {
    useDetector,
    passName: "contrast_boost_smooth",
    boostContrast: true,
  });
}

export async function decodeQrFromFile(file, options = {}) {
  if (!file) {
    throw new Error("No image file provided.");
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not read image file. Please upload a valid PNG or JPG."));
      el.src = objectUrl;
    });
    return await decodeQrFromImageSource(img, options);
  } finally {
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // ignore revoke errors
    }
  }
}

export async function decodeQrFromVideoFrame(
  video,
  scratch,
  { forceJsQr = false, boostContrast = false, maxDim = 640 } = {}
) {
  if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
    return null;
  }

  const useDetector = !forceJsQr && (await isBarcodeDetectorAvailable());
  if (useDetector) {
    const detected = await detectWithBarcodeDetector(video);
    if (detected) {
      return { token: detected, engine: "barcode_detector", pass: "video" };
    }
  }

  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const scale = Math.min(1, maxDim / Math.max(vw, vh));
  const cw = Math.max(1, Math.round(vw * scale));
  const ch = Math.max(1, Math.round(vh * scale));

  if (!scratch.canvas) {
    scratch.canvas = document.createElement("canvas");
    scratch.ctx = scratch.canvas.getContext("2d", { willReadFrequently: true });
  }
  if (scratch.canvas.width !== cw || scratch.canvas.height !== ch) {
    scratch.canvas.width = cw;
    scratch.canvas.height = ch;
  }
  const ctx = scratch.ctx;
  if (!ctx) return null;

  ctx.drawImage(video, 0, 0, cw, ch);
  const raw = ctx.getImageData(0, 0, cw, ch);

  const jsqrDirect = decodeImageDataWithJsQr(raw, { inversionAttempts: "dontInvert" });
  if (jsqrDirect) {
    return { token: jsqrDirect, engine: "jsqr", pass: "video" };
  }

  if (boostContrast) {
    const boosted = applyContrastBoostToImageData(raw);
    const jsqrBoosted = decodeImageDataWithJsQr(boosted, { inversionAttempts: "attemptBoth" });
    if (jsqrBoosted) {
      return { token: jsqrBoosted, engine: "jsqr", pass: "video_contrast" };
    }

    // If high-res camera (e.g. 1280x720) holds a ~240px QR in center, inspect native 1:1 crop
    if (scale < 1) {
      const cropW = Math.min(vw, maxDim);
      const cropH = Math.min(vh, maxDim);
      const sx = Math.max(0, Math.round((vw - cropW) / 2));
      const sy = Math.max(0, Math.round((vh - cropH) / 2));
      if (scratch.canvas.width !== cropW || scratch.canvas.height !== cropH) {
        scratch.canvas.width = cropW;
        scratch.canvas.height = cropH;
      }
      ctx.drawImage(video, sx, sy, cropW, cropH, 0, 0, cropW, cropH);
      const cropData = ctx.getImageData(0, 0, cropW, cropH);
      const jsqrCrop = decodeImageDataWithJsQr(cropData, { inversionAttempts: "dontInvert" });
      if (jsqrCrop) {
        return { token: jsqrCrop, engine: "jsqr", pass: "video_center_crop" };
      }
    }
  }

  return null;
}
