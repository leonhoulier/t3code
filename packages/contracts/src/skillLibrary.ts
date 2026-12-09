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
  /** The address T3 keeps for it, when the files themselves name no repository. */
  sourceUrl: Schema.optionalKey(Schema.String),
  /** The user wrote it, so no source is looked for. */
  mine: Schema.optionalKey(Schema.Boolean),
  /** The files are a git checkout, so git updates it and T3 never writes there. */
  checkout: Schema.optionalKey(Schema.Boolean),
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
  /** Marks them as the user's own, in place of an address. */
  mine: Schema.optionalKey(Schema.Boolean),
});
export type SkillLibrarySetSourceInput = typeof SkillLibrarySetSourceInput.Type;

/**
 * `behind`: the author changed it. `edited`: it was changed here. `differs`: both, or
 * there is no telling.
 */
export const SkillUpdate = Schema.Struct({
  name: Schema.String,
  state: Schema.Literals(["current", "behind", "edited", "differs", "missing", "unreachable"]),
});
export type SkillUpdate = typeof SkillUpdate.Type;

export const SkillLibraryUpdateCheck = Schema.Struct({
  results: Schema.Array(SkillUpdate),
});
export type SkillLibraryUpdateCheck = typeof SkillLibraryUpdateCheck.Type;

export const SkillLibraryFindSourcesInput = Schema.Struct({
  /** Match against this repository only, not the ones T3 already knows. */
  repository: Schema.optionalKey(Schema.String),
});
export type SkillLibraryFindSourcesInput = typeof SkillLibraryFindSourcesInput.Type;

export const SkillLibraryFindSourcesResult = Schema.Struct({
  /** The skills whose source and version were just recorded. */
  found: Schema.Array(Schema.Struct({ ...SkillUpdate.fields, repo: Schema.String })),
  /** The repositories that couldn't be read. */
  unreachable: Schema.Array(Schema.String),
  /** How many skills still name no source and aren't marked as the user's own. */
  remaining: Schema.Int,
});
export type SkillLibraryFindSourcesResult = typeof SkillLibraryFindSourcesResult.Type;

/** Why T3 Code won't write an update itself. */
export const SkillUpdateBlock = Schema.Literals([
  /** A git checkout, which git or its own upgrade command should move. */
  "checkout",
  "noSource",
  "unreachable",
  "missing",
  /** A plugin's files or an app's own. */
  "managed",
  /** It goes through links, or has a file where a folder should be. */
  "linked",
  "tooLarge",
]);
export type SkillUpdateBlock = typeof SkillUpdateBlock.Type;

export const SkillLibraryPlanUpdateInput = Schema.Struct({
  names: Schema.NonEmptyArray(TrimmedNonEmptyString),
});
export type SkillLibraryPlanUpdateInput = typeof SkillLibraryPlanUpdateInput.Type;

export const SkillUpdatePlan = Schema.Struct({
  name: Schema.String,
  repo: Schema.optionalKey(Schema.String),
  /** The version the plan was made from, which applying it names. */
  commit: Schema.optionalKey(Schema.String),
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      /** `keep`: changed here and not by the author, so left alone. */
      change: Schema.Literals(["add", "change", "remove", "keep"]),
      /** A script an agent could run. */
      runnable: Schema.Boolean,
      /** Changed here and by the author, so writing it loses the change made here. */
      conflict: Schema.Boolean,
    }),
  ),
  blocked: Schema.optionalKey(SkillUpdateBlock),
});
export type SkillUpdatePlan = typeof SkillUpdatePlan.Type;

export const SkillLibraryPlanUpdateResult = Schema.Struct({
  plans: Schema.Array(SkillUpdatePlan),
});
export type SkillLibraryPlanUpdateResult = typeof SkillLibraryPlanUpdateResult.Type;

export const SkillLibraryUpdateInput = Schema.Struct({
  updates: Schema.NonEmptyArray(
    Schema.Struct({ name: TrimmedNonEmptyString, commit: TrimmedNonEmptyString }),
  ),
  /** Also write over files changed both here and by the author. */
  replaceEdited: Schema.optionalKey(Schema.Boolean),
});
export type SkillLibraryUpdateInput = typeof SkillLibraryUpdateInput.Type;

export const SkillLibraryUpdateResult = Schema.Struct({
  updated: Schema.Array(Schema.String),
  /** The skills with a copy left as it was. */
  left: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      reason: Schema.Union([SkillUpdateBlock, Schema.Literals(["edited", "moved"])]),
    }),
  ),
  /** Takes the update back. Absent when nothing was written. */
  id: Schema.optionalKey(Schema.String),
});
export type SkillLibraryUpdateResult = typeof SkillLibraryUpdateResult.Type;

export const SkillLibraryRepositoryInput = Schema.Struct({
  /** `owner/repo` or an https or ssh address. */
  repository: TrimmedNonEmptyString,
});
export type SkillLibraryRepositoryInput = typeof SkillLibraryRepositoryInput.Type;

/** The skills a repository holds, as it is now. */
export const SkillLibraryRepository = Schema.Struct({
  repo: Schema.String,
  /** The version listed, which adding names. */
  commit: Schema.String,
  skills: Schema.Array(
    Schema.Struct({
      /** Where it is in the repository, which adding takes. */
      folder: Schema.String,
      /** The folder name it would be installed as. */
      name: Schema.String,
      description: Schema.optionalKey(Schema.String),
      files: Schema.Int,
      /** The scripts an agent could run. */
      runnable: Schema.Array(Schema.String),
      /** A skill of this name is already installed. */
      installed: Schema.Boolean,
    }),
  ),
  /** More skills than are listed. */
  truncated: Schema.Boolean,
});
export type SkillLibraryRepository = typeof SkillLibraryRepository.Type;

export const SkillLibraryAddInput = Schema.Struct({
  repository: TrimmedNonEmptyString,
  commit: TrimmedNonEmptyString,
  folders: Schema.NonEmptyArray(TrimmedNonEmptyString),
  /** The agents that should have it. The first gets the files and the others a link. */
  drivers: Schema.NonEmptyArray(ProviderDriverKind),
});
export type SkillLibraryAddInput = typeof SkillLibraryAddInput.Type;

export const SkillLibraryAddResult = Schema.Struct({
  added: Schema.Array(Schema.Struct({ name: Schema.String, path: Schema.String })),
  left: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      reason: Schema.Literals(["occupied", "tooLarge", "moved", "missing", "unreadable"]),
    }),
  ),
});
export type SkillLibraryAddResult = typeof SkillLibraryAddResult.Type;

export const SkillLibraryUndoUpdateInput = Schema.Struct({ id: TrimmedNonEmptyString });
export type SkillLibraryUndoUpdateInput = typeof SkillLibraryUndoUpdateInput.Type;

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
      "unreachable",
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
      case "unreachable":
        return `That repository couldn't be read. Check the address and your access to it.`;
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
