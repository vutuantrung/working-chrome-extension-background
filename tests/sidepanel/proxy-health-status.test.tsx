import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProxyHealthStatus } from "../../entrypoints/sidepanel/components/ProxyHealthStatus";
import { createUnknownProxyHealthSnapshot } from "../../entrypoints/shared/proxy-health-contracts";

function renderSnapshot(update: (snapshot: ReturnType<typeof createUnknownProxyHealthSnapshot>) => void) {
  const snapshot = createUnknownProxyHealthSnapshot(1, 1, Date.now());
  update(snapshot);
  return renderToStaticMarkup(<ProxyHealthStatus value={snapshot} />);
}

describe("ProxyHealthStatus passive presentation", () => {
  it("presents absent evidence as unknown", () => {
    const markup = renderToStaticMarkup(<ProxyHealthStatus value={null} />);
    expect(markup).toContain("Proxy status is unknown.");
    expect(markup).not.toContain("passed");
    expect(markup).not.toContain("Protected");
  });

  it("shows required versus actual-system mismatch without claiming no proxy is required", () => {
    const markup = renderSnapshot(snapshot => {
      const now = Date.now();
      snapshot.desired = { requirement: "required", configuration: "configured", generation: 3, command: "succeeded", commandAt: now, reason: "intent_observed" };
      snapshot.actual = { mode: "system", control: "unknown", match: "mismatched", observedAt: now, reason: "settings_mismatch" };
      snapshot.connectivity = { state: "unknown", reason: "settings_mismatch" };
      snapshot.publishedAt = now;
    });
    expect(markup).toContain("Proxy settings do not match the current configuration.");
    expect(markup).not.toContain("No proxy is required");
  });

  it("warns when explicit not-required intent conflicts with fixed-server settings", () => {
    const markup = renderSnapshot(snapshot => {
      const now = Date.now();
      snapshot.desired = { requirement: "not_required", configuration: "unconfigured", generation: 4, command: "succeeded", commandAt: now, reason: "intent_observed" };
      snapshot.actual = { mode: "fixed_servers", control: "controlled_by_extension", match: "mismatched", observedAt: now, reason: "settings_mismatch" };
      snapshot.connectivity = { state: "unknown", reason: "settings_mismatch" };
      snapshot.publishedAt = now;
    });
    expect(markup).toContain("No proxy is required by the current configuration; proxy settings are present.");
  });

  it("labels positive evidence as one request and requires fresh match and control", () => {
    const now = Date.now();
    const markup = renderSnapshot(snapshot => {
      snapshot.desired = { requirement: "required", configuration: "configured", generation: 5, command: "succeeded", commandAt: now, reason: "intent_observed" };
      snapshot.actual = { mode: "fixed_servers", control: "controlled_by_extension", match: "matched", observedAt: now, reason: "settings_match" };
      snapshot.connectivity = { state: "passed", observedAt: now, reason: "probe_passed" };
      snapshot.publishedAt = now;
    });
    expect(markup).toContain("Check passed. This checks one request only.");
    expect(markup).not.toContain("Protected");

    const unknownControl = renderSnapshot(snapshot => {
      snapshot.desired = { requirement: "required", configuration: "configured", generation: 6, command: "succeeded", commandAt: now, reason: "intent_observed" };
      snapshot.actual = { mode: "fixed_servers", control: "unknown", match: "matched", observedAt: now, reason: "settings_match" };
      snapshot.connectivity = { state: "passed", observedAt: now, reason: "probe_passed" };
      snapshot.publishedAt = now;
    });
    expect(unknownControl).toContain("Proxy status is unknown.");
    expect(unknownControl).not.toContain("Check passed");
  });

  it("suppresses positive status when the intent projection is conflicted", () => {
    const now = Date.now();
    const markup = renderSnapshot(snapshot => {
      snapshot.desired = { requirement: "unknown", configuration: "unknown", generation: 9, command: "succeeded", commandAt: now, reason: "intent_conflict" };
      snapshot.actual = { mode: "fixed_servers", control: "controlled_by_extension", match: "matched", observedAt: now, reason: "settings_match" };
      snapshot.connectivity = { state: "passed", observedAt: now, reason: "probe_passed" };
      snapshot.publishedAt = now;
    });
    expect(markup).toContain("Proxy status is unknown.");
    expect(markup).not.toContain("Check passed");
  });
});
