import type {
  AuthClient,
  AuthLoginResult,
  RecoveryResult,
} from "./AuthClient";
import type { User } from "../../types/types";

export type AuthWorkflowCallbacks = {
  applyAuthenticatedSession: (session: AuthLoginResult) => Promise<boolean>;
  restoreExistingSession: (user: User, isApikeySession: boolean) => Promise<void>;
  applyAnonymousState: () => void;
  finishInitialRestore: () => void;
  warnInitialRestoreFailure?: () => void;
};

/** Coordinates Side Panel auth requests without owning React or durable session state. */
export class AuthWorkflow {
  private autoAuthInFlight: Promise<void> | null = null;
  private manualLoginInFlight = false;
  private sessionEndInFlight = false;
  private recoveryInFlight = false;
  private personaSwitchInFlight = false;
  private authenticated = false;

  constructor(private readonly authClient: AuthClient) {}

  markAuthenticated(): void { this.authenticated = true; }
  markSignedOut(): void { this.authenticated = false; }
  get isPersonaSwitchInFlight(): boolean { return this.personaSwitchInFlight; }

  canHandleAuthExpired(): boolean {
    return this.authenticated && !this.autoAuthInFlight && !this.manualLoginInFlight &&
      !this.sessionEndInFlight && !this.recoveryInFlight && !this.personaSwitchInFlight;
  }

  checkAuthAndRestore(
    extensionId: string,
    initial: boolean,
    callbacks: AuthWorkflowCallbacks,
  ): Promise<void> {
    if (this.autoAuthInFlight) return this.autoAuthInFlight;
    if (this.authenticated || this.manualLoginInFlight || this.sessionEndInFlight ||
        this.recoveryInFlight || this.personaSwitchInFlight) {
      if (initial) callbacks.finishInitialRestore();
      return Promise.resolve();
    }

    const run = async () => {
      try {
        const result = await this.authClient.autoLogin(extensionId);
        switch (result.status) {
          case "authenticated":
            await callbacks.applyAuthenticatedSession(result.session);
            break;
          case "restored":
            await callbacks.restoreExistingSession(result.user, result.isApikeySession);
            break;
          case "anonymous":
            callbacks.applyAnonymousState();
            break;
          default:
            throw new Error("Invalid automatic authentication response");
        }
      } catch {
        // Keep the login form available; a later event or poll may retry.
        if (initial) callbacks.warnInitialRestoreFailure?.();
      } finally {
        if (initial) callbacks.finishInitialRestore();
      }
    };
    const pending = run().finally(() => {
      if (this.autoAuthInFlight === pending) this.autoAuthInFlight = null;
    });
    this.autoAuthInFlight = pending;
    return pending;
  }

  async login(
    username: string,
    password: string,
    extensionId: string,
    callbacks: {
      applyAuthenticatedSession: (session: AuthLoginResult) => Promise<boolean>;
      clearError: () => void;
      setError: (message: string) => void;
    },
  ): Promise<boolean> {
    if (this.autoAuthInFlight || this.manualLoginInFlight || this.sessionEndInFlight ||
        this.recoveryInFlight || this.personaSwitchInFlight) {
      callbacks.setError("Authentication in progress. Please try again.");
      return false;
    }
    this.manualLoginInFlight = true;
    callbacks.clearError();
    try {
      if (username && password) {
        const response = await this.authClient.login(username, password, extensionId);
        return await callbacks.applyAuthenticatedSession(response);
      }
      callbacks.setError("Username and password are required");
      return false;
    } catch (error) {
      callbacks.setError((error as { message?: string } | null)?.message || "Login failed");
      return false;
    } finally {
      this.manualLoginInFlight = false;
    }
  }

  async endSession(
    mode: "logout" | "restart",
    extensionId: string,
    callbacks: {
      resetSignedOutUi: () => void;
      clearError: () => void;
      setError: (message: string) => void;
      errorMessage: string;
      warnRemoteSignoutFailure: () => void;
    },
  ): Promise<void> {
    if (this.sessionEndInFlight || this.recoveryInFlight || this.personaSwitchInFlight) return;
    if (this.autoAuthInFlight || this.manualLoginInFlight) {
      callbacks.setError("Authentication in progress. Please try again.");
      return;
    }

    this.sessionEndInFlight = true;
    callbacks.clearError();
    try {
      const result = mode === "logout"
        ? await this.authClient.logout(extensionId)
        : await this.authClient.restart(extensionId);
      callbacks.resetSignedOutUi();
      if (result.signoutConfirmed === false) callbacks.warnRemoteSignoutFailure();
    } catch (error) {
      callbacks.setError((error as { message?: string } | null)?.message || callbacks.errorMessage);
    } finally {
      this.sessionEndInFlight = false;
    }
  }

  async reconcileRecoveredState(
    success: boolean,
    callbacks: {
      readState: () => ReturnType<AuthClient["getState"]>;
      applyState: (user: User, isApikeySession: boolean) => void;
      resetSignedOutUi: () => void;
      navigateToLogin: () => void;
      setError: (message: string) => void;
    },
  ): Promise<void> {
    if (this.recoveryInFlight || this.sessionEndInFlight ||
        this.autoAuthInFlight || this.manualLoginInFlight) return;
    this.recoveryInFlight = true;
    try {
      const state = await callbacks.readState();
      if (!state.user) {
        callbacks.resetSignedOutUi();
        callbacks.navigateToLogin();
      } else {
        this.markAuthenticated();
        callbacks.applyState(state.user, state.isApikeySession);
      }
      if (!success) callbacks.setError("Session recovery failed. Please try again.");
    } catch {
      callbacks.setError("Unable to synchronize authentication state.");
    } finally {
      this.recoveryInFlight = false;
    }
  }

  async handleSessionExpired(
    extensionId: string,
    allowLegacyCredentials: boolean,
    callbacks: {
      applyAuthenticatedSession: (session: AuthLoginResult) => Promise<boolean>;
      resetSignedOutUi: () => void;
      navigateToLogin: () => void;
      setError: (message: string) => void;
    },
  ): Promise<void> {
    if (!this.authenticated || this.recoveryInFlight || this.sessionEndInFlight ||
        this.autoAuthInFlight || this.manualLoginInFlight) return;

    this.recoveryInFlight = true;
    try {
      const result: RecoveryResult = await this.authClient.recoverSession(extensionId, allowLegacyCredentials);
      if (result.status === "recovered") {
        await callbacks.applyAuthenticatedSession(result.session);
      } else {
        callbacks.resetSignedOutUi();
        callbacks.navigateToLogin();
      }
    } catch {
      callbacks.setError("Session recovery failed. Please try again.");
    } finally {
      this.recoveryInFlight = false;
    }
  }

  async runPersonaSwitch<T>(
    operation: () => Promise<T>,
    busyResult: T,
    failureResult: (error: unknown) => T,
  ): Promise<T> {
    if (this.personaSwitchInFlight || this.sessionEndInFlight || this.recoveryInFlight ||
        this.autoAuthInFlight || this.manualLoginInFlight) return busyResult;
    this.personaSwitchInFlight = true;
    try {
      return await operation();
    } catch (error) {
      return failureResult(error);
    } finally {
      this.personaSwitchInFlight = false;
    }
  }
}
