import { execFile } from "node:child_process";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import {
  createGitWorktree,
  listGitWorktrees,
  parseGitWorktreeBlock,
} from "../src/workspace-ops.js";

const execFileAsync = promisify(execFile);

describe("workspace worktrees", () => {
  it("parses porcelain worktree metadata", () => {
    expect(
      parseGitWorktreeBlock(
        [
          "worktree /tmp/example",
          "HEAD 0123456789abcdef",
          "branch refs/heads/feature/test",
          "locked device offline",
        ].join("\n"),
      ),
    ).toEqual({
      bare: false,
      branch: "feature/test",
      detached: false,
      head: "0123456789abcdef",
      locked: "device offline",
      path: "/tmp/example",
      prunable: null,
    });
  });

  it("creates and lists a new branch worktree", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-relay-worktrees-"));
    const repository = join(root, "repository");
    const worktreePath = join(root, "feature-worktree");
    await execFileAsync("git", ["init", repository]);
    await execFileAsync("git", ["config", "user.email", "relay@example.invalid"], {
      cwd: repository,
    });
    await execFileAsync("git", ["config", "user.name", "Agent Relay"], { cwd: repository });
    await writeFile(join(repository, "README.md"), "fixture\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: repository });
    await execFileAsync("git", ["commit", "-m", "fixture"], { cwd: repository });

    const created = await createGitWorktree({
      newBranch: "feature/mobile",
      path: worktreePath,
      workspacePath: repository,
    });
    const listed = await listGitWorktrees(repository);

    expect(created.branch).toBe("feature/mobile");
    expect(await realpath(created.path)).toBe(await realpath(worktreePath));
    expect(listed).toEqual(
      expect.arrayContaining([expect.objectContaining({ branch: "feature/mobile" })]),
    );
  });
});
