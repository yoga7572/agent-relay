import {
  createWorkspaceWorktreeRequest,
  pruneWorkspaceWorktreesRequest,
  removeWorkspaceWorktreeRequest,
  workspaceWorktreesRequestPath,
} from "../src/lib/workspace-worktree-request.ts";

describe("workspace worktree requests", () => {
  it("encodes the selected workspace in the list URL", () => {
    expect(workspaceWorktreesRequestPath("/Users/me/Agent Relay")).toBe(
      "/v1/workspace/worktrees?workspacePath=%2FUsers%2Fme%2FAgent+Relay",
    );
    expect(workspaceWorktreesRequestPath("  ")).toBe("/v1/workspace/worktrees");
  });

  it("maps existing mode to branch only", () => {
    expect(
      createWorkspaceWorktreeRequest({
        branch: " feature/existing ",
        mode: "existing",
        path: " /tmp/existing-worktree ",
        workspacePath: " /repo ",
      }),
    ).toEqual({
      branch: "feature/existing",
      path: "/tmp/existing-worktree",
      workspacePath: "/repo",
    });
  });

  it("maps new mode to newBranch only", () => {
    expect(
      createWorkspaceWorktreeRequest({
        branch: "feature/new",
        mode: "new",
        path: "/tmp/new-worktree",
        startPoint: " origin/main ",
      }),
    ).toEqual({
      newBranch: "feature/new",
      path: "/tmp/new-worktree",
      startPoint: "origin/main",
    });
  });

  it.each([
    { branch: "", mode: "existing", path: "/tmp/worktree" },
    { branch: "feature/new", mode: "new", path: "" },
  ])("rejects an empty branch or path", (draft) => {
    expect(() => createWorkspaceWorktreeRequest(draft)).toThrow(
      "Branch and worktree path are required.",
    );
  });

  it("builds an explicitly confirmed remove request", () => {
    expect(
      removeWorkspaceWorktreeRequest({
        path: " /tmp/linked-worktree ",
        workspacePath: " /repo ",
      }),
    ).toEqual({
      confirmed: true,
      path: "/tmp/linked-worktree",
      workspacePath: "/repo",
    });
    expect(() => removeWorkspaceWorktreeRequest({ path: " " })).toThrow(
      "Worktree path is required.",
    );
  });

  it("normalizes the optional workspace for prune", () => {
    expect(pruneWorkspaceWorktreesRequest(" /repo ")).toEqual({ workspacePath: "/repo" });
    expect(pruneWorkspaceWorktreesRequest(" ")).toEqual({});
  });
});
