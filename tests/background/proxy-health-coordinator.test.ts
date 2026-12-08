import { describe, expect, it, vi } from "vitest";
import { createUnknownProxyHealthSnapshot, isProxyHealthSnapshotV1 } from "../../entrypoints/shared/proxy-health-contracts";
import { ProxyHealthCoordinator } from "../../entrypoints/background/services/proxy-health-coordinator";

function makeStorage(initial?: unknown) {
  let stored = initial;
  return {
    getStorageByKeys: vi.fn(async () => ({ proxyHealthV2: stored })),
    setStorageCached: vi.fn(async (patch: Record<string, unknown>) => { stored = patch.proxyHealthV2; }),
    read: () => stored,
  };
}

describe("ProxyHealthCoordinator", () => {
  it("hydrates only a strict V2 record and never turns legacy success into fresh health", async () => {
    const legacy = { state: "ok", updatedAt: Date.now(), details: { raw: "not copied" } };
    const storage = makeStorage(legacy);
    const coordinator = new ProxyHealthCoordinator(storage as any);
    await coordinator.initialize();
    const state = coordinator.getSnapshot();
    expect(state.desired.requirement).toBe("unknown");
    expect(state.actual.mode).toBe("unknown");
    expect(state.connectivity.state).toBe("unknown");
    expect(JSON.stringify(state)).not.toContain("not copied");
    expect(isProxyHealthSnapshotV1(state)).toBe(true);
  });

  it("accepts its own emitted settings reasons on restart and invalidates observations", async () => {
    const initial = makeStorage();
    const first = new ProxyHealthCoordinator(initial as any);
    const generation = await first.beginIntent("restart.synthetic.invalid", 80);
    await first.observeSettings({ value: { mode: "fixed_servers", rules: { proxyForHttp: { host: "restart.synthetic.invalid", port: 80 } } }, levelOfControl: "controlled_by_this_extension" }, generation);
    const persisted = initial.read() as import("../../entrypoints/shared/proxy-health-contracts").ProxyHealthSnapshotV1;
    expect(isProxyHealthSnapshotV1(persisted)).toBe(true);

    const restarted = new ProxyHealthCoordinator(makeStorage(persisted) as any);
    await restarted.initialize();
    expect(restarted.getSnapshot().workerEpoch).toBeGreaterThan(persisted.workerEpoch);
    expect(restarted.getSnapshot().desired.requirement).toBe("unknown");
    expect(restarted.getSnapshot().actual.mode).toBe("unknown");
  });

  it("keeps required intent distinct from actual system mode and accepts either matching endpoint", async () => {
    const coordinator = new ProxyHealthCoordinator(makeStorage() as any);
    const generation = await coordinator.beginIntent("Proxy.Synthetic.Invalid", 8080);
    await coordinator.observeSettings({ value: { mode: "system" }, levelOfControl: "controlled_by_this_extension" }, generation);
    expect(coordinator.getSnapshot().desired.requirement).toBe("required");
    expect(coordinator.getSnapshot().actual.mode).toBe("system");
    expect(coordinator.getSnapshot().actual.match).toBe("mismatched");

    await coordinator.observeSettings({
      value: { mode: "fixed_servers", rules: {
        proxyForHttp: { host: "other.synthetic.invalid", port: 80 },
        proxyForHttps: { host: "proxy.synthetic.invalid", port: "8080" },
      } },
      levelOfControl: "controlled_by_this_extension",
    }, generation);
    expect(coordinator.getSnapshot().actual.match).toBe("matched");
    expect(coordinator.getSnapshot().actual.control).toBe("controlled_by_extension");
    expect(JSON.stringify(coordinator.getSnapshot())).not.toContain("proxy.synthetic.invalid");
  });

  it("rejects A-B-A old results and older same-generation completions", async () => {
    const coordinator = new ProxyHealthCoordinator(makeStorage() as any);
    const a1 = await coordinator.beginIntent("a.synthetic.invalid", 80);
    await coordinator.observeSettings({ value: { mode: "fixed_servers", rules: { proxyForHttp: { host: "a.synthetic.invalid", port: 80 } } }, levelOfControl: "controlled_by_this_extension" }, a1);
    const oldCheck = await coordinator.beginConnectivityCheck();
    const b = await coordinator.beginIntent("b.synthetic.invalid", 80);
    const a2 = await coordinator.beginIntent("a.synthetic.invalid", 80);
    expect(a2).toBeGreaterThan(b);
    expect(a2).toBeGreaterThan(a1);
    expect(oldCheck && await coordinator.completeConnectivityCheck(oldCheck, "passed")).toBe(false);

    await coordinator.observeSettings({ value: { mode: "fixed_servers", rules: { proxyForHttp: { host: "a.synthetic.invalid", port: 80 } } }, levelOfControl: "controlled_by_this_extension" }, a2);
    const older = await coordinator.beginConnectivityCheck();
    const newer = await coordinator.beginConnectivityCheck();
    expect(older && await coordinator.completeConnectivityCheck(older, "passed")).toBe(false);
    expect(newer && await coordinator.completeConnectivityCheck(newer, "passed")).toBe(true);
  });

  it("treats sequential replacements as unambiguous new intent generations", async () => {
    const coordinator = new ProxyHealthCoordinator(makeStorage() as any);
    const first = await coordinator.beginOperation("apply", "a.synthetic.invalid", 80, [], "http+https");
    await coordinator.completeOperation(first, "succeeded");
    const second = await coordinator.beginOperation("apply", "b.synthetic.invalid", 80, [], "http+https");
    await coordinator.completeOperation(second, "succeeded");
    const third = await coordinator.beginOperation("apply", "a.synthetic.invalid", 80, [], "http+https");
    await coordinator.completeOperation(third, "succeeded");
    expect(third.generation).toBeGreaterThan(second.generation);
    expect(coordinator.hasIntentConflict()).toBe(false);
    expect(coordinator.getSnapshot().desired.requirement).toBe("required");
    expect(coordinator.getSnapshot().desired.reason).toBe("intent_observed");
  });

  it("allows equivalent same-semantics overlap without opening connectivity while either operation is pending", async () => {
    const coordinator = new ProxyHealthCoordinator(makeStorage() as any);
    const first = await coordinator.beginOperation("apply", "same.synthetic.invalid", 8080, [{ host: "same.synthetic.invalid", port: 8080 }], "http+https");
    const second = await coordinator.beginOperation("apply", "same.synthetic.invalid", 8080, [{ host: "same.synthetic.invalid", port: 8080 }], "http+https");
    expect(coordinator.hasIntentConflict()).toBe(false);
    await coordinator.observeSettings({ value: { mode: "fixed_servers", rules: { proxyForHttp: { host: "same.synthetic.invalid", port: 8080 } } }, levelOfControl: "controlled_by_this_extension" }, second.generation);
    expect(await coordinator.beginConnectivityCheck()).toBeUndefined();
    await coordinator.completeOperation(first, "succeeded");
    expect(coordinator.hasIntentConflict()).toBe(false);
    await coordinator.completeOperation(second, "succeeded");
    await coordinator.observeSettings({ value: { mode: "fixed_servers", rules: { proxyForHttp: { host: "same.synthetic.invalid", port: 8080 } } }, levelOfControl: "controlled_by_this_extension" }, second.generation);
    expect(await coordinator.beginConnectivityCheck()).toBeDefined();
  });

  it.each([["A then B", true], ["B then A", false]] as const)("latches conflicting apply/clear overlap after %s completion order", async (_label, applyFirst) => {
    const coordinator = new ProxyHealthCoordinator(makeStorage() as any);
    const beforeConflict = await coordinator.beginOperation("apply", "a.synthetic.invalid", 80, [], "http+https");
    const observationBeforeConflict = coordinator.captureObservationToken(beforeConflict.generation);
    const clear = await coordinator.beginOperation("clear", undefined, undefined, [], "clear");
    const settle = async (token: typeof beforeConflict, result: "succeeded" | "failed") => coordinator.completeOperation(token, result);
    if (applyFirst) {
      await settle(beforeConflict, "succeeded");
      await settle(clear, "succeeded");
    } else {
      await settle(clear, "succeeded");
      await settle(beforeConflict, "failed");
    }
    expect(coordinator.hasIntentConflict()).toBe(true);
    expect(coordinator.getSnapshot().desired.requirement).toBe("unknown");
    expect(coordinator.getSnapshot().desired.reason).toBe("intent_conflict");
    expect(coordinator.getSnapshot().connectivity.state).toBe("unknown");
    expect(await coordinator.beginConnectivityCheck()).toBeUndefined();
    const accepted = await coordinator.observeSettings({ value: { mode: "fixed_servers", rules: { proxyForHttp: { host: "a.synthetic.invalid", port: 80 } } }, levelOfControl: "controlled_by_this_extension" }, clear.generation, observationBeforeConflict);
    expect(accepted).toBe(false);
    // Draining and observing a setting that matches one old candidate cannot clear the latch.
    await coordinator.observeSettings({ value: { mode: "fixed_servers", rules: { proxyForHttp: { host: "a.synthetic.invalid", port: 80 } } }, levelOfControl: "controlled_by_this_extension" }, clear.generation);
    expect(coordinator.hasIntentConflict()).toBe(true);
    expect(await coordinator.beginConnectivityCheck()).toBeUndefined();
  });

  it.each([["A then B", true], ["B then A", false]] as const)("latches different apply intents after %s completion order", async (_label, applyFirst) => {
    const coordinator = new ProxyHealthCoordinator(makeStorage() as any);
    const a = await coordinator.beginOperation("apply", "a.synthetic.invalid", 80, [], "http+https");
    const b = await coordinator.beginOperation("apply", "b.synthetic.invalid", 81, [], "http+https");
    if (applyFirst) {
      await coordinator.completeOperation(a, "succeeded");
      await coordinator.completeOperation(b, "succeeded");
    } else {
      await coordinator.completeOperation(b, "succeeded");
      await coordinator.completeOperation(a, "failed");
    }
    expect(coordinator.hasIntentConflict()).toBe(true);
    expect(coordinator.getSnapshot().desired.requirement).toBe("unknown");
    expect(await coordinator.beginConnectivityCheck()).toBeUndefined();
  });

  it("rejects a settings read started before a same-generation invalidation", async () => {
    const coordinator = new ProxyHealthCoordinator(makeStorage() as any);
    const generation = await coordinator.beginOperation("apply", "a.synthetic.invalid", 80, [], "http+https");
    await coordinator.completeOperation(generation, "succeeded");
    const readToken = coordinator.captureObservationToken(generation.generation);
    await coordinator.invalidateSettings();
    const accepted = await coordinator.observeSettings({ value: { mode: "fixed_servers", rules: { proxyForHttp: { host: "a.synthetic.invalid", port: 80 } } }, levelOfControl: "controlled_by_this_extension" }, generation.generation, readToken);
    expect(accepted).toBe(false);
    expect(coordinator.getSnapshot().actual.mode).toBe("unknown");
  });

  it("does not treat endpoint equality as equivalent when command semantics differ", async () => {
    const coordinator = new ProxyHealthCoordinator(makeStorage() as any);
    await coordinator.beginOperation("apply", "same.synthetic.invalid", 80, [], "http-only");
    await coordinator.beginOperation("apply", "same.synthetic.invalid", 80, [], "https-only");
    expect(coordinator.hasIntentConflict()).toBe(true);
    expect(coordinator.getSnapshot().desired.requirement).toBe("unknown");
  });

  it("bounds pending operation identity and never recovers from an untracked overlap this worker", async () => {
    const coordinator = new ProxyHealthCoordinator(makeStorage() as any);
    const pending = [];
    for (let index = 0; index < 33; index += 1) {
      pending.push(await coordinator.beginOperation("apply", "same.synthetic.invalid", 80, [], "http+https"));
    }
    expect(coordinator.hasIntentConflict()).toBe(true);
    for (const operation of pending) await coordinator.completeOperation(operation, "succeeded");
    expect(coordinator.hasIntentConflict()).toBe(true);
    const later = await coordinator.beginOperation("apply", "later.synthetic.invalid", 81, [], "http+https");
    await coordinator.completeOperation(later, "succeeded");
    expect(coordinator.hasIntentConflict()).toBe(true);
    expect(coordinator.getSnapshot().desired.requirement).toBe("unknown");
    expect(await coordinator.beginConnectivityCheck()).toBeUndefined();
  });

  it("keeps inactive no-effect operations unknown and recovers only after a later successful unambiguous operation plus fresh observations", async () => {
    const coordinator = new ProxyHealthCoordinator(makeStorage() as any);
    const inactive = await coordinator.beginOperation("not_applied", undefined, undefined, [], "inactive-no-effect");
    await coordinator.completeOperation(inactive, "not_applied");
    expect(coordinator.getSnapshot().desired.requirement).toBe("unknown");
    expect(coordinator.getSnapshot().desired.command).toBe("not_applied");

    const apply = await coordinator.beginOperation("apply", "a.synthetic.invalid", 80, [], "http+https");
    const clear = await coordinator.beginOperation("clear", undefined, undefined, [], "clear");
    await coordinator.completeOperation(apply, "succeeded");
    await coordinator.completeOperation(clear, "succeeded");
    expect(coordinator.hasIntentConflict()).toBe(true);
    const recovery = await coordinator.beginOperation("apply", "recovery.synthetic.invalid", 8080, [], "http+https");
    await coordinator.completeOperation(recovery, "succeeded");
    expect(coordinator.hasIntentConflict()).toBe(false);
    expect(coordinator.getSnapshot().desired.requirement).toBe("required");
    expect(coordinator.getSnapshot().actual.mode).toBe("unknown");
    expect(coordinator.getSnapshot().connectivity.state).toBe("unknown");
    await coordinator.observeSettings({ value: { mode: "fixed_servers", rules: { proxyForHttps: { host: "recovery.synthetic.invalid", port: 8080 } } }, levelOfControl: "controlled_by_this_extension" }, recovery.generation);
    const token = await coordinator.beginConnectivityCheck();
    expect(token).toBeDefined();
    expect(token && await coordinator.completeConnectivityCheck(token, "passed")).toBe(true);
    expect(coordinator.getSnapshot().connectivity.state).toBe("passed");
  });

  it("rehydrates a persisted conflict latch across worker restart", async () => {
    const storage = makeStorage();
    const firstWorker = new ProxyHealthCoordinator(storage as any);
    const set = await firstWorker.beginOperation("apply", "a.synthetic.invalid", 80, [], "http+https");
    const clear = await firstWorker.beginOperation("clear", undefined, undefined, [], "clear");
    await firstWorker.completeOperation(set, "succeeded");
    await firstWorker.completeOperation(clear, "succeeded");
    expect(isProxyHealthSnapshotV1(storage.read())).toBe(true);

    const nextWorker = new ProxyHealthCoordinator(makeStorage(storage.read()) as any);
    await nextWorker.initialize();
    expect(nextWorker.hasIntentConflict()).toBe(true);
    expect(nextWorker.getSnapshot().desired.reason).toBe("intent_conflict");
    await nextWorker.observeSettings({ value: { mode: "fixed_servers", rules: { proxyForHttp: { host: "a.synthetic.invalid", port: 80 } } }, levelOfControl: "controlled_by_this_extension" });
    expect(nextWorker.hasIntentConflict()).toBe(true);
    expect(await nextWorker.beginConnectivityCheck()).toBeUndefined();
    const recovery = await nextWorker.beginOperation("apply", "fresh.synthetic.invalid", 8081, [], "http+https");
    await nextWorker.completeOperation(recovery, "succeeded");
    expect(nextWorker.hasIntentConflict()).toBe(false);
    expect(nextWorker.getSnapshot().actual.mode).toBe("unknown");

    const interruptedSnapshot = createUnknownProxyHealthSnapshot(12, 30, Date.now());
    interruptedSnapshot.desired = { requirement: "required", configuration: "configured", generation: 14, command: "pending", commandAt: Date.now(), reason: "intent_observed" };
    const interruptedWorker = new ProxyHealthCoordinator(makeStorage(interruptedSnapshot) as any);
    await interruptedWorker.initialize();
    expect(interruptedWorker.hasIntentConflict()).toBe(true);
    expect(interruptedWorker.getSnapshot().desired.reason).toBe("intent_conflict");
    expect(await interruptedWorker.beginConnectivityCheck()).toBeUndefined();
  });

  it("keeps metadata read/write failures conservative without changing the native-intent observation", async () => {
    const readFailStorage = {
      getStorageByKeys: vi.fn(async () => { throw new Error("synthetic read failure"); }),
      setStorageCached: vi.fn(async () => undefined),
    };
    const coordinator = new ProxyHealthCoordinator(readFailStorage as any);
    const operation = await coordinator.beginOperation("apply", "a.synthetic.invalid", 80, [], "http+https");
    await coordinator.completeOperation(operation, "succeeded");
    await coordinator.observeSettings({ value: { mode: "fixed_servers", rules: { proxyForHttp: { host: "a.synthetic.invalid", port: 80 } } }, levelOfControl: "controlled_by_this_extension" }, operation.generation);
    expect(coordinator.getStorageAvailable()).toBe(true); // the later publication succeeded
    expect(coordinator.getSnapshot().desired.requirement).toBe("unknown");
    expect(coordinator.getSnapshot().actual.match).toBe("unknown");
    expect(await coordinator.beginConnectivityCheck()).toBeUndefined();

    const writeFailStorage = {
      getStorageByKeys: vi.fn(async () => ({ proxyHealthV2: undefined })),
      setStorageCached: vi.fn(async () => { throw new Error("synthetic write failure"); }),
    };
    const writeFail = new ProxyHealthCoordinator(writeFailStorage as any);
    const writeOperation = await writeFail.beginOperation("apply", "b.synthetic.invalid", 81, [], "http+https");
    await writeFail.completeOperation(writeOperation, "succeeded");
    await writeFail.observeSettings({ value: { mode: "fixed_servers", rules: { proxyForHttp: { host: "b.synthetic.invalid", port: 81 } } }, levelOfControl: "controlled_by_this_extension" }, writeOperation.generation);
    expect(writeFail.getStorageAvailable()).toBe(false);
    expect(writeFail.getSnapshot().desired.requirement).toBe("unknown");
    expect(await writeFail.beginConnectivityCheck()).toBeUndefined();

    const oldPositive = createUnknownProxyHealthSnapshot(4, 10, Date.now());
    oldPositive.desired = { requirement: "required", configuration: "configured", generation: 8, command: "succeeded", commandAt: Date.now(), reason: "intent_observed" };
    oldPositive.actual = { mode: "fixed_servers", control: "controlled_by_extension", match: "matched", observedAt: Date.now(), reason: "settings_match" };
    oldPositive.connectivity = { state: "passed", observedAt: Date.now(), reason: "probe_passed" };
    let durable: unknown = oldPositive;
    const unavailableWrite = new ProxyHealthCoordinator({
      getStorageByKeys: vi.fn(async () => ({ proxyHealthV2: durable })),
      setStorageCached: vi.fn(async () => { throw new Error("synthetic unavailable storage"); }),
    } as any);
    await unavailableWrite.initialize();
    expect(durable).toBe(oldPositive); // old durable state may remain until expiry or a successful write
    expect(unavailableWrite.getSnapshot().desired.requirement).toBe("unknown");
    expect(unavailableWrite.getSnapshot().connectivity.state).toBe("unknown");
    expect(await unavailableWrite.beginConnectivityCheck()).toBeUndefined();
  });

  it("invalidates a pending observation after settings revision changes", async () => {
    const coordinator = new ProxyHealthCoordinator(makeStorage() as any);
    const generation = await coordinator.beginIntent("a.synthetic.invalid", 80);
    await coordinator.observeSettings({ value: { mode: "fixed_servers", rules: { proxyForHttp: { host: "a.synthetic.invalid", port: 80 } } } }, generation);
    const token = await coordinator.beginConnectivityCheck();
    await coordinator.invalidateSettings();
    expect(token && await coordinator.completeConnectivityCheck(token, "passed")).toBe(false);
    expect(coordinator.getSnapshot().actual.mode).toBe("unknown");
    expect(coordinator.getSnapshot().connectivity.state).toBe("unknown");
  });

  it("does not leave an older queued write as the final snapshot after invalidation", async () => {
    let stored: any;
    let releaseWrite!: () => void;
    const held = new Promise<void>(resolve => { releaseWrite = resolve; });
    let hold = false;
    const storage = {
      getStorageByKeys: vi.fn(async () => ({ proxyHealthV2: undefined })),
      setStorageCached: vi.fn(async (patch: Record<string, any>) => {
        if (hold) await held;
        stored = patch.proxyHealthV2;
      }),
    };
    const coordinator = new ProxyHealthCoordinator(storage as any);
    await coordinator.initialize();
    hold = true;
    const pendingIntent = coordinator.beginIntent("a.synthetic.invalid", 80);
    await Promise.resolve();
    await Promise.resolve();
    const pendingInvalidation = coordinator.invalidateSettings();
    releaseWrite();
    await Promise.all([pendingIntent, pendingInvalidation]);
    expect(stored.actual.mode).toBe("unknown");
    expect(stored.connectivity.state).toBe("unknown");
  });

  it("uses independent observation timestamps and treats future timestamps as stale", async () => {
    const coordinator = new ProxyHealthCoordinator(makeStorage() as any);
    const generation = await coordinator.beginIntent("a.synthetic.invalid", 80);
    await coordinator.observeSettings({ value: { mode: "fixed_servers", rules: { proxyForHttp: { host: "a.synthetic.invalid", port: 80 } } } }, generation);
    const now = Date.now();
    expect(coordinator.getFreshness(now).actualFresh).toBe(true);
    expect(coordinator.getFreshness(now + 120_000).actualFresh).toBe(false);
    expect(coordinator.getFreshness(now - 1).actualFresh).toBe(false);
    expect(coordinator.getSnapshot().connectivity.observedAt).toBeUndefined();
  });

  it("rejects unbounded and unknown fields", () => {
    const invalid = {
      schemaVersion: 1, revision: 1, workerEpoch: 1,
      desired: { requirement: "required", configuration: "configured", generation: 1, command: "succeeded", reason: "intent_observed" },
      actual: { mode: "fixed_servers", control: "unknown", match: "matched", reason: "settings_match" },
      connectivity: { state: "passed", observedAt: Date.now(), reason: "probe_passed" },
      identity: "unverified", publishedAt: Date.now(), endpoint: "proxy.synthetic.invalid",
    };
    expect(isProxyHealthSnapshotV1(invalid)).toBe(false);
  });
});
