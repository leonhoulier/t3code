/**
 * Adds up skill use across the agents' session files. What each file showed is cached
 * with its size and date, so only files written since are read again.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";

import { listTranscriptFiles } from "../usage/usageTranscriptReader.ts";
import { readSkillUses, type SkillHistoryFormat } from "./skillUsageReader.ts";

class SkillHistoryUnreadable extends Schema.TaggedError<SkillHistoryUnreadable>()(
  "SkillHistoryUnreadable",
  { path: Schema.String, cause: Schema.Defect() },
) {}

const CachedFile = Schema.Struct({
  size: Schema.Number,
  mtimeMs: Schema.Number,
  first: Schema.optionalKey(Schema.Number),
  uses: Schema.Array(Schema.Tuple([Schema.String, Schema.Number])),
});

const Cache = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    files: Schema.Record(Schema.String, CachedFile),
  }),
);
const decodeCache = Schema.decodeUnknownOption(Cache);
const encodeCache = Schema.encodeSync(Cache);

export interface SkillHistory {
  /** The start of the oldest session inside the window. */
  readonly since: number;
  readonly folders: ReadonlyMap<string, { readonly count: number; readonly lastUsedAt: number }>;
}

export const collectSkillUses = Effect.fn("collectSkillUses")(function* (input: {
  readonly sources: ReadonlyArray<{
    readonly format: SkillHistoryFormat;
    readonly directory: string;
  }>;
  readonly cacheFile: string;
  /** Older use is left out. */
  readonly sinceMs: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const cached = yield* fs.readFileString(input.cacheFile).pipe(
    Effect.map((text) => Option.getOrUndefined(decodeCache(text))?.files),
    Effect.orElseSucceed(() => undefined),
  );
  const next: Record<string, typeof CachedFile.Type> = {};
  let read = 0;
  const history = new Map<SkillHistoryFormat, Array<typeof CachedFile.Type>>();

  for (const { format, directory } of input.sources) {
    const { files } = yield* Effect.promise(() => listTranscriptFiles(directory, input.sinceMs));
    const parsed = yield* Effect.forEach(
      files,
      (file) =>
        Effect.gen(function* () {
          const known = cached?.[file.path];
          if (known?.size === file.size && known.mtimeMs === file.mtimeMs) return known;
          read += 1;
          const result = yield* Effect.tryPromise({
            try: (signal) => readSkillUses(file.path, format, signal),
            catch: (cause) => new SkillHistoryUnreadable({ path: file.path, cause }),
          }).pipe(Effect.option);
          if (Option.isNone(result)) return undefined;
          const { first, uses } = result.value;
          return {
            size: file.size,
            mtimeMs: file.mtimeMs,
            ...(first === undefined ? {} : { first }),
            uses,
          };
        }).pipe(
          Effect.tap((entry) =>
            Effect.sync(() => {
              if (entry !== undefined) next[file.path] = entry;
            }),
          ),
        ),
      { concurrency: 4 },
    );
    history.set(format, [
      ...(history.get(format) ?? []),
      ...parsed.filter((entry) => entry !== undefined),
    ]);
  }

  if (read > 0 || Object.keys(next).length !== Object.keys(cached ?? {}).length) {
    // Losing the cache only costs the next read its head start.
    yield* writeFileStringAtomically({
      filePath: input.cacheFile,
      contents: encodeCache({ version: 1, files: next }),
    }).pipe(Effect.ignore({ log: true }));
  }

  const result = new Map<SkillHistoryFormat, SkillHistory>();
  for (const [format, files] of history) {
    if (files.length === 0) continue;
    const folders = new Map<string, { count: number; lastUsedAt: number }>();
    // A resumed or forked session repeats the lines before it.
    const seen = new Set<string>();
    let since = Number.POSITIVE_INFINITY;
    for (const file of files) {
      since = Math.min(since, file.first ?? file.mtimeMs);
      for (const [folder, at] of file.uses) {
        const key = `${at}\0${folder}`;
        if (at < input.sinceMs || seen.has(key)) continue;
        seen.add(key);
        const total = folders.get(folder) ?? { count: 0, lastUsedAt: at };
        total.count += 1;
        total.lastUsedAt = Math.max(total.lastUsedAt, at);
        folders.set(folder, total);
      }
    }
    result.set(format, { since: Math.max(since, input.sinceMs), folders });
  }
  return result;
});
