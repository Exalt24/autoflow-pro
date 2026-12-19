// When TanStack Query asks again after a failed read. Mutations are never retried (a second "start a run" would start a
// second run), so only the query client uses this.
import { ApiError, isUnauthenticated } from "./api";

/** One more try for a dropped connection, a timeout or a server error; none for a bad token or an answer that said no. */
export function shouldRetry(failureCount: number, error: unknown): boolean {
  if (isUnauthenticated(error)) return false;
  if (error instanceof ApiError && (error.code === "GRAPHQL" || error.code === "EMPTY" || error.code === "BAD_BODY")) return false;
  return failureCount < 1;
}
