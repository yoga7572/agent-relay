import type { AgentSkill } from "codex-relay/api-schema";

export type ComposerContextTrigger = "@" | "$";

export function appendComposerContextTrigger(draft: string, trigger: ComposerContextTrigger) {
  if (draft.endsWith(trigger)) {
    return { cursor: draft.length, draft };
  }

  const separator = draft && !/\s$/.test(draft) ? " " : "";
  const nextDraft = `${draft}${separator}${trigger}`;
  return { cursor: nextDraft.length, draft: nextDraft };
}

export function featuredComposerSkills(skills: AgentSkill[], limit = 5) {
  return skills
    .map((skill, index) => ({ index, skill }))
    .sort((left, right) => {
      const sourceDifference = sourcePriority(left.skill) - sourcePriority(right.skill);
      return sourceDifference || left.index - right.index;
    })
    .slice(0, limit)
    .map(({ skill }) => skill);
}

function sourcePriority(skill: AgentSkill) {
  return skill.source === "plugin" ? 0 : 1;
}
