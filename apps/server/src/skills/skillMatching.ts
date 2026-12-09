/**
 * Which folder of a repository an installed skill came from, and how it stands against it.
 * Files are told apart by git's own ids, so "this is a version the author published" and
 * "this was changed here" are facts rather than guesses.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import * as Schema from "effect/Schema";

const SkillFolder = Schema.Struct({
  /** Newest commit holding each text the SKILL.md has had, by blob id. */
  manifests: Schema.Record(Schema.String, Schema.String),
  /** Every blob each file has had, by path inside the folder. */
  history: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  /** The files as they are now. Absent once the author removed the skill. */
  head: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({ blob: Schema.String, executable: Schema.Boolean }),
    ),
  ),
});
type SkillFolder = typeof SkillFolder.Type;

/** What a repository has published as skills, kept so a later scan needs no network. */
export const RepositoryIndex = Schema.Struct({
  url: Schema.String,
  commit: Schema.String,
  /** By folder, `""` for a SKILL.md at the top. */
  skills: Schema.Record(Schema.String, SkillFolder),
});
export type RepositoryIndex = typeof RepositoryIndex.Type;

export interface LocalFile {
  /** Inside the skill folder, with `/` separators. */
  readonly path: string;
  /** The blob id git gives these bytes, and with Windows line endings undone. */
  readonly ids: ReadonlyArray<string>;
  readonly bytes: number;
}

export interface LocalSkill {
  /** Every name the skill goes by: folder names and the declared one. */
  readonly aliases: ReadonlySet<string>;
  readonly files: ReadonlyArray<LocalFile>;
  /** More files than were read, so only the SKILL.md says anything. */
  readonly truncated: boolean;
}

export interface SkillMatch {
  readonly folder: string;
  /** The newest commit holding this SKILL.md. Absent when it was changed here. */
  readonly commit?: string;
  /** The files that are as the author published them, by path. */
  readonly files: Readonly<Record<string, string>>;
}

export type SkillState = "current" | "behind" | "edited" | "differs";

const blobId = (data: Uint8Array) =>
  NodeCrypto.createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");

export function blobIds(data: Uint8Array): ReadonlyArray<string> {
  const id = blobId(data);
  if (!data.includes(13)) return [id];
  const lf = Buffer.from(data).toString("latin1").replaceAll("\r\n", "\n");
  return [id, blobId(Buffer.from(lf, "latin1"))];
}

/** Dependencies, version control and the like are never part of a skill. */
const IGNORED = new Set([".git", ".github", "node_modules", ".venv", "__pycache__", ".DS_Store"]);

const folderOf = (file: string) => file.slice(0, Math.max(0, file.lastIndexOf("/")));
const baseName = (file: string) => file.slice(file.lastIndexOf("/") + 1);
const isManifest = (file: string) => file === "SKILL.md" || file.endsWith("/SKILL.md");

/**
 * Reads `git log --raw --no-renames --no-abbrev --format=@%H` and `git ls-tree -r -z HEAD`.
 * A file belongs to the nearest folder holding a SKILL.md.
 */
export function buildIndex(
  url: string,
  commit: string,
  log: string,
  tree: string,
): RepositoryIndex {
  const changes: Array<{ commit: string; blob: string; file: string }> = [];
  let current = "";
  for (const line of log.split("\n")) {
    if (line.startsWith("@")) current = line.slice(1).trim();
    else if (line.startsWith(":")) {
      const tab = line.indexOf("\t");
      const [, mode, , blob] = line.slice(1, tab).split(" ");
      const file = line.slice(tab + 1);
      // A removed file, a link, a submodule, or a name git had to quote.
      if (tab < 0 || !mode?.startsWith("100") || blob === undefined || file.startsWith('"')) {
        continue;
      }
      changes.push({ commit: current, blob, file });
    }
  }
  const folders = new Set(
    changes.filter((change) => isManifest(change.file)).map((change) => folderOf(change.file)),
  );
  // A repository of many skills with one more at the top: that one is its SKILL.md alone,
  // or it would take in the whole repository.
  const topIsAlone = folders.size > 1;
  const place = (file: string) => {
    let folder = folderOf(file);
    while (folder !== "" && !folders.has(folder)) folder = folderOf(folder);
    if (!folders.has(folder)) return undefined;
    const inside = folder === "" ? file : file.slice(folder.length + 1);
    if (inside.split("/").some((part) => IGNORED.has(part))) return undefined;
    if (folder === "" && topIsAlone && inside !== "SKILL.md") return undefined;
    return { folder, inside };
  };

  const skills = new Map<
    string,
    {
      manifests: Map<string, string>;
      history: Map<string, Set<string>>;
      head: Map<string, { blob: string; executable: boolean }>;
    }
  >();
  const skillAt = (folder: string) => {
    let skill = skills.get(folder);
    if (skill === undefined) {
      skill = { manifests: new Map(), history: new Map(), head: new Map() };
      skills.set(folder, skill);
    }
    return skill;
  };
  // Newest first, as git lists them.
  for (const change of changes) {
    const placed = place(change.file);
    if (placed === undefined) continue;
    const skill = skillAt(placed.folder);
    const seen = skill.history.get(placed.inside) ?? new Set();
    skill.history.set(placed.inside, seen.add(change.blob));
    if (placed.inside === "SKILL.md" && !skill.manifests.has(change.blob)) {
      skill.manifests.set(change.blob, change.commit);
    }
  }
  for (const entry of tree.split("\0")) {
    const tab = entry.indexOf("\t");
    const [mode, type, blob] = entry.slice(0, tab).split(" ");
    if (tab < 0 || type !== "blob" || !mode?.startsWith("100") || blob === undefined) continue;
    const placed = place(entry.slice(tab + 1));
    if (placed === undefined) continue;
    skillAt(placed.folder).head.set(placed.inside, { blob, executable: mode === "100755" });
  }

  return {
    url,
    commit,
    skills: Object.fromEntries(
      [...skills].map(([folder, skill]) => [
        folder,
        {
          manifests: Object.fromEntries(skill.manifests),
          history: Object.fromEntries(
            [...skill.history].map(([file, blobs]) => [file, [...blobs]]),
          ),
          ...(skill.head.has("SKILL.md") ? { head: Object.fromEntries(skill.head) } : {}),
        },
      ]),
    ),
  };
}

/** The version of a file the author published that these bytes are, if any. */
const published = (skill: SkillFolder, file: LocalFile) =>
  Object.hasOwn(skill.history, file.path)
    ? file.ids.find((id) => skill.history[file.path]!.includes(id))
    : undefined;

export const pristineFiles = (skill: SkillFolder, local: LocalSkill) =>
  Object.fromEntries(
    local.files.flatMap((file) => {
      const id = published(skill, file);
      return id === undefined ? [] : [[file.path, id] as const];
    }),
  );

/** Boilerplate that many skills share, so an identical copy says nothing. */
const BOILERPLATE = /^(license|licence|readme|changelog|notice|__init__\.py)\b/i;
const DISTINCTIVE_BYTES = 200;

const nameOf = (index: RepositoryIndex, folder: string) =>
  folder === ""
    ? baseName(index.url.replace(/(\.git)?\/*$/, "").replace(":", "/"))
    : baseName(folder);

/**
 * The folder this skill is a copy of: one that has had its exact SKILL.md, or one of the
 * same name that shares another file with it. Nothing when two unlike folders qualify.
 */
export function matchSkill(local: LocalSkill, index: RepositoryIndex): SkillMatch | undefined {
  const manifest = local.files.find((file) => file.path === "SKILL.md");
  if (manifest === undefined) return undefined;
  const folders = Object.entries(index.skills);
  const manifestId = (skill: SkillFolder) =>
    manifest.ids.find((id) => Object.hasOwn(skill.manifests, id));
  let candidates = folders.filter(([, skill]) => manifestId(skill) !== undefined);
  if (candidates.length === 0) {
    // The names that hold each blob, so one that two skills share counts for neither.
    const holders = new Map<string, Set<string>>();
    for (const [folder, skill] of folders) {
      for (const blob of Object.values(skill.history).flat()) {
        holders.set(blob, (holders.get(blob) ?? new Set()).add(nameOf(index, folder)));
      }
    }
    candidates = folders.filter(
      ([folder, skill]) =>
        local.aliases.has(nameOf(index, folder)) &&
        local.files.some((file) => {
          if (file.path === "SKILL.md" || file.bytes < DISTINCTIVE_BYTES) return false;
          if (BOILERPLATE.test(baseName(file.path))) return false;
          const id = published(skill, file);
          return id !== undefined && holders.get(id)?.size === 1;
        }),
    );
  }
  const narrow = (keep: (entry: (typeof candidates)[number]) => boolean) => {
    const kept = candidates.filter(keep);
    if (kept.length > 0) candidates = kept;
  };
  narrow(([folder]) => local.aliases.has(nameOf(index, folder)));
  narrow(([, skill]) => skill.head !== undefined);
  // One repository often carries a skill once per agent. Folders of different names are
  // different skills, and there is no telling which this was.
  if (new Set(candidates.map(([folder]) => nameOf(index, folder))).size !== 1) return undefined;
  const score = (skill: SkillFolder) => Object.keys(pristineFiles(skill, local)).length;
  const [folder, skill] = candidates.toSorted(
    ([left, a], [right, b]) =>
      score(b) - score(a) ||
      Number(left.startsWith(".")) - Number(right.startsWith(".")) ||
      left.length - right.length ||
      left.localeCompare(right),
  )[0]!;
  const id = manifestId(skill);
  return {
    folder,
    ...(id === undefined ? {} : { commit: skill.manifests[id]! }),
    files: pristineFiles(skill, local),
  };
}

/** The folder of this name the author has now. */
function folderNamed(local: LocalSkill, index: RepositoryIndex): string | undefined {
  return Object.keys(index.skills)
    .filter((folder) => index.skills[folder]!.head && local.aliases.has(nameOf(index, folder)))
    .toSorted(
      (left, right) =>
        Number(left.startsWith(".")) - Number(right.startsWith(".")) || left.length - right.length,
    )[0];
}

/**
 * The author's side of a skill that was in `from`, following a move to another folder of the
 * same name. What the old folder published still counts as published.
 */
export function upstreamSkill(
  local: LocalSkill,
  index: RepositoryIndex,
  from: string | undefined,
): { readonly folder: string; readonly skill: SkillFolder } | undefined {
  const old =
    from !== undefined && Object.hasOwn(index.skills, from) ? index.skills[from] : undefined;
  if (old?.head !== undefined) return { folder: from!, skill: old };
  const folder = folderNamed(local, index);
  if (folder === undefined) return undefined;
  const skill = index.skills[folder]!;
  if (old === undefined) return { folder, skill };
  const history = new Map(Object.entries(old.history));
  for (const [file, blobs] of Object.entries(skill.history)) {
    history.set(file, [...new Set([...blobs, ...(history.get(file) ?? [])])]);
  }
  return {
    folder,
    skill: {
      ...skill,
      manifests: { ...old.manifests, ...skill.manifests },
      history: Object.fromEntries(history),
    },
  };
}

/** One file's difference from the repository. */
export interface FileChange {
  readonly path: string;
  /** The author's side moved since this copy was made, as far as can be told. */
  readonly theirs: boolean;
  /** This copy was changed here. */
  readonly mine: boolean;
  /** The author has it and this copy never did. */
  readonly added?: boolean;
}

/**
 * Compares a copy with the folder as it is now. `base` is what the copy held when T3 last
 * saw where it came from. Files only this copy has are its own, and are not listed.
 */
export function compareSkill(
  local: LocalSkill,
  skill: SkillFolder,
  base: Readonly<Record<string, string>> = {},
): ReadonlyArray<FileChange> {
  const head = skill.head ?? {};
  const own = new Map(local.files.map((file) => [file.path, file]));
  const paths = local.truncated
    ? ["SKILL.md"]
    : [...new Set([...Object.keys(head), ...Object.keys(base), ...own.keys()])].toSorted();
  return paths.flatMap((path): ReadonlyArray<FileChange> => {
    const file = own.get(path);
    const now = Object.hasOwn(head, path) ? head[path]!.blob : undefined;
    const before = Object.hasOwn(base, path) ? base[path] : undefined;
    if (file === undefined) {
      // Added by the author, or removed here.
      if (now === undefined) return [];
      return before === undefined
        ? [{ path, mine: false, theirs: true, added: true }]
        : [{ path, mine: true, theirs: before !== now }];
    }
    if (now !== undefined && file.ids.includes(now)) return [];
    const asPublished =
      published(skill, file) !== undefined || (before !== undefined && file.ids.includes(before));
    // Never the author's: it is only here.
    if (now === undefined && !asPublished && before === undefined) return [];
    // A file the author never changed has no new version to take.
    const steady =
      now !== undefined && skill.history[path]?.length === 1 && skill.history[path][0] === now;
    const theirs = asPublished ? true : before === undefined ? !steady : before !== now;
    return [{ path, mine: !asPublished, theirs }];
  });
}

export function skillState(changes: ReadonlyArray<FileChange>): SkillState {
  // Installers often leave some of a repository's files out, so those alone mean nothing.
  if (changes.every((change) => change.added)) return "current";
  const mine = changes.some((change) => change.mine);
  const theirs = changes.some((change) => change.theirs);
  return mine ? (theirs ? "differs" : "edited") : theirs ? "behind" : "current";
}
