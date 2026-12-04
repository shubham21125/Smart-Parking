import { apiFetch, apiFetchBlob } from "./client.js";

export function getHealth(signal) {
  return apiFetch("/health", { signal });
}

export function getVisionStatus(signal) {
  return apiFetch("/vision/status", { signal });
}

export async function fetchVisionFrameBlob(signal) {
  const { blob } = await apiFetchBlob("/vision/frame.jpg", {
    signal,
    accept: "image/jpeg",
    params: { t: Date.now() },
  });
  return blob;
}
