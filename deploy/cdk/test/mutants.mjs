// Mutation check for the CDK stack: break one guard in lib/autoflow-stack.ts, run the suite,
// require it to go red, restore the file byte for byte. A survivor means a guard nothing tests.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const target = join(root, "lib", "autoflow-stack.ts");
const original = readFileSync(target, "utf8");
const hash = (s) => createHash("sha256").update(s).digest("hex");

const mutants = [
  ["key rotation off", "enableKeyRotation: true,", "enableKeyRotation: false,"],
  ["database storage not on the stack key", "      storageEncryptionKey: key,\n", ""],
  ["database public", "publiclyAccessible: false,", "publiclyAccessible: true,"],
  ["database single AZ", "multiAz: true,", "multiAz: false,"],
  ["database deletion protection off", "deletionProtection: !disposable,", "deletionProtection: false,"],
  ["database engine 15", "PostgresEngineVersion.VER_16", "PostgresEngineVersion.VER_15"],
  ["database backups one day", "backupRetention: cdk.Duration.days(7),", "backupRetention: cdk.Duration.days(1),"],
  ["database open to the internet", "database.connections.allowDefaultPortFrom(service.service, \"Backend tasks to PostgreSQL\");", "database.connections.allowDefaultPortFromAnyIpv4(\"x\");"],
  ["secret handed over as plain environment", "secrets: { DB_SECRET:", "secrets: { DB_SECRETX:"],
  ["one task only", "desiredCount: 2,", "desiredCount: 1,"],
  ["circuit breaker without rollback", "circuitBreaker: { rollback: true },", "circuitBreaker: { rollback: false },"],
  ["scaling target 90", "targetUtilizationPercent: 60,", "targetUtilizationPercent: 90,"],
  ["mutable image tags", "ecr.TagMutability.IMMUTABLE", "ecr.TagMutability.MUTABLE"],
  ["bucket public access allowed", "s3.BlockPublicAccess.BLOCK_ALL", "s3.BlockPublicAccess.BLOCK_ACLS_ONLY"],
  ["bucket accepts plain HTTP", "enforceSSL: true,", "enforceSSL: false,"],
  ["bucket not versioned", "versioned: true,", "versioned: false,"],
  ["viewers may use HTTP", "ViewerProtocolPolicy.REDIRECT_TO_HTTPS", "ViewerProtocolPolicy.ALLOW_ALL"],
  ["web ACL not attached", "webAclId: webAcl.attrArn,", ""],
  ["rate rule only counts", "action: { block: {} },", "action: { count: {} },"],
  ["rate limit far too high", "limit: 1000,", "limit: 1000000,"],
  ["managed rule group dropped", "name: \"AWSManagedRulesCommonRuleSet\"", "name: \"AWSManagedRulesAmazonIpReputationList\""],
  ["workflow retries once", "maxAttempts: 3,", "maxAttempts: 1,"],
  ["workflow failure branch dropped", "archive.addCatch(failed, { resultPath: \"$.error\" });", ""],
  ["workflow without backoff", "backoffRate: 2", "backoffRate: 1"],
  ["workflow not traced", "tracingEnabled: true,", "tracingEnabled: false,"],
  ["schedule moved", "hour: \"18\"", "hour: \"6\""],
  ["archive function cannot read the secret", "database.secret!.grantRead(archiveFn);", ""],
  ["listener ignores the certificate", "protocol: elbv2.ApplicationProtocol.HTTPS,", "protocol: elbv2.ApplicationProtocol.HTTP,"],
  ["port 80 serves instead of redirecting", "redirectHTTP: true,", "redirectHTTP: false,"],
];

let caught = 0;
const survivors = [];
try {
  for (const [name, find, replace] of mutants) {
    if (original.split(find).length !== 2) {
      console.log(`STALE ANCHOR  ${name}`);
      survivors.push(`${name} (anchor not found exactly once)`);
      continue;
    }
    writeFileSync(target, original.replace(find, replace));
    const run = spawnSync("npx", ["vitest", "run", "--reporter=dot"], { cwd: root, shell: true, encoding: "utf8" });
    if (run.status !== 0) {
      caught += 1;
      console.log(`caught   ${name}`);
    } else {
      survivors.push(name);
      console.log(`SURVIVED ${name}`);
    }
  }
} finally {
  writeFileSync(target, original);
}
if (hash(readFileSync(target, "utf8")) !== hash(original)) {
  console.error("file not restored");
  process.exit(2);
}
// The unmutated suite must be green, or "caught" means nothing.
const base = spawnSync("npx", ["vitest", "run", "--reporter=dot"], { cwd: root, shell: true, encoding: "utf8" });
if (base.status !== 0) {
  console.error("baseline is red");
  process.exit(2);
}
console.log(`\n${caught} of ${mutants.length} mutants caught, ${survivors.length} survived`);
if (survivors.length) {
  console.log(survivors.join("\n"));
  process.exit(1);
}
