import type { ActiveTurnBehavior } from "codex-relay/api-schema";

import { codexRelayStorage } from "./codex-relay-server-url-storage";

const activeTurnBehaviorStorageKey = "agent-relay.active-turn-behavior";

export function getActiveTurnBehavior(): ActiveTurnBehavior {
  return codexRelayStorage.getString(activeTurnBehaviorStorageKey) === "steer" ? "steer" : "queue";
}

export function setActiveTurnBehavior(behavior: ActiveTurnBehavior) {
  codexRelayStorage.set(activeTurnBehaviorStorageKey, behavior);
}
