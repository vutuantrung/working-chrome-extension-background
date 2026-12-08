import { Message, ProxyHealth, Settings } from "../types/types";
import { Constants, DefaultValues } from "../utils/constants";
import { BrowserApplicationProxyApi } from "./proxy.api";
import { StorageService } from "./storage.services";
import { ProxyHealthCoordinator } from "./proxy-health-coordinator";

import type { ProxyCommandResponse } from "../../shared/runtime-contracts";

interface Proxy {
    host: string;
    port: string | number;
}

export type ProxyApplyResult = ProxyCommandResponse;

type NormalizedProxyEndpoint = { host: string; port: number };
type ProxyCommandIntent =
    | { kind: "clear" }
    | { kind: "inactive"; value: Record<string, unknown> }
    | { kind: "manual"; value: Record<string, unknown>; endpoint: NormalizedProxyEndpoint }
    | { kind: "invalid" };

const PROXY_OPERATION_FAILED = "Proxy native operation failed; native effect may have completed";

export class ProxyService {
    private readonly healthCoordinator: ProxyHealthCoordinator;
    private healthCheckInFlight?: Promise<void>;
    constructor(
        private readonly browserProxyApi: BrowserApplicationProxyApi,
        private readonly storageService: StorageService
    ) {
        this.healthCoordinator = new ProxyHealthCoordinator(this.storageService);
    }

    private _lastProxyErrorWriteAt = 0;

    getLastProxyErrorWriteAt() {
        return this._lastProxyErrorWriteAt;
    }

    setLastProxyErrorWriteAt(timestamp: number) {
        this._lastProxyErrorWriteAt = timestamp;
    }

    getBrowserApi() {
        return this.browserProxyApi;
    }

    getProxySettings() {
        return this.browserProxyApi.getProxySettings();
    }

    private async clearNativeProxy(): Promise<void> {
        await this.browserProxyApi.clear({ scope: "regular" });
    }

    async clearProxy(): Promise<void> {
        const operation = await this.healthCoordinator.beginOperation("clear", undefined, undefined, [], "clear");
        try {
            await this.clearNativeProxy();
            await this.healthCoordinator.completeOperation(operation, "succeeded");
            void this.handleProxySettingsChanged().catch(() => { });
        } catch {
            await this.healthCoordinator.completeOperation(operation, "failed");
            throw new Error(PROXY_OPERATION_FAILED);
        }
    }

    async clearProxyForSessionCleanup(): Promise<void> {
        const operation = await this.healthCoordinator.beginOperation("clear", undefined, undefined, [], "clear");
        try {
            await this.clearNativeProxy();
            await this.healthCoordinator.completeOperation(operation, "succeeded");
            void this.handleProxySettingsChanged().catch(() => { });
        } catch (error) {
            await this.healthCoordinator.completeOperation(operation, "failed");
            throw error;
        }
    }

    private normalizeEndpoint(proxy: Proxy): NormalizedProxyEndpoint {
        const host = typeof proxy?.host === "string" ? proxy.host.trim() : "";
        const rawPort = proxy?.port;
        const portText = typeof rawPort === "number"
            ? (Number.isInteger(rawPort) ? String(rawPort) : "")
            : typeof rawPort === "string"
                ? rawPort.trim()
                : "";
        const port = /^\+?\d+$/.test(portText) ? Number(portText) : NaN;
        if (!host || host.length > 253 || /[\s/\\]/.test(host) ||
            !Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error("Invalid proxy endpoint");
        }
        return { host, port };
    }

    async setProxy(httpProxy?: Proxy, httpsProxy?: Proxy): Promise<void> {
        const normalizedHttp = httpProxy ? this.normalizeEndpoint(httpProxy) : undefined;
        const normalizedHttps = httpsProxy ? this.normalizeEndpoint(httpsProxy) : undefined;
        const selected = normalizedHttp ?? normalizedHttps;
        if (!selected) throw new Error("Invalid proxy endpoint");
        const semantics = normalizedHttp && normalizedHttps ? "http+https" : normalizedHttp ? "http-only" : "https-only";
        const operation = await this.healthCoordinator.beginOperation(
            "apply",
            selected.host,
            selected.port,
            [normalizedHttp, normalizedHttps].filter((endpoint): endpoint is NormalizedProxyEndpoint => !!endpoint),
            semantics,
        );
        try {
            await this.applyNormalizedProxy(normalizedHttp, normalizedHttps);
            await this.healthCoordinator.completeOperation(operation, "succeeded");
            void this.handleProxySettingsChanged().catch(() => { });
        } catch (error) {
            await this.healthCoordinator.completeOperation(operation, "failed");
            void this.handleProxySettingsChanged().catch(() => { });
            throw error;
        }
    }

    private async applyNormalizedProxy(
        httpProxy?: NormalizedProxyEndpoint,
        httpsProxy?: NormalizedProxyEndpoint,
    ): Promise<void> {
        if (!httpProxy && !httpsProxy) throw new Error("Invalid proxy endpoint");
        const rules: any = { bypassList: ["localhost", "127.0.0.1"] };

        if (httpProxy) {
            rules.proxyForHttp = {
                scheme: "http",
                host: httpProxy.host,
                port: httpProxy.port,
            };
        }

        if (httpsProxy) {
            rules.proxyForHttps = {
                scheme: "http",
                host: httpsProxy.host,
                port: httpsProxy.port,
            };
        }

        try {
            await this.browserProxyApi.set({
                scope: "regular",
                value: {
                    mode: "fixed_servers",
                    rules: rules,
                }
            });
        } catch {
            throw new Error(PROXY_OPERATION_FAILED);
        }

        this.storeProxyData({
            state: "ok",
            updatedAt: Date.now(),
            reason: "proxy_set",
            error: undefined,
            details: undefined,
            lastErrorAt: undefined,
        });

        try { Promise.resolve(this.checkProxyStatus()).catch(() => { }); }
        catch { }
    }

    storeProxyData(patch: Partial<ProxyHealth>) {
        const storage = this.storageService.getCachedStorage();
        const prev = storage.proxyHealth;

        const next: ProxyHealth = {
            ...(prev || {}),
            state: "ok",
            updatedAt: Date.now(),
            consecutiveFailures: prev?.consecutiveFailures ?? 0,
            ...patch,
        };
        this.storageService.setStorageCached({ proxyHealth: next }).catch(() => { });
    }

    checkProxyStatus(): Promise<void> {
        if (this.healthCheckInFlight) return this.healthCheckInFlight;
        const current = this.runProxyStatusCheck().finally(() => {
            if (this.healthCheckInFlight === current) this.healthCheckInFlight = undefined;
        });
        this.healthCheckInFlight = current;
        return current;
    }

    private async runProxyStatusCheck(): Promise<void> {
        const startedAt = Date.now();
        await this.healthCoordinator.initialize();
        const observationToken = this.healthCoordinator.captureObservationToken();

        const proxySettings = this.browserProxyApi.getProxySettings();
        if (!proxySettings) {
            await this.healthCoordinator.observeSettings(undefined, observationToken.generation, observationToken);
            return;
        }

        let details: any;
        try {
            details = await proxySettings.get({ incognito: false });
        } catch {
            await this.healthCoordinator.observeSettings(undefined, observationToken.generation, observationToken);
            return;
        }
        const proxyValue = details?.value ?? null;
        const generation = observationToken.generation;
        await this.healthCoordinator.observeSettings(details, generation, observationToken);

        const cachedStorage = this.storageService.getCachedStorage();
        const prevHealth = cachedStorage?.proxyHealth;
        const prevFailures = prevHealth?.consecutiveFailures ?? 0;

        // If proxy isn't active, keep state as OK (Restart button won't show anyway because proxy won't match).
        if (!proxyValue || proxyValue.mode !== "fixed_servers") {
            const token = await this.healthCoordinator.beginConnectivityCheck();
            if (token) await this.healthCoordinator.completeConnectivityCheck(token, "failed", 0);
            this.storeProxyData({
                state: "ok",
                updatedAt: Date.now(),
                lastOkAt: Date.now(),
                consecutiveFailures: 0,
                reason: "proxy_not_active",
                details: { mode: proxyValue?.mode || null },
                error: undefined,
                lastErrorAt: undefined,
            });
            return;
        }

        // Set up an abort controller to timeout the fetch request after 7 seconds.
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 7000);
        // Must be allowed by extension_pages CSP (connect-src) and host_permissions.

        const token = await this.healthCoordinator.beginConnectivityCheck();
        try {
            const resp = await fetch(Constants.PROXY_HEALTH_CHECK_URL, {
                method: "GET",
                cache: "no-store",
                redirect: "error",
                signal: controller.signal,
            });

            const durationMs = Date.now() - startedAt;
            const ok = resp && resp.status === 204;

            if (ok) {
                if (token) await this.healthCoordinator.completeConnectivityCheck(token, "passed", 0);
                this.storeProxyData({
                    state: "ok",
                    updatedAt: Date.now(),
                    lastOkAt: Date.now(),
                    consecutiveFailures: 0,
                    reason: "alarm_check_ok",
                    details: { url: Constants.PROXY_HEALTH_CHECK_URL, status: resp.status, durationMs },
                    error: undefined,
                    lastErrorAt: undefined,
                });
            } else {
                const consecutiveFailures = prevFailures + 1;
                if (token) await this.healthCoordinator.completeConnectivityCheck(token, "failed");
                const basePatch = {
                    updatedAt: Date.now(),
                    lastErrorAt: Date.now(),
                    consecutiveFailures,
                    reason: "alarm_check_bad_status",
                    details: { url: Constants.PROXY_HEALTH_CHECK_URL, status: resp?.status, durationMs },
                    error: `HTTP ${resp?.status}`,
                };

                // Avoid false positives (e.g. transient errors right after applying proxy).
                // Only enter hard error state after 2 consecutive failures.
                if (consecutiveFailures < 2) {
                    this.storeProxyData({
                        ...basePatch,
                        state: "ok",
                        reason: "alarm_check_bad_status_soft",
                    });

                    setTimeout(() => { try { void this.checkProxyStatus(); } catch { } }, 5000);
                } else {
                    this.storeProxyData({ ...basePatch, state: "error" });
                }
            }
        } catch (err) {
            const durationMs = Date.now() - startedAt;
            const consecutiveFailures = prevFailures + 1;
            if (token) await this.healthCoordinator.completeConnectivityCheck(token, "failed");
            const basePatch = {
                updatedAt: Date.now(),
                lastErrorAt: Date.now(),
                consecutiveFailures,
                reason: "alarm_check_failed",
                details: { url: Constants.PROXY_HEALTH_CHECK_URL, durationMs },
                error: err instanceof Error ? err.message : String(err),
            };

            if (consecutiveFailures < 2) {
                this.storeProxyData({
                    ...basePatch,
                    state: "ok",
                    reason: "alarm_check_failed_soft",
                });

                setTimeout(() => { try { void this.checkProxyStatus(); } catch { } }, 5000);
            } else {
                this.storeProxyData({ ...basePatch, state: "error" });
            }
        } finally {
            clearTimeout(timeoutId);
        }
    }

    async initializeProxyHealth(): Promise<void> {
        await this.healthCoordinator.initialize();
    }

    async handleProxySettingsChanged(): Promise<void> {
        await this.healthCoordinator.invalidateSettings();
        const observationToken = this.healthCoordinator.captureObservationToken();
        try {
            const settings = this.browserProxyApi.getProxySettings();
            if (!settings) {
                await this.healthCoordinator.observeSettings(undefined, observationToken.generation, observationToken);
                return;
            }
            const details = await settings.get({ incognito: false });
            await this.healthCoordinator.observeSettings(details, observationToken.generation, observationToken);
        } catch {
            await this.healthCoordinator.observeSettings(undefined, observationToken.generation, observationToken);
        }
    }

    getProxyHealthGeneration(): number {
        return this.healthCoordinator.getSnapshot().desired.generation;
    }

    getProxyHealthObservationToken() {
        return this.healthCoordinator.captureObservationToken();
    }

    async recordProxyHealthErrorEvent(details?: unknown, generation?: number, token?: ReturnType<ProxyHealthCoordinator["captureObservationToken"]>): Promise<void> {
        if (details !== undefined) await this.healthCoordinator.observeSettings(details, generation, token);
        await this.healthCoordinator.recordProxyError(generation);
    }

    private validateProxyConfig(proxyConfig: unknown): ProxyCommandIntent {
        if (proxyConfig === "system" || proxyConfig === null || proxyConfig === undefined ||
            proxyConfig === false || proxyConfig === 0 || proxyConfig === "") {
            return { kind: "clear" };
        }
        if (typeof proxyConfig !== "object" || Array.isArray(proxyConfig)) return { kind: "invalid" };
        const candidate = proxyConfig as Record<string, unknown>;
        if (Object.keys(candidate).length === 0) return { kind: "clear" };
        if (candidate.active !== undefined && typeof candidate.active !== "boolean") return { kind: "invalid" };

        const hasHost = candidate.host !== undefined;
        const hasPort = candidate.port !== undefined;
        if (candidate.active === false && !hasHost && !hasPort) {
            return { kind: "inactive", value: candidate };
        }
        if (!hasHost || !hasPort) return { kind: "invalid" };
        try {
            const endpoint = this.normalizeEndpoint({ host: candidate.host as string, port: candidate.port as string | number });
            const value = { ...candidate, host: endpoint.host, port: String(endpoint.port) };
            return candidate.active === false
                ? { kind: "inactive", value }
                : { kind: "manual", value, endpoint };
        } catch {
            return { kind: "invalid" };
        }
    }

    async handleProxy(message: Message, sendResponse: (resp: ProxyApplyResult) => void) {
        const timestamp = () => new Date().toISOString();
        let operation: Awaited<ReturnType<ProxyHealthCoordinator["beginOperation"]>> | undefined;
        let operationKind: ProxyCommandIntent["kind"] | undefined;
        try {
            const validation = this.validateProxyConfig(message?.inputs?.extension_proxy);
            if (validation.kind === "invalid") {
                sendResponse({ success: false, error: "Invalid proxy configuration", code: "INVALID_PROXY", timestamp: timestamp() });
                return;
            }
            const settingsFromProxy: Partial<Settings> = {};

            if (validation.kind === "manual") {
                operationKind = validation.kind;
                settingsFromProxy.proxy = "manual";
                settingsFromProxy.proxyOption = "manual";
                operation = await this.healthCoordinator.beginOperation("apply", validation.endpoint.host, validation.endpoint.port, [validation.endpoint], "http+https");
                await this.applyNormalizedProxy(validation.endpoint, validation.endpoint);
            } else if (validation.kind === "clear") {
                operationKind = validation.kind;
                operation = await this.healthCoordinator.beginOperation("clear", undefined, undefined, [], "clear");
                await this.clearNativeProxy();
            } else if (validation.kind === "inactive") {
                operationKind = validation.kind;
                operation = await this.healthCoordinator.beginOperation("not_applied", undefined, undefined, [], "inactive-no-effect");
            }

            // Persist desired effective proxy so popup can reflect changes (Restart button logic depends on it).
            const proxyActive = validation.kind === "manual";
            await this.storageService.setStorageCached({ activeProxy: proxyActive ? validation.value : {} });

            const { settings } = await this.storageService.getStorageCachedByKeys(["settings"]);
            const finalSettings = settings
                ? {
                    ...settings,
                    ...settingsFromProxy,
                    archive: settings.archive || {},
                }
                : {
                    ...DefaultValues.SETTINGS_DATA,
                    ...settingsFromProxy,
                };

            await this.storageService.setStorageCached({ settings: finalSettings });
            if (operation) {
                await this.healthCoordinator.completeOperation(operation, operationKind === "inactive" ? "not_applied" : "succeeded");
                if (operationKind !== "inactive") void this.handleProxySettingsChanged().catch(() => { });
            }
            if (validation.kind === "inactive") {
                sendResponse({ success: false, error: "Inactive proxy configuration was not applied", code: "PROXY_NOT_APPLIED", timestamp: timestamp() });
                return;
            }
            sendResponse({ success: true, initialized: !settings, updated: !!settings, timestamp: timestamp() });
        } catch {
            if (operation) {
                await this.healthCoordinator.completeOperation(operation, "failed");
                void this.handleProxySettingsChanged().catch(() => { });
            }
            sendResponse({ success: false, error: "Proxy application failed; native effect may have completed", code: "PROXY_APPLY_FAILED", timestamp: timestamp() });
        }
    }
}
