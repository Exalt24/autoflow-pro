// Which errors are worth a Sentry event. Pure, so node can test it without the React Native SDK.
import { ApiError } from "./api";

/**
 * A bug or a broken server is reported. A wrong token, a dropped connection, a timeout and an answer that said no are
 * the everyday life of a phone on a weak signal: they are shown to the person and would only bury the real errors.
 */
export function shouldReport(error: unknown): boolean {
  if (error instanceof ApiError) return error.code === "HTTP" || error.code === "BAD_BODY";
  return true;
}
