export type ProxyHealthRequirement = "required" | "not_required" | "unknown";
export type ProxyHealthCommand = "idle" | "pending" | "succeeded" | "failed" | "not_applied" | "unknown";
export type ProxyHealthMode = "system" | "fixed_servers" | "other" | "unavailable" | "unknown";
export type ProxyHealthControl =
  | "controlled_by_extension"
  | "controllable"
  | "controlled_elsewhere"
  | "not_controllable"
  | "unknown";
export type ProxyHealthMatch = "matched" | "mismatched" | "unknown";
export type ProxyHealthConnectivity = "checking" | "unknown" | "stale" | "degraded" | "failed" | "passed";

export type ProxyHealthIntentReason = "intent_observed" | "intent_unknown" | "intent_conflict" | "legacy_unverified";
export type ProxyHealthActualReason = "settings_observed" | "settings_unavailable" | "settings_changed" | "settings_mismatch" | "settings_match";
export type ProxyHealthPublicationReason =
  | "startup_unobserved" | "apply_pending" | "command_acknowledged" | "command_failed"
  | "command_not_applied" | "probe_started" | "probe_passed" | "probe_transient_failure"
  | "probe_failed" | "proxy_error_event" | "observation_expired" | "stale_result_discarded"
  | "storage_unavailable" | "not_required" | "settings_mismatch" | "settings_changed"
  | "settings_unavailable" | "settings_observed";

export interface ProxyHealthSnapshotV1 {
  schemaVersion: 1;
  revision: number;
  workerEpoch: number;
  desired: {
    requirement: ProxyHealthRequirement;
    configuration: "configured" | "unconfigured" | "unknown";
    generation: number;
    command: ProxyHealthCommand;
    commandAt?: number;
    reason: ProxyHealthIntentReason;
  };
  actual: {
    mode: ProxyHealthMode;
    control: ProxyHealthControl;
    match: ProxyHealthMatch;
    observedAt?: number;
    reason: ProxyHealthActualReason;
  };
  connectivity: {
    state: ProxyHealthConnectivity;
    observedAt?: number;
    reason: ProxyHealthPublicationReason;
  };
  identity: "unverified";
  publishedAt: number;
}

const enumValues = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === "string" && values.includes(value as T);

const requirementValues = ["required", "not_required", "unknown"] as const;
const configurationValues = ["configured", "unconfigured", "unknown"] as const;
const commandValues = ["idle", "pending", "succeeded", "failed", "not_applied", "unknown"] as const;
const modeValues = ["system", "fixed_servers", "other", "unavailable", "unknown"] as const;
const controlValues = ["controlled_by_extension", "controllable", "controlled_elsewhere", "not_controllable", "unknown"] as const;
const matchValues = ["matched", "mismatched", "unknown"] as const;
const connectivityValues = ["checking", "unknown", "stale", "degraded", "failed", "passed"] as const;
const intentReasonValues = ["intent_observed", "intent_unknown", "intent_conflict", "legacy_unverified"] as const;
const actualReasonValues = ["settings_observed", "settings_unavailable", "settings_changed", "settings_mismatch", "settings_match"] as const;
const publicationReasonValues = ["startup_unobserved", "apply_pending", "command_acknowledged", "command_failed", "command_not_applied", "probe_started", "probe_passed", "probe_transient_failure", "probe_failed", "proxy_error_event", "observation_expired", "stale_result_discarded", "storage_unavailable", "not_required", "settings_mismatch", "settings_changed", "settings_unavailable", "settings_observed"] as const;

function finiteNonnegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function validOptionalTime(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

/** Strict boundary validator: reject unknown fields as well as malformed values. */
export function isProxyHealthSnapshotV1(value: unknown): value is ProxyHealthSnapshotV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const root = value as Record<string, unknown>;
  if (Object.keys(root).some(key => !["schemaVersion", "revision", "workerEpoch", "desired", "actual", "connectivity", "identity", "publishedAt"].includes(key))) return false;
  if (root.schemaVersion !== 1 || !finiteNonnegativeInteger(root.revision) || !finiteNonnegativeInteger(root.workerEpoch) ||
      !validOptionalTime(root.publishedAt) || typeof root.publishedAt !== "number" || root.identity !== "unverified") return false;
  const desired = root.desired as Record<string, unknown> | null;
  const actual = root.actual as Record<string, unknown> | null;
  const connectivity = root.connectivity as Record<string, unknown> | null;
  if (!desired || typeof desired !== "object" || Array.isArray(desired) ||
      Object.keys(desired).some(key => !["requirement", "configuration", "generation", "command", "commandAt", "reason"].includes(key)) ||
      !enumValues(requirementValues, desired.requirement) || !enumValues(configurationValues, desired.configuration) ||
      !finiteNonnegativeInteger(desired.generation) || !enumValues(commandValues, desired.command) ||
      !validOptionalTime(desired.commandAt) || !enumValues(intentReasonValues, desired.reason)) return false;
  if (!actual || typeof actual !== "object" || Array.isArray(actual) ||
      Object.keys(actual).some(key => !["mode", "control", "match", "observedAt", "reason"].includes(key)) ||
      !enumValues(modeValues, actual.mode) || !enumValues(controlValues, actual.control) ||
      !enumValues(matchValues, actual.match) || !validOptionalTime(actual.observedAt) ||
      !enumValues(actualReasonValues, actual.reason)) return false;
  if (!connectivity || typeof connectivity !== "object" || Array.isArray(connectivity) ||
      Object.keys(connectivity).some(key => !["state", "observedAt", "reason"].includes(key)) ||
      !enumValues(connectivityValues, connectivity.state) || !validOptionalTime(connectivity.observedAt) ||
      !enumValues(publicationReasonValues, connectivity.reason)) return false;
  return true;
}

export function createUnknownProxyHealthSnapshot(workerEpoch = 0, revision = 0, now = Date.now()): ProxyHealthSnapshotV1 {
  return {
    schemaVersion: 1,
    revision,
    workerEpoch,
    desired: { requirement: "unknown", configuration: "unknown", generation: 0, command: "unknown", reason: "legacy_unverified" },
    actual: { mode: "unknown", control: "unknown", match: "unknown", reason: "settings_unavailable" },
    connectivity: { state: "unknown", reason: "startup_unobserved" },
    identity: "unverified",
    publishedAt: now,
  };
}
