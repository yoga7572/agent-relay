import type { WorkspaceWorktree } from "codex-relay/api-schema";
import { useEffect, useState } from "react";
import { ActivityIndicator, Alert, Pressable, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

import { ThemedText } from "@/components/themed-text";
import {
  AppBottomSheet,
  AppBottomSheetTextInput,
  SheetActionRow,
  SheetSelectedDot,
} from "@/components/ui/bottom-sheet";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Text as UiText } from "@/components/ui/text";
import { Colors, Fonts, Spacing } from "@/constants/theme";
import { createWorkspaceWorktree, listWorkspaceWorktrees } from "@/lib/codex-relay-api";
import { hapticSelection } from "@/lib/haptics";
import {
  createWorkspaceWorktreeRequest,
  type WorkspaceWorktreeCreateMode,
} from "@/lib/workspace-worktree-request";

export function GitWorktreePanel({
  isRunning,
  workspacePath,
}: {
  isRunning: boolean;
  workspacePath?: string;
}) {
  const [branchDraft, setBranchDraft] = useState("");
  const [createError, setCreateError] = useState<string>();
  const [isCreating, setCreating] = useState(false);
  const [isLoading, setLoading] = useState(false);
  const [isSheetOpen, setSheetOpen] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [mode, setMode] = useState<WorkspaceWorktreeCreateMode>("new");
  const [pathDraft, setPathDraft] = useState("");
  const [reloadVersion, setReloadVersion] = useState(0);
  const [worktrees, setWorktrees] = useState<WorkspaceWorktree[]>([]);

  useEffect(() => {
    if (!workspacePath) {
      setWorktrees([]);
      setLoadError(undefined);
      return;
    }

    let active = true;
    setLoading(true);
    setLoadError(undefined);
    void listWorkspaceWorktrees({ workspacePath })
      .then((response) => {
        if (active) {
          setWorktrees(response.worktrees);
        }
      })
      .catch((error: unknown) => {
        if (active) {
          setLoadError(errorMessage(error));
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [reloadVersion, workspacePath]);

  if (!workspacePath) {
    return null;
  }
  const selectedWorkspacePath = workspacePath;

  const canCreate =
    !isRunning && !isCreating && branchDraft.trim().length > 0 && pathDraft.trim().length > 0;

  function openCreateSheet() {
    hapticSelection();
    setMode("new");
    setBranchDraft("");
    setPathDraft(defaultWorktreePath(selectedWorkspacePath));
    setCreateError(undefined);
    setSheetOpen(true);
  }

  async function submitWorktree() {
    if (!canCreate) {
      return;
    }

    setCreating(true);
    setCreateError(undefined);
    try {
      const response = await createWorkspaceWorktree(
        createWorkspaceWorktreeRequest({
          branch: branchDraft,
          mode,
          path: pathDraft,
          workspacePath: selectedWorkspacePath,
        }),
      );
      setSheetOpen(false);
      setReloadVersion((value) => value + 1);
      Alert.alert("Worktree created", response.message);
    } catch (error) {
      setCreateError(errorMessage(error));
    } finally {
      setCreating(false);
    }
  }

  return (
    <>
      <View style={styles.panel}>
        <View style={styles.header}>
          <View style={styles.headerCopy}>
            <ThemedText type="smallBold" style={styles.title}>
              Worktrees
            </ThemedText>
            <ThemedText type="small" themeColor="textSecondary" style={styles.subtitle}>
              {isRunning
                ? "Stop the active turn before creating a worktree."
                : `${worktrees.length} linked checkout${worktrees.length === 1 ? "" : "s"}`}
            </ThemedText>
          </View>
          <Button
            accessibilityLabel="Create worktree"
            accessibilityRole="button"
            className="h-9 rounded-md border border-border bg-secondary/80 px-3"
            disabled={isRunning || isCreating}
            onPress={openCreateSheet}
            size="sm"
            variant="secondary"
          >
            <Icon name="newThread" size={14} tintColor={Colors.dark.text} />
            <UiText style={styles.createButtonText}>Create</UiText>
          </Button>
        </View>

        {isLoading && worktrees.length === 0 ? (
          <View style={styles.loadingRow}>
            <ActivityIndicator color={Colors.dark.textSecondary} size="small" />
            <ThemedText type="small" themeColor="textSecondary">
              Loading worktrees
            </ThemedText>
          </View>
        ) : loadError ? (
          <View style={styles.errorCard}>
            <ThemedText type="smallBold">Unable to load worktrees</ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              {loadError}
            </ThemedText>
            <Pressable
              accessibilityLabel="Retry loading worktrees"
              accessibilityRole="button"
              onPress={() => setReloadVersion((value) => value + 1)}
              style={({ pressed }) => [styles.retryButton, pressed && styles.pressed]}
            >
              <Icon name="refresh" size={14} tintColor={Colors.dark.text} />
              <ThemedText type="smallBold">Retry</ThemedText>
            </Pressable>
          </View>
        ) : (
          <View style={styles.worktreeList}>
            {worktrees.map((worktree) => (
              <WorktreeCard key={worktree.path} worktree={worktree} />
            ))}
          </View>
        )}
      </View>

      <AppBottomSheet
        title="Create Worktree"
        subtitle={workspaceDisplayName(selectedWorkspacePath)}
        onClose={() => setSheetOpen(false)}
        visible={isSheetOpen}
      >
        <View style={styles.sheetContent}>
          <View style={styles.modeList}>
            <SheetActionRow
              accessibilityLabel="Use an existing branch"
              icon="branch"
              onPress={() => {
                setMode("existing");
                setCreateError(undefined);
              }}
              selected={mode === "existing"}
              subtitle="Check out a branch that already exists."
              title="Existing branch"
              trailing={<SheetSelectedDot selected={mode === "existing"} />}
            />
            <SheetActionRow
              accessibilityLabel="Create a new branch"
              icon="newThread"
              onPress={() => {
                setMode("new");
                setCreateError(undefined);
              }}
              selected={mode === "new"}
              subtitle="Create the branch from the current HEAD."
              title="New branch"
              trailing={<SheetSelectedDot selected={mode === "new"} />}
            />
          </View>

          <View style={styles.fieldGroup}>
            <UiText style={styles.fieldLabel}>
              {mode === "existing" ? "Existing branch" : "New branch"}
            </UiText>
            <AppBottomSheetTextInput
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={setBranchDraft}
              placeholder={mode === "existing" ? "main" : "feature/mobile-worktree"}
              placeholderTextColor={Colors.dark.textSecondary}
              selectionColor={Colors.dark.text}
              style={styles.input}
              value={branchDraft}
            />
          </View>

          <View style={styles.fieldGroup}>
            <UiText style={styles.fieldLabel}>Worktree path</UiText>
            <AppBottomSheetTextInput
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={setPathDraft}
              onSubmitEditing={() => void submitWorktree()}
              placeholder="/path/to/project-worktree"
              placeholderTextColor={Colors.dark.textSecondary}
              returnKeyType="done"
              selectionColor={Colors.dark.text}
              style={styles.input}
              value={pathDraft}
            />
          </View>

          {createError ? (
            <ThemedText type="small" style={styles.createError}>
              {createError}
            </ThemedText>
          ) : null}

          <Button
            accessibilityLabel="Create worktree now"
            accessibilityRole="button"
            className="h-11 rounded-md"
            disabled={!canCreate}
            onPress={() => void submitWorktree()}
          >
            {isCreating ? (
              <ActivityIndicator color={Colors.dark.text} size="small" />
            ) : (
              <Icon name="branch" size={16} tintColor={Colors.dark.text} />
            )}
            <UiText style={styles.submitText}>{isCreating ? "Creating" : "Create worktree"}</UiText>
          </Button>
        </View>
      </AppBottomSheet>
    </>
  );
}

function WorktreeCard({ worktree }: { worktree: WorkspaceWorktree }) {
  const branch = worktree.branch ? worktree.branch.replace(/^refs\/heads\//, "") : undefined;
  const status = [
    worktree.detached ? "detached" : undefined,
    worktree.locked ? `locked: ${worktree.locked}` : undefined,
    worktree.prunable ? `prunable: ${worktree.prunable}` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <View style={styles.worktreeCard}>
      <View style={styles.worktreeHeading}>
        <View style={styles.worktreeTitleRow}>
          <Icon name="branch" size={14} tintColor={Colors.dark.text} />
          <ThemedText type="smallBold" style={styles.worktreeTitle} numberOfLines={1}>
            {branch ?? (worktree.bare ? "Bare repository" : "Detached HEAD")}
          </ThemedText>
        </View>
        <ThemedText type="code" themeColor="textSecondary" style={styles.headText}>
          {worktree.head?.slice(0, 8) ?? "no HEAD"}
        </ThemedText>
      </View>
      <UiText selectable style={styles.pathText}>
        {worktree.path}
      </UiText>
      {status ? (
        <ThemedText type="small" themeColor="textSecondary" style={styles.statusText}>
          {status}
        </ThemedText>
      ) : null}
    </View>
  );
}

function defaultWorktreePath(workspacePath: string) {
  return `${workspacePath.replace(/\/+$/, "")}-worktree`;
}

function workspaceDisplayName(workspacePath: string) {
  return workspacePath.split("/").filter(Boolean).at(-1) ?? workspacePath;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

const styles = StyleSheet.create({
  panel: {
    backgroundColor: "rgba(255, 255, 255, 0.06)",
    borderColor: "rgba(132, 145, 165, 0.22)",
    borderRadius: 8,
    borderWidth: 1,
    gap: Spacing.two,
    padding: Spacing.two,
  },
  header: {
    alignItems: "center",
    flexDirection: "row",
    gap: Spacing.two,
    justifyContent: "space-between",
  },
  headerCopy: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 13,
    lineHeight: 18,
  },
  subtitle: {
    fontSize: 12,
    lineHeight: 16,
  },
  createButtonText: {
    color: Colors.dark.text,
    fontFamily: Fonts.sansBold,
    fontSize: 12,
  },
  loadingRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: Spacing.two,
    minHeight: 46,
  },
  errorCard: {
    backgroundColor: "rgba(255, 143, 143, 0.07)",
    borderRadius: 6,
    gap: Spacing.one,
    padding: Spacing.two,
  },
  retryButton: {
    alignItems: "center",
    alignSelf: "flex-start",
    flexDirection: "row",
    gap: Spacing.one,
    marginTop: Spacing.one,
  },
  pressed: {
    opacity: 0.7,
  },
  worktreeList: {
    gap: Spacing.one,
  },
  worktreeCard: {
    backgroundColor: "rgba(0, 0, 0, 0.18)",
    borderColor: "rgba(132, 145, 165, 0.18)",
    borderRadius: 6,
    borderWidth: 1,
    gap: Spacing.half,
    padding: Spacing.two,
  },
  worktreeHeading: {
    alignItems: "center",
    flexDirection: "row",
    gap: Spacing.two,
    justifyContent: "space-between",
  },
  worktreeTitleRow: {
    alignItems: "center",
    flex: 1,
    flexDirection: "row",
    gap: Spacing.one,
    minWidth: 0,
  },
  worktreeTitle: {
    flex: 1,
    minWidth: 0,
  },
  headText: {
    fontSize: 10,
    lineHeight: 14,
  },
  pathText: {
    color: Colors.dark.textSecondary,
    fontFamily: Fonts.mono,
    fontSize: 11,
    lineHeight: 16,
  },
  statusText: {
    fontSize: 11,
    lineHeight: 15,
  },
  sheetContent: {
    gap: Spacing.three,
  },
  modeList: {
    gap: Spacing.one,
  },
  fieldGroup: {
    gap: Spacing.one,
  },
  fieldLabel: {
    color: Colors.dark.text,
    fontFamily: Fonts.sansBold,
    fontSize: 12,
    lineHeight: 16,
  },
  input: {
    backgroundColor: "rgba(0, 0, 0, 0.22)",
    borderColor: "rgba(255, 255, 255, 0.16)",
    borderRadius: 8,
    borderWidth: 1,
    color: Colors.dark.text,
    fontFamily: Fonts.mono,
    fontSize: 14,
    minHeight: 48,
    paddingHorizontal: Spacing.two,
    paddingVertical: Spacing.one,
  },
  createError: {
    color: "#FF9A9A",
    fontSize: 12,
    lineHeight: 17,
  },
  submitText: {
    color: Colors.dark.text,
    fontFamily: Fonts.sansBold,
    fontSize: 14,
  },
});
