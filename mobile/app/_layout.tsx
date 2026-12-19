import { QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import { setAuthToken } from "../src/api";
import { initMonitoring, reportError, Sentry, sendCheckEvent } from "../src/monitoring";
import { shouldRetry } from "../src/retry";
import { SignOutButton } from "../src/SignOutButton";
import { colors } from "../src/theme";
import { loadToken } from "../src/tokenStore";

initMonitoring();

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: shouldRetry } },
  // A failed read or write is shown on its screen; the ones that mean a bug or a broken server also go to Sentry.
  queryCache: new QueryCache({ onError: (error) => reportError(error, "query") }),
});

function RootLayout() {
  // The stored token is read before the first screen asks the server for anything.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    sendCheckEvent();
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

// wrap() reports a crash in the React tree and a JavaScript error nothing else caught.
export default Sentry.wrap(RootLayout);
