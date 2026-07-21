import type { AgentSkill } from "../src/api-schema.js";
import { describe, expect, it } from "vitest";

import {
  appendComposerContextTrigger,
  featuredComposerSkills,
} from "../../../apps/mobile/src/lib/composer-context-actions.js";

describe("mobile composer context actions", () => {
  it("appends file and skill triggers without damaging the draft", () => {
    expect(appendComposerContextTrigger("Inspect this", "@")).toEqual({
      cursor: 14,
      draft: "Inspect this @",
    });
    expect(appendComposerContextTrigger("Inspect this ", "$")).toEqual({
      cursor: 14,
      draft: "Inspect this $",
    });
    expect(appendComposerContextTrigger("@", "@")).toEqual({ cursor: 1, draft: "@" });
  });

  it("features plugin skills before other skill sources", () => {
    const skills = [
      skill("workspace", "review"),
      skill("plugin", "documents"),
      skill("personal", "imagegen"),
      skill("plugin", "pdf"),
    ];

    expect(featuredComposerSkills(skills, 3).map(({ name }) => name)).toEqual([
      "documents",
      "pdf",
      "review",
    ]);
  });
});

function skill(source: AgentSkill["source"], name: string): AgentSkill {
  return {
    description: `${name} description`,
    displayName: name,
    id: `${source}:${name}`,
    name,
    path: `/skills/${name}/SKILL.md`,
    source,
    sourceLabel: source,
  };
}
