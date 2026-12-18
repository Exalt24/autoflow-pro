import { useQuery } from "@tanstack/react-query";
import { Redirect, useRouter } from "expo-router";
import { ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from "react-native";
import { isUnauthenticated, listWorkflows, type WorkflowSummary } from "../src/api";
import { pollInterval, runLabel } from "../src/progress";
import { colors } from "../src/theme";

function WorkflowRow({ item }: { item: WorkflowSummary }) {
  const router = useRouter();
  const last = item.lastRun ? runLabel(item.lastRun) : null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Open ${item.name}`}
      style={styles.card}
      android_ripple={{ color: colors.border }}
      onPress={() => router.push({ pathname: "/workflow/[id]", params: { id: item.id } })}
    >
      <Text style={styles.name}>{item.name}</Text>
      {item.description ? <Text style={styles.muted}>{item.description}</Text> : null}
      <View style={styles.meta}>
        <Text style={styles.muted}>{item.steps.length} steps</Text>
        <Text style={styles.muted}>{item.runCount} runs</Text>
        {last ? <Text style={[styles.last, { color: colors.tone[last.tone] }]}>{last.text}</Text> : <Text style={styles.muted}>Never run</Text>}
      </View>
    </Pressable>
  );
}

export default function WorkflowsScreen() {
  const query = useQuery({
    queryKey: ["workflows"],
    queryFn: () => listWorkflows(),
    // Keep the last-run label moving while any workflow has a run in flight.
    refetchInterval: (q) => pollInterval((q.state.data ?? []).flatMap((w) => (w.lastRun ? [w.lastRun.state] : []))),
  });

  if (query.isPending) return <ActivityIndicator style={styles.center} size="large" color={colors.primary} />;
  if (query.isError && isUnauthenticated(query.error)) return <Redirect href="/sign-in" />;
  if (query.isError) {
    return (
      <View style={styles.center}>
        <Text style={styles.errorTitle}>Cannot load workflows</Text>
        <Text style={styles.muted}>{query.error.message}</Text>
        <Pressable accessibilityRole="button" onPress={() => query.refetch()} style={styles.retry}>
          <Text style={styles.retryText}>Try again</Text>
        </Pressable>
      </View>
    );
  }
  return (
    <FlatList
      contentContainerStyle={styles.list}
      data={query.data}
      keyExtractor={(w) => w.id}
      renderItem={({ item }) => <WorkflowRow item={item} />}
      refreshControl={<RefreshControl refreshing={query.isRefetching} onRefresh={() => void query.refetch()} />}
      ListEmptyComponent={<Text style={styles.muted}>No workflows yet.</Text>}
    />
  );
}

const styles = StyleSheet.create({
  list: { padding: 16, gap: 12 },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 8 },
  card: { backgroundColor: colors.card, borderRadius: 12, padding: 14, borderWidth: 1, borderColor: colors.border, gap: 6 },
  name: { fontSize: 17, fontWeight: "700", color: colors.text },
  muted: { color: colors.muted, fontSize: 13 },
  meta: { flexDirection: "row", gap: 14, alignItems: "center", marginTop: 2 },
  last: { fontSize: 13, fontWeight: "700", marginLeft: "auto" },
  errorTitle: { fontSize: 17, fontWeight: "700", color: colors.tone.bad },
  retry: { marginTop: 8, paddingVertical: 10, paddingHorizontal: 18, borderRadius: 8, backgroundColor: colors.primary },
  retryText: { color: "#fff", fontWeight: "600" },
});
