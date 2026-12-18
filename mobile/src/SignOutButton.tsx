import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { Pressable, Text } from "react-native";
import { getAuthToken, setAuthToken } from "./api";
import { colors } from "./theme";
import { clearToken } from "./tokenStore";

/** Shown in the header only while a token is stored; clears it and the cached data, then returns to the sign in screen. */
export function SignOutButton() {
  const router = useRouter();
  const client = useQueryClient();
  if (!getAuthToken()) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Sign out"
      onPress={async () => {
        await clearToken();
        setAuthToken(null);
        client.clear();
        router.replace("/sign-in");
      }}
    >
      <Text style={{ color: colors.primary, fontWeight: "600", fontSize: 15 }}>Sign out</Text>
    </Pressable>
  );
}
