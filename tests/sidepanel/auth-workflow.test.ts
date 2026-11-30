import { describe, expect, it, vi } from "vitest";
import { AuthWorkflow } from "../../entrypoints/sidepanel/application/services/AuthWorkflow";
import type { AuthClient, AuthLoginResult } from "../../entrypoints/sidepanel/application/services/AuthClient";

const user = { id: "fixture-user" } as any;
const session: AuthLoginResult = {
  user,
  isApikeySession: false,
  extensionConfig: null,
  configurationUnavailable: false,
};

function makeAuthClient(overrides: Partial<AuthClient> = {}): AuthClient {
  return {
    autoLogin: vi.fn(async () => ({ status: "anonymous" as const })),
    login: vi.fn(async () => session),
    loginByApiKey: vi.fn(async () => session),
    logout: vi.fn(async () => ({ cleared: true as const, snapshotPreserved: false, signoutConfirmed: true })),
    restart: vi.fn(async () => ({ cleared: true as const, snapshotPreserved: true, signoutConfirmed: null })),
    recoverSession: vi.fn(async () => ({ status: "signed_out" as const, snapshotPreserved: false })),
    getState: vi.fn(async () => ({ user, isApikeySession: false })),
    ...overrides,
  } as AuthClient;
}

describe("AuthWorkflow", () => {
  it("distinguishes restored, anonymous and stored-key-authenticated outcomes", async () => {
    const restored = makeAuthClient({ autoLogin: vi.fn(async () => ({ status: "restored" as const, user, isApikeySession: true })) });
    const workflow = new AuthWorkflow(restored);
    const applied = vi.fn(async () => true);
    const restoredSession = vi.fn(async () => {});
    const callbacks = { applyAuthenticatedSession: applied, restoreExistingSession: restoredSession, applyAnonymousState: vi.fn(), finishInitialRestore: vi.fn() };
    await workflow.checkAuthAndRestore("ext", true, callbacks);
    expect(restoredSession).toHaveBeenCalledWith(user, true);
    expect(applied).not.toHaveBeenCalled();

    const anonymous = makeAuthClient();
    const anonymousWorkflow = new AuthWorkflow(anonymous);
    const anonymousState = vi.fn();
    await anonymousWorkflow.checkAuthAndRestore("ext", false, { ...callbacks, applyAnonymousState: anonymousState });
    expect(anonymousState).toHaveBeenCalledOnce();

    const keyed = makeAuthClient({ autoLogin: vi.fn(async () => ({ status: "authenticated" as const, session })) });
    const keyedWorkflow = new AuthWorkflow(keyed);
    const order: string[] = [];
    await keyedWorkflow.checkAuthAndRestore("ext", true, {
      ...callbacks,
      applyAuthenticatedSession: async value => { order.push("apply"); expect(value).toBe(session); keyedWorkflow.markAuthenticated(); return true; },
      finishInitialRestore: () => { order.push("loading-finished"); },
    });
    expect(order).toEqual(["apply", "loading-finished"]);
  });

  it("single-flights restore through setup and releases it after rejection", async () => {
    let resolveLogin!: (value: { status: "authenticated"; session: AuthLoginResult }) => void;
    const response = new Promise<{ status: "authenticated"; session: AuthLoginResult }>(resolve => { resolveLogin = resolve; });
    const autoLogin = vi.fn(() => response);
    const auth = makeAuthClient({ autoLogin: autoLogin as any });
    const workflow = new AuthWorkflow(auth);
    let finishSetup!: (value: boolean) => void;
    let setupStarted!: () => void;
    const setupPending = new Promise<boolean>(resolve => { finishSetup = resolve; });
    const setupHasStarted = new Promise<void>(resolve => { setupStarted = resolve; });
    const setup = vi.fn((_value: AuthLoginResult) => {
      setupStarted();
      return setupPending;
    });
    const callbacks = {
      applyAuthenticatedSession: async (value: AuthLoginResult) => { workflow.markAuthenticated(); return setup(value); },
      restoreExistingSession: vi.fn(async () => {}), applyAnonymousState: vi.fn(), finishInitialRestore: vi.fn(),
    };
    const first = workflow.checkAuthAndRestore("ext", true, callbacks);
    const duplicate = workflow.checkAuthAndRestore("ext", false, callbacks);
    expect(autoLogin).toHaveBeenCalledTimes(1);
    resolveLogin({ status: "authenticated", session });
    await setupHasStarted;
    const duringSetup = workflow.checkAuthAndRestore("ext", false, callbacks);
    expect(autoLogin).toHaveBeenCalledTimes(1);
    expect(setup).toHaveBeenCalledOnce();
    finishSetup(true);
    await Promise.all([first, duplicate, duringSetup]);
    expect(setup).toHaveBeenCalledOnce();
    expect(callbacks.finishInitialRestore).toHaveBeenCalledOnce();
    await workflow.checkAuthAndRestore("ext", false, callbacks);
    expect(autoLogin).toHaveBeenCalledTimes(1);

    const retryingAutoLogin = vi.fn()
      .mockRejectedValueOnce(new Error("synthetic timeout"))
      .mockResolvedValueOnce({ status: "anonymous" });
    const failedWorkflow = new AuthWorkflow(makeAuthClient({ autoLogin: retryingAutoLogin as any }));
    await failedWorkflow.checkAuthAndRestore("ext", false, callbacks);
    await failedWorkflow.checkAuthAndRestore("ext", false, callbacks);
    expect(retryingAutoLogin).toHaveBeenCalledTimes(2);
  });

  it("preserves login boolean/error and authenticated early application after setup rejection", async () => {
    const auth = makeAuthClient();
    const workflow = new AuthWorkflow(auth);
    const setError = vi.fn();
    const appliedUser: string[] = [];
    const result = await workflow.login("name", "password", "ext", {
      clearError: vi.fn(),
      setError,
      applyAuthenticatedSession: async () => {
        workflow.markAuthenticated();
        appliedUser.push("set-user-before-setup");
        throw new Error("post-auth setup failed");
      },
    });
    expect(result).toBe(false);
    expect(appliedUser).toEqual(["set-user-before-setup"]);
    expect(setError).toHaveBeenCalledWith("post-auth setup failed");
    expect(workflow.canHandleAuthExpired()).toBe(true);

    const missing = await workflow.login("", "", "ext", { clearError: vi.fn(), setError, applyAuthenticatedSession: vi.fn() });
    expect(missing).toBe(false);
    expect(setError).toHaveBeenLastCalledWith("Username and password are required");

    const rejectingAuth = makeAuthClient({ login: vi.fn().mockRejectedValueOnce(new Error("Authentication request timed out")) as any });
    const rejectingWorkflow = new AuthWorkflow(rejectingAuth);
    const failed = await rejectingWorkflow.login("name", "password", "ext", {
      clearError: vi.fn(), setError, applyAuthenticatedSession: vi.fn(),
    });
    expect(failed).toBe(false);
    expect(setError).toHaveBeenLastCalledWith("Authentication request timed out");
    await expect(rejectingWorkflow.login("name", "password", "ext", {
      clearError: vi.fn(), setError, applyAuthenticatedSession: vi.fn(async () => true),
    })).resolves.toBe(true);
  });

  it("keeps end-session acknowledgment and remote signout warning semantics", async () => {
    const auth = makeAuthClient({ logout: vi.fn(async () => ({ cleared: true as const, snapshotPreserved: false, signoutConfirmed: false })) });
    const workflow = new AuthWorkflow(auth);
    workflow.markAuthenticated();
    const reset = vi.fn(() => workflow.markSignedOut());
    const warn = vi.fn();
    const callbacks = { resetSignedOutUi: reset, clearError: vi.fn(), setError: vi.fn(), errorMessage: "logout failed", warnRemoteSignoutFailure: warn };
    await workflow.endSession("logout", "ext", callbacks);
    expect(reset).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    expect(workflow.canHandleAuthExpired()).toBe(false);

    const failed = new AuthWorkflow(makeAuthClient({ restart: vi.fn().mockRejectedValue(new Error("cleanup failed")) as any }));
    const failedReset = vi.fn();
    const failedError = vi.fn();
    await failed.endSession("restart", "ext", { ...callbacks, resetSignedOutUi: failedReset, setError: failedError });
    expect(failedReset).not.toHaveBeenCalled();
    expect(failedError).toHaveBeenCalledWith("cleanup failed");

    const restarted = new AuthWorkflow(makeAuthClient());
    const restartReset = vi.fn();
    await restarted.endSession("restart", "ext", {
      ...callbacks, resetSignedOutUi: restartReset,
    });
    expect(restartReset).toHaveBeenCalledOnce();
  });

  it("reconciles Background state without another sign-in and clears recovery guards", async () => {
    const auth = makeAuthClient({ getState: vi.fn(async () => ({ user: null, isApikeySession: false })) });
    const workflow = new AuthWorkflow(auth);
    const reset = vi.fn(() => workflow.markSignedOut());
    const navigate = vi.fn();
    await workflow.reconcileRecoveredState(true, {
      readState: () => auth.getState(), applyState: vi.fn(), resetSignedOutUi: reset,
      navigateToLogin: navigate, setError: vi.fn(),
    });
    expect(reset).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledOnce();
    expect(auth.login).not.toHaveBeenCalled();
    expect(workflow.canHandleAuthExpired()).toBe(false);
  });

  it("guards expired-session recovery and releases persona-switch coordination on failure", async () => {
    const auth = makeAuthClient({ recoverSession: vi.fn(async () => ({ status: "recovered" as const, session })) });
    const workflow = new AuthWorkflow(auth);
    expect(workflow.canHandleAuthExpired()).toBe(false);
    workflow.markAuthenticated();
    const setup = vi.fn(async () => true);
    await workflow.handleSessionExpired("ext", true, { applyAuthenticatedSession: setup, resetSignedOutUi: vi.fn(), navigateToLogin: vi.fn(), setError: vi.fn() });
    expect(auth.recoverSession).toHaveBeenCalledWith("ext", true);
    expect(setup).toHaveBeenCalledWith(session);

    const busy = await workflow.runPersonaSwitch(async () => 1, 0, () => -1);
    expect(busy).toBe(1);
    expect(workflow.isPersonaSwitchInFlight).toBe(false);
    const failed = await workflow.runPersonaSwitch(async () => { throw new Error("persona failed"); }, 0, () => -1);
    expect(failed).toBe(-1);
    expect(workflow.isPersonaSwitchInFlight).toBe(false);

    let finishSwitch!: () => void;
    const pendingSwitch = workflow.runPersonaSwitch(() => new Promise<number>(resolve => { finishSwitch = () => resolve(1); }), 0, () => -1);
    expect(workflow.isPersonaSwitchInFlight).toBe(true);
    expect(workflow.canHandleAuthExpired()).toBe(false);
    const setError = vi.fn();
    await expect(workflow.login("name", "password", "ext", {
      clearError: vi.fn(), setError, applyAuthenticatedSession: vi.fn(async () => true),
    })).resolves.toBe(false);
    expect(auth.login).not.toHaveBeenCalled();
    expect(setError).toHaveBeenCalledWith("Authentication in progress. Please try again.");
    finishSwitch();
    await pendingSwitch;
    expect(workflow.isPersonaSwitchInFlight).toBe(false);

    const signedOut = new AuthWorkflow(makeAuthClient({ recoverSession: vi.fn(async () => ({ status: "signed_out" as const, snapshotPreserved: true })) }));
    signedOut.markAuthenticated();
    const reset = vi.fn(() => signedOut.markSignedOut());
    const navigate = vi.fn();
    await signedOut.handleSessionExpired("ext", false, {
      applyAuthenticatedSession: vi.fn(async () => true), resetSignedOutUi: reset,
      navigateToLogin: navigate, setError: vi.fn(),
    });
    expect(reset).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledOnce();

    const failedRecovery = new AuthWorkflow(makeAuthClient({ recoverSession: vi.fn().mockRejectedValue(new Error("offline")) as any }));
    failedRecovery.markAuthenticated();
    const recoveryError = vi.fn();
    await failedRecovery.handleSessionExpired("ext", false, {
      applyAuthenticatedSession: vi.fn(async () => true), resetSignedOutUi: vi.fn(),
      navigateToLogin: vi.fn(), setError: recoveryError,
    });
    expect(recoveryError).toHaveBeenCalledWith("Session recovery failed. Please try again.");
    expect(failedRecovery.canHandleAuthExpired()).toBe(true);
  });
});
