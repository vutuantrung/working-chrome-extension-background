import type { ProxyHealthControl, ProxyHealthSnapshotV1 } from "../../shared/proxy-health-contracts";
import { createUnknownProxyHealthSnapshot, isProxyHealthSnapshotV1 } from "../../shared/proxy-health-contracts";
import type { StorageService } from "./storage.services";

const KEY = "proxyHealthV2";
const ACTUAL_TTL_MS = 120_000;
const CONNECTIVITY_TTL_MS = 120_000;

export type ProxyHealthOperationKind = "apply" | "clear" | "not_applied";
export interface ProxyHealthOperationToken { id: number; generation: number }
export interface ProxyHealthObservationToken { generation: number; epoch: number; actualRevision: number }

interface PendingHealthOperation {
  token: ProxyHealthOperationToken;
  kind: ProxyHealthOperationKind;
  signature: string;
  endpoints: Array<{ host: string; port: number }>;
  result?: "succeeded" | "failed" | "not_applied";
}

function currentTimeIsValid(now: number, observedAt: number | undefined): boolean {
  return observedAt !== undefined && Number.isFinite(observedAt) && observedAt >= 0 && now >= observedAt;
}

function modeOf(value: any): ProxyHealthSnapshotV1["actual"]["mode"] {
  if (!value || typeof value !== "object" || typeof value.mode !== "string") return "unknown";
  if (value.mode === "system" || value.mode === "fixed_servers") return value.mode;
  return "other";
}

function controlOf(value: unknown): ProxyHealthControl {
  switch (value) {
    case "controlled_by_this_extension": return "controlled_by_extension";
    case "controllable_by_this_extension": return "controllable";
    case "controlled_by_other_extensions": return "controlled_elsewhere";
    case "not_controllable": return "not_controllable";
    default: return "unknown";
  }
}

/** Background-only bounded V2 projection coordinator; legacy proxyHealth stays independent. */
export class ProxyHealthCoordinator {
  private snapshot = createUnknownProxyHealthSnapshot();
  private epoch = 0;
  private generation = 0;
  private checkSequence = 0;
  private actualRevision = 0;
  private publication = Promise.resolve();
  private initialization?: Promise<void>;
  private storageAvailable = true;
  private coordinationTrusted = true;
  private desiredEndpoints: Array<{ host: string; port: number }> = [];
  private connectivityFailures = 0;
  private nextOperationId = 0;
  private pendingOperations = new Map<number, PendingHealthOperation>();
  private intentConflict = false;
  private recoveryWave?: { signature: string; operationIds: Set<number>; failed: boolean };
  private recoveryCandidate?: PendingHealthOperation;
  private trackingOverflow = false;

  constructor(private readonly storage: StorageService) { }

  private enqueuePublication(next: ProxyHealthSnapshotV1): Promise<void> {
    this.snapshot = { ...next, revision: Math.max(this.snapshot.revision + 1, next.revision), publishedAt: Date.now() };
    const candidate = this.snapshot;
    this.publication = this.publication.then(async () => {
      // Skip queued snapshots superseded before their write begins.
      if (candidate.revision !== this.snapshot.revision) return;
      try {
        await this.storage.setStorageCached({ proxyHealthV2: candidate });
        this.storageAvailable = true;
      } catch {
        this.storageAvailable = false;
        this.coordinationTrusted = false;
      }
    });
    return this.publication;
  }

  initialize(): Promise<void> {
    if (this.initialization) return this.initialization;
    this.initialization = this.hydrate();
    return this.initialization;
  }

  private async hydrate(): Promise<void> {
    try {
      const { proxyHealthV2 } = await this.storage.getStorageByKeys([KEY]);
      const prior = isProxyHealthSnapshotV1(proxyHealthV2) ? proxyHealthV2 : undefined;
      if (proxyHealthV2 !== undefined && !prior) this.coordinationTrusted = false;
      this.epoch = (prior?.workerEpoch ?? 0) + 1;
      this.generation = prior?.desired.generation ?? 0;
      this.intentConflict = prior?.desired.reason === "intent_conflict" || prior?.desired.command === "pending";
      this.snapshot = createUnknownProxyHealthSnapshot(this.epoch, (prior?.revision ?? 0) + 1);
      this.snapshot.desired.generation = this.generation;
      this.snapshot.desired.reason = this.intentConflict ? "intent_conflict" : prior ? "intent_unknown" : "legacy_unverified";
      if (prior) {
        this.snapshot.desired = {
          ...prior.desired, requirement: "unknown", configuration: "unknown", command: "unknown",
          reason: this.intentConflict ? "intent_conflict" : "intent_unknown",
        };
        this.snapshot.actual = { ...prior.actual, mode: "unknown", control: "unknown", match: "unknown", observedAt: undefined, reason: "settings_unavailable" };
        this.snapshot.connectivity = { state: "unknown", reason: "startup_unobserved" };
      }
    } catch {
      this.storageAvailable = false;
      this.coordinationTrusted = false;
      this.epoch += 1;
      this.snapshot = createUnknownProxyHealthSnapshot(this.epoch);
      this.snapshot.connectivity.reason = "storage_unavailable";
    }
    await this.enqueuePublication(this.snapshot);
  }

  private endpoint(host?: string, port?: number | string) {
    const normalizedHost = typeof host === "string" ? host.trim() : "";
    const normalizedPort = typeof port === "number" ? port : typeof port === "string" ? Number.parseInt(port.trim(), 10) : NaN;
    return normalizedHost && Number.isInteger(normalizedPort) && normalizedPort > 0 && normalizedPort <= 65535
      ? { host: normalizedHost.toLowerCase(), port: normalizedPort }
      : undefined;
  }

  async beginIntent(host?: string, port?: number | string, additionalEndpoints: Array<{ host: string; port: number }> = []): Promise<number> {
    await this.initialize();
    this.generation += 1;
    this.connectivityFailures = 0;
    const primary = this.endpoint(host, port);
    this.desiredEndpoints = [primary, ...additionalEndpoints.map(endpoint => this.endpoint(endpoint.host, endpoint.port))]
      .filter(Boolean) as Array<{ host: string; port: number }>;
    this.actualRevision += 1;
    const required = this.desiredEndpoints.length > 0 && this.coordinationTrusted;
    const next: ProxyHealthSnapshotV1 = {
      ...this.snapshot,
      desired: {
        requirement: this.coordinationTrusted ? (required ? "required" : "not_required") : "unknown",
        configuration: this.coordinationTrusted ? (required ? "configured" : "unconfigured") : "unknown",
        generation: this.generation,
        command: "pending",
        commandAt: Date.now(),
        reason: this.coordinationTrusted ? "intent_observed" : "intent_unknown",
      },
      actual: { mode: "unknown", control: "unknown", match: "unknown", reason: "settings_changed" },
      connectivity: { state: "unknown", reason: "apply_pending" },
    };
    await this.enqueuePublication(next);
    return this.generation;
  }

  private normalizeOperationEndpoints(host?: string, port?: number | string, additionalEndpoints: Array<{ host: string; port: number }> = []) {
    const primary = this.endpoint(host, port);
    const endpoints = [primary, ...additionalEndpoints.map(endpoint => this.endpoint(endpoint.host, endpoint.port))]
      .filter(Boolean) as Array<{ host: string; port: number }>;
    return [...new Map(endpoints.map(endpoint => [`${endpoint.host}:${endpoint.port}`, endpoint])).values()];
  }

  private signatureFor(kind: ProxyHealthOperationKind, endpoints: Array<{ host: string; port: number }>, semantics: string): string {
    // This private comparison key never enters storage, logs, or UI. Operation kind is
    // part of equality so an apply and clear are never treated as equivalent.
    return `${kind}:${semantics}:${endpoints.map(endpoint => `${endpoint.host}:${endpoint.port}`).sort().join(",")}`;
  }

  async beginOperation(
    kind: ProxyHealthOperationKind,
    host?: string,
    port?: number | string,
    additionalEndpoints: Array<{ host: string; port: number }> = [],
    semantics = "default",
  ): Promise<ProxyHealthOperationToken> {
    await this.initialize();
    const endpoints = this.normalizeOperationEndpoints(host, port, additionalEndpoints);
    const signature = this.signatureFor(kind, endpoints, semantics);
    const token = { id: ++this.nextOperationId, generation: ++this.generation };
    if (this.pendingOperations.size >= 32) {
      // Once one active operation cannot be tracked, later completion cannot prove
      // that mutation overlap ended. Keep memory bounded and remain unknown this worker.
      this.trackingOverflow = true;
      this.intentConflict = true;
      this.recoveryWave = undefined;
      this.desiredEndpoints = [];
      this.actualRevision += 1;
      await this.enqueuePublication({
        ...this.snapshot,
        desired: { requirement: "unknown", configuration: "unknown", generation: token.generation, command: "pending", commandAt: Date.now(), reason: "intent_conflict" },
        actual: { mode: "unknown", control: "unknown", match: "unknown", reason: "settings_changed" },
        connectivity: { state: "unknown", reason: "stale_result_discarded" },
      });
      return token;
    }
    const operation: PendingHealthOperation = { token, kind, signature, endpoints };
    this.pendingOperations.set(token.id, operation);
    this.connectivityFailures = 0;
    this.actualRevision += 1;

    const active = [...this.pendingOperations.values()].filter(item => item.token.id !== token.id);
    if (this.intentConflict) {
      if (this.recoveryWave) {
        if (kind !== "not_applied" && signature === this.recoveryWave.signature) {
          this.recoveryWave.operationIds.add(token.id);
        } else {
          this.recoveryWave = undefined;
        }
      } else if (active.length === 0 && kind !== "not_applied" && this.coordinationTrusted && !this.trackingOverflow) {
        this.recoveryWave = { signature, operationIds: new Set([token.id]), failed: false };
        this.recoveryCandidate = undefined;
      }
    } else if (active.some(item => item.kind === "not_applied" || kind === "not_applied" || item.signature !== signature)) {
      this.intentConflict = true;
      this.recoveryWave = undefined;
    }

    if (this.intentConflict || !this.coordinationTrusted || kind === "not_applied") {
      this.desiredEndpoints = [];
      this.snapshot = {
        ...this.snapshot,
        desired: {
          requirement: "unknown", configuration: "unknown", generation: token.generation,
          command: "pending", commandAt: Date.now(), reason: this.intentConflict ? "intent_conflict" : "intent_unknown",
        },
        actual: { mode: "unknown", control: "unknown", match: "unknown", reason: "settings_changed" },
        connectivity: { state: "unknown", reason: this.intentConflict ? "stale_result_discarded" : "command_not_applied" },
      };
    } else {
      this.desiredEndpoints = endpoints;
      this.snapshot = {
        ...this.snapshot,
        desired: {
          requirement: endpoints.length > 0 ? "required" : "not_required",
          configuration: endpoints.length > 0 ? "configured" : "unconfigured",
          generation: token.generation, command: "pending", commandAt: Date.now(), reason: "intent_observed",
        },
        actual: { mode: "unknown", control: "unknown", match: "unknown", reason: "settings_changed" },
        connectivity: { state: "unknown", reason: "apply_pending" },
      };
    }
    await this.enqueuePublication(this.snapshot);
    return token;
  }

  private async tryCompleteRecoveryWave(): Promise<void> {
    const wave = this.recoveryWave;
    if (!wave || this.pendingOperations.size !== 0) return;
    // Completed operations have already been removed; their outcomes are stored on
    // the wave as they settle. Only a wholly successful, same-semantics wave recovers.
    if (wave.failed || wave.operationIds.size === 0) {
      this.recoveryWave = undefined;
      return;
    }
    const latest = this.recoveryCandidate;
    if (!latest || latest.signature !== wave.signature || latest.result !== "succeeded" || !this.coordinationTrusted) {
      this.recoveryWave = undefined;
      return;
    }
    this.intentConflict = false;
    this.recoveryWave = undefined;
    this.desiredEndpoints = latest.endpoints;
    this.actualRevision += 1;
    this.snapshot = {
      ...this.snapshot,
      desired: {
        requirement: latest.endpoints.length ? "required" : "not_required",
        configuration: latest.endpoints.length ? "configured" : "unconfigured",
        generation: latest.token.generation, command: "succeeded", commandAt: Date.now(), reason: "intent_observed",
      },
      actual: { mode: "unknown", control: "unknown", match: "unknown", reason: "settings_changed" },
      connectivity: { state: "unknown", reason: "stale_result_discarded" },
    };
    await this.enqueuePublication(this.snapshot);
  }

  async completeOperation(token: ProxyHealthOperationToken, result: "succeeded" | "failed" | "not_applied"): Promise<void> {
    const operation = this.pendingOperations.get(token.id);
    if (!operation || operation.token.generation !== token.generation) return;
    operation.result = result;
    this.pendingOperations.delete(token.id);
    this.actualRevision += 1;
    this.snapshot = {
      ...this.snapshot,
      actual: { mode: "unknown", control: "unknown", match: "unknown", reason: "settings_changed" },
      connectivity: { state: "unknown", reason: "stale_result_discarded" },
    };
    if (this.recoveryWave?.operationIds.has(token.id)) {
      if (result !== "succeeded") this.recoveryWave.failed = true;
      if (!this.recoveryCandidate || operation.token.generation > this.recoveryCandidate.token.generation) {
        this.recoveryCandidate = operation;
      }
    }
    if (this.isCurrent(token.generation)) {
      if (this.intentConflict || !this.coordinationTrusted || result === "not_applied") {
        await this.enqueuePublication({
          ...this.snapshot,
          desired: { ...this.snapshot.desired, requirement: "unknown", configuration: "unknown", command: result, commandAt: Date.now(), reason: this.intentConflict ? "intent_conflict" : "intent_unknown" },
          actual: { mode: "unknown", control: "unknown", match: "unknown", reason: "settings_changed" },
          connectivity: { state: "unknown", reason: this.intentConflict ? "stale_result_discarded" : "command_not_applied" },
        });
      } else {
        await this.commandResult(token.generation, result);
      }
    }
    await this.tryCompleteRecoveryWave();
  }

  captureObservationToken(generation = this.generation): ProxyHealthObservationToken {
    return { generation, epoch: this.epoch, actualRevision: this.actualRevision };
  }

  hasIntentConflict(): boolean { return this.intentConflict; }

  async beginNoop(): Promise<number> {
    await this.initialize();
    this.generation += 1;
    this.actualRevision += 1;
    this.desiredEndpoints = [];
    const generation = this.generation;
    await this.enqueuePublication({
      ...this.snapshot,
      desired: { requirement: "unknown", configuration: "unknown", generation, command: "pending", commandAt: Date.now(), reason: "intent_unknown" },
      actual: { mode: "unknown", control: "unknown", match: "unknown", reason: "settings_changed" },
      connectivity: { state: "unknown", reason: "command_not_applied" },
    });
    return generation;
  }

  async commandResult(generation: number, result: "succeeded" | "failed" | "not_applied"): Promise<void> {
    if (!this.isCurrent(generation)) return;
    const commandAt = Date.now();
    await this.enqueuePublication({
      ...this.snapshot,
      desired: { ...this.snapshot.desired, command: result, commandAt },
      connectivity: result === "not_applied"
        ? { state: "unknown", reason: "command_not_applied" }
        : result === "failed"
          ? { state: "unknown", reason: "command_failed" }
          : { ...this.snapshot.connectivity, reason: "command_acknowledged" },
    });
  }

  private isCurrent(generation: number, check?: number, epoch = this.epoch, actualRevision = this.actualRevision): boolean {
    return generation === this.generation && epoch === this.epoch && actualRevision === this.actualRevision &&
      (check === undefined || check === this.checkSequence);
  }

  async observeSettings(details: any, generation = this.generation, token?: ProxyHealthObservationToken): Promise<boolean> {
    await this.initialize();
    const epoch = token?.epoch ?? this.epoch;
    const actualRevision = token?.actualRevision ?? this.actualRevision;
    const value = details?.value;
    const mode = details ? modeOf(value) : "unavailable";
    const observedAt = Date.now();
    const rules = [value?.rules?.proxyForHttp, value?.rules?.proxyForHttps];
    const endpoints = rules.map(rule => this.endpoint(rule?.host, rule?.port)).filter(Boolean) as Array<{ host: string; port: number }>;
    const endpointMatches = this.desiredEndpoints.some(desired => endpoints.some(endpoint => endpoint.host === desired.host && endpoint.port === desired.port));
    const match = this.snapshot.desired.requirement === "unknown" || mode === "unknown" || mode === "unavailable"
      ? "unknown"
      : this.snapshot.desired.requirement === "required"
        ? (mode === "fixed_servers" && endpointMatches ? "matched" : "mismatched")
        : mode === "fixed_servers" ? "mismatched" : "unknown";
    const control = controlOf(details?.levelOfControl);
    if (!this.isCurrent(generation, undefined, epoch, actualRevision) || (token && token.generation !== generation)) return false;
    this.snapshot.actual = {
      mode,
      control,
      match,
      observedAt,
      reason: mode === "unavailable" ? "settings_unavailable" : match === "matched" ? "settings_match" : match === "mismatched" ? "settings_mismatch" : "settings_observed",
    };
    if (this.snapshot.desired.requirement === "required" && mode !== "fixed_servers") {
      this.snapshot.connectivity = { state: "unknown", reason: "settings_mismatch" };
    }
    await this.enqueuePublication(this.snapshot);
    return true;
  }

  async beginConnectivityCheck(): Promise<{ generation: number; epoch: number; check: number; actualRevision: number } | undefined> {
    await this.initialize();
    if (this.intentConflict || !this.coordinationTrusted || this.pendingOperations.size > 0 ||
        this.snapshot.desired.requirement !== "required" || this.snapshot.actual.mode !== "fixed_servers" || this.snapshot.actual.match !== "matched") return undefined;
    const generation = this.generation;
    const epoch = this.epoch;
    const actualRevision = this.actualRevision;
    const check = ++this.checkSequence;
    this.snapshot.connectivity = { state: "checking", reason: "probe_started" };
    await this.enqueuePublication(this.snapshot);
    return { generation, epoch, check, actualRevision };
  }

  async completeConnectivityCheck(
    token: { generation: number; epoch: number; check: number; actualRevision: number },
    outcome: "passed" | "failed",
    _priorFailures = 0,
  ): Promise<boolean> {
    if (!this.isCurrent(token.generation, token.check, token.epoch, token.actualRevision)) return false;
    const observedAt = Date.now();
    if (outcome === "passed") this.connectivityFailures = 0;
    else this.connectivityFailures += 1;
    const failed = outcome === "failed" && this.connectivityFailures >= 2;
    const state = outcome === "passed" ? "passed" : failed ? "failed" : "degraded";
    await this.enqueuePublication({
      ...this.snapshot,
      connectivity: {
        state,
        observedAt,
        reason: outcome === "passed" ? "probe_passed" : failed ? "probe_failed" : "probe_transient_failure",
      },
    });
    return true;
  }

  async invalidateSettings(): Promise<void> {
    await this.initialize();
    this.actualRevision += 1;
    await this.enqueuePublication({
      ...this.snapshot,
      actual: { mode: "unknown", control: "unknown", match: "unknown", reason: "settings_changed" },
      connectivity: { state: "unknown", reason: "stale_result_discarded" },
    });
  }

  async recordProxyError(expectedGeneration = this.generation): Promise<void> {
    if (expectedGeneration !== this.generation || this.snapshot.actual.mode !== "fixed_servers") return;
    await this.enqueuePublication({
      ...this.snapshot,
      connectivity: { state: "degraded", observedAt: Date.now(), reason: "proxy_error_event" },
    });
  }

  getSnapshot(): ProxyHealthSnapshotV1 { return this.snapshot; }
  getStorageAvailable(): boolean { return this.storageAvailable; }
  getFreshness(now = Date.now()) {
    const actualFresh = currentTimeIsValid(now, this.snapshot.actual.observedAt) && now - (this.snapshot.actual.observedAt as number) < ACTUAL_TTL_MS;
    const connectivityFresh = currentTimeIsValid(now, this.snapshot.connectivity.observedAt) && now - (this.snapshot.connectivity.observedAt as number) < CONNECTIVITY_TTL_MS;
    return { actualFresh, connectivityFresh };
  }
}
