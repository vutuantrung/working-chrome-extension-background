import { afterEach, describe, expect, it, vi } from "vitest";
import { onProxyErrorHandlerInternal } from "../../entrypoints/background/handlers/extension/proxyHandler";

describe("proxy error health event handling", () => {
  afterEach(() => vi.restoreAllMocks());

  it("accepts the first fixed-server event and throttles subsequent events", () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    let lastWriteAt = 0;
    const record = vi.fn(async () => undefined);
    const proxy = {
      getLastProxyErrorWriteAt: () => lastWriteAt,
      setLastProxyErrorWriteAt: (time: number) => { lastWriteAt = time; },
      getProxySettings: () => ({ get: (_details: unknown, callback: (details: unknown) => void) => callback({
        value: { mode: "fixed_servers", rules: { proxyForHttp: { host: "proxy.synthetic.invalid", port: 8080 } } },
        levelOfControl: "controlled_by_this_extension",
      }) }),
      getProxyHealthGeneration: () => 7,
      getProxyHealthObservationToken: () => ({ generation: 7, epoch: 1, actualRevision: 3 }),
      recordProxyHealthErrorEvent: record,
      storeProxyData: vi.fn(),
    };
    const services = { proxy } as any;

    onProxyErrorHandlerInternal(services, { error: "synthetic-only-error" });
    onProxyErrorHandlerInternal(services, { error: "synthetic-only-error" });

    expect(lastWriteAt).toBe(now);
    expect(record).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      value: expect.objectContaining({ mode: "fixed_servers" }),
    }), 7, { generation: 7, epoch: 1, actualRevision: 3 });
    expect(proxy.storeProxyData).toHaveBeenCalledOnce();
  });

  it("does not classify a non-fixed actual mode as a proxy health error", () => {
    const record = vi.fn();
    const proxy = {
      getLastProxyErrorWriteAt: () => 0,
      setLastProxyErrorWriteAt: vi.fn(),
      getProxySettings: () => ({ get: (_details: unknown, callback: (details: unknown) => void) => callback({ value: { mode: "system" } }) }),
      getProxyHealthGeneration: () => 2,
      getProxyHealthObservationToken: () => ({ generation: 2, epoch: 1, actualRevision: 1 }),
      recordProxyHealthErrorEvent: record,
      storeProxyData: vi.fn(),
    };
    onProxyErrorHandlerInternal({ proxy } as any, { error: "synthetic-only-error" });
    expect(record).not.toHaveBeenCalled();
    expect(proxy.storeProxyData).not.toHaveBeenCalled();
  });
});
