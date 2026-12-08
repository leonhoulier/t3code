import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

/** An enabled agent whose skill folders T3 knows. */
export const SkillLibraryAgent = Schema.Struct({
  driver: ProviderDriverKind,
  label: TrimmedNonEmptyString,
  /** The skill folders the agent reads. */
  readFolders: Schema.Array(Schema.String),
  /** The folder a new link for this agent goes in. */
  linkFolder: Schema.String,
  /** T3 Code's skill switch reaches this agent's sessions. */
  canTurnOff: Schema.Boolean,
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
  /** How many of those folders the agent's own settings turn off. T3 only reads that. */
  off: Schema.optionalKey(Schema.Int),
});
export type SkillReader = typeof SkillReader.Type;

/** One skill: the folders that declare one name, possibly under different folder names. */
export const SkillSummary = Schema.Struct({
  /** The folder name it goes by: the declared name's, when there is such a folder. */
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  /** Where the files came from, as far as they say, or where the user said they did. */
  repo: Schema.optionalKey(Schema.String),
  /** The address the user set, when the files themselves name no repository. */
  sourceUrl: Schema.optionalKey(Schema.String),
  author: Schema.optionalKey(Schema.String),
  copies: Schema.Array(SkillCopy),
  readBy: Schema.Array(SkillReader),
  /** Every name an agent knows it by, which is what T3 Code's skill switch matches. */
  invokedAs: Schema.Array(Schema.String),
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

/** What an agent's session history says about the skills listed. */
export const SkillLibraryUsage = Schema.Struct({
  /** The agents whose history was read. */
  history: Schema.Array(
    Schema.Struct({
      driver: ProviderDriverKind,
      /** The start of the oldest session read. */
      since: IsoDateTime,
      /** The history does not record use as such, so it is inferred from files opened. */
      estimated: Schema.Boolean,
    }),
  ),
  /** One entry per skill and agent that used it. A skill without one was not used. */
  uses: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      driver: ProviderDriverKind,
      count: Schema.Int,
      lastUsedAt: IsoDateTime,
    }),
  ),
});
export type SkillLibraryUsage = typeof SkillLibraryUsage.Type;

export const SkillLibrarySetSwitchesInput = Schema.Struct({
  names: Schema.NonEmptyArray(TrimmedNonEmptyString),
  enabled: Schema.Boolean,
  /** Absent for the whole environment. */
  projectId: Schema.optionalKey(ProjectId),
});
export type SkillLibrarySetSwitchesInput = typeof SkillLibrarySetSwitchesInput.Type;

export const SkillLibrarySetSwitchesResult = Schema.Struct({
  /** The names that changed, so switching just these back undoes it. */
  changed: Schema.Array(Schema.String),
});
export type SkillLibrarySetSwitchesResult = typeof SkillLibrarySetSwitchesResult.Type;

export const SkillLibraryUninstallInput = Schema.Struct({
  names: Schema.NonEmptyArray(TrimmedNonEmptyString),
});
export type SkillLibraryUninstallInput = typeof SkillLibraryUninstallInput.Type;

/** Skills removed in one go, kept so they can be put back. */
export const SkillBinEntry = Schema.Struct({
  id: TrimmedNonEmptyString,
  names: Schema.Array(Schema.String),
  removedAt: IsoDateTime,
});
export type SkillBinEntry = typeof SkillBinEntry.Type;

export const SkillLibraryRestoreInput = Schema.Struct({ id: TrimmedNonEmptyString });
export type SkillLibraryRestoreInput = typeof SkillLibraryRestoreInput.Type;

export const SkillLibraryRestoreResult = Schema.Struct({
  /** Where something has appeared since: those parts stay in the bin. */
  occupied: Schema.Array(Schema.String),
});
export type SkillLibraryRestoreResult = typeof SkillLibraryRestoreResult.Type;

export const SkillLibrarySetSourceInput = Schema.Struct({
  names: Schema.NonEmptyArray(TrimmedNonEmptyString),
  /** `owner/repo` or an https or ssh address. Empty forgets it. */
  url: Schema.String,
});
export type SkillLibrarySetSourceInput = typeof SkillLibrarySetSourceInput.Type;

export const SkillLibraryUpdateCheck = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      /** `current` and `differs` compare the SKILL.md only. */
      state: Schema.Literals(["current", "differs", "missing", "unreachable"]),
    }),
  ),
});
export type SkillLibraryUpdateCheck = typeof SkillLibraryUpdateCheck.Type;

export const SkillLibraryDocumentsInput = Schema.Struct({ name: TrimmedNonEmptyString });
export type SkillLibraryDocumentsInput = typeof SkillLibraryDocumentsInput.Type;

/** What one skill says: one entry for each different set of files among its copies. */
export const SkillLibraryDocuments = Schema.Struct({
  versions: Schema.Array(
    Schema.Struct({
      /** The copies holding exactly these files. */
      paths: Schema.Array(Schema.String),
      skillMd: Schema.String,
      files: Schema.Array(Schema.Struct({ path: Schema.String, digest: Schema.String })),
      /** More files than could be listed. */
      truncated: Schema.Boolean,
      /** The copies a save would write: none for a plugin's, or text too long to show whole. */
      editablePaths: Schema.Array(Schema.String),
    }),
  ),
});
export type SkillLibraryDocuments = typeof SkillLibraryDocuments.Type;

export const SkillLibrarySaveInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  /** The `editablePaths` of the version being edited. */
  paths: Schema.NonEmptyArray(TrimmedNonEmptyString),
  /** The SKILL.md the edit started from. A copy that no longer holds it stops the save. */
  previous: Schema.String,
  content: Schema.String,
});
export type SkillLibrarySaveInput = typeof SkillLibrarySaveInput.Type;

/** A file of a skill being copied to another environment. */
export const SkillFile = Schema.Struct({
  /** Inside the skill's folder, with `/` separators. */
  path: TrimmedNonEmptyString,
  base64: Schema.String,
  executable: Schema.Boolean,
});
export type SkillFile = typeof SkillFile.Type;

export const SkillLibraryExportInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  /** The `path` of the copy to read. */
  from: TrimmedNonEmptyString,
});
export type SkillLibraryExportInput = typeof SkillLibraryExportInput.Type;

export const SkillLibraryExport = Schema.Struct({
  /** The folder name the copy has. */
  folder: TrimmedNonEmptyString,
  files: Schema.Array(SkillFile),
  /** Left behind: links and anything that is not a plain file. */
  skipped: Schema.Array(Schema.String),
});
export type SkillLibraryExport = typeof SkillLibraryExport.Type;

export const SkillLibraryInstallInput = Schema.Struct({
  folder: TrimmedNonEmptyString,
  driver: ProviderDriverKind,
  files: Schema.NonEmptyArray(SkillFile),
});
export type SkillLibraryInstallInput = typeof SkillLibraryInstallInput.Type;

export const SkillLibraryInstallResult = Schema.Struct({ path: Schema.String });
export type SkillLibraryInstallResult = typeof SkillLibraryInstallResult.Type;

export class SkillLibraryError extends Schema.TaggedError<SkillLibraryError>()(
  "SkillLibraryError",
  {
    reason: Schema.Literals([
      "notFound",
      "occupied",
      "notRemovable",
      "unsupportedAgent",
      "inUse",
      "invalidSource",
      "tooLarge",
      "invalidFiles",
      "changed",
      "invalidSkill",
      "failed",
    ]),
    path: Schema.String,
    /** For `inUse`: the other skills that go through what would move. */
    users: Schema.optionalKey(Schema.Array(Schema.String)),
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
        return `T3 Code doesn't know how to do that for this agent.`;
      case "inUse": {
        const users = this.users ?? [];
        const more = users.length > 3 ? ` and ${users.length - 3} more` : "";
        return `${this.path} stays: ${users.slice(0, 3).join(", ")}${more} use files inside it. Uninstall them together.`;
      }
      case "invalidSource":
        return `That isn't a repository address. Use owner/repo, or an https or ssh address without a password.`;
      case "tooLarge":
        return `${this.path} is too large to copy: skills up to 4 MB and 200 files can be.`;
      case "invalidFiles":
        return `${this.path} was not written: those files don't make a skill folder.`;
      case "changed":
        return `${this.path} changed since you opened it. Nothing was saved. Copy what you need, then Cancel to see the new version.`;
      case "invalidSkill":
        return `Not saved: keep the same name and a description at the top of ${this.path}, or agents stop finding it.`;
      case "failed":
        return `Could not change ${this.path}.`;
    }
  }
}
