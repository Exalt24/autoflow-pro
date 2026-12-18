import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { isUnauthenticated, setAuthToken, verifyToken } from "../src/api";
import { colors } from "../src/theme";
import { saveToken } from "../src/tokenStore";

export default function SignInScreen() {
  const router = useRouter();
  const client = useQueryClient();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    const value = token.trim();
    if (!value) {
      setError("Enter the access token first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // The server is asked first, so a wrong token never reaches secure storage.
      await verifyToken(value);
      await saveToken(value);
      setAuthToken(value);
      client.clear();
      router.replace("/");
    } catch (e) {
      setError(isUnauthenticated(e) ? "That token was not accepted." : e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.page}>
      <Text style={styles.title}>Sign in</Text>
      <Text style={styles.muted}>The server asks for an access token before it lists workflows.</Text>
      <Text style={styles.label}>Access token</Text>
      <TextInput
        accessibilityLabel="Access token"
        testID="token-input"
        style={styles.input}
        value={token}
        onChangeText={setToken}
        placeholder="Access token"
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry
        editable={!busy}
        onSubmitEditing={() => void submit()}
      />
      {error ? (
        <Text style={styles.error} accessibilityLiveRegion="polite">
          {error}
        </Text>
      ) : null}
      <Pressable testID="sign-in-submit" accessibilityRole="button" accessibilityLabel="Sign in" disabled={busy} onPress={() => void submit()} style={[styles.button, busy && { opacity: 0.6 }]}>
        {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.buttonText}>Sign in</Text>}
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, padding: 24, gap: 12, justifyContent: "center" },
  title: { fontSize: 24, fontWeight: "700", color: colors.text },
  muted: { color: colors.muted, fontSize: 14 },
  label: { color: colors.text, fontSize: 14, fontWeight: "600", marginTop: 8 },
  input: { borderWidth: 1, borderColor: colors.border, backgroundColor: colors.card, borderRadius: 10, padding: 12, fontSize: 16, color: colors.text },
  error: { color: colors.tone.bad, fontSize: 14 },
  button: { backgroundColor: colors.primary, paddingVertical: 12, borderRadius: 10, alignItems: "center" },
  buttonText: { color: "#fff", fontWeight: "700", fontSize: 16 },
});
