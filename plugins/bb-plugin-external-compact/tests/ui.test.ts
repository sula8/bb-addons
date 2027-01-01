import { describe, expect, it } from "vitest";
import { isCompactionOffered } from "../src/contract.js";

describe("isCompactionOffered", () => {
  it("compactionOfferAt в прошлом → true", () => {
    const usage = { compactionOfferAt: new Date(Date.now() - 1000).toISOString() };
    expect(isCompactionOffered(usage)).toBe(true);
  });
  it("в будущем или отсутствует → false", () => {
    expect(
      isCompactionOffered({ compactionOfferAt: new Date(Date.now() + 60_000).toISOString() }),
    ).toBe(false);
    expect(isCompactionOffered({ compactionOfferAt: null })).toBe(false);
    expect(isCompactionOffered(null)).toBe(false);
    expect(isCompactionOffered({ compactionOfferAt: "not-a-date" })).toBe(false);
  });
});

describe("compactUiStore", () => {
  it("request выставляет pending и будит подписчиков; cancel снимает", async () => {
    const { compactUiStore } = await import("../src/ui/compactUiStore.js");
    const seen: (object | null)[] = [];
    const unsub = compactUiStore.subscribe(() => seen.push(compactUiStore.getSnapshot()));
    compactUiStore.request({ threadId: "thr_ui0000001" });
    expect(compactUiStore.getSnapshot()).toEqual({ threadId: "thr_ui0000001" });
    compactUiStore.cancel();
    expect(compactUiStore.getSnapshot()).toBeNull();
    unsub();
    expect(seen).toEqual([{ threadId: "thr_ui0000001" }, null]);
  });

  it("cancel на пустом сторе не эмитит", async () => {
    const { compactUiStore } = await import("../src/ui/compactUiStore.js");
    let calls = 0;
    const unsub = compactUiStore.subscribe(() => calls++);
    compactUiStore.cancel();
    expect(calls).toBe(0);
    unsub();
  });
});
