// A small typed client for the autoflow-pro GraphQL API (backend/src/graphql/schema.graphql). It uses fetch directly:
// the phone needs five operations, so a full GraphQL client library would be more code than the calls themselves.
import type { RunState } from "./progress";

export const DEFAULT_URL = "http://localhost:4000/graphql";

export function graphqlUrl(): string {
  return process.env.EXPO_PUBLIC_GRAPHQL_URL ?? DEFAULT_URL;
}

export interface RunSummary {
  id: string;
  state: RunState;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  completedSteps: string[];
  totalSteps: number;
  error: string | null;
  cancelRequested: boolean;
}

export interface WorkflowSummary {
  id: string;
  name: string;
  description: string | null;
  steps: Array<{ id: string; type: string }>;
  runCount: number;
  lastRun: RunSummary | null;
}

/** A GraphQL "user error" member of a result union (NotFoundError, ConflictError, ...), or a transport failure. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type Fetch = typeof fetch;

export function isUnauthenticated(error: unknown): boolean {
  return error instanceof ApiError && error.code === "UNAUTHENTICATED";
}

export const REQUEST_TIMEOUT_MS = 8000;

// The access token the screens send. The root layout loads it from secure storage before the first screen renders.
let authToken: string | null = null;
export function setAuthToken(token: string | null): void {
  authToken = token;
}
export function getAuthToken(): string | null {
  return authToken;
}

export interface GqlOptions {
  /** Overrides the stored token (the sign in screen checks a token before it is saved). */
  token?: string | null;
  timeoutMs?: number;
}

export async function gql<T>(
  query: string,
  variables: Record<string, unknown> = {},
  doFetch: Fetch = fetch,
  url = graphqlUrl(),
  opts: GqlOptions = {},
): Promise<T> {
  const token = opts.token === undefined ? authToken : opts.token;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  // One timer covers the wait for the answer and the read of its body, so a server that stalls cannot hang a screen.
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res: Response;
    try {
      res = await doFetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ query, variables }),
        signal: controller.signal,
      });
    } catch {
      if (controller.signal.aborted) throw new ApiError(`The server did not answer within ${Math.ceil(timeoutMs / 1000)} seconds`, "TIMEOUT");
      throw new ApiError(`Cannot reach the server at ${url}`, "NETWORK");
    }
    if (res.status === 401) throw new ApiError("Sign in required", "UNAUTHENTICATED");
    if (!res.ok) throw new ApiError(`The server answered ${res.status}`, "HTTP");
    // The timer also covers the body, so a body that stalls is aborted here and must read as the same timeout as a stalled answer.
    let body: { data?: T; errors?: Array<{ message: string }> };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      if (controller.signal.aborted) throw new ApiError(`The server did not answer within ${Math.ceil(timeoutMs / 1000)} seconds`, "TIMEOUT");
      throw new ApiError("The server sent an answer the app could not read", "BAD_BODY");
    }
    if (body.errors?.length) throw new ApiError(body.errors.map((e) => e.message).join("; "), "GRAPHQL");
    if (!body.data) throw new ApiError("The server sent no data", "EMPTY");
    return body.data;
  } finally {
    clearTimeout(timer);
  }
}

/** Asks the server for one workflow with the given token, so the sign in screen can tell a good token from a bad one. */
export async function verifyToken(token: string, doFetch?: Fetch, url?: string): Promise<void> {
  await gql(`query { workflows(first: 1) { edges { node { id } } } }`, {}, doFetch, url, { token });
}

const RUN_FIELDS = `id state createdAt startedAt finishedAt completedSteps totalSteps error cancelRequested`;

export async function listWorkflows(doFetch?: Fetch, url?: string): Promise<WorkflowSummary[]> {
  const data = await gql<{ workflows: { edges: Array<{ node: WorkflowSummary }> } }>(
    `query { workflows(first: 50) { edges { node { id name description steps { id type } runCount lastRun { ${RUN_FIELDS} } } } } }`,
    {},
    doFetch,
    url,
  );
  return data.workflows.edges.map((e) => e.node);
}

export async function getWorkflow(id: string, doFetch?: Fetch, url?: string): Promise<{ workflow: WorkflowSummary; runs: RunSummary[] } | null> {
  const data = await gql<{ workflow: (WorkflowSummary & { runs: { edges: Array<{ node: RunSummary }> } }) | null }>(
    `query ($id: ID!) { workflow(id: $id) { id name description steps { id type } runCount lastRun { ${RUN_FIELDS} } runs(first: 20) { edges { node { ${RUN_FIELDS} } } } } }`,
    { id },
    doFetch,
    url,
  );
  if (!data.workflow) return null;
  const { runs, ...workflow } = data.workflow;
  return { workflow, runs: runs.edges.map((e) => e.node) };
}

interface UserError {
  __typename: string;
  message?: string;
  code?: string;
}

function unwrapRun(result: (RunSummary & { __typename: "Run" }) | UserError): RunSummary {
  if (result.__typename === "Run") return result as RunSummary;
  const err = result as UserError;
  throw new ApiError(err.message ?? err.__typename, err.code ?? err.__typename);
}

export async function startRun(workflowId: string, doFetch?: Fetch, url?: string): Promise<RunSummary> {
  const data = await gql<{ startRun: (RunSummary & { __typename: "Run" }) | UserError }>(
    `mutation ($input: StartRunInput!) { startRun(input: $input) { __typename ... on Run { ${RUN_FIELDS} } ... on UserError { message code } } }`,
    { input: { workflowId } },
    doFetch,
    url,
  );
  return unwrapRun(data.startRun);
}

export async function cancelRun(runId: string, doFetch?: Fetch, url?: string): Promise<RunSummary> {
  const data = await gql<{ cancelRun: (RunSummary & { __typename: "Run" }) | UserError }>(
    `mutation ($runId: ID!) { cancelRun(runId: $runId) { __typename ... on Run { ${RUN_FIELDS} } ... on UserError { message code } } }`,
    { runId },
    doFetch,
    url,
  );
  return unwrapRun(data.cancelRun);
}
