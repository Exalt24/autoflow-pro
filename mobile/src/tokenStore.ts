// The access token lives in the platform's secure store (Android Keystore through expo-secure-store), never in plain storage.
import * as SecureStore from "expo-secure-store";

const KEY = "autoflow.accessToken";

export const loadToken = (): Promise<string | null> => SecureStore.getItemAsync(KEY);
export const saveToken = (token: string): Promise<void> => SecureStore.setItemAsync(KEY, token);
export const clearToken = (): Promise<void> => SecureStore.deleteItemAsync(KEY);
