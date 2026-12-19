import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as Haptics from "expo-haptics";
import { Redirect, Stack, useLocalSearchParams } from "expo-router";
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { cancelRun, getWorkflow, isUnauthenticated, startRun } from "../../src/api";
import { pollInterval } from "../../src/progress";
import { RunCard } from "../../src/RunCard";
import { startOnce } from "../../src/startRun";
import { colors } from "../../src/theme";

export default function WorkflowScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const client = useQueryClient();
  const key = ["workflow", id];

  const query = useQuery({
    queryKey: key,
    queryFn: () => getWorkflow(id),
    // One second while a run is moving, five once every run has settled.
    refetchInterval: (q) => pollInterval((q.state.data?.runs ?? []).map((r) => r.state)),
  });

  const refresh = () => {
    void client.invalidateQueries({ queryKey: key });
    void client.invalidateQueries({ queryKey: ["workflows"] });
  };
  const start = useMutation({
    // A lost answer is checked against the run list before it is shown as a failure (docs/bugs/002-lost-start-answer.md).
    mutationFn: () =>
      startOnce(new Set((query.data?.runs ?? []).map((r) => r.id)), {
        start: () => startRun(id),
        runs: async () => (await getWorkflow(id))?.runs ?? [],
      }),
    onSuccess: () => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      refresh();
    },
  });
  const cancel = useMutation({ mutationFn: (runId: string) => cancelRun(runId), onSuccess: refresh });

  if (query.isPending) return <ActivityIndicator style={styles.center} size="large" color={colors.primary} />;
  if (query.isError && isUnauthenticated(query.error)) return <Redirect href="/sign-in" />;
  if (query.isError) {
    return (
      <View style={styles.center}>
        <Text style={styles.errorTitle}>Cannot load this workflow</Text>
        <Text style={styles.muted}>{query.error.message}</Text>
      </View>
    );
  }
  if (!query.data) {
    return (
      <View style={styles.center}>
        <Text style={styles.errorTitle}>Workflow not found</Text>
      </View>
    );
  }

  const { workflow, runs } = query.data;
  return (
    <>
      <Stack.Screen options={{ title: workflow.name }} />
      <FlatList
        contentContainerStyle={styles.list}
        data={runs}
        keyExtractor={(r) => r.id}
        ListHeaderComponent={
          <View style={styles.header}>
            <Text style={styles.muted}>{workflow.steps.map((s) => `${s.id} (${s.type})`).join("  >  ")}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Start a run"
              disabled={start.isPending}
              onPress={() => start.mutate()}
              style={({ pressed }) => [styles.start, (pressed || start.isPending) && { opacity: 0.6 }]}
            >
              <Text style={styles.startText}>{start.isPending ? "Starting..." : "Start a run"}</Text>
            </Pressable>
            {start.isError ? <Text style={styles.error}>{start.error.message}</Text> : null}
            {start.data?.kind === "recovered" ? <Text style={styles.muted}>The run did start, the answer got lost on the way.</Text> : null}
            {cancel.isError ? <Text style={styles.error}>{cancel.error.message}</Text> : null}
          </View>
        }
        renderItem={({ item }) => <RunCard run={item} onCancel={(runId) => cancel.mutate(runId)} cancelling={cancel.isPending && cancel.variables === item.id} />}
        ListEmptyComponent={<Text style={styles.muted}>No runs yet. Start one above.</Text>}
      />
    </>
  );
}

const styles = StyleSheet.create({
  list: { padding: 16, gap: 12 },
  header: { gap: 10, marginBottom: 4 },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 8 },
  muted: { color: colors.muted, fontSize: 13 },
  error: { color: colors.tone.bad, fontSize: 13 },
  errorTitle: { fontSize: 17, fontWeight: "700", color: colors.tone.bad },
  start: { backgroundColor: colors.primary, paddingVertical: 12, borderRadius: 10, alignItems: "center" },
  startText: { color: "#fff", fontWeight: "700", fontSize: 16 },
});
