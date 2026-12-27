import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import * as CheckoutCloner from "./CheckoutCloner.ts";

const MAX_NESTED_WORKSPACES = 4;
const SKIPPED_DIRECTORY_NAMES = new Set([
  ".",
  "..",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  "vendor",
  "coverage",
]);
const UNSUPPORTED_ERRNOS = new Set([18, 45, 95, 102]);

type DirectoryInfo = FileSystem.File.Info;

const readDirectoryInfo = Effect.fn("cloneWorktreeNodeModules.readDirectoryInfo")(function* (
  fileSystem: FileSystem.FileSystem,
  path: string,
) {
  return yield* fileSystem.lstat(path).pipe(Effect.orElseSucceed(() => null));
});

const isDirectory = (info: DirectoryInfo | null): info is DirectoryInfo =>
  info?.type === "Directory";

const cloneDirectory = Effect.fn("cloneWorktreeNodeModules.cloneDirectory")(function* (input: {
  readonly clone: (
    source: string,
    destination: string,
  ) => Effect.Effect<void, CheckoutCloner.CheckoutCloneError>;
  readonly fileSystem: FileSystem.FileSystem;
  readonly source: string;
  readonly destination: string;
}) {
  const existing = yield* readDirectoryInfo(input.fileSystem, input.destination);
  if (existing !== null) return false;

  const result = yield* Effect.exit(input.clone(input.source, input.destination));
  if (result._tag === "Success") return true;

  const error = Cause.findError(result.cause);
  if (Result.isSuccess(error) && error.success.errno === 17) {
    return false;
  }

  yield* input.fileSystem.remove(input.destination, { recursive: true }).pipe(Effect.ignore);
  if (Result.isSuccess(error)) {
    yield* Effect.logWarning(
      UNSUPPORTED_ERRNOS.has(error.success.errno ?? -1)
        ? "node_modules clone is unsupported on this filesystem"
        : "node_modules clone failed",
      {
        source: input.source,
        destination: input.destination,
        errno: error.success.errno,
        cause: error.success.cause,
      },
    );
  } else {
    yield* Effect.logWarning("node_modules clone was interrupted or failed", {
      source: input.source,
      destination: input.destination,
      cause: result.cause,
    });
  }
  return false;
});

const discoverNestedNodeModules = Effect.fn("cloneWorktreeNodeModules.discoverNestedNodeModules")(
  function* (fileSystem: FileSystem.FileSystem, path: Path.Path, sourceRoot: string) {
    const candidates: Array<{ readonly source: string; readonly relativeParent: string }> = [];
    const readEntries = Effect.fn("cloneWorktreeNodeModules.readEntries")(function* (
      relativeParent: string,
    ) {
      const directory = path.join(sourceRoot, relativeParent);
      const entries = yield* fileSystem
        .readDirectory(directory)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      return entries;
    });
    const addWorkspace = Effect.fn("cloneWorktreeNodeModules.addWorkspace")(function* (
      relativeParent: string,
    ) {
      const workspace = path.join(sourceRoot, relativeParent);
      const workspaceInfo = yield* readDirectoryInfo(fileSystem, workspace);
      if (!isDirectory(workspaceInfo)) return;
      const nodeModules = path.join(workspace, "node_modules");
      const nodeModulesInfo = yield* readDirectoryInfo(fileSystem, nodeModules);
      if (isDirectory(nodeModulesInfo)) {
        candidates.push({ source: nodeModules, relativeParent });
      }
    });
    for (const entry of yield* readEntries("")) {
      if (SKIPPED_DIRECTORY_NAMES.has(entry) || entry.startsWith(".")) continue;
      yield* addWorkspace(entry);
      for (const child of yield* readEntries(entry)) {
        if (SKIPPED_DIRECTORY_NAMES.has(child) || child.startsWith(".")) continue;
        yield* addWorkspace(path.join(entry, child));
      }
    }
    return candidates;
  },
);

export const cloneWorktreeNodeModules = Effect.fn("cloneWorktreeNodeModules")(function* (input: {
  readonly sourceRoot: string;
  readonly targetRoot: string;
}) {
  const clone = yield* CheckoutCloner.CheckoutCloner;
  if (clone === undefined) return;

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sourceRoot = path.resolve(input.sourceRoot);
  const targetRoot = path.resolve(input.targetRoot);
  if (sourceRoot === targetRoot || targetRoot.startsWith(`${sourceRoot}${path.sep}node_modules`))
    return;

  const sourceNodeModules = path.join(sourceRoot, "node_modules");
  const targetNodeModules = path.join(targetRoot, "node_modules");
  const sourceInfo = yield* readDirectoryInfo(fileSystem, sourceNodeModules);
  if (!isDirectory(sourceInfo)) return;
  const targetInfo = yield* readDirectoryInfo(fileSystem, targetRoot);
  if (!isDirectory(targetInfo) || sourceInfo.dev !== targetInfo.dev) return;
  if (
    !(yield* cloneDirectory({
      clone,
      fileSystem,
      source: sourceNodeModules,
      destination: targetNodeModules,
    }))
  )
    return;

  const nested = yield* discoverNestedNodeModules(fileSystem, path, sourceRoot);
  yield* Effect.forEach(
    nested,
    ({ source, relativeParent }) =>
      Effect.gen(function* () {
        const targetWorkspace = path.join(targetRoot, relativeParent);
        const targetWorkspaceInfo = yield* readDirectoryInfo(fileSystem, targetWorkspace);
        const sourceNestedInfo = yield* readDirectoryInfo(fileSystem, source);
        if (
          !isDirectory(targetWorkspaceInfo) ||
          !isDirectory(sourceNestedInfo) ||
          sourceNestedInfo.dev !== targetWorkspaceInfo.dev
        )
          return;
        const destination = path.join(targetWorkspace, "node_modules");
        yield* cloneDirectory({ clone, fileSystem, source, destination });
      }),
    { concurrency: MAX_NESTED_WORKSPACES, discard: true },
  );
});
