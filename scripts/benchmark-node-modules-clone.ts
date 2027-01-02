// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone benchmark uses synchronous process and filesystem APIs.
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CheckoutCloner from "../apps/server/src/vcs/CheckoutCloner.ts";
import { cloneWorktreeNodeModules } from "../apps/server/src/vcs/worktreeNodeModulesClone.ts";

const root = process.cwd();
const runs = 5;
const temporaryRoot = `/tmp/bench-astra-t3-${process.pid}`;
const pathWithBinaries = {
  ...process.env,
  PATH: `${NodePath.join(root, "node_modules/.bin")}:${process.env.PATH ?? ""}`,
};
const cloneLayer = Layer.mergeAll(CheckoutCloner.layer, NodeServices.layer, NodeCrypto.layer);

const run = (command: string, args: ReadonlyArray<string>, cwd = root) =>
  NodeChildProcess.execFileSync(command, args, { cwd, env: pathWithBinaries, stdio: "pipe" });

const diskUsage = () => {
  const line = NodeChildProcess.execFileSync("df", ["-k", root], { encoding: "utf8" })
    .trim()
    .split("\n")
    .at(-1)!;
  return Number(line.trim().split(/\s+/)[3]);
};

const install = (directory: string) => {
  run("vp", ["i", "--frozen-lockfile"], directory);
};

const clone = async (directory: string) => {
  await Effect.runPromise(
    cloneWorktreeNodeModules({ sourceRoot: root, targetRoot: directory }).pipe(
      Effect.provide(cloneLayer),
    ),
  );
};

const verifyClone = (directory: string) => {
  const requireFrom = NodeModule.createRequire(
    NodePath.join(directory, "apps/server/package.json"),
  );
  const resolved = requireFrom.resolve("effect/package.json");
  const physicalDirectory = NodeFS.realpathSync(directory);
  if (!resolved.startsWith(`${physicalDirectory}${NodePath.sep}`)) {
    throw new Error(`effect resolved outside ${directory}: ${resolved}`);
  }
  const sourceFile = NodeModule.createRequire(
    NodePath.join(root, "apps/server/package.json"),
  ).resolve("effect/package.json");
  const targetFile = resolved;
  const sourceBefore = NodeFS.readFileSync(sourceFile);
  NodeFS.writeFileSync(
    targetFile,
    Buffer.concat([NodeFS.readFileSync(targetFile), Buffer.from("\n")]),
  );
  const sourceAfter = NodeFS.readFileSync(sourceFile);
  if (!sourceBefore.equals(sourceAfter)) throw new Error("clone write changed source node_modules");
};

const measure = async (label: string, operation: () => Promise<void>, directory: string) => {
  const lag = NodePerfHooks.monitorEventLoopDelay({ resolution: 10 });
  lag.enable();
  const before = diskUsage();
  const started = performance.now();
  let error = "";
  try {
    await operation();
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  const elapsedMs = performance.now() - started;
  lag.disable();
  const result = {
    label,
    elapsedMs: Number(elapsedMs.toFixed(1)),
    maxLagMs: Number((lag.max / 1e6).toFixed(1)),
    diskDeltaKb: diskUsage() - before,
    error,
  };
  console.log(JSON.stringify({ ...result, directory }));
  if (error) throw new Error(`${label}: ${error}`);
  return result;
};

const main = async () => {
  NodeFS.rmSync(temporaryRoot, { recursive: true, force: true });
  run("git", ["worktree", "prune"]);
  const results: Array<Awaited<ReturnType<typeof measure>>> = [];
  try {
    for (let index = 0; index < runs; index++) {
      for (const label of ["before", "after"] as const) {
        const directory = NodePath.join(temporaryRoot, `${label}-${index}`);
        run("git", ["worktree", "add", "--detach", directory, "HEAD"]);
        results.push(
          await measure(
            `${label}-${index + 1}`,
            async () => {
              if (label === "before") {
                install(directory);
              } else {
                await clone(directory);
                verifyClone(directory);
              }
            },
            directory,
          ),
        );
        run("git", ["worktree", "remove", "--force", directory]);
      }
    }
    const reconciliationDirectory = NodePath.join(temporaryRoot, "after-follow-up");
    run("git", ["worktree", "add", "--detach", reconciliationDirectory, "HEAD"]);
    results.push(
      await measure(
        "after-follow-up-install",
        async () => {
          await clone(reconciliationDirectory);
          verifyClone(reconciliationDirectory);
          install(reconciliationDirectory);
        },
        reconciliationDirectory,
      ),
    );
    run("git", ["worktree", "remove", "--force", reconciliationDirectory]);
  } finally {
    NodeFS.rmSync(temporaryRoot, { recursive: true, force: true });
    run("git", ["worktree", "prune"]);
  }
  if (results.some((result) => result.error)) throw new Error("benchmark errors occurred");
  console.log(JSON.stringify({ runs: results.length, errors: 0, results }));
};

await main();
