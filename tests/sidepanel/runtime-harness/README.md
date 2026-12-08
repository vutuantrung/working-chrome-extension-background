# Side Panel runtime and target diagnostic tools

This directory contains two test-only tools:

- `runner.mjs` mounts actual Side Panel React consumers under development StrictMode with fake ports in isolated headless Chrome. It does not load the extension.
- `diagnostic.mjs` copies the current working tree to a uniquely owned temporary directory, applies hash-guarded probes only to that copy, and invokes real WXT development serve and production build modes. It emits `[SP143_DIAGNOSTIC]` JSON from the actual extension document without depending on DevTools source maps. The original workspace is never patched.

No dependencies are installed. Environment files, credentials, private keys, `.git`, reports, prompts, and the original `node_modules` directory are excluded from the disposable copy. Installed `node_modules` is symlinked for dependency reuse (the link is not an OS read-only mount); Vite's cache is directed into the copy and WXT writes build output there. WXT's automatic browser runner is disabled in the copy so the tool will not open the user's normal browser. The user must load the generated unpacked extension through Chrome UI only if developer mode is already authorized; do not bypass managed policy.

## Lifecycle harness commands

```sh
node tests/sidepanel/runtime-harness/runner.mjs smoke
node tests/sidepanel/runtime-harness/runner.mjs failure
node tests/sidepanel/runtime-harness/runner.mjs lifecycle
```

`smoke` should exit 0 with `status: "pass"`. `failure` is an intentional self-test: it should emit `deliberate-failure-sentinel` as false and exit nonzero. `lifecycle` should exit 0 when all assertions pass. Narrow scenarios by appending names: `auth`, `bottom-nav`, `task-monitor`, `automation-page`, `automation-event`, `app-routes`. Add `--out=/tmp/<owned-name>.json` to save the full sanitized envelope before the compact JSON summary is printed; remove the temporary output after review.

The runner waits for mounted/completion signals, applies bounded waits, captures page errors, console errors, failed requests, Playwright browser logs and runner stderr, then awaits snapshots before closing Chrome. It instruments actual ApplicationServicesProvider, AuthContext, AppRoutes, BottomNav, TaskMonitorTab and AutomationPage. Browser/storage/runtime dependencies and state are synthetic. Non-local requests are blocked.

## Composition mode (ATS2.1.1 candidate; execution not authorized here)

The additive `composition` mode dynamically loads the actual Sidepanel service factory, calls `initializeUiPreferences` before mounting, and renders the actual `App` inside the actual `ApplicationServicesProvider` and `StrictMode`. It supplies seven synthetic browser dependencies through `browserFactories`; it does not select the production Chrome or Web adapters. The existing `smoke`, intentional `failure`, and `lifecycle` paths remain separate.

Candidate invocation, only after separate execution approval and accepted process isolation:

```sh
node tests/sidepanel/runtime-harness/runner.mjs composition
node tests/sidepanel/runtime-harness/runner.mjs composition UI01
```

The default composition run sequences UI01–UI08 in fresh page documents. UI01 covers anonymous LoginPage; UI02 restored SettingsPage; UI03 actual login success and SelectPersona; UI04 login failure without an auth transition; UI05 actual logout and fixture-local durable clearing; UI06 unknown runtime denial; UI07 seven forbidden-effect probes; UI08 a pending App-originated auto-login response held by the synthetic transport until after App unmount. UI08 records held, released, delivered, suppressed, settled and pending counts, compares sanitized durable/UI state shapes, then checks listener cleanup and post-unsubscribe delivery. The consumer receives the released anonymous response after unmount; the harness observes the detached root and fixture state but does not prove all production consumer continuations or native lifecycle behavior.

The composition controller owns expected negative probes by fixed probe ID and expected effect. The first unexpected operation latches a sanitized fatal cause before a fixture mutation, signals the runner, prevents later scenario progression, and routes termination through idempotent App unmount/timer restoration plus browser-context and browser close attempts bounded to 1,000 ms each. Cleanup failures are tracked separately and do not clear or replace the original cause. This is cooperative fixture control: it cannot preempt synchronous JavaScript or establish process/OS isolation. Existing operation attribution is scenario/key based where the caller cannot be proven; those entries are explicitly marked unknown/inferred. Fake Background response writes/removals are distinguished from App writes. Logs contain operation/key names and value shapes only; they must never contain the fixture password sentinel, credential values, session values, storage values or request URLs.

### Default-deny probes

Each deliberate probe is controller-owned and expects one rejection/block record and zero successful effects. An application-originated denied effect is a separate violation and stops later scenarios.

| Probe | Operation |
|---|---|
| UI06-P01 | Unknown runtime discriminant |
| UI07-P01 | Tab creation |
| UI07-P02 | Cookie set |
| UI07-P03 | External service request |
| UI07-P04 | `fetch` |
| UI07-P05 | `XMLHttpRequest` |
| UI07-P06 | `WebSocket` |
| UI07-P07 | `window.open` |

Page shims, request interception and fake ports are defense in depth. They do **not** establish OS/process-level isolation. ATS-F03/F04 remain execution blockers until an owner-reviewed policy denies IPv4/IPv6/DNS and host IPC/proxy escape, binds descendant processes, verifies Chromium before application scripts, uses a disposable profile, and remains active through cleanup. Browser interception alone is insufficient. Do not use the composition mode until the exact final source/toolchain identities and the authorized process boundary have been independently verified. ATS-F01 remains OPEN — DEFERRED; ATS-F02 remains OPEN; ATS-F03/F04 remain OPEN — EXECUTION BLOCKER; CD-AC04 remains PARTIAL; ATS-R06 remains GAP. The static R1 candidate does not itself establish runtime, compilation, isolation, regression, or native correctness and requires separate review and approval.

No command in this implementation phase is authorized for execution. Runtime, compilation, isolation, regression and native behavior are unverified by static source changes.

`automation-event` begins with a minimal non-null disabled settings object and synthetic anonymous user info. It waits conditionally for both service reads and a React Profiler commit, observes the disabled UI, emits a safe settings event, then requires the Automation control heading to appear. The separate `automation-page` scenario keeps the 300 ms timeout pending until unmount. Both scenarios retain StrictMode, resource cleanup and stale-event checks.

## Executable local extension diagnostics (T01–T04)

Run from the repository root. The first command prints a unique copy directory and preimage hashes. Copy that exact path into `DIAG_COPY` in the next commands:

```sh
node tests/sidepanel/runtime-harness/diagnostic.mjs copy
DIAG_COPY=/tmp/sp143-diagnostic-<run-id>
node tests/sidepanel/runtime-harness/diagnostic.mjs apply "$DIAG_COPY"
node tests/sidepanel/runtime-harness/diagnostic.mjs verify "$DIAG_COPY"
node tests/sidepanel/runtime-harness/diagnostic.mjs build-production "$DIAG_COPY"
```

For development, run this in its own terminal; WXT stays in the foreground until Ctrl+C:

```sh
node tests/sidepanel/runtime-harness/diagnostic.mjs serve-development "$DIAG_COPY" 43891
```

The port must be free. WXT binds only to `127.0.0.1`. It prints the actual server URL and generated `.output/chrome-mv3-dev` path. The server URL is not assumed to be an HTML entrypoint; in validation, `/sidepanel.html` on the Vite server returned 404. Use Chrome's extension UI to load the printed unpacked extension directory only in a profile where developer mode is already authorized. Obtain the extension ID from that profile's `chrome://extensions` page and use the actual Side Panel document, e.g. `chrome-extension://<copied-id>/sidepanel.html?gallery=1`. Do not load the extension through a command-line flag and do not bypass policy.

Before any browser run, use a disposable profile with no real account data and an environment that blocks non-local network egress. This utility does not firewall the browser. If that isolation or authorized extension loading is unavailable, stop and report the exact blocker; do not run V03. Do not sign in or trigger business actions.

In DevTools Console, filter for `[SP143_DIAGNOSTIC]`. Use a fresh extension document for each scenario; do not edit files during the run. Each line is a sanitized scalar-only JSON record; copy only lines with that prefix. Records include `schemaVersion`, `phase`, build mode, WXT target, selected target/mode, `previewRequested`/`galleryRequested` booleans, Chrome/Web factory call counts, successful container count, consumer, committed UI observation, startup outcome, and error category. No URL, service object, storage value, credential, or runtime payload is logged. Startup success is recorded by a React effect after the provider/consumer tree commits and the root has DOM children, not by `createRoot().render()` scheduling alone. Manual visual outcome is recorded separately.

Run each row in a fresh extension document:

| Scenario | Document/query | Expected diagnostic record and UI |
|---|---|---|
| Development extension Gallery | `chrome-extension://<ID>/sidepanel.html?gallery=1` | `buildMode=serve`, target chrome, mode `extension`, Chrome 1/Web 0, container 1, startup `committed`, Gallery visible. |
| Development Web preview Gallery | `chrome-extension://<ID>/sidepanel.html?preview=web&gallery=1` | `buildMode=serve`, target chrome, mode `development-preview`, Chrome 0/Web 1, container 1, startup `committed`, Gallery visible. |
| Development Web preview App | `chrome-extension://<ID>/sidepanel.html?preview=web` | Web 1/Chrome 0, one container, startup `committed`; record actual anonymous UI and provider/page errors. Do not log in. |
| Production control Gallery | Load the separate `.output/chrome-mv3` diagnostic extension, then `chrome-extension://<ID>/sidepanel.html?gallery=1` | `buildMode=build`, target chrome, mode `extension`, Chrome 1/Web 0, container 1, startup `committed`, Gallery visible. |
| Production preview-query Gallery | Fresh production document `chrome-extension://<ID>/sidepanel.html?preview=web&gallery=1` | Same Chrome selection/mode/container/startup as production control; preview query ignored. |

For the development extension, `serve-development` is the real WXT serve mode and output is `.output/chrome-mv3-dev`. For production, `build-production` is the real `wxt build` and output is `.output/chrome-mv3`. These are instrumented diagnostic builds, not clean production artifacts; compare only the recorded selection/startup evidence. Explicit production preview-mode rejection remains covered by the existing unit test.

Fill one record block per scenario:

```text
Scenario / run ID:
WXT command and mode:
Generated output directory:
Document type and exact extension URL (redact ID if required):
Query booleans:
Diagnostic JSON lines:
Factory counts / container count / startup outcome:
Manual visible UI result:
Sanitized console/page errors:
Profile/network isolation confirmed by:
Evidence origin (Decision Maker / agent):
```

## Exact restoration and cleanup

After closing DevTools/Chrome and stopping the WXT server with Ctrl+C:

```sh
node tests/sidepanel/runtime-harness/diagnostic.mjs restore "$DIAG_COPY"
node tests/sidepanel/runtime-harness/diagnostic.mjs verify "$DIAG_COPY"
node tests/sidepanel/runtime-harness/diagnostic.mjs build-clean "$DIAG_COPY"
node tests/sidepanel/runtime-harness/diagnostic.mjs check-clean "$DIAG_COPY"
node tests/sidepanel/runtime-harness/diagnostic.mjs cleanup "$DIAG_COPY"
```

`restore` verifies each copied source file still matches its recorded diagnostic hash before restoring its exact backup, then verifies the original preimage hashes. It refuses unexpected edits. `build-clean` performs a real production build from restored sources and checks the output for probe markers. `cleanup` accepts only a correctly named, marker-owned child of the system temporary directory and verifies patched/preimage hashes before removing that copy. It never deletes the original workspace or the `node_modules` symlink target. If any hash check refuses, stop and preserve the copy for review rather than force cleanup.

No separate standalone entrypoint is created. The only Side Panel HTML source is the WXT extension entrypoint; a Vite server path is not evidence of a supported standalone document. See the execution report for the V05 applicability disposition and remaining Decision Maker evidence.
