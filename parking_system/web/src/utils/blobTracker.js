const globalLiveBlobs = new Set();

if (typeof window !== "undefined") {
  window.__SP_BLOB_METRICS__ = () => ({
    activeBlobs: globalLiveBlobs.size,
  });
}

export function createBlobTracker() {
  const localBlobs = new Set();

  const track = (blob) => {
    const url = URL.createObjectURL(blob);
    localBlobs.add(url);
    globalLiveBlobs.add(url);
    return url;
  };

  const revoke = (url) => {
    if (!url) return;
    localBlobs.delete(url);
    globalLiveBlobs.delete(url);
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  };

  const revokeAll = () => {
    for (const url of Array.from(localBlobs)) {
      revoke(url);
    }
    localBlobs.clear();
  };

  return {
    track,
    revoke,
    revokeAll,
    size: () => localBlobs.size,
  };
}

export function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }, 1500);
}
