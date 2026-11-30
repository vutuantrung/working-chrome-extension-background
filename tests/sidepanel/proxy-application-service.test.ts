import { describe, expect, it, vi } from "vitest";
import { applyEffectiveProxy, type ProxyApplicationDependencies } from "../../entrypoints/sidepanel/application/services/ProxyApplicationService";

const baseDependencies = (overrides: Partial<ProxyApplicationDependencies> = {}) => {
  const order: string[] = [];
  let extensionProxy: unknown = { active: true, host: "config.synthetic.invalid", port: "8080" };
  let personaProxy: unknown = { active: true, host: "persona.synthetic.invalid", port: "8081" };
  let loginMode: any = { mode: "manual" };
  let hasExtensionConfig = false;
  const values = {
    setSources: (next: { extension?: unknown; persona?: unknown; loginMode?: unknown; hasExtensionConfig?: boolean }) => {
      if ("extension" in next) extensionProxy = next.extension;
      if ("persona" in next) personaProxy = next.persona;
      if ("loginMode" in next) loginMode = next.loginMode;
      if ("hasExtensionConfig" in next) hasExtensionConfig = next.hasExtensionConfig!;
    },
  };
  const dependencies: ProxyApplicationDependencies = {
    readHasExtensionConfig: async () => { order.push("read-config-mode"); return hasExtensionConfig; },
    readExtensionProxy: async () => { order.push("read-extension-proxy"); return extensionProxy; },
    readPersonaProxy: async () => { order.push("read-persona-proxy"); return personaProxy; },
    readLoginMode: async () => { order.push("read-login-mode"); return loginMode; },
    getSelectedPlatform: () => "facebook",
    readAccounts: async () => [],
    accountsForPlatform: (accounts, platform) => accounts.filter((account) => account.platform === platform),
    findPersonaAccountProxy: () => undefined,
    findExtensionAccountProxy: () => undefined,
    persistActiveProxy: async () => { order.push("persist-active-proxy"); },
    setProxy: async (_proxy, requireAcknowledgment) => { order.push(`set-proxy:${requireAcknowledgment}`); },
    requireAcknowledgment: () => false,
    ...overrides,
  };
  return { dependencies, order, values };
};

describe("proxy application service", () => {
  it("reads selected source, resolves account precedence and writes the mirror before the command", async () => {
    const accountProxy = { active: true, host: "account.synthetic.invalid", port: "8082" };
    const { dependencies, order, values } = baseDependencies({
      readAccounts: async () => [{ account_id: "account-fixture", platform: "facebook", status: "active", proxy: accountProxy } as any],
      findPersonaAccountProxy: (accounts, accountId) => {
        expect(accountId).toBe("account-fixture");
        return accounts[0].proxy;
      },
      persistActiveProxy: async (proxy) => { order.push(`persist:${proxy.host}`); },
      setProxy: async (proxy, required) => { order.push(`command:${proxy.host}:${required}`); },
    });
    values.setSources({ loginMode: { mode: "auto", account_id: "account-fixture" } });

    await applyEffectiveProxy(dependencies);

    expect(order).toEqual([
      "read-config-mode", "read-extension-proxy", "read-persona-proxy", "read-login-mode",
      "persist:account.synthetic.invalid", "command:account.synthetic.invalid:false",
    ]);
  });

  it("preserves required versus best-effort acknowledgement and propagates required failure after mirror", async () => {
    const persistActiveProxy = vi.fn(async () => {});
    const setProxy = vi.fn(async (_proxy: unknown, required: boolean) => {
      if (required) throw new Error("proxy setup not acknowledged");
    });
    const { dependencies } = baseDependencies({ persistActiveProxy, setProxy });

    await expect(applyEffectiveProxy(dependencies)).resolves.toBeUndefined();
    dependencies.requireAcknowledgment = () => true;
    await expect(applyEffectiveProxy(dependencies)).rejects.toThrow("proxy setup not acknowledged");
    expect(persistActiveProxy).toHaveBeenCalledTimes(2);
    expect(setProxy.mock.calls.map((call) => call[1])).toEqual([false, true]);
  });

  it("characterizes independent operations completing in their own read/write order", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let extensionReads = 0;
    const order: string[] = [];
    const dependencies = baseDependencies({
      readExtensionProxy: async () => {
        extensionReads += 1;
        const current = extensionReads;
        order.push(`read:${current}`);
        if (current === 1) await firstGate;
        return { active: true, host: `proxy-${current}.synthetic.invalid`, port: "8080" };
      },
      persistActiveProxy: async (proxy) => { order.push(`mirror:${proxy.host}`); },
      setProxy: async (proxy) => { order.push(`command:${proxy.host}`); },
    }).dependencies;
    dependencies.readHasExtensionConfig = async () => true;

    const first = applyEffectiveProxy(dependencies);
    await Promise.resolve();
    await Promise.resolve();
    const second = applyEffectiveProxy(dependencies);
    await second;
    releaseFirst();
    await first;

    expect(order.filter((entry) => entry.startsWith("mirror:") || entry.startsWith("command:"))).toEqual([
      "mirror:proxy-2.synthetic.invalid", "command:proxy-2.synthetic.invalid",
      "mirror:proxy-1.synthetic.invalid", "command:proxy-1.synthetic.invalid",
    ]);
  });
});
