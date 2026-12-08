import { useEffect, useMemo, useState } from "react";
import type { ProxyHealthSnapshotV1 } from "../../shared/proxy-health-contracts";
import { isProxyHealthSnapshotV1 } from "../../shared/proxy-health-contracts";
import { useTranslation } from "../helpers/i18n";

const TTL_MS = 120_000;

export function ProxyHealthStatus({ value }: { value: unknown }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now());
  const [dismissedKey, setDismissedKey] = useState("");
  const snapshot = isProxyHealthSnapshotV1(value) ? value : undefined;
  const actualAt = snapshot?.actual.observedAt;
  const connectivityAt = snapshot?.connectivity.observedAt;
  const observedAt = typeof connectivityAt === "number" ? connectivityAt : actualAt;
  const lastCheck = typeof observedAt === "number" && Number.isFinite(observedAt) && observedAt <= now
    ? new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(observedAt)
    : "—";

  useEffect(() => {
    const update = () => setNow(Date.now());
    const timer = window.setInterval(update, 15_000);
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);

  const presentation = useMemo(() => {
    if (!snapshot) return { key: "unknown", tone: "unknown", message: t("proxyHealthUnknown"), positive: false, disabled: false };
    const actualFresh = typeof actualAt === "number" && Number.isFinite(actualAt) && now >= actualAt && now - actualAt < TTL_MS;
    const connectivityFresh = typeof connectivityAt === "number" && Number.isFinite(connectivityAt) && now >= connectivityAt && now - connectivityAt < TTL_MS;
    const disabled = snapshot.desired.requirement === "not_required" && actualFresh && snapshot.actual.mode === "system";
    const generation = snapshot.desired.generation;
    const dim = `${generation}:${snapshot.actual.match}:${snapshot.actual.control}:${snapshot.connectivity.state}`;
    const withLastCheck = (message: string) => {
      return lastCheck === "—" ? message : `${message} ${t("proxyHealthLastCheck")} ${lastCheck}`;
    };

    if (snapshot.desired.requirement === "required" && actualFresh && snapshot.actual.match === "mismatched") {
      return { key: `${dim}:mismatch`, tone: "warning", message: withLastCheck(t("proxyHealthMismatch")), positive: false, disabled };
    }
    if (actualFresh && (snapshot.actual.control === "controlled_elsewhere" || snapshot.actual.control === "not_controllable")) {
      return { key: `${dim}:control`, tone: "warning", message: withLastCheck(t("proxyHealthControl")), positive: false, disabled };
    }
    if (snapshot.desired.requirement === "not_required" && actualFresh && snapshot.actual.mode === "fixed_servers") {
      return { key: `${dim}:unexpected`, tone: "warning", message: withLastCheck(t("proxyHealthUnexpected")), positive: false, disabled };
    }
    if (snapshot.connectivity.state === "failed" && connectivityFresh) {
      return { key: `${dim}:failed`, tone: "warning", message: withLastCheck(t("proxyHealthFailed")), positive: false, disabled };
    }
    if (snapshot.connectivity.state === "degraded" && connectivityFresh) {
      return { key: `${dim}:degraded`, tone: "warning", message: withLastCheck(t("proxyHealthRetrying")), positive: false, disabled };
    }
    const positive = snapshot.desired.requirement === "required" && actualFresh && connectivityFresh &&
      snapshot.actual.match === "matched" && snapshot.actual.control === "controlled_by_extension" &&
      snapshot.connectivity.state === "passed";
    if (positive) {
      return { key: `${dim}:passed`, tone: "quiet", message: withLastCheck(t("proxyHealthPassed")), positive: true, disabled: false };
    }
    if (snapshot.desired.requirement === "not_required") {
      return { key: `${dim}:not-required`, tone: disabled ? "quiet" : "warning", message: withLastCheck(t("proxyHealthNotRequired")), positive: false, disabled };
    }
    const stale = (snapshot.actual.observedAt !== undefined && !actualFresh) || (connectivityAt !== undefined && !connectivityFresh);
    return { key: `${dim}:${stale ? "stale" : "unknown"}`, tone: "unknown", message: withLastCheck(stale ? t("proxyHealthStale") : t("proxyHealthUnknown")), positive: false, disabled: false };
  }, [snapshot, now, lastCheck, t]);

  const showWarning = presentation.tone === "warning" && dismissedKey !== presentation.key;
  const primaryStatus = presentation.positive ? "Proxy connected" : presentation.disabled ? "Proxy disable" : "Proxy disconnected";
  const primaryStatusColor = presentation.positive ? "#15803d" : presentation.disabled ? "var(--text-secondary, #475569)" : "#dc2626";
  return (
    <div className={`proxy-health proxy-health--${presentation.tone}`}>
      <span className="proxy-health__indicator" aria-hidden="true" style={{ color: primaryStatusColor }} />
      <div style={{ display: "flex", flexDirection: "column" }}>
        <span className="proxy-health__text" aria-label={primaryStatus} style={{ color: primaryStatusColor }}>{primaryStatus}</span>
        <small>Last check: {lastCheck}</small>
        <span className="proxy-health__sr-only">{presentation.message}</span>
      </div>
      {showWarning && (
        <div className="proxy-health__warning" role="status" aria-live="polite">
          <span>{presentation.message}</span>
          <button type="button" aria-label={t("closeError")} onClick={() => setDismissedKey(presentation.key)}>×</button>
        </div>
      )}
      {presentation.positive && <span className="proxy-health__sr-only">{t("proxyHealthLimitedEvidence")}</span>}
    </div>
  );
}

export type { ProxyHealthSnapshotV1 };
