import { Pressable, StyleSheet, Text, View } from "react-native";
import type { RunSummary } from "./api";
import { formatDuration, isFinal, progressFraction, runLabel } from "./progress";
import { colors } from "./theme";

interface Props {
  run: RunSummary;
  onCancel?: (runId: string) => void;
  cancelling?: boolean;
}

export function RunCard({ run, onCancel, cancelling }: Props) {
  const label = runLabel(run);
  const color = colors.tone[label.tone];
  const duration = formatDuration(run.startedAt, run.finishedAt, new Date());
  const canCancel = !!onCancel && !isFinal(run.state) && !run.cancelRequested;
  return (
    <View style={styles.card} testID={`run-${run.id}`}>
      <View style={styles.row}>
        <Text style={[styles.state, { color }]}>{label.text}</Text>
        {duration ? <Text style={styles.muted}>{duration}</Text> : null}
      </View>
      <View style={styles.track}>
        <View style={[styles.fill, { width: `${Math.round(progressFraction(run) * 100)}%`, backgroundColor: color }]} />
      </View>
      {run.error ? <Text style={styles.error}>{run.error}</Text> : null}
      {run.completedSteps.length > 0 ? <Text style={styles.muted}>Done: {run.completedSteps.join(", ")}</Text> : null}
      {canCancel ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Cancel this run"
          disabled={cancelling}
          onPress={() => onCancel(run.id)}
          style={({ pressed }) => [styles.cancel, pressed && { opacity: 0.6 }]}
        >
          <Text style={styles.cancelText}>{cancelling ? "Cancelling..." : "Cancel run"}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.card, borderRadius: 12, padding: 14, borderWidth: 1, borderColor: colors.border, gap: 8 },
  row: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  state: { fontSize: 16, fontWeight: "700" },
  muted: { color: colors.muted, fontSize: 13 },
  error: { color: colors.tone.bad, fontSize: 13 },
  track: { height: 6, borderRadius: 3, backgroundColor: colors.border, overflow: "hidden" },
  fill: { height: 6, borderRadius: 3 },
  cancel: { alignSelf: "flex-start", paddingVertical: 8, paddingHorizontal: 14, borderRadius: 8, borderWidth: 1, borderColor: colors.tone.warn },
  cancelText: { color: colors.tone.warn, fontWeight: "600" },
});
