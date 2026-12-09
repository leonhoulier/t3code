/**
 * Where each skill came from: what T3 recorded, and what the `skills` command line tool
 * wrote in its lock file.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { parseSource } from "./skillRepoLabel.ts";

export const SourceRecord = Schema.Struct({
  url: Schema.optionalKey(Schema.String),
  /** The skill's folder inside the repository. */
  folder: Schema.optionalKey(Schema.String),
  /** The newest commit holding the SKILL.md that was installed. */
  commit: Schema.optionalKey(Schema.String),
  /** The blob id of each file as the author published it, by path. */
  files: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** The user wrote it, so there is no source to look for. */
  mine: Schema.optionalKey(Schema.Boolean),
});
export type SourceRecord = typeof SourceRecord.Type;

const Recorded = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(2),
    skills: Schema.Record(Schema.String, SourceRecord),
  }),
);
/** The first form held an address per skill and nothing else. */
const Addresses = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeRecorded = Schema.decodeUnknownOption(Recorded);
const decodeAddresses = Schema.decodeUnknownOption(Addresses);
const encodeRecorded = Schema.encodeSync(Recorded);

export function parseRecords(contents: string): Map<string, SourceRecord> {
  const recorded = decodeRecorded(contents);
  if (Option.isSome(recorded)) return new Map(Object.entries(recorded.value.skills));
  return new Map(
    Object.entries(Option.getOrElse(decodeAddresses(contents), () => ({}))).map(([name, url]) => [
      name,
      { url: url as string },
    ]),
  );
}

export const formatRecords = (records: ReadonlyMap<string, SourceRecord>) =>
  encodeRecorded({ version: 2, skills: Object.fromEntries(records) });

const LockFile = Schema.fromJsonString(
  Schema.Struct({
    skills: Schema.Record(
      Schema.String,
      Schema.Struct({
        sourceUrl: Schema.optionalKey(Schema.String),
        sourceType: Schema.optionalKey(Schema.String),
        /** The SKILL.md inside the repository. */
        skillPath: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
);
const decodeLock = Schema.decodeUnknownOption(LockFile);

/** The repositories in `~/.agents/.skill-lock.json`, by the name each skill was installed as. */
export function parseSkillLock(contents: string): Map<string, SourceRecord> {
  const lock = Option.getOrUndefined(decodeLock(contents));
  return new Map(
    Object.entries(lock?.skills ?? {}).flatMap(([name, entry]) => {
      // Only entries that came from a repository, and never an address carrying a login.
      if (entry.sourceType !== "github" && entry.sourceType !== "git") return [];
      const url = entry.sourceUrl === undefined ? undefined : parseSource(entry.sourceUrl);
      if (url === undefined) return [];
      const folder = entry.skillPath?.replace(/(^|\/)SKILL\.md$/, "");
      return [[name, { url, ...(folder === undefined ? {} : { folder }) }] as const];
    }),
  );
}
