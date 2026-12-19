// Exports the Android bundle as plain JavaScript with source maps, then tells Sentry about the release and uploads them:
//   npm run sentry:sourcemaps
// Needs SENTRY_AUTH_TOKEN, SENTRY_ORG and SENTRY_PROJECT (and SENTRY_URL for a region such as https://de.sentry.io).
// The release is named after the git commit and must match EXPO_PUBLIC_SENTRY_RELEASE at export time, so an event carries the same name.
// The bundle is exported without Hermes bytecode (--no-bytecode): the Sentry CLI pairs JavaScript files with their maps.
import { execFileSync } from "node:child_process";

const need = ["SENTRY_AUTH_TOKEN", "SENTRY_ORG", "SENTRY_PROJECT"];
const missing = need.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`missing ${missing.join(", ")}`);
  process.exit(1);
}

const sha = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { encoding: "utf8" }).trim();
const release = process.env.SENTRY_RELEASE ?? `autoflow-pro-mobile@${sha}`;
const run = (cmd, args, env) => execFileSync(cmd, args, { stdio: "inherit", shell: process.platform === "win32", env: { ...process.env, ...env } });
const cli = (...args) => run("npx", ["sentry-cli", ...args]);

run("npx", ["expo", "export", "--platform", "android", "--source-maps", "--no-bytecode", "--clear"], { EXPO_PUBLIC_SENTRY_RELEASE: release });
cli("release", "create", release);
// inject writes a debug id into each bundle and its map, so Sentry matches a stack frame to its map without paths
cli("sourcemap", "inject", "dist");
cli("sourcemap", "upload", "--release", release, "dist");
cli("release", "finalize", release);
console.log(`release ${release}`);
