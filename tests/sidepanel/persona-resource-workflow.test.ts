import { describe, expect, it, vi } from "vitest";
import {
  applyPersonaResourceSession,
  completePersonaSwitchResourceSetup,
} from "../../entrypoints/sidepanel/application/services/PersonaResourceWorkflow";

describe("persona resource workflow", () => {
  it("orders persona catalog, account proxy and auto-cookie setup", async () => {
    const order: string[] = [];
    const account: any = { account_id: "account-fixture", platform: "facebook", status: "active", cookies: "synthetic-cookie-data" };
    await applyPersonaResourceSession({
      hasExtensionConfig: async () => false,
      getPersonaId: () => "persona-fixture",
      extractPersonaProxy: () => ({}),
      resolvePersonaProxy: async () => { order.push("resolve-persona-proxy"); return { host: "synthetic.invalid" }; },
      persistPersonaProxy: async () => { order.push("persist-persona-proxy"); },
      readAccounts: async (refresh) => { order.push(`read-accounts:${refresh}`); return [account]; },
      getSelectedPlatform: () => "facebook",
      readLoginMode: async () => ({ mode: "auto", account_id: "account-fixture" }),
      isLoginModeSelected: () => true,
      accountsForPlatform: (accounts, platform) => accounts.filter((entry) => entry.platform === platform),
      findAccountProxy: (_accounts, accountId) => ({ accountId }),
      applyEffectiveProxy: async (options) => { order.push(`apply-proxy:${Boolean(options.personaAccountProxy)}`); },
      reapplyPlatformLogin: async () => { order.push("reapply-platform-login"); },
      applyAutoCookies: async (selected) => { order.push(`apply-cookies:${selected.account_id}`); },
    }, { id: "persona-fixture" }, { applyAutoCookies: true });

    expect(order).toEqual([
      "resolve-persona-proxy",
      "persist-persona-proxy",
      "read-accounts:true",
      "apply-proxy:true",
      "apply-cookies:account-fixture",
    ]);
  });

  it("requires initialization acknowledgement before completing the exact switch revision", async () => {
    const order: unknown[] = [];
    const workflow = {
      personaClient: {
        getState: vi.fn(async () => ({ revision: 7 })),
        switch: vi.fn(async (personaId: string, revision: number) => {
          order.push(["switch", personaId, revision]);
          return { resourceSetupPending: true, revision: 8 };
        }),
        completeSwitchResources: vi.fn(async (personaId: string, revision: number) => {
          order.push(["complete", personaId, revision]);
        }),
      },
      initializeAfterLogin: vi.fn(async (_session, _context, requireAcknowledgment) => {
        order.push(["initialize", requireAcknowledgment]);
      }),
      normalizePersonaId: (id: string) => id.trim(),
      clearTransientState: () => { order.push(["clear"]); },
      loadPersona: async (id: string) => ({ id }),
      mirrorPersona: (persona: any, id: string) => { order.push(["mirror", persona.id, id]); },
      applyResources: async (persona: any) => { order.push(["resources", persona.id]); },
      getSession: async () => ({ id: "session-fixture" }),
    };

    await expect(completePersonaSwitchResourceSetup(workflow, " persona-fixture ")).resolves.toBe(true);
    expect(order).toEqual([
      ["switch", "persona-fixture", 7],
      ["clear"],
      ["mirror", "persona-fixture", "persona-fixture"],
      ["resources", "persona-fixture"],
      ["initialize", true],
      ["complete", "persona-fixture", 8],
    ]);
    expect(workflow.personaClient.completeSwitchResources).toHaveBeenCalledWith("persona-fixture", 8);
  });

  it("keeps resources pending when setup or initialization fails", async () => {
    const completeSwitchResources = vi.fn();
    const initializeAfterLogin = vi.fn(async () => { throw new Error("not acknowledged"); });
    const workflow = {
      personaClient: {
        getState: async () => ({ revision: 2 }),
        switch: async () => ({ resourceSetupPending: true, revision: 3 }),
        completeSwitchResources,
      },
      initializeAfterLogin,
      normalizePersonaId: (id: string) => id,
      clearTransientState: vi.fn(),
      loadPersona: async (id: string) => ({ id }),
      mirrorPersona: vi.fn(),
      applyResources: vi.fn(async () => {}),
      getSession: async () => undefined,
    };

    await expect(completePersonaSwitchResourceSetup(workflow, "persona-fixture")).rejects.toThrow("not acknowledged");
    expect(completeSwitchResources).not.toHaveBeenCalled();

    const failedResources = {
      ...workflow,
      initializeAfterLogin: vi.fn(async () => {}),
      applyResources: vi.fn(async () => { throw new Error("resource failure"); }),
    };
    await expect(completePersonaSwitchResourceSetup(failedResources, "persona-fixture")).rejects.toThrow("resource failure");
    expect(completeSwitchResources).not.toHaveBeenCalled();
  });

  it("does not repeat resource setup when Background reports no pending setup", async () => {
    const loadPersona = vi.fn();
    const workflow = {
      personaClient: {
        getState: async () => ({ revision: 4 }),
        switch: async () => ({ resourceSetupPending: false, revision: 5 }),
        completeSwitchResources: vi.fn(),
      },
      initializeAfterLogin: vi.fn(),
      normalizePersonaId: (id: string) => id,
      clearTransientState: vi.fn(),
      loadPersona,
      mirrorPersona: vi.fn(),
      applyResources: vi.fn(),
      getSession: vi.fn(),
    };

    await expect(completePersonaSwitchResourceSetup(workflow, "persona-fixture")).resolves.toBe(false);
    expect(loadPersona).not.toHaveBeenCalled();
    expect(workflow.personaClient.completeSwitchResources).not.toHaveBeenCalled();
  });
});
