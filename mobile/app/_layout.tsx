import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import { setAuthToken } from "../src/api";
import { shouldRetry } from "../src/retry";
import { SignOutButton } from "../src/SignOutButton";
import { colors } from "../src/theme";
import { loadToken } from "../src/tokenStore";

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: shouldRetry } } });

export default function RootLayout() {
  // The stored token is read before the first screen asks the server for anything.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    void loadToken()
      .then(setAuthToken)
      .catch(() => setAuthToken(null))
      .finally(() => setReady(true));
  }, []);
  if (!ready) return null;

  return (
    <QueryClientProvider client={queryClient}>
      <StatusBar style="dark" />
      <Stack screenOptions={{ headerStyle: { backgroundColor: colors.card }, headerTintColor: colors.text, contentStyle: { backgroundColor: colors.background } }}>
        <Stack.Screen name="index" options={{ title: "Workflows", headerRight: () => <SignOutButton /> }} />
        <Stack.Screen name="workflow/[id]" options={{ title: "Runs" }} />
        <Stack.Screen name="sign-in" options={{ title: "Sign in", headerBackVisible: false }} />
      </Stack>
    </QueryClientProvider>
  );
}
