/**
 * Writes an update into skill folders, keeping what was there so it can be put back.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { blobIds } from "./skillMatching.ts";
import { SourceRecord } from "./skillSources.ts";

export interface FileWrite {
  /** The skill folder, with its own links resolved. */
  readonly folder: string;
  /** Inside it, with `/` separators. */
  readonly path: string;
  /** Absent removes the file. */
  readonly data?: Uint8Array;
  readonly executable?: boolean;
}

const Change = Schema.Struct({
  folder: Schema.String,
  path: Schema.String,
  /** The kept copy of what was there. Absent when there was nothing. */
  before: Schema.optionalKey(Schema.String),
  mode: Schema.optionalKey(Schema.Int),
  /** The blob id of what was written. Absent when the file was removed. */
  after: Schema.optionalKey(Schema.String),
});
type Change = typeof Change.Type;

const Kept = Schema.fromJsonString(
  Schema.Struct({
    changes: Schema.Array(Change),
    /** Each skill's record before the update, or none. */
    records: Schema.Array(
      Schema.Struct({ name: Schema.String, record: Schema.optionalKey(SourceRecord) }),
    ),
  }),
);
const decodeKept = Schema.decodeUnknownEffect(Kept);
const encodeKept = Schema.encodeSync(Kept);
export type KeptRecords = (typeof Kept.Type)["records"];

/** The path itself, never what it points to, or nothing when there is no plain file. */
const plainFile = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const stat = yield* fs.stat(file).pipe(Effect.option);
  if (Option.isNone(stat)) return undefined;
  const data = yield* fs.readFile(file);
  return { data, mode: stat.value.mode & 0o777 };
});

/** Whether writing `inside` the folder would go through a link or over a folder. */
export const leavesFolder = Effect.fnUntraced(function* (folder: string, inside: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parts = inside.split("/");
  for (let end = 1; end <= parts.length; end++) {
    const step = path.join(folder, ...parts.slice(0, end));
    if (Option.isSome(yield* fs.readLink(step).pipe(Effect.option))) return true;
    const stat = yield* fs.stat(step).pipe(Effect.option);
    if (Option.isNone(stat)) return false;
    if (stat.value.type !== (end === parts.length ? "File" : "Directory")) return true;
  }
  return false;
});

/** Put in place in one step, so an agent never reads half a file. */
const replace = Effect.fnUntraced(function* (file: string, data: Uint8Array, mode: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  const staged = `${file}.t3-new-${NodeCrypto.randomUUID()}`;
  yield* fs
    .writeFile(staged, data)
    .pipe(
      Effect.andThen(fs.chmod(staged, mode)),
      Effect.andThen(fs.rename(staged, file)),
      Effect.ensuring(fs.remove(staged, { force: true }).pipe(Effect.ignore)),
    );
});

const putBack = Effect.fnUntraced(function* (kept: string, change: Change) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(change.folder, change.path);
  if (change.before === undefined) {
    yield* fs.remove(file, { force: true });
  } else {
    const data = yield* fs.readFile(path.join(kept, change.before));
    yield* replace(file, data, change.mode ?? 0o644);
  }
});

/**
 * Applies the writes, keeping the replaced files in `kept`. Either all of them land or the
 * folders are left as they were.
 */
export const applyWrites = Effect.fn("applySkillWrites")(function* (
  kept: string,
  writes: ReadonlyArray<FileWrite>,
  records: KeptRecords,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // The SKILL.md goes in last: it is what names the other files.
  const ordered = writes.toSorted(
    (left, right) => Number(left.path === "SKILL.md") - Number(right.path === "SKILL.md"),
  );
  yield* fs.makeDirectory(kept, { recursive: true });
  const changes: Array<Change> = [];
  for (const [index, write] of ordered.entries()) {
    const existing = yield* plainFile(path.join(write.folder, write.path));
    if (existing !== undefined) yield* fs.writeFile(path.join(kept, `${index}`), existing.data);
    changes.push({
      folder: write.folder,
      path: write.path,
      ...(existing === undefined ? {} : { before: `${index}`, mode: existing.mode }),
      ...(write.data === undefined ? {} : { after: blobIds(write.data)[0]! }),
    });
  }
  // Written first, so a crash midway still leaves the way back.
  yield* writeFileStringAtomically({
    filePath: path.join(kept, "manifest.json"),
    contents: encodeKept({ changes, records }),
  });
  const done: Array<Change> = [];
  yield* Effect.forEach(
    ordered.entries(),
    ([index, write]) => {
      const change = changes[index]!;
      const file = path.join(write.folder, write.path);
      done.push(change);
      if (write.data === undefined) return fs.remove(file, { force: true });
      const mode = write.executable ? 0o755 : (change.mode ?? 0o644) & ~0o111;
      return replace(file, write.data, mode);
    },
    { discard: true },
  ).pipe(
    Effect.tapError(() =>
      Effect.forEach(done, (change) => putBack(kept, change).pipe(Effect.ignore({ log: true })), {
        discard: true,
      }),
    ),
  );
});

/**
 * Puts the folders back as `kept` has them, unless a file has changed since the update.
 * Answers with the records to restore, or with the file that stopped it.
 */
export const revertWrites = Effect.fn("revertSkillWrites")(function* (kept: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { changes, records } = yield* fs
    .readFileString(path.join(kept, "manifest.json"))
    .pipe(Effect.flatMap(decodeKept));
  // Everything is checked before anything is touched.
  for (const change of changes) {
    const file = path.join(change.folder, change.path);
    const now = yield* plainFile(file);
    const same =
      change.after === undefined
        ? now === undefined
        : now !== undefined && blobIds(now.data)[0] === change.after;
    if (!same) return { changed: file, records: [] };
  }
  yield* Effect.forEach(changes, (change) => putBack(kept, change), { discard: true });
  // Used once: a second undo would find the files changed anyway.
  yield* fs.remove(kept, { recursive: true }).pipe(Effect.ignore({ log: true }));
  return { changed: undefined, records };
});
