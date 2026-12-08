import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

/** An enabled agent whose skill folders T3 knows. */
export const SkillLibraryAgent = Schema.Struct({
  driver: ProviderDriverKind,
  label: TrimmedNonEmptyString,
  /** The skill folders the agent reads. */
  readFolders: Schema.Array(Schema.String),
  /** The folder a new link for this agent goes in. */
  linkFolder: Schema.String,
});
export type SkillLibraryAgent = typeof SkillLibraryAgent.Type;

/** One entry for a skill in an agent's skill folder. */
export const SkillCopy = Schema.Struct({
  /** The entry's folder name, which link and unlink take. */
  name: Schema.String,
  /** The entry's path, with the home folder written as `~`. */
  path: Schema.String,
  /** The skill folder holding the entry. */
  folder: Schema.String,
  /** A key for the entry on disk, only for comparing: equal for two paths to one entry. */
  location: Schema.String,
  /** Where the entry leads, when it is a link. */
  linkTarget: Schema.optionalKey(Schema.String),
  /** Equal for copies whose files all match. Absent when the folder could not be compared. */
  version: Schema.optionalKey(Schema.String),
  /** A link that can go: its files stay listed and nothing else goes through it. */
  removable: Schema.Boolean,
});
export type SkillCopy = typeof SkillCopy.Type;

/** One agent that has the skill. */
export const SkillReader = Schema.Struct({
  driver: ProviderDriverKind,
  /** How many separate folders listed here the agent reads. */
  folders: Schema.Int,
  /** The agent also has it outside the folders listed here, from a plugin if named. */
  elsewhere: Schema.optionalKey(Schema.Struct({ plugin: Schema.optionalKey(Schema.String) })),
});
export type SkillReader = typeof SkillReader.Type;

/** One skill: the folders that declare one name, possibly under different folder names. */
export const SkillSummary = Schema.Struct({
  /** The folder name it goes by: the declared name's, when there is such a folder. */
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  /** Where the files came from, as far as they say. */
  repo: Schema.optionalKey(Schema.String),
  author: Schema.optionalKey(Schema.String),
  copies: Schema.Array(SkillCopy),
  readBy: Schema.Array(SkillReader),
});
export type SkillSummary = typeof SkillSummary.Type;

export const SkillLibraryList = Schema.Struct({
  agents: Schema.Array(SkillLibraryAgent),
  skills: Schema.Array(SkillSummary),
});
export type SkillLibraryList = typeof SkillLibraryList.Type;

export const SkillLibraryLinkInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  driver: ProviderDriverKind,
  /** The `path` of the copy the agent should read. */
  from: TrimmedNonEmptyString,
});
export type SkillLibraryLinkInput = typeof SkillLibraryLinkInput.Type;

export const SkillLibraryUnlinkInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
});
export type SkillLibraryUnlinkInput = typeof SkillLibraryUnlinkInput.Type;

export class SkillLibraryError extends Schema.TaggedError<SkillLibraryError>()(
  "SkillLibraryError",
  {
    reason: Schema.Literals(["notFound", "occupied", "notRemovable", "unsupportedAgent", "failed"]),
    path: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "notFound":
        return `No skill found at ${this.path}.`;
      case "occupied":
        return `Something is already at ${this.path}. Nothing was changed.`;
      case "notRemovable":
        return `${this.path} was left in place: removing it would cut off these files or another link.`;
      case "unsupportedAgent":
        return `T3 Code doesn't know where this agent reads skills.`;
      case "failed":
        return `Could not change ${this.path}.`;
    }
  }
}
