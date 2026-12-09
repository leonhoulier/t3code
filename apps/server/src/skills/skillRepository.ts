/**
 * Reads a repository from a throwaway clone that holds its history but none of its files.
 * Git is never run inside the user's own checkouts.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ProcessRunner } from "../processRunner.ts";
import { buildIndex, RepositoryIndex } from "./skillMatching.ts";

const MAX_LOG_BYTES = 48 * 1024 * 1024;

export class RepositoryUnreachable extends Schema.TaggedError<RepositoryUnreachable>()(
  "RepositoryUnreachable",
  {},
) {}

type Git = (args: ReadonlyArray<string>) => Effect.Effect<string, RepositoryUnreachable>;

/** Clones `url` and gives `use` a way to run git in the clone, which is then removed. */
export const withClone = Effect.fn("withSkillRepositoryClone")(function* <A, E, R>(
  url: string,
  use: (clone: { readonly directory: string; readonly git: Git }) => Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner;
  const env = yield* HostProcess.Environment;
  const directory = path.join(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-source-" }),
    "repo",
  );
  const run = (args: ReadonlyArray<string>) =>
    runner
      .run({
        command: "git",
        args: [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.symlinks=false",
          "-c",
          "core.autocrlf=false",
          "-c",
          "core.quotePath=false",
          ...args,
        ],
        env: {
          ...env,
          // No password prompt can be answered here, and no other transport is wanted.
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never",
          GIT_ALLOW_PROTOCOL: "https:ssh",
          GIT_SSH_COMMAND: env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
        },
        timeout: "2 minutes",
        maxOutputBytes: MAX_LOG_BYTES,
        outputMode: "truncate",
      })
      .pipe(
        // The cause can quote the address, which may carry a token.
        Effect.mapError(() => new RepositoryUnreachable()),
        Effect.flatMap((result) =>
          // A listing cut short would make files look removed.
          result.code === 0 && !result.stdoutTruncated
            ? Effect.succeed(result.stdout)
            : Effect.fail(new RepositoryUnreachable()),
        ),
      );
  yield* run([
    "clone",
    "--filter=blob:none",
    "--no-checkout",
    "--no-tags",
    "--quiet",
    "--",
    url,
    directory,
  ]);
  return yield* use({ directory, git: (args) => run(["-C", directory, ...args]) });
}, Effect.scoped);

const FILES_PER_REQUEST = 500;

/**
 * Puts these files of the newest commit in the clone, given as path and blob. Their contents
 * are asked for together: left to itself, git downloads them one at a time.
 */
export const checkoutFiles = Effect.fnUntraced(function* (
  git: Git,
  files: ReadonlyMap<string, string>,
) {
  const entries = [...files];
  for (let at = 0; at < entries.length; at += FILES_PER_REQUEST) {
    const batch = entries.slice(at, at + FILES_PER_REQUEST);
    yield* git([
      "-c",
      "fetch.negotiationAlgorithm=noop",
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      "--recurse-submodules=no",
      "--filter=blob:none",
      "origin",
      ...new Set(batch.map(([, blob]) => blob)),
      // A server that won't hand out single files leaves the checkout to ask its own way.
    ]).pipe(Effect.ignore);
    yield* git([
      "checkout",
      "--quiet",
      "HEAD",
      "--",
      ...batch.map(([file]) => `:(literal)${file}`),
    ]);
  }
});

export const indexClone = Effect.fnUntraced(function* (url: string, git: Git) {
  const commit = (yield* git(["rev-parse", "HEAD"])).trim();
  const log = yield* git(["log", "--all", "--raw", "--no-renames", "--no-abbrev", "--format=@%H"]);
  const tree = yield* git(["ls-tree", "-r", "-z", "--full-tree", "HEAD"]);
  return buildIndex(url, commit, log, tree);
});

const Saved = Schema.fromJsonString(RepositoryIndex);
const decodeSaved = Schema.decodeUnknownOption(Saved);
const encodeSaved = Schema.encodeSync(Saved);

const savedName = (url: string) =>
  `${NodeCrypto.createHash("sha256").update(url).digest("hex").slice(0, 32)}.json`;

/** Keeps an index in `directory` for the next scan. Failing to keep it loses nothing. */
export const keepIndex = Effect.fn("keepSkillRepositoryIndex")(function* (
  index: RepositoryIndex,
  directory: string,
) {
  const path = yield* Path.Path;
  yield* writeFileStringAtomically({
    filePath: path.join(directory, savedName(index.url)),
    contents: encodeSaved(index),
  }).pipe(Effect.ignore({ log: true }));
});

/** Fetches `url` and keeps its index in `directory`, or nothing when it can't be read. */
export const fetchIndex = Effect.fn("fetchSkillRepository")(function* (
  url: string,
  directory: string,
) {
  const index = yield* withClone(url, ({ git }) => indexClone(url, git)).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (index !== undefined) yield* keepIndex(index, directory);
  return index;
});

export const savedIndexes = Effect.fn("savedSkillRepositories")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
  const read = yield* Effect.forEach(
    names.filter((name) => name.endsWith(".json")),
    (name) =>
      fs.readFileString(path.join(directory, name)).pipe(
        Effect.map(decodeSaved),
        Effect.orElseSucceed(() => Option.none<RepositoryIndex>()),
      ),
    { concurrency: 4 },
  );
  return read.flatMap(Option.toArray);
});
