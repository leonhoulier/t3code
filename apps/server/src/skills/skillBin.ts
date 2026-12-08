// @effect-diagnostics nodeBuiltinImport:off
/**
 * Where uninstalled skills go. Entries are only ever moved, links and folders alike, so
 * putting them back is the same move the other way.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import { SkillLibraryError, type SkillBinEntry } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const Manifest = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    removedAt: Schema.String,
    names: Schema.Array(Schema.String),
    items: Schema.Array(Schema.Struct({ from: Schema.String, kept: Schema.String })),
  }),
);
const decodeManifest = Schema.decodeUnknownOption(Manifest);
const encodeManifest = Schema.encodeSync(Manifest);

const MANIFEST = "manifest.json";

/** True for anything at `file`, including a link that leads nowhere. */
const present = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  if (Option.isSome(yield* fs.readLink(file).pipe(Effect.option))) return true;
  return yield* fs.exists(file).pipe(Effect.orElseSucceed(() => true));
});

const readManifest = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(directory, MANIFEST)).pipe(
    Effect.map((text) => Option.getOrUndefined(decodeManifest(text))),
    Effect.orElseSucceed(() => undefined),
  );
});

/** Drops an emptied entry. Anything still inside keeps it. */
const discard = Effect.fnUntraced(
  function* (directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const names = yield* fs.readDirectory(directory);
    if (names.some((name) => name !== MANIFEST)) return;
    yield* fs.remove(path.join(directory, MANIFEST), { force: true });
    // Removes an empty directory and nothing else.
    yield* Effect.tryPromise({
      try: () => NodeFSP.rmdir(directory),
      catch: (cause) => new SkillLibraryError({ reason: "failed", path: directory, cause }),
    });
  },
  Effect.ignore({ log: true }),
);

/** Renames every pair, or none: a failure moves back what already went. */
const moveAll = Effect.fnUntraced(function* (
  moves: ReadonlyArray<{ readonly from: string; readonly to: string }>,
) {
  const fs = yield* FileSystem.FileSystem;
  const done: Array<{ readonly from: string; readonly to: string }> = [];
  for (const move of moves) {
    yield* fs.rename(move.from, move.to).pipe(
      Effect.mapError(
        (cause) => new SkillLibraryError({ reason: "failed", path: move.from, cause }),
      ),
      Effect.tapError(() =>
        Effect.forEach(done.toReversed(), (undo) =>
          fs.rename(undo.to, undo.from).pipe(Effect.ignore({ log: true })),
        ),
      ),
    );
    done.push(move);
  }
});

/** What can still be put back, newest first. */
export const listBin = Effect.fn("listSkillBin")(function* (binDirectory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ids = yield* fs.readDirectory(binDirectory).pipe(Effect.orElseSucceed(() => []));
  const entries: Array<SkillBinEntry> = [];
  for (const id of ids) {
    const directory = path.join(binDirectory, id);
    const manifest = yield* readManifest(directory);
    if (manifest === undefined) continue;
    let held = false;
    for (const item of manifest.items) {
      held ||= yield* present(path.join(directory, item.kept));
    }
    if (held) entries.push({ id, names: manifest.names, removedAt: manifest.removedAt });
  }
  return entries.toSorted((left, right) => right.removedAt.localeCompare(left.removedAt));
});

export const moveToBin = Effect.fn("moveSkillsToBin")(function* (
  binDirectory: string,
  names: ReadonlyArray<string>,
  paths: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const id = NodeCrypto.randomUUID();
  const directory = path.join(binDirectory, id);
  const items = paths.map((from, index) => ({ from, kept: String(index) }));
  const removedAt = DateTime.formatIso(yield* DateTime.now);
  // Written first, so even a crash midway leaves a record of where everything was.
  yield* fs.makeDirectory(directory, { recursive: true }).pipe(
    Effect.andThen(
      writeFileStringAtomically({
        filePath: path.join(directory, MANIFEST),
        contents: encodeManifest({ version: 1, removedAt, names, items }),
      }),
    ),
    Effect.mapError((cause) => new SkillLibraryError({ reason: "failed", path: directory, cause })),
  );
  yield* moveAll(
    items.map((item) => ({ from: item.from, to: path.join(directory, item.kept) })),
  ).pipe(Effect.tapError(() => discard(directory)));
  return id;
}, Effect.uninterruptible);

export const restoreFromBin = Effect.fn("restoreSkillsFromBin")(function* (
  binDirectory: string,
  id: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const missing = new SkillLibraryError({ reason: "notFound", path: id });
  // An id is one this module made, never a path.
  if (!/^[0-9a-f-]+$/.test(id)) return yield* missing;
  const directory = path.join(binDirectory, id);
  const manifest = yield* readManifest(directory);
  if (manifest === undefined) return yield* missing;
  const moves: Array<{ from: string; to: string }> = [];
  const occupied: Array<string> = [];
  for (const item of manifest.items) {
    const kept = path.join(directory, item.kept);
    // Not there when an earlier removal stopped midway: it never left.
    if (!(yield* present(kept))) continue;
    // Something put there since, such as a reinstall, is never replaced: that part
    // stays in the bin, and the rest still goes back.
    if (yield* present(item.from)) occupied.push(item.from);
    else moves.push({ from: kept, to: item.from });
  }
  if (moves.length === 0 && occupied.length > 0) {
    return yield* new SkillLibraryError({ reason: "occupied", path: occupied[0]! });
  }
  yield* Effect.forEach(
    moves,
    (move) => fs.makeDirectory(path.dirname(move.to), { recursive: true }),
    { discard: true },
  ).pipe(
    Effect.mapError((cause) => new SkillLibraryError({ reason: "failed", path: directory, cause })),
  );
  yield* moveAll(moves);
  yield* discard(directory);
  return { occupied };
}, Effect.uninterruptible);
