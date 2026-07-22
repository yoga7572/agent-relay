import { describe, expect, it } from "vitest";

import { createApprovalClaims, type ApprovalRecord } from "../src/approval-claims.js";

describe("approval claims", () => {
  it("allows one client to claim and rejects a competing client", () => {
    const claims = createApprovalClaims({ now: () => 100 });
    claims.registerPending({ approvalId: "approval-1", metadata: { threadId: "thread-1" } });

    expect(claims.claimApproval("approval-1", "phone-a", 200)).toMatchObject({
      approval: { claimedByClientId: "phone-a", status: "claimed" },
      idempotent: false,
      kind: "claimed",
    });
    expect(claims.claimApproval("approval-1", "phone-a", 300)).toMatchObject({
      idempotent: true,
      kind: "claimed",
    });
    expect(claims.claimApproval("approval-1", "phone-b", 300)).toMatchObject({
      approval: { claimedByClientId: "phone-a", status: "claimed" },
      kind: "conflict",
      reason: "claimed_by_other",
    });
  });

  it("makes a repeated identical resolution idempotent and rejects a changed decision", () => {
    const claims = createApprovalClaims({ now: () => 100 });
    claims.registerPending({ approvalId: "approval-1" });
    claims.claimApproval("approval-1", "phone-a", 200);
    const decision = { outcome: "approved", permissions: ["workspace-write"] };

    const resolved = claims.resolveApproval("approval-1", "phone-a", decision, 300);

    expect(resolved).toMatchObject({
      approval: { decision, resolvedAt: 300, status: "resolved" },
      idempotent: false,
      kind: "resolved",
    });
    expect(claims.resolveApproval("approval-1", "phone-b", decision, 400)).toMatchObject({
      idempotent: true,
      kind: "resolved",
    });
    expect(
      claims.resolveApproval("approval-1", "phone-b", { outcome: "denied" }, 400),
    ).toMatchObject({ kind: "conflict", reason: "decision_conflict" });
    expect(claims.getResolvedApproval("approval-1")).toMatchObject({
      decision,
      status: "resolved",
    });
    expect(claims.listResolvedApprovals({ afterResolvedAt: 299 })).toHaveLength(1);
    expect(claims.listResolvedApprovals({ afterResolvedAt: 300 })).toEqual([]);
  });

  it("atomically claims and resolves an unclaimed approval", () => {
    const claims = createApprovalClaims({ now: () => 100 });
    claims.registerPending({ approvalId: "approval-1", createdAt: 50 });

    expect(claims.resolveApproval("approval-1", "desktop", "accept", 200)).toMatchObject({
      approval: {
        claimedAt: 200,
        claimedByClientId: "desktop",
        decision: "accept",
        status: "resolved",
      },
      idempotent: false,
      kind: "resolved",
    });
  });

  it("releases a failed resolution claim without allowing another client to release it", () => {
    const claims = createApprovalClaims({ now: () => 100 });
    claims.registerPending({ approvalId: "approval-1" });
    claims.claimApproval("approval-1", "phone-a", 200);

    expect(claims.releaseApprovalClaim("approval-1", "phone-b", 300)).toMatchObject({
      claimedByClientId: "phone-a",
      status: "claimed",
    });
    expect(claims.releaseApprovalClaim("approval-1", "phone-a", 400)).toMatchObject({
      status: "pending",
      updatedAt: 400,
    });
    expect(claims.claimApproval("approval-1", "phone-b", 500)).toMatchObject({
      approval: { claimedByClientId: "phone-b" },
      kind: "claimed",
    });
  });

  it("expires every unresolved restored request during construction", () => {
    const restoredApprovals: ApprovalRecord[] = [
      {
        approvalId: "pending-old",
        createdAt: 10,
        status: "pending",
        updatedAt: 10,
      },
      {
        approvalId: "claimed-old",
        claimedAt: 20,
        claimedByClientId: "phone-a",
        createdAt: 10,
        status: "claimed",
        updatedAt: 20,
      },
      {
        approvalId: "resolved-old",
        claimedAt: 20,
        claimedByClientId: "phone-a",
        createdAt: 10,
        decision: "accept",
        resolvedAt: 30,
        status: "resolved",
        updatedAt: 30,
      },
    ];

    const claims = createApprovalClaims({ now: () => 1_000, restoredApprovals });

    expect(claims.getApproval("pending-old")).toMatchObject({
      expiredAt: 1_000,
      expiredReason: "relay_restarted",
      status: "expired",
    });
    expect(claims.getApproval("claimed-old")).toMatchObject({
      claimedByClientId: "phone-a",
      expiredReason: "relay_restarted",
      status: "expired",
    });
    expect(claims.getApproval("resolved-old")).toMatchObject({ status: "resolved" });
    expect(claims.claimApproval("pending-old", "phone-b")).toMatchObject({ kind: "expired" });
  });

  it("explicitly expires currently pending and claimed requests on restart", () => {
    const claims = createApprovalClaims({ now: () => 100 });
    claims.registerPending({ approvalId: "pending" });
    claims.registerPending({ approvalId: "claimed" });
    claims.registerPending({ approvalId: "resolved" });
    claims.claimApproval("claimed", "phone-a", 200);
    claims.resolveApproval("resolved", "phone-a", "accept", 200);

    const expired = claims.expireAllPendingOnRestart(300);

    expect(expired.map((approval) => approval.approvalId).sort()).toEqual(["claimed", "pending"]);
    expect(expired.every((approval) => approval.expiredReason === "relay_restarted")).toBe(true);
    expect(claims.getApproval("resolved")).toMatchObject({ status: "resolved" });
  });
});
