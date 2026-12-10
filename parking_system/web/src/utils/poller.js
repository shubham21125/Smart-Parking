const runningPollers = new Map();
let pollerSeq = 0;

if (typeof window !== "undefined") {
  window.__SP_POLL_METRICS__ = () => {
    const entries = Array.from(runningPollers.values());
    return {
      activePollers: entries.length,
      routePollers: entries.filter((e) => e.routeScoped).length,
      names: entries.map((e) => e.name),
    };
  };
}

export function createVisibilityPoller(task, intervalMs, outerSignal, options = {}) {
  const id = ++pollerSeq;
  const meta = {
    name: String(options?.name || `poller-${id}`),
    routeScoped: options?.routeScoped !== false,
  };

  let timerId = null;
  let activeController = null;
  let stopped = false;
  let active = false;

  const clearTimer = () => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  const abortActive = () => {
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  };

  const scheduleNext = () => {
    if (stopped || !active || document.hidden) return;
    clearTimer();
    timerId = setTimeout(runOnce, intervalMs);
  };

  const runOnce = async () => {
    if (stopped || !active || document.hidden) return;
    clearTimer();
    abortActive();
    activeController = new AbortController();
    const signal = activeController.signal;
    try {
      await task(signal);
    } catch (err) {
      if (err?.name !== "AbortError") {
        console.warn("Polling iteration error:", err);
      }
    } finally {
      if (activeController?.signal === signal) {
        activeController = null;
      }
      scheduleNext();
    }
  };

  const onVisibilityChange = () => {
    if (stopped || !active) return;
    if (document.hidden) {
      clearTimer();
      abortActive();
    } else {
      runOnce();
    }
  };

  const stop = () => {
    active = false;
    runningPollers.delete(id);
    clearTimer();
    abortActive();
    if (stopped) return;
    stopped = true;
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };

  document.addEventListener("visibilitychange", onVisibilityChange);
  if (outerSignal) {
    if (outerSignal.aborted) {
      stop();
    } else {
      outerSignal.addEventListener("abort", stop, { once: true });
    }
  }

  return {
    start() {
      if (stopped) return;
      active = true;
      runningPollers.set(id, meta);
      if (!document.hidden) {
        runOnce();
      }
    },
    pause() {
      active = false;
      runningPollers.delete(id);
      clearTimer();
      abortActive();
    },
    stop,
    isStopped: () => stopped,
    isActive: () => active && !stopped,
  };
}
