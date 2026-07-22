import type {
  CreateWorkspaceWorktreeRequest,
  PruneWorkspaceWorktreesRequest,
  RemoveWorkspaceWorktreeRequest,
} from "codex-relay/api-schema";

export type WorkspaceWorktreeCreateMode = "existing" | "new";

export type WorkspaceWorktreeDraft = {
  branch: string;
  mode: WorkspaceWorktreeCreateMode;
  path: string;
  startPoint?: string;
  workspacePath?: string;
};

export function workspaceWorktreesRequestPath(
  workspacePath?: string,
  basePath = "/v1/workspace/worktrees",
) {
  const normalizedWorkspacePath = workspacePath?.trim();
  if (!normalizedWorkspacePath) {
    return basePath;
  }

  const params = new URLSearchParams({ workspacePath: normalizedWorkspacePath });
  return `${basePath}?${params.toString()}`;
}

export function createWorkspaceWorktreeRequest(
  draft: WorkspaceWorktreeDraft,
): CreateWorkspaceWorktreeRequest {
  const branch = draft.branch.trim();
  const path = draft.path.trim();
  const startPoint = draft.startPoint?.trim();
  const workspacePath = draft.workspacePath?.trim();
  if (!branch || !path) {
    throw new Error("Branch and worktree path are required.");
  }

  return {
    path,
    ...(draft.mode === "existing" ? { branch } : { newBranch: branch }),
    ...(startPoint ? { startPoint } : {}),
    ...(workspacePath ? { workspacePath } : {}),
  };
}

export function removeWorkspaceWorktreeRequest(input: {
  path: string;
  workspacePath?: string;
}): RemoveWorkspaceWorktreeRequest {
  const path = input.path.trim();
  const workspacePath = input.workspacePath?.trim();
  if (!path) {
    throw new Error("Worktree path is required.");
  }
  return {
    confirmed: true,
    path,
    ...(workspacePath ? { workspacePath } : {}),
  };
}

export function pruneWorkspaceWorktreesRequest(
  workspacePath?: string,
): PruneWorkspaceWorktreesRequest {
  const normalizedWorkspacePath = workspacePath?.trim();
  return normalizedWorkspacePath ? { workspacePath: normalizedWorkspacePath } : {};
}
