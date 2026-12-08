import { describe, expect, it, vi } from "vitest";
import { StorageService } from "../../entrypoints/background/services/storage.services";
import { BrowserApplicationStorageApi } from "../../entrypoints/background/services/storage.api";
import { createStorageOnChangedHandler } from "../../entrypoints/background/handlers/extension/storageHandler";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("BARO2.1 deterministic StorageService interleavings", () => {
  it("ST-S01 preserves unrelated durable keys for concurrent disjoint patches", async () => {
    const durable: Record<string, any> = { alpha: "old-a", beta: "old-b" };
    const get = vi.fn(async (keys: string[]) => Object.fromEntries(keys.filter(key => key in durable).map(key => [key, durable[key]])));
    const set = vi.fn(async (patch: Record<string, unknown>) => { Object.assign(durable, patch); });
    const storage = new StorageService(new BrowserApplicationStorageApi({ get, set } as any));

    await Promise.all([storage.setStorageCached({ alpha: "new-a" }), storage.setStorageCached({ beta: "new-b" })]);

    expect(durable).toEqual({ alpha: "new-a", beta: "new-b" });
    expect(set).toHaveBeenCalledTimes(2);
  });

  it("ST-S02 exposes stale structured merge inputs when conflicting writes overlap", async () => {
    const durable: Record<string, any> = { settings: { left: 0, right: 0 } };
    const pendingWrites: Array<{ patch: Record<string, any>; gate: ReturnType<typeof deferred<void>> }> = [];
    const bothWritesStarted = deferred<void>();
    const get = vi.fn(async (keys: string[]) => Object.fromEntries(
      keys.filter(key => key in durable).map(key => [key, structuredClone(durable[key])]),
    ));
    const set = vi.fn((patch: Record<string, any>) => {
      const gate = deferred<void>();
      pendingWrites.push({ patch: structuredClone(patch), gate });
      if (pendingWrites.length === 2) bothWritesStarted.resolve();
      return gate.promise.then(() => { Object.assign(durable, patch); });
    });
    const storage = new StorageService(new BrowserApplicationStorageApi({ get, set } as any));
    const left = storage.setStorageCached({ settings: { left: 1 } });
    const right = storage.setStorageCached({ settings: { right: 1 } });
    await bothWritesStarted.promise;

    expect(pendingWrites.map(write => write.patch.settings)).toEqual([
      { left: 1, right: 0 }, { left: 0, right: 1 },
    ]);
    pendingWrites[0].gate.resolve();
    await left;
    pendingWrites[1].gate.resolve();
    await right;

    expect(durable.settings).toEqual({ left: 0, right: 1 });
    // No accepted source contract promises atomic structured updates; preserve as observed behavior.
  });

  it("ST-S03 returns the pending read snapshot while a storage event updates cache", async () => {
    const read = deferred<Record<string, any>>();
    const storage = new StorageService(new BrowserApplicationStorageApi({
      get: vi.fn(() => read.promise), set: vi.fn(async () => undefined),
    } as any));
    const onChanged = createStorageOnChangedHandler({ http: {}, storage } as any);
    const pending = storage.getStorageCachedByKeys(["flag"]);

    onChanged({ flag: { oldValue: undefined, newValue: "event-new" } }, "local");
    read.resolve({ flag: "read-old" });
    const returned = await pending;

    expect((returned as Record<string, unknown>).flag).toBe("read-old");
    expect((storage.getCachedStorage() as Record<string, unknown>).flag).toBe("event-new");
  });

  it("ST-S04 does not repopulate a replacement cache after the old read resolves", async () => {
    const read = deferred<Record<string, any>>();
    const storage = new StorageService(new BrowserApplicationStorageApi({
      get: vi.fn(() => read.promise), set: vi.fn(async () => undefined),
    } as any));
    const pending = storage.getStorageCachedByKeys(["seeded"]);

    storage.clearStorageCache();
    read.resolve({ seeded: "old-instance-read" });
    const returned = await pending;

    expect((returned as Record<string, unknown>).seeded).toBe("old-instance-read");
    expect(storage.getCachedStorage()).toEqual({});
  });

  it("ST-S05 propagates write rejection without updating cache", async () => {
    const failure = new Error("synthetic storage rejection");
    const storage = new StorageService(new BrowserApplicationStorageApi({
      get: vi.fn(async () => ({ value: "before" })),
      set: vi.fn(async () => { throw failure; }),
    } as any));

    await expect(storage.setStorageCached({ value: "after" })).rejects.toBe(failure);
    expect(storage.getCachedStorage()).toEqual({});
  });
});
