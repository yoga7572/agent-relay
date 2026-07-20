import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

import { Text } from "@/components/ui/text";
import { Fonts } from "@/constants/theme";
import { providerLabel, providerTint } from "@/lib/agent-provider";

import type { AgentProviderName } from "codex-relay/api-schema";

/**
 * Composer footer pill shown for non-codex threads, replacing the Codex-only
 * model / runtime controls with a static provider indicator.
 */
export function ProviderBadge({ provider }: { provider: AgentProviderName }) {
  const tint = providerTint(provider);
  return (
    <View style={styles.container}>
      <View style={styles.badge}>
        <View style={[styles.dot, { backgroundColor: tint }]} />
        <Text style={styles.label}>{providerLabel(provider)}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignSelf: "stretch",
    flex: 1,
    justifyContent: "center",
    minWidth: 0,
  },
  badge: {
    alignItems: "center",
    alignSelf: "flex-start",
    backgroundColor: "rgba(255, 255, 255, 0.04)",
    borderColor: "rgba(255, 255, 255, 0.09)",
    borderCurve: "continuous",
    borderRadius: 12,
    borderWidth: 1,
    flexDirection: "row",
    gap: 5,
    height: 23,
    justifyContent: "center",
    paddingHorizontal: 8,
  },
  dot: {
    borderRadius: 3,
    height: 6,
    width: 6,
  },
  label: {
    color: "rgba(243, 244, 246, 0.72)",
    fontFamily: Fonts.sansMedium,
    fontSize: 11,
    lineHeight: 13,
  },
});
