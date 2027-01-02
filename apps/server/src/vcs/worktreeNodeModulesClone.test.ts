// oxlint-disable effecttsgo/node-builtin-import -- Fixtures use native filesystem symlinks and copy-on-write checks.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as ServerConfig from "../config.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as CheckoutCloner from "./CheckoutCloner.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { cloneWorktreeNodeModules } from "./worktreeNodeModulesClone.ts";

const layerTest = Layer.mergeAll(NodeServices.layer);
const layerDriver = GitVcsDriver.layer.pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "worktree-node-modules-driver-" }),
  ),
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

const copyClone = (source: string, destination: string) =>
  Effect.try({
    try: () => void NodeChildProcess.execFileSync("cp", ["-a", source, destination]),
    catch: (cause) => new CheckoutCloner.CheckoutCloneError({ source, destination, cause }),
  });

const fixture = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "worktree-node-modules-" });
  const sourceRoot = path.join(root, "source");
  const targetRoot = path.join(root, "target");
  const sourceNodeModules = path.join(sourceRoot, "node_modules");
  yield* fileSystem.makeDirectory(path.join(sourceNodeModules, "effect"), { recursive: true });
  yield* fileSystem.makeDirectory(path.join(sourceRoot, "apps", "web", "node_modules", "pkg"), {
    recursive: true,
  });
  yield* fileSystem.makeDirectory(path.join(targetRoot, "apps", "web"), { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(sourceNodeModules, "effect", "package.json"),
    '{"name":"effect"}\n',
  );
  yield* fileSystem.writeFileString(path.join(sourceNodeModules, "root.txt"), "source\n");
  yield* fileSystem.writeFileString(
    path.join(sourceRoot, "apps", "web", "node_modules", "pkg", "index.js"),
    "nested\n",
  );
  NodeFS.symlinkSync("root.txt", path.join(sourceNodeModules, "root-link"));
  return { root, sourceRoot, targetRoot, path, fileSystem };
});

const runClone = (
  sourceRoot: string,
  targetRoot: string,
  clone: (
    source: string,
    destination: string,
  ) => Effect.Effect<void, CheckoutCloner.CheckoutCloneError>,
) =>
  cloneWorktreeNodeModules({ sourceRoot, targetRoot }).pipe(
    Effect.provideService(CheckoutCloner.CheckoutCloner, clone),
    Effect.provide(layerTest),
  );

const sh = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });

describe("cloneWorktreeNodeModules", () => {
  it.effect("clones root and nested node_modules with symlink and write isolation", () =>
    Effect.gen(function* () {
      const { sourceRoot, targetRoot, path, fileSystem } = yield* fixture;
      yield* runClone(sourceRoot, targetRoot, copyClone);
      const sourceFile = path.join(sourceRoot, "node_modules", "root.txt");
      const targetFile = path.join(targetRoot, "node_modules", "root.txt");
      assert.equal(yield* fileSystem.readFileString(targetFile), "source\n");
      assert.equal(
        NodeFS.readlinkSync(path.join(targetRoot, "node_modules", "root-link")),
        "root.txt",
      );
      assert.equal(
        yield* fileSystem.readFileString(
          path.join(targetRoot, "apps", "web", "node_modules", "pkg", "index.js"),
        ),
        "nested\n",
      );
      NodeFS.writeFileSync(targetFile, "target\n");
      assert.equal(NodeFS.readFileSync(sourceFile, "utf8"), "source\n");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("skips when the cloner is absent or the source is not a real directory", () =>
    Effect.gen(function* () {
      const { sourceRoot, targetRoot, path } = yield* fixture;
      yield* cloneWorktreeNodeModules({ sourceRoot, targetRoot });
      assert.isFalse(NodeFS.existsSync(path.join(targetRoot, "node_modules")));
      NodeFS.rmSync(path.join(sourceRoot, "node_modules"), { recursive: true });
      NodeFS.symlinkSync("missing", path.join(sourceRoot, "node_modules"));
      yield* runClone(sourceRoot, targetRoot, copyClone);
      assert.isFalse(NodeFS.existsSync(path.join(targetRoot, "node_modules")));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("preserves a target directory and dangling symlink", () =>
    Effect.gen(function* () {
      const { sourceRoot, targetRoot, path, fileSystem } = yield* fixture;
      yield* fileSystem.makeDirectory(path.join(targetRoot, "node_modules"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(targetRoot, "node_modules", "keep.txt"),
        "keep\n",
      );
      yield* runClone(sourceRoot, targetRoot, copyClone);
      assert.equal(
        yield* fileSystem.readFileString(path.join(targetRoot, "node_modules", "keep.txt")),
        "keep\n",
      );
      NodeFS.rmSync(path.join(targetRoot, "node_modules"), { recursive: true });
      NodeFS.symlinkSync("missing", path.join(targetRoot, "node_modules"));
      yield* runClone(sourceRoot, targetRoot, copyClone);
      assert.equal(NodeFS.readlinkSync(path.join(targetRoot, "node_modules")), "missing");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("skips when the source and target use different devices", () =>
    Effect.gen(function* () {
      const { sourceRoot, targetRoot, path, fileSystem } = yield* fixture;
      const mismatchedFileSystem = {
        ...fileSystem,
        lstat: (file: string) =>
          fileSystem
            .lstat(file)
            .pipe(
              Effect.map((info) => (file === targetRoot ? { ...info, dev: info.dev + 1n } : info)),
            ),
      };
      yield* cloneWorktreeNodeModules({ sourceRoot, targetRoot }).pipe(
        Effect.provideService(CheckoutCloner.CheckoutCloner, copyClone),
        Effect.provideService(FileSystem.FileSystem, mismatchedFileSystem),
        Effect.provide(layerTest),
      );
      assert.isFalse(NodeFS.existsSync(path.join(targetRoot, "node_modules")));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("preserves EEXIST and cleans failed clone targets", () =>
    Effect.gen(function* () {
      const { sourceRoot, targetRoot, path } = yield* fixture;
      const eexist = (source: string, destination: string) =>
        Effect.fail(new CheckoutCloner.CheckoutCloneError({ source, destination, errno: 17 }));
      yield* runClone(sourceRoot, targetRoot, eexist);
      assert.isFalse(NodeFS.existsSync(path.join(targetRoot, "node_modules")));
      const failed = (source: string, destination: string) =>
        Effect.gen(function* () {
          NodeFS.mkdirSync(destination, { recursive: true });
          return yield* new CheckoutCloner.CheckoutCloneError({
            source,
            destination,
            errno: 5,
          });
        });
      yield* runClone(sourceRoot, targetRoot, failed);
      assert.isFalse(NodeFS.existsSync(path.join(targetRoot, "node_modules")));
      const unsupported = (source: string, destination: string) =>
        Effect.fail(new CheckoutCloner.CheckoutCloneError({ source, destination, errno: 18 }));
      yield* runClone(sourceRoot, targetRoot, unsupported);
      assert.isFalse(NodeFS.existsSync(path.join(targetRoot, "node_modules")));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("uses native clonefile on macOS when available", () =>
    Effect.gen(function* () {
      const native = yield* CheckoutCloner.CheckoutCloner.pipe(
        Effect.provide(CheckoutCloner.layer),
      );
      if (native === undefined) return;
      const { sourceRoot, targetRoot, path, fileSystem } = yield* fixture;
      yield* runClone(sourceRoot, targetRoot, native);
      assert.equal(
        yield* fileSystem.readFileString(path.join(targetRoot, "node_modules", "root.txt")),
        "source\n",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("integrates with GitVcsDriver and skips when the cloner is absent", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "worktree-node-modules-driver-",
      });
      const repo = path.join(root, "repo");
      const clonedTarget = path.join(root, "cloned");
      const skippedTarget = path.join(root, "skipped");
      NodeFS.mkdirSync(repo);
      sh(repo, ["init", "-q", "-b", "main"]);
      sh(repo, ["config", "user.name", "Test"]);
      sh(repo, ["config", "user.email", "test@example.com"]);
      NodeFS.writeFileSync(path.join(repo, "README.md"), "test\n");
      NodeFS.mkdirSync(path.join(repo, "node_modules", "effect"), { recursive: true });
      NodeFS.writeFileSync(path.join(repo, "node_modules", "effect", "package.json"), "{}\n");
      sh(repo, ["add", "README.md"]);
      sh(repo, ["commit", "-qm", "initial"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver
        .createWorktree({
          cwd: repo,
          path: clonedTarget,
          refName: "main",
          newRefName: "feature/cloned",
        })
        .pipe(Effect.provideService(CheckoutCloner.CheckoutCloner, copyClone));
      assert.equal(
        NodeFS.readFileSync(
          path.join(clonedTarget, "node_modules", "effect", "package.json"),
          "utf8",
        ),
        "{}\n",
      );
      yield* driver
        .createWorktree({
          cwd: repo,
          path: skippedTarget,
          refName: "main",
          newRefName: "feature/skipped",
        })
        .pipe(Effect.provideService(CheckoutCloner.CheckoutCloner, undefined));
      assert.isFalse(NodeFS.existsSync(path.join(skippedTarget, "node_modules")));
    }).pipe(Effect.provide(layerDriver)),
  );
});
