export function createVisibilityPoller(task, intervalMs, outerSignal) {
  let timerId = null;
  let activeController = null;
  let stopped = false;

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
    if (stopped || document.hidden) return;
    clearTimer();
    timerId = setTimeout(runOnce, intervalMs);
  };

  const runOnce = async () => {
    if (stopped || document.hidden) return;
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
    if (stopped) return;
    if (document.hidden) {
      clearTimer();
      abortActive();
    } else {
      runOnce();
    }
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimer();
    abortActive();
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
      if (!stopped && !document.hidden) {
        runOnce();
      }
    },
    stop,
    isStopped: () => stopped,
  };
}
