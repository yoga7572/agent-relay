import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { apiPaths } from "../src/api-schema.js";
import { createApp } from "../src/app.js";
import {
  createGitWorktree,
  listGitWorktrees,
  parseGitWorktreeBlock,
  pruneGitWorktrees,
  removeGitWorktree,
} from "../src/workspace-ops.js";

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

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
    const { repository, root } = await createRepositoryFixture();
    const worktreePath = join(root, "feature-worktree");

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

  it("refuses main, current, locked, and dirty worktrees, then removes a clean linked checkout", async () => {
    const { repository, root } = await createRepositoryFixture();
    const lockedPath = join(root, "locked-worktree");
    const dirtyPath = join(root, "dirty-worktree");
    const cleanPath = join(root, "clean-worktree");
    await createGitWorktree({
      newBranch: "feature/locked",
      path: lockedPath,
      workspacePath: repository,
    });
    await execFileAsync("git", ["worktree", "lock", lockedPath], { cwd: repository });
    await createGitWorktree({
      newBranch: "feature/dirty",
      path: dirtyPath,
      workspacePath: repository,
    });
    await writeFile(join(dirtyPath, "dirty.txt"), "not committed\n");
    await createGitWorktree({
      newBranch: "feature/clean",
      path: cleanPath,
      workspacePath: repository,
    });
    const canonicalCleanPath = await realpath(cleanPath);

    await expect(
      removeGitWorktree({ path: repository, workspacePath: repository }),
    ).rejects.toMatchObject({ reason: "main" });
    await expect(
      removeGitWorktree({ path: cleanPath, workspacePath: cleanPath }),
    ).rejects.toMatchObject({ reason: "current" });
    await expect(
      removeGitWorktree({ path: lockedPath, workspacePath: repository }),
    ).rejects.toMatchObject({ reason: "locked" });
    await expect(
      removeGitWorktree({ path: dirtyPath, workspacePath: repository }),
    ).rejects.toMatchObject({ reason: "dirty" });

    const removed = await removeGitWorktree({ path: cleanPath, workspacePath: repository });
    expect(removed.removedPath).toBe(canonicalCleanPath);
    expect(removed.worktrees).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ path: canonicalCleanPath })]),
    );
  });

  it("prunes missing worktree metadata with git worktree prune", async () => {
    const { repository, root } = await createRepositoryFixture();
    const stalePath = join(root, "stale-worktree");
    await createGitWorktree({
      newBranch: "feature/stale",
      path: stalePath,
      workspacePath: repository,
    });
    await execFileAsync("git", ["config", "gc.worktreePruneExpire", "now"], { cwd: repository });
    await rm(stalePath, { recursive: true });

    const worktrees = await pruneGitWorktrees(repository);

    expect(worktrees).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ path: stalePath })]),
    );
  });

  it("requires confirmation at the remove API and returns the refreshed worktree list", async () => {
    const { repository, root } = await createRepositoryFixture();
    const worktreePath = join(root, "api-worktree");
    await createGitWorktree({
      newBranch: "feature/api-remove",
      path: worktreePath,
      workspacePath: repository,
    });
    const canonicalRepository = await realpath(repository);
    const canonicalWorktreePath = await realpath(worktreePath);
    const app = createApp({ workspacePath: repository });

    const unconfirmed = await app.request(apiPaths.workspaceWorktreeRemove, {
      body: JSON.stringify({ confirmed: false, path: worktreePath }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(unconfirmed.status).toBe(400);

    const removed = await app.request(apiPaths.workspaceWorktreeRemove, {
      body: JSON.stringify({ confirmed: true, path: worktreePath }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({
      removedPath: canonicalWorktreePath,
      workspacePath: repository,
      worktrees: [expect.objectContaining({ path: canonicalRepository })],
    });
  });
});

async function createRepositoryFixture() {
  const root = await mkdtemp(join(tmpdir(), "agent-relay-worktrees-"));
  temporaryDirectories.push(root);
  const repository = join(root, "repository");
  await execFileAsync("git", ["init", repository]);
  await execFileAsync("git", ["config", "user.email", "relay@example.invalid"], {
    cwd: repository,
  });
  await execFileAsync("git", ["config", "user.name", "Agent Relay"], { cwd: repository });
  await writeFile(join(repository, "README.md"), "fixture\n");
  await execFileAsync("git", ["add", "README.md"], { cwd: repository });
  await execFileAsync("git", ["commit", "-m", "fixture"], { cwd: repository });
  return { repository, root };
}
