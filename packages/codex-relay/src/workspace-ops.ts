import {
  WorkspaceTerminalOutputResponseSchema,
  type UpdateWorkspaceFileContentRequest,
  type WorkspaceTerminalOutputResponse,
} from "./api-schema.js";
import {
  openRepository,
  type DeltaType,
  type Diff,
  type DiffDelta,
  type Repository,
  type Status,
  type StatusEntry,
} from "es-git";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import * as pty from "@lydell/node-pty";

import { resolveWorkspaceTerminalShell } from "./workspace-terminal-shell.js";

export const execFileAsync = promisify(execFile);

export const WORKSPACE_FILE_PREVIEW_MAX_BYTES = 256 * 1024;

export type WorkspaceTerminalOutputChunk = {
  data: string;
  seq: number;
};

export type WorkspaceTerminalOutputSubscriber = (response: WorkspaceTerminalOutputResponse) => void;

export type WorkspaceTerminalSession = {
  child: pty.IPty;
  cols: number;
  exitCode?: number | null;
  exitedAt?: string;
  output: WorkspaceTerminalOutputChunk[];
  rows: number;
  seq: number;
  sessionId: string;
  startedAt: string;
  subscribers: Set<WorkspaceTerminalOutputSubscriber>;
  workspacePath: string;
};

export const maxWorkspaceTerminalOutputChunks = 2000;

export function normalizeFileChanges(value: unknown[]) {
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") {
      return [];
    }

    const record = item as Record<string, unknown>;
    const path = firstString(record, ["path"]);
    if (!path) {
      return [];
    }
    const rawKind = record.kind;
    const kindRecord =
      rawKind && typeof rawKind === "object" ? (rawKind as Record<string, unknown>) : undefined;
    const kind =
      firstString(kindRecord, ["type"]) ?? firstString(record, ["kind", "type"]) ?? "modified";
    const diff = typeof record.diff === "string" ? record.diff : undefined;
    const movePath =
      firstString(kindRecord, ["move_path", "movePath"]) ??
      firstString(record, ["move_path", "movePath"]);
    return [
      {
        path,
        kind,
        ...(diff === undefined ? {} : { diff }),
        ...(movePath ? { movePath } : {}),
      },
    ];
  });
}

export function fileChangePatch(changes: Array<{ diff?: string }>) {
  const patches = changes
    .map((change) => change.diff)
    .filter((diff): diff is string => typeof diff === "string" && diff.length > 0);
  return patches.length > 0 ? patches.join("\n") : undefined;
}

export type WorkspaceChangeFile = {
  additions: number;
  deletions: number;
  isBinary: boolean;
  oldPath: string | null;
  path: string;
  patch: string;
  stagedStatus: string | null;
  status: string;
  worktreeStatus: string | null;
};

export async function readWorkspaceChanges(workspacePath: string) {
  const repo = await openRepository(workspacePath);
  const [currentBranch, branches] = await Promise.all([
    currentGitBranch(workspacePath),
    listGitBranches(workspacePath),
  ]);
  const statusEntries = collectIterator<StatusEntry>(repo.statuses().iter()).filter(
    (entry) => !entry.status().ignored,
  );
  const statusByPath = new Map(statusEntries.map((entry) => [entry.path(), entry]));
  const status = statusEntries
    .map((entry) => formatStatusLine(entry.path(), entry.status()))
    .join("\n");
  const structuredDiff = createWorkspaceDiff(repo);
  const diff = await git(workspacePath, [
    "diff",
    "--no-ext-diff",
    "--no-color",
    "HEAD",
    "--",
  ]).catch(() => structuredDiff.print());
  const patchesByPath = splitDiffByPath(diff);
  structuredDiff.findSimilar({ renames: true });
  const stats = structuredDiff.stats();
  const filesByPath = new Map<string, WorkspaceChangeFile>();

  for (const delta of collectIterator<DiffDelta>(structuredDiff.deltas())) {
    const path = delta.newFile().path() ?? delta.oldFile().path();
    if (!path) {
      continue;
    }

    const patch = patchesByPath.get(path) ?? patchesByPath.get(delta.oldFile().path() ?? "") ?? "";
    const lineStats = countPatchLines(patch);
    const statusEntry = statusByPath.get(path) ?? statusByPath.get(delta.oldFile().path() ?? "");
    filesByPath.set(path, {
      additions: lineStats.additions,
      deletions: lineStats.deletions,
      isBinary: delta.newFile().isBinary() || delta.oldFile().isBinary(),
      oldPath: delta.oldFile().path(),
      path,
      patch,
      stagedStatus: statusEntry?.headToIndex()?.status() ?? null,
      status: delta.status(),
      worktreeStatus: statusEntry?.indexToWorkdir()?.status() ?? null,
    });
  }

  for (const entry of statusEntries) {
    if (filesByPath.has(entry.path())) {
      continue;
    }

    filesByPath.set(entry.path(), {
      additions: 0,
      deletions: 0,
      isBinary: false,
      oldPath: null,
      path: entry.path(),
      patch: "",
      stagedStatus: entry.headToIndex()?.status() ?? null,
      status: statusNameFromStatus(entry.status()),
      worktreeStatus: entry.indexToWorkdir()?.status() ?? null,
    });
  }

  const files = [...filesByPath.values()].sort((left, right) =>
    left.path.localeCompare(right.path),
  );
  const fileStats = {
    additions: files.reduce((total, file) => total + file.additions, 0),
    deletions: files.reduce((total, file) => total + file.deletions, 0),
    filesChanged: files.length,
  };

  return {
    branches,
    currentBranch,
    diff,
    files,
    hasChanges: files.length > 0 || Boolean(status.trim() || diff.trim()),
    status,
    stats:
      files.length > 0
        ? fileStats
        : {
            additions: Number(stats.insertions),
            deletions: Number(stats.deletions),
            filesChanged: Number(stats.filesChanged),
          },
  };
}

export async function currentGitBranch(workspacePath: string) {
  const branch = await git(workspacePath, ["branch", "--show-current"]).catch(() => "");
  return branch.trim() || null;
}

export async function localGitBranchExists(workspacePath: string, branch: string) {
  try {
    await git(workspacePath, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

export async function listGitBranches(workspacePath: string) {
  const output = await git(workspacePath, [
    "branch",
    "--format=%(HEAD)%09%(refname:short)",
    "--sort=refname",
  ]).catch(() => "");

  return output
    .split("\n")
    .map((line) => {
      const [headMarker, name] = line.split("\t");
      return {
        current: headMarker === "*",
        name: name?.trim() ?? "",
      };
    })
    .filter((branch) => branch.name.length > 0);
}

export type GitWorktree = {
  bare: boolean;
  branch: string | null;
  detached: boolean;
  head: string | null;
  locked: string | null;
  path: string;
  prunable: string | null;
};

export type GitWorktreeRemovalBlockReason = "current" | "dirty" | "locked" | "main" | "not_found";

export class GitWorktreeRemovalBlockedError extends Error {
  readonly reason: GitWorktreeRemovalBlockReason;

  constructor(reason: GitWorktreeRemovalBlockReason, message: string) {
    super(message);
    this.name = "GitWorktreeRemovalBlockedError";
    this.reason = reason;
  }
}

export async function listGitWorktrees(workspacePath: string): Promise<GitWorktree[]> {
  const output = await git(workspacePath, ["worktree", "list", "--porcelain"]);
  return output
    .split(/\n\s*\n/)
    .map((block) => parseGitWorktreeBlock(block))
    .filter((worktree): worktree is GitWorktree => Boolean(worktree));
}

export async function createGitWorktree(input: {
  branch?: string;
  newBranch?: string;
  path: string;
  startPoint?: string;
  workspacePath: string;
}) {
  const targetPath = resolve(input.path);
  const args = input.newBranch
    ? ["worktree", "add", "-b", input.newBranch, targetPath, input.startPoint ?? "HEAD"]
    : ["worktree", "add", targetPath, input.branch!];
  await git(input.workspacePath, args);
  const canonicalTargetPath = await realpath(targetPath);
  let worktree: GitWorktree | undefined;
  for (const candidate of await listGitWorktrees(input.workspacePath)) {
    if ((await realpath(candidate.path)) === canonicalTargetPath) {
      worktree = candidate;
      break;
    }
  }
  if (!worktree) {
    throw new Error(`Git created ${targetPath}, but it was not returned by worktree list.`);
  }
  return worktree;
}

export async function removeGitWorktree(input: { path: string; workspacePath: string }) {
  const worktrees = await listGitWorktrees(input.workspacePath);
  const requestedPath = await realpath(resolve(input.path)).catch(() => undefined);
  if (!requestedPath) {
    throw new GitWorktreeRemovalBlockedError(
      "not_found",
      "The requested worktree path does not exist.",
    );
  }

  let target: GitWorktree | undefined;
  let targetIndex = -1;
  for (const [index, worktree] of worktrees.entries()) {
    const worktreePath = await realpath(resolve(worktree.path)).catch(() => undefined);
    if (worktreePath === requestedPath) {
      target = worktree;
      targetIndex = index;
      break;
    }
  }
  if (!target) {
    throw new GitWorktreeRemovalBlockedError(
      "not_found",
      "The requested path is not a registered Git worktree.",
    );
  }
  if (targetIndex === 0 || target.bare) {
    throw new GitWorktreeRemovalBlockedError(
      "main",
      "The main Git worktree cannot be removed from Agent Relay.",
    );
  }

  const currentWorkspacePath = await realpath(resolve(input.workspacePath));
  if (requestedPath === currentWorkspacePath) {
    throw new GitWorktreeRemovalBlockedError(
      "current",
      "The currently selected worktree cannot remove itself.",
    );
  }
  if (target.locked) {
    throw new GitWorktreeRemovalBlockedError(
      "locked",
      `The worktree is locked${target.locked === "locked" ? "." : `: ${target.locked}`}`,
    );
  }

  const status = await git(target.path, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (status.trim()) {
    throw new GitWorktreeRemovalBlockedError(
      "dirty",
      "The worktree has uncommitted or untracked changes. Commit or clean them before removal.",
    );
  }

  // Deliberately omit --force: Git remains the final safety boundary.
  await git(input.workspacePath, ["worktree", "remove", target.path]);
  return { removedPath: target.path, worktrees: await listGitWorktrees(input.workspacePath) };
}

export async function pruneGitWorktrees(workspacePath: string) {
  await git(workspacePath, ["worktree", "prune"]);
  return listGitWorktrees(workspacePath);
}

export function parseGitWorktreeBlock(block: string): GitWorktree | undefined {
  const lines = block.split("\n").filter(Boolean);
  const pathLine = lines.find((line) => line.startsWith("worktree "));
  if (!pathLine) {
    return undefined;
  }
  const value = (prefix: string) =>
    lines
      .find((line) => line.startsWith(prefix))
      ?.slice(prefix.length)
      .trim() || null;
  const branch = value("branch ");
  const lockedLine = lines.find((line) => line === "locked" || line.startsWith("locked "));
  return {
    bare: lines.includes("bare"),
    branch: branch?.replace(/^refs\/heads\//, "") ?? null,
    detached: lines.includes("detached"),
    head: value("HEAD "),
    locked: lockedLine?.slice("locked".length).trim() || (lockedLine ? "locked" : null),
    path: pathLine.slice("worktree ".length),
    prunable: value("prunable"),
  };
}

export function createWorkspaceDiff(repo: Repository): Diff {
  const options = {
    includeUntracked: true,
    recurseUntrackedDirs: true,
    showUntrackedContent: true,
  };

  try {
    return repo.diffTreeToWorkdirWithIndex(repo.head().peelToTree(), options);
  } catch {
    return repo.diffIndexToWorkdir(undefined, options);
  }
}

export function collectIterator<T>(iterator: { next: () => IteratorResult<T, void> }) {
  const items: T[] = [];

  for (let result = iterator.next(); !result.done; result = iterator.next()) {
    items.push(result.value);
  }

  return items;
}

export function splitDiffByPath(diff: string) {
  const patches = new Map<string, string>();
  const sections = diff.split(/(?=^diff --git )/m).filter(Boolean);

  for (const section of sections) {
    const header = section.match(/^diff --git a\/(.+) b\/(.+)$/m);
    if (!header) {
      continue;
    }

    const oldPath = header[1];
    const newPath = header[2];
    patches.set(newPath, section.trimEnd());
    patches.set(oldPath, section.trimEnd());
  }

  return patches;
}

export function countPatchLines(patch: string) {
  let additions = 0;
  let deletions = 0;

  for (const line of patch.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) {
      continue;
    }

    if (line.startsWith("+")) {
      additions += 1;
    } else if (line.startsWith("-")) {
      deletions += 1;
    }
  }

  return { additions, deletions };
}

export function formatStatusLine(path: string, status: Status) {
  if (status.ignored) {
    return `!! ${path}`;
  }

  if (status.wtNew && !status.indexNew) {
    return `?? ${path}`;
  }

  return `${statusIndexCode(status)}${statusWorktreeCode(status)} ${path}`;
}

export function statusIndexCode(status: Status) {
  if (status.conflicted) {
    return "U";
  }
  if (status.indexRenamed) {
    return "R";
  }
  if (status.indexNew) {
    return "A";
  }
  if (status.indexDeleted) {
    return "D";
  }
  if (status.indexTypechange) {
    return "T";
  }
  return status.indexModified ? "M" : " ";
}

export function statusWorktreeCode(status: Status) {
  if (status.conflicted) {
    return "U";
  }
  if (status.wtRenamed) {
    return "R";
  }
  if (status.wtDeleted) {
    return "D";
  }
  if (status.wtTypechange) {
    return "T";
  }
  if (status.wtUnreadable) {
    return "?";
  }
  return status.wtModified ? "M" : " ";
}

export function statusNameFromStatus(status: Status): DeltaType {
  if (status.conflicted) {
    return "Conflicted";
  }
  if (status.indexNew || status.wtNew) {
    return "Added";
  }
  if (status.indexDeleted || status.wtDeleted) {
    return "Deleted";
  }
  if (status.indexRenamed || status.wtRenamed) {
    return "Renamed";
  }
  if (status.indexTypechange || status.wtTypechange) {
    return "Typechange";
  }
  if (status.ignored) {
    return "Ignored";
  }
  return status.current ? "Unmodified" : "Modified";
}

export async function git(cwd: string, args: string[]) {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trimEnd();
}

export function createWorkspaceTerminalSession(input: {
  cols: number;
  cwd: string;
  rows: number;
}): WorkspaceTerminalSession {
  const sessionId = randomUUID();
  const startedAt = new Date().toISOString();
  const shell = resolveWorkspaceTerminalShell();
  const child = pty.spawn(shell.command, [...shell.args], {
    cols: input.cols,
    cwd: input.cwd,
    env: {
      ...process.env,
      COLORTERM: process.env.COLORTERM ?? "truecolor",
      TERM: process.env.TERM && process.env.TERM !== "dumb" ? process.env.TERM : "xterm-256color",
    },
    name: "xterm-256color",
    rows: input.rows,
  });
  const session: WorkspaceTerminalSession = {
    child,
    cols: input.cols,
    output: [],
    rows: input.rows,
    seq: 0,
    sessionId,
    startedAt,
    subscribers: new Set(),
    workspacePath: input.cwd,
  };

  const appendOutput = (data: string) => {
    const chunk = { data, seq: session.seq };
    session.output.push(chunk);
    session.seq += 1;
    if (session.output.length > maxWorkspaceTerminalOutputChunks) {
      session.output.splice(0, session.output.length - maxWorkspaceTerminalOutputChunks);
    }
    notifyWorkspaceTerminalOutput(session, {
      chunks: [chunk],
      nextSeq: session.seq,
    });
  };

  child.onData(appendOutput);
  child.onExit(({ exitCode }) => {
    session.exitCode = exitCode;
    session.exitedAt = new Date().toISOString();
    notifyWorkspaceTerminalOutput(session, workspaceTerminalOutputResponse(session, session.seq));
  });

  return session;
}

export function closeWorkspaceTerminalSession(session: WorkspaceTerminalSession) {
  if (session.exitedAt) {
    return;
  }
  session.child.kill();
}

export function workspaceTerminalOutputResponse(
  session: WorkspaceTerminalSession,
  since: number,
): WorkspaceTerminalOutputResponse {
  return WorkspaceTerminalOutputResponseSchema.parse({
    chunks: session.output.filter((chunk) => chunk.seq >= since),
    exitCode: session.exitCode,
    exitedAt: session.exitedAt,
    nextSeq: session.seq,
  });
}

export function subscribeWorkspaceTerminalOutput(
  session: WorkspaceTerminalSession,
  subscriber: WorkspaceTerminalOutputSubscriber,
) {
  session.subscribers.add(subscriber);
  return () => {
    session.subscribers.delete(subscriber);
  };
}

export function notifyWorkspaceTerminalOutput(
  session: WorkspaceTerminalSession,
  response: WorkspaceTerminalOutputResponse,
) {
  for (const subscriber of session.subscribers) {
    subscriber(response);
  }
}

export async function listWorkspaceFiles(workspacePath: string, query: string, directory: string) {
  const normalizedQuery = query.toLowerCase();
  const isIgnored = await workspaceIgnoreMatcher(workspacePath);
  if (directory && isWorkspacePathIgnored(directory, isIgnored)) {
    return [];
  }
  const filePaths = await workspaceFilePaths(workspacePath, isIgnored);
  const entriesByPath = new Map<
    string,
    { directory: string; kind: "directory" | "file"; name: string; path: string }
  >();

  for (const entry of await workspaceDirectoryEntries(workspacePath, directory, isIgnored)) {
    entriesByPath.set(entry.path, entry);
  }

  for (const path of filePaths) {
    if (!path || path.startsWith("../") || path.includes("/.git/")) {
      continue;
    }

    if (!directory && normalizedQuery) {
      entriesByPath.set(path, {
        directory: dirname(path) === "." ? "" : dirname(path),
        kind: "file",
        name: path.split("/").pop() ?? path,
        path,
      });

      const parts = path.split("/");
      for (let index = 1; index < parts.length; index += 1) {
        const directoryPath = parts.slice(0, index).join("/");
        if (isWorkspacePathIgnored(directoryPath, isIgnored)) {
          continue;
        }
        entriesByPath.set(directoryPath, {
          directory: dirname(directoryPath) === "." ? "" : dirname(directoryPath),
          kind: "directory",
          name: parts[index - 1],
          path: directoryPath,
        });
      }
      continue;
    }

    const prefix = directory ? `${directory}/` : "";
    if (!path.startsWith(prefix)) {
      continue;
    }

    const childPath = path.slice(prefix.length);
    const childParts = childPath.split("/").filter(Boolean);
    if (childParts.length === 0) {
      continue;
    }

    if (childParts.length === 1) {
      entriesByPath.set(path, {
        directory,
        kind: "file",
        name: childParts[0],
        path,
      });
    } else {
      const directoryPath = [...(directory ? directory.split("/") : []), childParts[0]].join("/");
      if (isWorkspacePathIgnored(directoryPath, isIgnored)) {
        continue;
      }
      entriesByPath.set(directoryPath, {
        directory,
        kind: "directory",
        name: childParts[0],
        path: directoryPath,
      });
    }
  }

  return [...entriesByPath.values()]
    .filter((entry) => {
      if (!normalizedQuery) {
        return true;
      }
      return (
        entry.name.toLowerCase().includes(normalizedQuery) ||
        entry.path.toLowerCase().includes(normalizedQuery)
      );
    })
    .sort((left, right) => {
      const leftScore = workspaceFileScore(left.path, normalizedQuery);
      const rightScore = workspaceFileScore(right.path, normalizedQuery);
      if (leftScore !== rightScore) {
        return leftScore - rightScore;
      }
      if (left.kind !== right.kind) {
        return left.kind === "directory" ? -1 : 1;
      }
      return left.path.localeCompare(right.path);
    })
    .slice(0, directory || !normalizedQuery ? 160 : 80);
}

export async function readWorkspaceFileContent(workspacePath: string, requestedPath: string) {
  const relativePath = normalizeWorkspaceRelativePath(requestedPath);
  if (!relativePath.success) {
    return {
      code: "invalid_workspace_file_path",
      error: relativePath.error,
      status: 400,
      success: false as const,
    };
  }

  const rootPath = resolve(workspacePath);
  const absolutePath = resolve(rootPath, relativePath.path);
  if (!isPathInside(rootPath, absolutePath)) {
    return {
      code: "invalid_workspace_file_path",
      error: "Workspace file path must stay inside the workspace.",
      status: 400,
      success: false as const,
    };
  }

  const fileStat = await stat(absolutePath).catch(() => null);
  if (!fileStat?.isFile()) {
    return {
      code: "workspace_file_not_found",
      error: "Workspace file was not found.",
      status: 404,
      success: false as const,
    };
  }

  const bytesToRead = Math.min(fileStat.size, WORKSPACE_FILE_PREVIEW_MAX_BYTES);
  const buffer = Buffer.alloc(bytesToRead);
  if (bytesToRead > 0) {
    const handle = await open(absolutePath, "r");
    try {
      await handle.read(buffer, 0, bytesToRead, 0);
    } finally {
      await handle.close();
    }
  }

  const binary = buffer.includes(0);
  const content = binary ? "" : buffer.toString("utf8");
  return {
    content: {
      binary,
      content,
      directory: dirname(relativePath.path) === "." ? "" : dirname(relativePath.path),
      language: languageFromWorkspaceFile(relativePath.path),
      name: basename(relativePath.path),
      path: relativePath.path,
      size: fileStat.size,
      truncated: fileStat.size > WORKSPACE_FILE_PREVIEW_MAX_BYTES,
    },
    success: true as const,
  };
}

export async function updateWorkspaceFileContent(
  workspacePath: string,
  input: UpdateWorkspaceFileContentRequest,
) {
  const relativePath = normalizeWorkspaceRelativePath(input.path);
  if (!relativePath.success) {
    return {
      code: "invalid_workspace_file_path",
      error: relativePath.error,
      status: 400,
      success: false as const,
    };
  }

  const rootPath = resolve(workspacePath);
  const absolutePath = resolve(rootPath, relativePath.path);
  if (!isPathInside(rootPath, absolutePath)) {
    return {
      code: "invalid_workspace_file_path",
      error: "Workspace file path must stay inside the workspace.",
      status: 400,
      success: false as const,
    };
  }

  const fileStat = await stat(absolutePath).catch(() => null);
  if (!fileStat?.isFile()) {
    return {
      code: "workspace_file_not_found",
      error: "Workspace file was not found.",
      status: 404,
      success: false as const,
    };
  }

  await writeFile(absolutePath, input.content, "utf8");
  return readWorkspaceFileContent(workspacePath, relativePath.path);
}

export function normalizeWorkspaceRelativePath(requestedPath: string) {
  const normalized = requestedPath
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "");
  if (!normalized) {
    return { error: "Workspace file path is required.", success: false as const };
  }
  if (isAbsolute(normalized)) {
    return {
      error: "Workspace file path must be relative.",
      success: false as const,
    };
  }

  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === ".." || segment === ".git")) {
    return {
      error: "Workspace file path contains an unsupported segment.",
      success: false as const,
    };
  }

  return { path: segments.join("/"), success: true as const };
}

export function normalizeWorkspaceDirectoryPath(requestedPath: string) {
  const normalized = requestedPath
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");
  if (!normalized) {
    return { path: "", success: true as const };
  }
  if (isAbsolute(normalized)) {
    return {
      error: "Workspace directory path must be relative.",
      success: false as const,
    };
  }

  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === ".." || segment === ".git")) {
    return {
      error: "Workspace directory path contains an unsupported segment.",
      success: false as const,
    };
  }

  return { path: segments.join("/"), success: true as const };
}

export function parentWorkspaceDirectory(directory: string) {
  if (!directory) {
    return null;
  }
  const parent = dirname(directory);
  return parent === "." ? "" : parent;
}

export function isPathInside(rootPath: string, targetPath: string) {
  const pathFromRoot = relative(rootPath, targetPath);
  return Boolean(pathFromRoot) && !pathFromRoot.startsWith("..") && !isAbsolute(pathFromRoot);
}

export function languageFromWorkspaceFile(path: string) {
  const name = basename(path).toLowerCase();
  const extension = extname(name).replace(/^\./, "");
  if (name === "dockerfile") {
    return "dockerfile";
  }
  if (name === "makefile") {
    return "make";
  }
  if (name === "package.json") {
    return "json";
  }

  return (
    {
      cjs: "javascript",
      css: "css",
      diff: "diff",
      go: "go",
      htm: "html",
      html: "html",
      java: "java",
      js: "javascript",
      json: "json",
      jsx: "jsx",
      kt: "kotlin",
      lock: "yaml",
      log: "text",
      md: "markdown",
      mdx: "markdown",
      mjs: "javascript",
      plist: "xml",
      py: "python",
      rb: "ruby",
      rs: "rust",
      sh: "bash",
      swift: "swift",
      ts: "typescript",
      tsx: "tsx",
      txt: "text",
      xml: "xml",
      yaml: "yaml",
      yml: "yaml",
    }[extension] ?? extension
  );
}

export async function workspaceFilePaths(
  workspacePath: string,
  isIgnored: (path: string) => boolean,
) {
  try {
    const output = await git(workspacePath, [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
    ]);
    return output
      .split("\n")
      .filter(Boolean)
      .filter((path) => !isWorkspacePathIgnored(path, isIgnored));
  } catch {
    return recursiveWorkspaceFilePaths(workspacePath, isIgnored);
  }
}

export async function workspaceDirectoryEntries(
  workspacePath: string,
  directory: string,
  isIgnored: (path: string) => boolean,
) {
  const rootPath = resolve(workspacePath);
  const absoluteDirectory = resolve(rootPath, directory);
  if (absoluteDirectory !== rootPath && !isPathInside(rootPath, absoluteDirectory)) {
    return [];
  }

  const entries = await readdir(absoluteDirectory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && entry.name !== ".git")
    .map((entry) => {
      const path = [...(directory ? directory.split("/") : []), entry.name].join("/");
      return {
        directory,
        kind: "directory" as const,
        name: entry.name,
        path,
      };
    })
    .filter((entry) => !isWorkspacePathIgnored(entry.path, isIgnored));
}

export async function recursiveWorkspaceFilePaths(
  rootPath: string,
  isIgnored: (path: string) => boolean,
) {
  const ignoredDirectories = new Set([".git", ".expo", ".turbo", "dist", "node_modules"]);
  const results: string[] = [];

  async function visit(directory: string) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") && entry.name !== ".github") {
        continue;
      }
      const absolutePath = resolve(directory, entry.name);
      const relativePath = relative(rootPath, absolutePath).split("\\").join("/");
      if (isWorkspacePathIgnored(relativePath, isIgnored)) {
        continue;
      }
      if (entry.isDirectory()) {
        if (ignoredDirectories.has(entry.name)) {
          continue;
        }
        await visit(absolutePath);
        continue;
      }
      if (entry.isFile()) {
        results.push(relativePath);
      }
    }
  }

  await visit(rootPath);
  return results;
}

export async function workspaceIgnoreMatcher(workspacePath: string) {
  const gitignorePath = join(workspacePath, ".gitignore");
  const gitignore = await readFile(gitignorePath, "utf8").catch(() => "");
  const matchers = gitignore
    .split(/\r?\n/)
    .map((line) => gitignorePatternMatcher(line))
    .filter((matcher): matcher is (path: string) => boolean => Boolean(matcher));

  return (path: string) => matchers.some((matcher) => matcher(path.split("\\").join("/")));
}

export function isWorkspacePathIgnored(path: string, isIgnored: (path: string) => boolean) {
  const normalizedPath = path.replace(/^\/+/, "").replaceAll("\\", "/").replace(/\/+$/, "");
  if (!normalizedPath) {
    return false;
  }
  if (isIgnored(normalizedPath) || isIgnored(`${normalizedPath}/`)) {
    return true;
  }
  const parts = normalizedPath.split("/");
  for (let index = 1; index < parts.length; index += 1) {
    const ancestorPath = parts.slice(0, index).join("/");
    if (isIgnored(ancestorPath) || isIgnored(`${ancestorPath}/`)) {
      return true;
    }
  }
  return false;
}

export function gitignorePatternMatcher(line: string) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) {
    return undefined;
  }

  const directoryOnly = trimmed.endsWith("/");
  const anchored = trimmed.startsWith("/");
  const pattern = trimmed.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!pattern) {
    return undefined;
  }

  const matcher = gitignoreGlobMatcher(pattern);
  const hasSlash = pattern.includes("/");

  return (path: string) => {
    const normalizedPath = path.replace(/^\/+/, "");
    const candidates = anchored || hasSlash ? [normalizedPath] : normalizedPath.split("/");

    return candidates.some((candidate) => {
      if (directoryOnly) {
        return matcher(candidate);
      }
      return matcher(candidate);
    });
  };
}

export function gitignoreGlobMatcher(pattern: string) {
  const expression = pattern
    .split("**")
    .map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*"))
    .join(".*")
    .replace(/\?/g, "[^/]");
  const regex = new RegExp(`^${expression}(?:/.*)?$`);
  return (path: string) => regex.test(path);
}

export function workspaceFileScore(path: string, query: string) {
  if (!query) {
    return path.split("/").length;
  }
  const lowerPath = path.toLowerCase();
  const name = lowerPath.split("/").pop() ?? lowerPath;
  if (name === query) {
    return 0;
  }
  if (name.startsWith(query)) {
    return 1;
  }
  if (lowerPath.startsWith(query)) {
    return 2;
  }
  if (lowerPath.includes(`/${query}`)) {
    return 3;
  }
  return 4;
}

export function firstString(record: Record<string, unknown> | undefined, keys: string[]) {
  for (const key of keys) {
    const value = record?.[key];
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }
  return undefined;
}

export function firstNumber(record: Record<string, unknown> | undefined, keys: string[]) {
  for (const key of keys) {
    const value = record?.[key];
    if (typeof value === "number") {
      return value;
    }
  }
  return undefined;
}

export function stringArray(value: unknown) {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export const defaultWorkspacePath = process.cwd();
