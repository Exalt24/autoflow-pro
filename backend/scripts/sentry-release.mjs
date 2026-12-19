// Builds the API, then tells Sentry about the release and uploads its source maps:  npm run sentry:release
// Needs SENTRY_AUTH_TOKEN, SENTRY_ORG and SENTRY_PROJECT (and SENTRY_URL for a region such as https://de.sentry.io).
// The release is named after the git commit, so an event tells which commit produced it. Prints the release name.
import { execFileSync } from "node:child_process";

const need = ["SENTRY_AUTH_TOKEN", "SENTRY_ORG", "SENTRY_PROJECT"];
const missing = need.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`missing ${missing.join(", ")}`);
  process.exit(1);
}

const sha = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { encoding: "utf8" }).trim();
const release = process.env.SENTRY_RELEASE ?? `autoflow-pro-api@${sha}`;
const run = (cmd, args) => execFileSync(cmd, args, { stdio: "inherit", shell: process.platform === "win32" });
const cli = (...args) => run("npx", ["sentry-cli", ...args]);

run("npm", ["run", "build"]);
cli("release", "create", release);
// inject writes a debug id into each built file and its map, so Sentry matches a stack frame to its map without paths
cli("sourcemap", "inject", "dist");
cli("sourcemap", "upload", "--release", release, "dist");
cli("release", "finalize", release);
console.log(`release ${release}`);
