import { isDeepStrictEqual } from "node:util";

export type ApprovalValue =
  | boolean
  | number
  | string
  | null
  | ApprovalValue[]
  | { [key: string]: ApprovalValue };

type ApprovalBase = {
  approvalId: string;
  createdAt: number;
  metadata?: ApprovalValue;
  updatedAt: number;
};

export type PendingApproval = ApprovalBase & {
  status: "pending";
};

export type ClaimedApproval = ApprovalBase & {
  claimedAt: number;
  claimedByClientId: string;
  status: "claimed";
};

export type ResolvedApproval = ApprovalBase & {
  claimedAt: number;
  claimedByClientId: string;
  decision: ApprovalValue;
  resolvedAt: number;
  status: "resolved";
};

export type ExpiredApproval = ApprovalBase & {
  claimedAt?: number;
  claimedByClientId?: string;
  expiredAt: number;
  expiredReason: string;
  status: "expired";
};

export type ApprovalRecord = ClaimedApproval | ExpiredApproval | PendingApproval | ResolvedApproval;

export type ApprovalClaimResult =
  | { approval: ClaimedApproval; idempotent: boolean; kind: "claimed" }
  | { approval: ApprovalRecord; kind: "conflict"; reason: "claimed_by_other" }
  | { approval: ExpiredApproval; kind: "expired" }
  | { approval: ResolvedApproval; kind: "resolved" }
  | { kind: "not_found" };

export type ApprovalResolveResult =
  | { approval: ApprovalRecord; kind: "conflict"; reason: "claimed_by_other" | "decision_conflict" }
  | { approval: ExpiredApproval; kind: "expired" }
  | { kind: "not_found" }
  | { approval: ResolvedApproval; idempotent: boolean; kind: "resolved" };

export type ApprovalClaims = {
  claimApproval(approvalId: string, clientId: string, claimedAt?: number): ApprovalClaimResult;
  expireAllPendingOnRestart(expiredAt?: number): ExpiredApproval[];
  expireApproval(
    approvalId: string,
    reason?: string,
    expiredAt?: number,
  ): ApprovalRecord | undefined;
  getApproval(approvalId: string): ApprovalRecord | undefined;
  getResolvedApproval(approvalId: string): ResolvedApproval | undefined;
  listResolvedApprovals(options?: { afterResolvedAt?: number; limit?: number }): ResolvedApproval[];
  releaseApprovalClaim(
    approvalId: string,
    clientId: string,
    releasedAt?: number,
  ): ApprovalRecord | undefined;
  registerPending(input: {
    approvalId: string;
    createdAt?: number;
    metadata?: ApprovalValue;
  }): ApprovalRecord;
  resolveApproval(
    approvalId: string,
    clientId: string,
    decision: ApprovalValue,
    resolvedAt?: number,
  ): ApprovalResolveResult;
};

type ApprovalClaimsOptions = {
  now?: () => number;
  restoredApprovals?: ApprovalRecord[];
};

export function createApprovalClaims(options: ApprovalClaimsOptions = {}): ApprovalClaims {
  const now = options.now ?? Date.now;
  const records = new Map<string, ApprovalRecord>();
  for (const restored of options.restoredApprovals ?? []) {
    assertNonEmpty(restored.approvalId, "approvalId");
    if (records.has(restored.approvalId)) {
      throw new Error(`Duplicate restored approval ${restored.approvalId}`);
    }
    records.set(restored.approvalId, cloneApproval(restored));
  }

  function getApproval(approvalId: string) {
    const approval = records.get(approvalId);
    return approval ? cloneApproval(approval) : undefined;
  }

  function expireApproval(
    approvalId: string,
    reason = "request_expired",
    expiredAt = now(),
  ): ApprovalRecord | undefined {
    const current = records.get(approvalId);
    if (!current) {
      return undefined;
    }
    if (current.status === "expired" || current.status === "resolved") {
      return cloneApproval(current);
    }

    const expired: ExpiredApproval = {
      ...approvalBase(current, expiredAt),
      ...(current.status === "claimed"
        ? { claimedAt: current.claimedAt, claimedByClientId: current.claimedByClientId }
        : {}),
      expiredAt,
      expiredReason: reason,
      status: "expired",
    };
    records.set(approvalId, expired);
    return cloneApproval(expired);
  }

  function expireAllPendingOnRestart(expiredAt = now()) {
    const expired: ExpiredApproval[] = [];
    for (const approval of records.values()) {
      if (approval.status !== "pending" && approval.status !== "claimed") {
        continue;
      }
      const result = expireApproval(approval.approvalId, "relay_restarted", expiredAt);
      if (result?.status === "expired") {
        expired.push(result);
      }
    }
    return expired;
  }

  const claims: ApprovalClaims = {
    claimApproval(approvalId, clientId, claimedAt = now()) {
      assertNonEmpty(clientId, "clientId");
      const current = records.get(approvalId);
      if (!current) {
        return { kind: "not_found" };
      }
      if (current.status === "expired") {
        return { approval: cloneApproval(current), kind: "expired" };
      }
      if (current.status === "resolved") {
        return { approval: cloneApproval(current), kind: "resolved" };
      }
      if (current.status === "claimed") {
        if (current.claimedByClientId !== clientId) {
          return {
            approval: cloneApproval(current),
            kind: "conflict",
            reason: "claimed_by_other",
          };
        }
        return { approval: cloneApproval(current), idempotent: true, kind: "claimed" };
      }

      const claimed: ClaimedApproval = {
        ...approvalBase(current, claimedAt),
        claimedAt,
        claimedByClientId: clientId,
        status: "claimed",
      };
      records.set(approvalId, claimed);
      return { approval: cloneApproval(claimed), idempotent: false, kind: "claimed" };
    },

    expireAllPendingOnRestart,
    expireApproval,
    getApproval,

    getResolvedApproval(approvalId) {
      const approval = records.get(approvalId);
      return approval?.status === "resolved" ? cloneApproval(approval) : undefined;
    },

    listResolvedApprovals({ afterResolvedAt = -1, limit = 100 } = {}) {
      const normalizedLimit = normalizeLimit(limit);
      return [...records.values()]
        .filter(
          (approval): approval is ResolvedApproval =>
            approval.status === "resolved" && approval.resolvedAt > afterResolvedAt,
        )
        .sort(
          (left, right) =>
            left.resolvedAt - right.resolvedAt || left.approvalId.localeCompare(right.approvalId),
        )
        .slice(0, normalizedLimit)
        .map(cloneApproval);
    },

    releaseApprovalClaim(approvalId, clientId, releasedAt = now()) {
      assertNonEmpty(clientId, "clientId");
      const current = records.get(approvalId);
      if (!current || current.status !== "claimed" || current.claimedByClientId !== clientId) {
        return current ? cloneApproval(current) : undefined;
      }
      const pending: PendingApproval = {
        ...approvalBase(current, releasedAt),
        status: "pending",
      };
      records.set(approvalId, pending);
      return cloneApproval(pending);
    },

    registerPending({ approvalId, createdAt = now(), metadata }) {
      assertNonEmpty(approvalId, "approvalId");
      const existing = records.get(approvalId);
      if (existing) {
        return cloneApproval(existing);
      }
      const pending: PendingApproval = {
        approvalId,
        createdAt,
        metadata: cloneValue(metadata),
        status: "pending",
        updatedAt: createdAt,
      };
      records.set(approvalId, pending);
      return cloneApproval(pending);
    },

    resolveApproval(approvalId, clientId, decision, resolvedAt = now()) {
      assertNonEmpty(clientId, "clientId");
      const current = records.get(approvalId);
      if (!current) {
        return { kind: "not_found" };
      }
      if (current.status === "expired") {
        return { approval: cloneApproval(current), kind: "expired" };
      }
      if (current.status === "resolved") {
        if (!isDeepStrictEqual(current.decision, decision)) {
          return {
            approval: cloneApproval(current),
            kind: "conflict",
            reason: "decision_conflict",
          };
        }
        return { approval: cloneApproval(current), idempotent: true, kind: "resolved" };
      }
      if (current.status === "claimed" && current.claimedByClientId !== clientId) {
        return {
          approval: cloneApproval(current),
          kind: "conflict",
          reason: "claimed_by_other",
        };
      }

      const claimedAt = current.status === "claimed" ? current.claimedAt : resolvedAt;
      const resolved: ResolvedApproval = {
        ...approvalBase(current, resolvedAt),
        claimedAt,
        claimedByClientId: clientId,
        decision: cloneValue(decision),
        resolvedAt,
        status: "resolved",
      };
      records.set(approvalId, resolved);
      return { approval: cloneApproval(resolved), idempotent: false, kind: "resolved" };
    },
  };

  // app-server approval callbacks cannot be reconstructed after a process restart.
  expireAllPendingOnRestart(now());
  return claims;
}

function approvalBase(approval: ApprovalRecord, updatedAt: number): ApprovalBase {
  return {
    approvalId: approval.approvalId,
    createdAt: approval.createdAt,
    metadata: cloneValue(approval.metadata),
    updatedAt,
  };
}

function cloneApproval<Approval extends ApprovalRecord>(approval: Approval): Approval {
  return structuredClone(approval);
}

function cloneValue<Value extends ApprovalValue | undefined>(value: Value): Value {
  return value === undefined ? value : structuredClone(value);
}

function normalizeLimit(limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new Error("limit must be a non-negative safe integer");
  }
  return Math.min(limit, 1_000);
}

function assertNonEmpty(value: string, name: string) {
  if (!value.trim()) {
    throw new Error(`${name} must not be empty`);
  }
}
