import { describe, expect, it } from "vitest";
import { TOAST_DURATION_MS } from "../src/config.js";
import { createStore } from "../src/store.js";

describe("toast queue rules and durations", () => {
  it("uses 3s auto-dismiss for success and 8s for error toasts", () => {
    expect(TOAST_DURATION_MS.success).toBe(3000);
    expect(TOAST_DURATION_MS.error).toBe(8000);
  });

  it("caps active toasts at 3 and evicts the oldest first", () => {
    const store = createStore();
    const id1 = store.pushToast({ title: "T1", message: "First", tone: "info" });
    const id2 = store.pushToast({ title: "T2", message: "Second", tone: "success" });
    const id3 = store.pushToast({ title: "T3", message: "Third", tone: "warning" });
    const id4 = store.pushToast({ title: "T4", message: "Fourth", tone: "error" });

    const active = store.getState().toasts;
    expect(active).toHaveLength(3);
    expect(active.map((t) => t.id)).toEqual([id2, id3, id4]);
    expect(active.find((t) => t.id === id1)).toBeUndefined();
    expect(active[2].durationMs).toBe(8000);
    expect(active[0].durationMs).toBe(3000);
  });
});
