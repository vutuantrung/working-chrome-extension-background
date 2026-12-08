import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bgState } from "../../entrypoints/background/state";
import type { ApplicationServices } from "../../entrypoints/background/application-services";

const { makeTask, isTimePassed } = vi.hoisted(() => ({
  makeTask: vi.fn(),
  isTimePassed: vi.fn(),
}));

vi.mock("../../entrypoints/background/utils/tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../entrypoints/background/utils/tools")>();
  return { ...actual, generateTaskFromActivity: makeTask, isTimePassed };
});

import { createAlarmsOnAlarmHandler } from "../../entrypoints/background/handlers/extension/alarmHandler";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeFixture(options: { gateSecondQuery?: boolean; pendingWrites?: boolean; failLockedRead?: boolean; failMessage?: boolean } = {}) {
  const durable: Record<string, any> = { taskList: [] };
  const writes: Array<{ taskList: any[]; resolve: () => void; reject: (error: unknown) => void }> = [];
  const writeStarts = [deferred<void>(), deferred<void>()];
  const secondQueryStarted = deferred<void>();
  const secondQueryResult = deferred<any[]>();
  let failLockedRead = options.failLockedRead ?? false;
  let failMessage = options.failMessage ?? false;
  let lockedReads = 0;
  let queryCount = 0;
  const getStorageCachedByKeys = vi.fn(async (keys: string[]) => {
    if (keys.length === 1 && keys[0] === "taskList") {
      lockedReads += 1;
      if (failLockedRead) {
        failLockedRead = false;
        throw new Error("synthetic locked read failure");
      }
      return { taskList: structuredClone(durable.taskList) };
    }
    return {
      settings: { activatingAutomation: true, scheduleStartTime: "00:00:00", scheduleEndTime: "23:59:59" },
      activities: [{ id: "activity-1", name: "SYNTHETIC", inputs: {}, priority: 1, platform: "facebook", scheduleType: "alarm", scheduleTime: "" }],
      taskList: structuredClone(durable.taskList),
      user: { id: "synthetic-user" },
      automationByUser: true,
    };
  });
  const setStorageCached = vi.fn((patch: Record<string, any>) => {
    const gate = deferred<void>();
    const write = {
      taskList: structuredClone(patch.taskList),
      resolve: () => gate.resolve(),
      reject: (error: unknown) => gate.reject(error),
    };
    writes.push(write);
    writeStarts[writes.length - 1]?.resolve();
    const operation = gate.promise.then(() => { Object.assign(durable, patch); });
    if (!options.pendingWrites) gate.resolve();
    return operation;
  });
  const safeSendMessage = vi.fn(async () => {
    if (failMessage) {
      failMessage = false;
      throw new Error("synthetic tab message failure");
    }
    return { ok: true };
  });
  const services = {
    http: {},
    storage: { getStorageCachedByKeys, clearStorageCache: vi.fn(), setStorageCached },
    tab: { getBrowserApi: () => ({
      query: vi.fn(async () => {
        queryCount += 1;
        if (options.gateSecondQuery && queryCount === 2) {
          secondQueryStarted.resolve();
          return secondQueryResult.promise;
        }
        return [{ id: 41, url: "https://www.facebook.com/synthetic" }];
      }),
      safeSendMessage,
      sendMessage: vi.fn(),
    }) },
  } as unknown as ApplicationServices;
  return {
    services,
    durable,
    writes,
    getStorageCachedByKeys,
    setStorageCached,
    safeSendMessage,
    lockedReads: () => lockedReads,
    whenWriteStarts: (index: number) => writeStarts[index].promise,
    secondQueryStarted: secondQueryStarted.promise,
    resolveSecondQuery: () => secondQueryResult.resolve([{ id: 41, url: "https://www.facebook.com/synthetic" }]),
  };
}

let taskSequence = 0;
beforeEach(() => {
  taskSequence = 0;
  bgState.__scheduleTaskLock = Promise.resolve();
  bgState.injectedTabs.clear();
  makeTask.mockImplementation((activity: any, tabId: number) => ({
    taskId: `synthetic-task-${tabId}-${++taskSequence}`,
    activityId: activity.id,
    activityName: activity.name,
    platform: activity.platform,
    priority: activity.priority,
    tabId,
    state: "pending",
    inputs: activity.inputs,
  }));
  isTimePassed.mockImplementation((time: string) => time === "00:00:00");
});

afterEach(() => {
  bgState.__scheduleTaskLock = Promise.resolve();
  bgState.injectedTabs.clear();
  vi.clearAllMocks();
});

describe("BARO2.1 task-list serialization characterization", () => {
  it("TK-S01/02 holds the lock through persistence and preserves both alarm entries", async () => {
    const fixture = makeFixture({ gateSecondQuery: true, pendingWrites: true });
    const handler = createAlarmsOnAlarmHandler(fixture.services);
    const lockAssignments = [deferred<void>(), deferred<void>()];
    const originalLockDescriptor = Object.getOwnPropertyDescriptor(bgState, "__scheduleTaskLock")!;
    let currentLock = bgState.__scheduleTaskLock;
    let assignmentCount = 0;
    Object.defineProperty(bgState, "__scheduleTaskLock", {
      configurable: true,
      enumerable: originalLockDescriptor.enumerable,
      get: () => currentLock,
      set: (next: Promise<void>) => {
        currentLock = next;
        lockAssignments[assignmentCount++]?.resolve();
      },
    });
    let firstSettled = false;

    const firstHandler = handler({ name: "scheduleTask_activity-1" } as any).then(() => { firstSettled = true; });
    let secondSettled = false;
    let secondHandler: Promise<void> = Promise.resolve();
    try {
      await fixture.whenWriteStarts(0);
      expect(fixture.writes).toHaveLength(1);
      expect(fixture.durable.taskList).toEqual([]);
      expect(firstSettled).toBe(false);

      secondHandler = handler({ name: "scheduleTask_activity-1" } as any).then(() => { secondSettled = true; });
      await fixture.secondQueryStarted;
      fixture.resolveSecondQuery();
      await lockAssignments[1].promise;

      expect(fixture.lockedReads()).toBe(1);
      expect(fixture.safeSendMessage).toHaveBeenCalledOnce();
      expect(fixture.writes).toHaveLength(1);
      expect(secondSettled).toBe(false);

      fixture.writes[0].resolve();
      await firstHandler;
      await fixture.whenWriteStarts(1);
      expect(fixture.lockedReads()).toBe(2);
      expect(fixture.writes[1].taskList).toHaveLength(2);
      expect(fixture.safeSendMessage).toHaveBeenCalledTimes(2);
      expect(secondSettled).toBe(false);

      fixture.writes[1].resolve();
      await secondHandler;

      expect(fixture.durable.taskList).toHaveLength(2);
      expect(fixture.durable.taskList.map((task: any) => task.activityId)).toEqual(["activity-1", "activity-1"]);
      expect(fixture.safeSendMessage).toHaveBeenCalledTimes(2);
    } finally {
      fixture.resolveSecondQuery();
      await fixture.whenWriteStarts(0);
      for (let index = 0; index < 3; index += 1) {
        fixture.writes[index]?.resolve();
        await Promise.resolve();
      }
      await Promise.allSettled([firstHandler, secondHandler]);
      Object.defineProperty(bgState, "__scheduleTaskLock", originalLockDescriptor);
      bgState.__scheduleTaskLock = Promise.resolve();
    }
  });

  it("TK-S03 releases the lock after awaited tab messaging rejects", async () => {
    const fixture = makeFixture({ failMessage: true });
    const handler = createAlarmsOnAlarmHandler(fixture.services);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    await handler({ name: "scheduleTask_activity-1" } as any);
    expect(fixture.safeSendMessage).toHaveBeenCalledOnce();
    await handler({ name: "scheduleTask_activity-1" } as any);
    expect(fixture.safeSendMessage).toHaveBeenCalledTimes(2);
    expect(warning).toHaveBeenCalled();
    warning.mockRestore();
  });

  it("TK-S04 releases the lock after the locked taskList read rejects", async () => {
    const fixture = makeFixture({ failLockedRead: true });
    const handler = createAlarmsOnAlarmHandler(fixture.services);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    await handler({ name: "scheduleTask_activity-1" } as any);
    await handler({ name: "scheduleTask_activity-1" } as any);
    expect(fixture.safeSendMessage).toHaveBeenCalledOnce();
    expect(fixture.getStorageCachedByKeys.mock.calls.filter(([keys]) => keys.length === 1 && keys[0] === "taskList")).toHaveLength(2);
    expect(warning).toHaveBeenCalled();
    warning.mockRestore();
  });

  it("TK-S05 handles write rejection, releases the lock, and permits a later alarm without retry", async () => {
    const fixture = makeFixture({ pendingWrites: true });
    const handler = createAlarmsOnAlarmHandler(fixture.services);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    let firstSettled = false;
    const firstHandler = handler({ name: "scheduleTask_activity-1" } as any).then(() => { firstSettled = true; });
    let secondHandler: Promise<void> | undefined;
    try {
      await fixture.whenWriteStarts(0);
      expect(fixture.writes).toHaveLength(1);
      expect(firstSettled).toBe(false);
      const failure = new Error("synthetic durable write rejection");
      fixture.writes[0].reject(failure);
      await firstHandler;

      expect(firstSettled).toBe(true);
      expect(warning).toHaveBeenCalledWith("[ERROR ALARM] error:", failure);
      expect(fixture.durable.taskList).toEqual([]);
      expect(fixture.safeSendMessage).toHaveBeenCalledOnce();

      // A second event may dispatch once; the rejected first operation is not automatically retried.
      secondHandler = handler({ name: "scheduleTask_activity-1" } as any);
      await fixture.whenWriteStarts(1);
      expect(fixture.safeSendMessage).toHaveBeenCalledTimes(2);
      expect(fixture.writes).toHaveLength(2);
      fixture.writes[1].resolve();
      await secondHandler;
      expect(fixture.durable.taskList).toHaveLength(1);
    } finally {
      for (let index = 0; index < 3; index += 1) {
        fixture.writes[index]?.resolve();
        await Promise.resolve();
      }
      await Promise.allSettled([firstHandler, ...(secondHandler ? [secondHandler] : [])]);
      warning.mockRestore();
    }
  });
});
