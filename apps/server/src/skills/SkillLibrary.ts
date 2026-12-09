// @effect-diagnostics nodeBuiltinImport:off
/**
 * The user's skills across every agent's home folder. No skill file is ever lost: a link
 * goes only while its files stay listed, uninstalling moves entries into a bin, and an
 * update keeps what it replaces.
 */
import * as NodeCrypto from "node:crypto";

import {
  ProviderDriverKind,
  SkillLibraryError,
  type SkillBinEntry,
  type SkillLibraryAgent,
  type SkillLibraryDocuments,
  type SkillLibraryDocumentsInput,
  type SkillLibraryExport,
  type SkillLibraryExportInput,
  type SkillLibraryFindSourcesInput,
  type SkillLibraryFindSourcesResult,
  type SkillLibraryInstallInput,
  type SkillLibraryInstallResult,
  type SkillLibraryLinkInput,
  type SkillLibrarySaveInput,
  type SkillLibraryList,
  type SkillLibraryAddInput,
  type SkillLibraryAddResult,
  type SkillLibraryPlanUpdateInput,
  type SkillLibraryRepository,
  type SkillLibraryRepositoryInput,
  type SkillLibraryPlanUpdateResult,
  type SkillLibraryUndoUpdateInput,
  type SkillLibraryUpdateInput,
  type SkillLibraryUpdateResult,
  type SkillUpdateBlock,
  type SkillUpdatePlan,
  type SkillLibraryRestoreInput,
  type SkillLibraryRestoreResult,
  type SkillLibrarySetSourceInput,
  type SkillLibraryUninstallInput,
  type SkillLibraryUnlinkInput,
  type SkillLibraryUpdateCheck,
  type SkillLibraryUsage,
  type SkillSummary,
  type SkillUpdate,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { ServerConfig } from "../config.ts";
import { ProcessRunner } from "../processRunner.ts";
import { discoverClaudeSkills, parseSkillYaml } from "../provider/Drivers/ClaudeSkills.ts";
import { applyWrites, leavesFolder, revertWrites, type FileWrite } from "./skillApply.ts";
import { listBin, moveToBin, restoreFromBin } from "./skillBin.ts";
import { cloneableUrl, originUrl, parseSource, repoLabel } from "./skillRepoLabel.ts";
import { claudeOff, codexOff } from "./skillOwnSettings.ts";
import {
  blobIds,
  compareSkill,
  matchSkill,
  skillState,
  upstreamSkill,
  type FileChange,
  type LocalSkill,
  type RepositoryIndex,
  type SkillMatch,
} from "./skillMatching.ts";
import {
  checkoutFiles,
  fetchIndex,
  indexClone,
  keepIndex,
  savedIndexes,
  withClone,
} from "./skillRepository.ts";
import { formatRecords, parseRecords, parseSkillLock, type SourceRecord } from "./skillSources.ts";
import { collectSkillUses } from "./skillUsage.ts";

interface AgentFolders {
  /** Folders under the home folder, in the order the agent looks. */
  readonly read: ReadonlyArray<string>;
  /** Where a new link goes for this agent. */
  readonly linkInto: string;
}

/** The longest description a SKILL.md is meant to have; the page shows it all on hover. */
const DESCRIPTION_LIMIT = 1024;
const shortened = (text: string) =>
  text.length > DESCRIPTION_LIMIT ? `${text.slice(0, DESCRIPTION_LIMIT - 1)}…` : text;

// From the table in pingdotgg/t3code#17691, which follows vercel-labs/skills' agent list.
const AGENT_FOLDERS: Readonly<Record<string, AgentFolders>> = {
  claudeAgent: { read: [".claude/skills"], linkInto: ".claude/skills" },
  codex: { read: [".agents/skills", ".codex/skills"], linkInto: ".agents/skills" },
  cursor: {
    read: [".cursor/skills", ".agents/skills", ".codex/skills", ".claude/skills"],
    linkInto: ".agents/skills",
  },
  opencode: {
    read: [".config/opencode/skills", ".claude/skills", ".agents/skills"],
    linkInto: ".agents/skills",
  },
  grok: { read: [".grok/skills", ".agents/skills"], linkInto: ".agents/skills" },
  fx: {
    read: [
      ".fx/skills",
      ".config/opencode/skills",
      ".codex/skills",
      ".claude/skills",
      ".agents/skills",
      ".claw/skills",
    ],
    linkInto: ".agents/skills",
  },
  antigravity: {
    read: [".gemini/config/skills", ".gemini/antigravity-cli/skills"],
    linkInto: ".gemini/antigravity-cli/skills",
  },
  pi: { read: [".pi/agent/skills", ".agents/skills"], linkInto: ".agents/skills" },
};

/** The agents whose sessions apply `disabledSkills`; the others cannot hide one skill. */
const SWITCHED_AGENTS = new Set(["claudeAgent", "codex", "opencode"]);

/** Installed dependencies and VCS data say nothing about whether two skills match. */
const IGNORED_ENTRIES = new Set([".git", "node_modules", ".venv", "__pycache__", ".DS_Store"]);
const MAX_COMPARED_FILES = 1_000;
const MAX_COMPARED_BYTES = 16 * 1024 * 1024;
/** What can be copied to another environment in one piece. */
const MAX_COPIED_FILES = 200;
const MAX_COPIED_BYTES = 4 * 1024 * 1024;
const MAX_LISTED_FILES = 200;
const MAX_SHOWN_CHARACTERS = 200_000;
const FOLDER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/;
/** How far back use is counted. */
const USAGE_WINDOW = Duration.days(90);

/** The most repositories one search for sources reads. */
const MAX_REPOSITORIES = 24;
/** How far into a project a copy of a skill is looked for. */
const PROJECT_DEPTH = 4;
const MAX_PROJECT_FOLDERS = 4_000;

/** Files an agent would run if a skill told it to. */
const SCRIPT = /\.(sh|bash|zsh|fish|py|rb|pl|js|mjs|cjs|ts|ps1|bat|cmd)$/i;

/** The most skills one repository listing shows. */
const MAX_LISTED_SKILLS = 400;

/** Two spellings of one repository's address. */
const repositoryKey = (url: string) => (repoLabel(url) ?? url).toLowerCase();

/** The states that say most come first, for a skill whose copies disagree. */
const URGENCY = ["differs", "behind", "edited", "current"] as const;

interface ProviderSummary {
  readonly driver: ProviderDriverKind;
  readonly enabled: boolean;
  readonly displayName?: string | undefined;
  /** What the agent itself reports, when T3 already has it. */
  readonly skills?: ReadonlyArray<ServerProviderSkill> | undefined;
}

interface Manifest {
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly author?: string | undefined;
}

/** A skill an agent reports having. */
interface Reported {
  readonly name: string;
  readonly plugin?: string | undefined;
  /** Ships with the agent. */
  readonly builtIn: boolean;
  readonly file: string;
  readonly description: string;
}

/** A path that stays inside the folder it is joined to, on every platform. */
const staysInside = (file: string) =>
  !file.includes("\\") &&
  !file.includes("\0") &&
  !file.includes(":") &&
  file
    .split("/")
    // Windows drops trailing dots and spaces, which would turn `.. ` into `..`.
    .every((part) => part !== "" && !/[. ]$/.test(part) && !IGNORED_ENTRIES.has(part));

/** A plugin's files and an app's own are replaced by its next update. */
const isManagedFile = (file: string) =>
  /[\\/](plugins[\\/]cache|skills[\\/]\.system)[\\/]/.test(file);

/** What a SKILL.md says about itself. */
function parseManifest(contents: string): Manifest {
  const frontmatter = FRONTMATTER.exec(contents)?.[1];
  if (frontmatter === undefined) return {};
  const text = (value: unknown, limit?: number) =>
    typeof value === "string" && value.trim() ? value.trim().slice(0, limit) : undefined;
  try {
    const parsed = parseSkillYaml(frontmatter) as {
      readonly name?: unknown;
      readonly description?: unknown;
      readonly author?: unknown;
      readonly metadata?: { readonly author?: unknown };
    } | null;
    return {
      name: text(parsed?.name, 100),
      // Kept whole for comparing; the list shows the start of it.
      description: text(parsed?.description),
      author: text(parsed?.author ?? parsed?.metadata?.author, 80),
    };
  } catch {
    return {};
  }
}

/** A description as compared, to tell apart two skills that share a name. */
const comparable = (description: string | undefined) =>
  (description ?? "").replace(/\s+/g, " ").trim().toLowerCase();

interface Entry {
  readonly name: string;
  /** Absolute path of the entry itself. */
  readonly path: string;
  /** The skill folder the entry sits in. */
  readonly folder: string;
  readonly realPath: string;
  readonly isLink: boolean;
  /** The entry with its folder resolved, so two folders that are one give one location. */
  readonly location: string;
  /** Every link followed from `location` to its SKILL.md. */
  readonly via: ReadonlySet<string>;
  /** Where the SKILL.md really is. */
  readonly manifest: string;
  /** The file system's own id for the folder the entry leads to. */
  readonly node: string;
}

export class SkillLibrary extends Context.Service<
  SkillLibrary,
  {
    readonly list: (providers: ReadonlyArray<ProviderSummary>) => Effect.Effect<SkillLibraryList>;
    /** Links an existing copy into the agent's folder. Fails if anything is already there. */
    readonly link: (input: SkillLibraryLinkInput) => Effect.Effect<void, SkillLibraryError>;
    /** Removes a link that nothing else goes through, if another entry leads to its files. */
    readonly unlink: (input: SkillLibraryUnlinkInput) => Effect.Effect<void, SkillLibraryError>;
    readonly usage: (providers: ReadonlyArray<ProviderSummary>) => Effect.Effect<SkillLibraryUsage>;
    /** Moves every copy of each skill into the bin, unless something else goes through one. */
    readonly uninstall: (
      input: SkillLibraryUninstallInput,
    ) => Effect.Effect<{ readonly id: string }, SkillLibraryError>;
    readonly bin: Effect.Effect<ReadonlyArray<SkillBinEntry>>;
    /** Puts back what it can, and names the places that are taken now. */
    readonly restore: (
      input: SkillLibraryRestoreInput,
    ) => Effect.Effect<SkillLibraryRestoreResult, SkillLibraryError>;
    readonly setSource: (
      input: SkillLibrarySetSourceInput,
    ) => Effect.Effect<void, SkillLibraryError>;
    readonly checkUpdates: Effect.Effect<SkillLibraryUpdateCheck>;
    /**
     * Records where skills without a source came from, by finding their files in a
     * repository. `projects` are folders that may hold a checkout of one.
     */
    readonly findSources: (
      input: SkillLibraryFindSourcesInput,
      projects: ReadonlyArray<string>,
    ) => Effect.Effect<SkillLibraryFindSourcesResult, SkillLibraryError>;
    /** What updating these skills from their source would write. Writes nothing. */
    readonly planUpdate: (
      input: SkillLibraryPlanUpdateInput,
    ) => Effect.Effect<SkillLibraryPlanUpdateResult, SkillLibraryError>;
    /** Writes the version that was planned, keeping what it replaces. */
    readonly update: (
      input: SkillLibraryUpdateInput,
    ) => Effect.Effect<SkillLibraryUpdateResult, SkillLibraryError>;
    /** The skills a repository holds. Writes nothing in the skill folders. */
    readonly repository: (
      input: SkillLibraryRepositoryInput,
    ) => Effect.Effect<SkillLibraryRepository, SkillLibraryError>;
    /** Installs skills from a repository, as the version that was listed. */
    readonly addFromRepository: (
      input: SkillLibraryAddInput,
    ) => Effect.Effect<SkillLibraryAddResult, SkillLibraryError>;
    readonly undoUpdate: (
      input: SkillLibraryUndoUpdateInput,
    ) => Effect.Effect<void, SkillLibraryError>;
    readonly documents: (
      input: SkillLibraryDocumentsInput,
    ) => Effect.Effect<SkillLibraryDocuments, SkillLibraryError>;
    /** Reads one copy's files, to install on another environment. */
    readonly exportCopy: (
      input: SkillLibraryExportInput,
    ) => Effect.Effect<SkillLibraryExport, SkillLibraryError>;
    /** Writes a new skill folder for an agent. Never replaces one. */
    readonly install: (
      input: SkillLibraryInstallInput,
    ) => Effect.Effect<SkillLibraryInstallResult, SkillLibraryError>;
    readonly save: (input: SkillLibrarySaveInput) => Effect.Effect<void, SkillLibraryError>;
  }
>()("t3/skills/SkillLibrary") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner;
  const { stateDir } = yield* ServerConfig;
  const writes = yield* Semaphore.make(1);
  const readingHistory = yield* Semaphore.make(1);
  const binDirectory = path.join(stateDir, "skills-bin");
  const sourcesFile = path.join(stateDir, "skill-sources.json");
  const indexDirectory = path.join(stateDir, "skill-repositories");
  const keptDirectory = path.join(stateDir, "skill-updates");
  const provided = <A, E>(
    effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ProcessRunner>,
  ) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ProcessRunner, runner),
    );

  const roots = Effect.gen(function* () {
    const home = yield* HostProcess.HomeDirectory;
    const env = yield* HostProcess.Environment;
    const configDir = (value: string | undefined) => {
      const trimmed = value?.trim();
      if (!trimmed) return undefined;
      const expanded =
        trimmed === "~" || trimmed.startsWith("~/") ? path.join(home, trimmed.slice(2)) : trimmed;
      // A relative path would be read against the server's own directory.
      return path.isAbsolute(expanded) ? expanded : undefined;
    };
    // Each override moves its own agent's folder. Others still read the one in the home folder.
    const overrides = new Map([
      ["claudeAgent", { folder: ".claude/skills", to: configDir(env.CLAUDE_CONFIG_DIR) }],
      ["codex", { folder: ".codex/skills", to: configDir(env.CODEX_HOME) }],
    ]);
    const agents = new Map(
      Object.entries(AGENT_FOLDERS).map(([driver, folders]) => {
        const override = overrides.get(driver);
        const directory = (folder: string) =>
          override?.to !== undefined && override.folder === folder
            ? path.join(override.to, "skills")
            : path.join(home, folder);
        return [
          driver,
          { read: folders.read.map(directory), linkInto: directory(folders.linkInto) },
        ] as const;
      }),
    );
    const display = (file: string) =>
      file === home || file.startsWith(`${home}${path.sep}`) ? `~${file.slice(home.length)}` : file;
    const claude = overrides.get("claudeAgent")!.to ?? path.join(home, ".claude");
    const codex = overrides.get("codex")!.to ?? path.join(home, ".codex");
    return { agents, display, home, claude, codex };
  });

  const linkTarget = (file: string) => fs.readLink(file).pipe(Effect.option);

  // macOS and Windows ignore case, so one entry can be spelled two ways. Compare entries
  // folded: where case does matter, that only keeps a link that could have gone.
  const identity = (file: string) => file.toLowerCase();

  // Untraced: it runs several times per skill entry, inside the caller's span.
  /**
   * Where `file` leads, and every link followed on the way. Walked one name at a time
   * because Node's realPath drops a `..` before following the link in front of it.
   */
  const follow = Effect.fnUntraced(function* (file: string) {
    // Windows accepts either slash inside a link's target.
    const separator = path.sep === "/" ? "/" : /[\\/]/;
    const links = new Set<string>();
    let reached = path.parse(file).root;
    const rest = file.slice(reached.length).split(separator);
    // Bounded like the kernel's own limit, so a link loop ends.
    for (let hops = 0; rest.length > 0 && hops < 40;) {
      // `reached` holds no links, so joining `..` onto it does what the system does.
      const next = path.join(reached, rest.shift()!);
      const target = yield* linkTarget(next);
      if (Option.isNone(target)) {
        reached = next;
        continue;
      }
      hops += 1;
      links.add(next);
      const { root } = path.parse(target.value);
      if (root !== "") reached = root;
      rest.unshift(...target.value.slice(root.length).split(separator));
    }
    return { path: reached, links };
  });

  /**
   * Every skill folder directly inside any agent's skill folder, and the links that some
   * entry or skill folder goes through to get where it leads.
   */
  const scan = Effect.fn("SkillLibrary.scan")(function* () {
    const { agents } = yield* roots;
    const folders = [...new Set([...agents.values()].flatMap((agent) => agent.read))];
    const perFolder = yield* Effect.forEach(
      folders,
      (folder) =>
        Effect.gen(function* () {
          const names = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed(() => []));
          const realFolder = yield* follow(folder);
          const entries = yield* Effect.forEach(
            names,
            (name) =>
              Effect.gen(function* () {
                const entryPath = path.join(folder, name);
                // Only a real file: reading a pipe here would hang the whole list.
                const hasSkill = yield* fs.stat(path.join(entryPath, "SKILL.md")).pipe(
                  Effect.map((stat) => stat.type === "File"),
                  Effect.orElseSucceed(() => false),
                );
                if (!hasSkill) return Option.none<Entry>();
                const location = path.join(realFolder.path, name);
                const realPath = (yield* follow(entryPath)).path;
                const manifest = yield* follow(path.join(location, "SKILL.md"));
                const node = yield* fs.stat(entryPath).pipe(
                  Effect.map((stat) =>
                    Option.match(stat.ino, {
                      onNone: () => realPath,
                      onSome: (ino) => `${stat.dev}:${ino}`,
                    }),
                  ),
                  Effect.orElseSucceed(() => realPath),
                );
                return Option.some<Entry>({
                  name,
                  path: entryPath,
                  folder,
                  realPath,
                  node,
                  isLink: Option.isSome(yield* linkTarget(entryPath)),
                  location,
                  via: manifest.links,
                  manifest: manifest.path,
                });
              }),
            { concurrency: 16 },
          );
          return { links: realFolder.links, entries: entries.flatMap(Option.toArray) };
        }),
      { concurrency: 4 },
    );
    // One folder reached under two spellings gets one. Both the id and the folded path must
    // agree, because a large Windows file id can lose precision.
    const spellings = new Map<string, string>();
    const entries = perFolder
      .flatMap((folder) => folder.entries)
      .map((entry) => {
        const key = `${entry.node}\0${identity(entry.realPath)}`;
        const realPath = spellings.get(key) ?? entry.realPath;
        spellings.set(key, realPath);
        return { ...entry, realPath };
      });
    // An entry's own link is left out by exact spelling, then everything is compared folded.
    const needed = new Set(
      [
        ...perFolder.flatMap((folder) => [...folder.links]),
        ...entries.flatMap((entry) => [...entry.via].filter((link) => link !== entry.location)),
      ].map(identity),
    );
    return { entries, needed };
  });

  /** A digest of every file in the folder, or none when it is too large or unreadable. */
  const fingerprint = Effect.fn("SkillLibrary.fingerprint")(function* (root: string) {
    const hash = NodeCrypto.createHash("sha256");
    let files = 0;
    let bytes = 0;
    // Recursion inside `fingerprint`'s span: one span per directory would only add noise.
    const walk: (relative: string) => Effect.Effect<boolean> = Effect.fnUntraced(
      function* (relative: string) {
        const names = yield* fs.readDirectory(path.join(root, relative));
        for (const name of names.toSorted()) {
          if (IGNORED_ENTRIES.has(name)) continue;
          const child = path.join(relative, name);
          const absolute = path.join(root, child);
          // A link counts as where it points, never as what is behind it.
          const target = yield* linkTarget(absolute);
          if (Option.isSome(target)) {
            // The same relative text leads elsewhere from another copy once it leaves the folder.
            const leadsTo = (yield* follow(absolute)).path;
            const inside = path.relative(root, leadsTo);
            const outside =
              inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside);
            hash.update(`link\0${child}\0${outside ? leadsTo : inside}\0`);
            continue;
          }
          const stat = yield* fs.stat(absolute);
          if (stat.type === "Directory") {
            if (!(yield* walk(child))) return false;
            continue;
          }
          // Reading a pipe or a socket could block forever.
          if (stat.type !== "File") {
            hash.update(`other\0${child}\0${stat.type}\0`);
            continue;
          }
          files += 1;
          bytes += Number(stat.size);
          if (files > MAX_COMPARED_FILES || bytes > MAX_COMPARED_BYTES) return false;
          const executable = (stat.mode & 0o111) !== 0;
          hash.update(`file\0${child}\0${executable}\0${stat.size}\0`);
          hash.update(yield* fs.readFile(absolute));
        }
        return true;
      },
      Effect.orElseSucceed(() => false),
    );
    return (yield* walk("")) ? Option.some(hash.digest("hex").slice(0, 16)) : Option.none<string>();
  });

  const readManifest = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map(parseManifest),
      Effect.orElseSucceed((): Manifest => ({})),
    );

  /** A regular file's text, or nothing: reading a pipe would wait for ever. */
  const textOf = (file: string) =>
    fs.stat(file).pipe(
      Effect.flatMap((info) => (info.type === "File" ? fs.readFileString(file) : Effect.undefined)),
      Effect.orElseSucceed(() => undefined),
    );

  /** The origin address of the git checkout holding `file`, looking below `ceilings` only. */
  const originOf = Effect.fnUntraced(function* (
    file: string,
    ceilings: ReadonlySet<string>,
    known: Map<string, string | undefined>,
  ) {
    const visited: Array<string> = [];
    let origin: string | undefined;
    for (
      let directory = path.dirname(file);
      !ceilings.has(identity(directory)) && directory !== path.dirname(directory);
      directory = path.dirname(directory)
    ) {
      if (known.has(directory)) {
        origin = known.get(directory);
        break;
      }
      visited.push(directory);
      const dotGit = path.join(directory, ".git");
      if (!(yield* fs.exists(dotGit).pipe(Effect.orElseSucceed(() => false)))) continue;
      // A submodule's `.git` is a file naming where its config lives.
      const target = /^gitdir:\s*(.+)$/m.exec((yield* textOf(dotGit)) ?? "")?.[1]?.trim();
      const gitDir = target ? path.resolve(directory, target) : dotGit;
      // A linked worktree keeps the config in the repository it came from.
      const common = (yield* textOf(path.join(gitDir, "commondir")))?.trim() || ".";
      const config = yield* textOf(path.resolve(gitDir, common, "config"));
      origin = config === undefined ? undefined : originUrl(config);
      break;
    }
    for (const directory of visited) known.set(directory, origin);
    return origin;
  });

  /** What each agent says it has: Claude from its own discovery, others from their report. */
  const reportedBy = Effect.fnUntraced(function* (provider: ProviderSummary) {
    const skills =
      provider.driver === "claudeAgent"
        ? yield* discoverClaudeSkills(
            { homePath: "" },
            undefined,
            yield* HostProcess.Environment,
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          )
        : (provider.skills ?? []);
    // An agent's report can be older than the disk, so a file that has gone does not count.
    const present = yield* Effect.filter(
      // Project skills belong to one workspace, and a disabled one is not available.
      skills.filter(
        (skill) => skill.enabled && skill.scope !== "repo" && skill.scope !== "project",
      ),
      (skill) => fs.exists(skill.path).pipe(Effect.orElseSucceed(() => false)),
      { concurrency: 16 },
    );
    return yield* Effect.forEach(
      present,
      (skill) =>
        Effect.gen(function* () {
          const colon = skill.name.lastIndexOf(":");
          return {
            name: skill.name.slice(colon + 1),
            ...(colon === -1 ? {} : { plugin: skill.name.slice(0, colon) }),
            builtIn: skill.scope === "system",
            file: identity((yield* follow(skill.path)).path),
            description: comparable(skill.description),
          } satisfies Reported;
        }),
      { concurrency: 16 },
    );
  });

  /** True when removing this link breaks no other route and leaves its files listed. */
  const isRemovable = (entry: Entry, sameName: ReadonlyArray<Entry>, needed: ReadonlySet<string>) =>
    entry.isLink &&
    !needed.has(identity(entry.location)) &&
    sameName.some(
      (other) =>
        identity(other.location) !== identity(entry.location) && other.realPath === entry.realPath,
    );

  const readRecords = fs.readFileString(sourcesFile).pipe(
    Effect.orElseSucceed(() => ""),
    Effect.map(parseRecords),
  );

  const writeRecords = (records: ReadonlyMap<string, SourceRecord>) =>
    provided(
      writeFileStringAtomically({ filePath: sourcesFile, contents: formatRecords(records) }),
    ).pipe(
      Effect.mapError(
        (cause) => new SkillLibraryError({ reason: "failed", path: sourcesFile, cause }),
      ),
    );

  /** Everything on disk, as rows of skills with the entries behind each. */
  const survey = Effect.fn("SkillLibrary.survey")(function* (
    providers: ReadonlyArray<ProviderSummary>,
  ) {
    const { agents: folders, display, home, claude, codex } = yield* roots;
    const agents = new Map<ProviderDriverKind, SkillLibraryAgent>();
    const reports = new Map<ProviderDriverKind, ReadonlyArray<Reported>>();
    for (const provider of providers) {
      const own = folders.get(provider.driver);
      if (!provider.enabled || own === undefined || agents.has(provider.driver)) continue;
      agents.set(provider.driver, {
        driver: provider.driver,
        label: provider.displayName?.trim() || provider.driver,
        readFolders: own.read.map(display),
        linkFolder: display(own.linkInto),
        canTurnOff: SWITCHED_AGENTS.has(provider.driver),
      });
      reports.set(provider.driver, yield* reportedBy(provider));
    }

    const { entries, needed } = yield* scan();
    const manifests = new Map(
      yield* Effect.forEach(
        [...new Set(entries.map((entry) => entry.manifest))],
        (file) => readManifest(file).pipe(Effect.map((manifest) => [file, manifest] as const)),
        { concurrency: 16 },
      ),
    );
    const manifestOf = (entry: Entry) => manifests.get(entry.manifest)!;
    const byName = Map.groupBy(
      entries.toSorted((left, right) => left.name.localeCompare(right.name)),
      (entry) => entry.name,
    );
    // Folder names that declare one name are one skill. A folder name whose copies
    // disagree about it stays on its own.
    const rows = Map.groupBy(byName, ([name, sameName]) => {
      // A SKILL.md that declares no name goes by its folder's.
      const declared = new Set(sameName.map((entry) => manifestOf(entry).name ?? name));
      return declared.size > 1 ? `folder:${name}` : `skill:${[...declared][0]}`;
    });
    // Only a skill that leads to different folders has anything to compare.
    const realPaths = new Set(
      [...rows.values()].flatMap((folderNames) => {
        const distinct = new Set(
          folderNames.flatMap(([, sameName]) => sameName.map((entry) => entry.realPath)),
        );
        return distinct.size > 1 ? [...distinct] : [];
      }),
    );
    const versions = new Map(
      yield* Effect.forEach(
        realPaths,
        (realPath) =>
          fingerprint(realPath).pipe(Effect.map((version) => [realPath, version] as const)),
        { concurrency: 8 },
      ),
    );

    const listed = new Set(entries.map((entry) => identity(entry.manifest)));
    // Neither the home folder nor a skill folder says where a skill came from, even
    // when it is itself a checkout.
    const ceilings = new Set(
      yield* Effect.forEach(
        [home, ...[...folders.values()].flatMap((agent) => agent.read)],
        (directory) => follow(directory).pipe(Effect.map((reached) => identity(reached.path))),
      ),
    );
    const origins = new Map<string, string | undefined>();
    const records = yield* readRecords;
    const env = yield* HostProcess.Environment;
    const stateHome = env.XDG_STATE_HOME?.trim();
    const lock = parseSkillLock(
      (yield* textOf(
        stateHome
          ? path.join(stateHome, "skills", ".skill-lock.json")
          : path.join(home, ".agents", ".skill-lock.json"),
      )) ?? "",
    );
    const offInClaude = claudeOff(yield* textOf(path.join(claude, "settings.json")));
    const offInCodex = codexOff(yield* textOf(path.join(codex, "config.toml")));
    const isOff = (driver: string, entry: Entry) =>
      driver === "claudeAgent"
        ? offInClaude.has(entry.name)
        : driver === "codex" &&
          (offInCodex.names.has(manifestOf(entry).name ?? entry.name) ||
            [entry.manifest, path.join(entry.path, "SKILL.md")].some((file) =>
              offInCodex.paths.has(file.toLowerCase()),
            ));

    const surveyed = yield* Effect.forEach(
      rows,
      ([key, folderNames]) =>
        Effect.gen(function* () {
          const name = (
            folderNames.find(([folderName]) => key === `skill:${folderName}`) ?? folderNames[0]!
          )[0];
          // The row's own folder name first: its text and its copies lead.
          const members = [
            ...byName.get(name)!,
            ...folderNames.flatMap(([folderName, sameName]) =>
              folderName === name ? [] : sameName,
            ),
          ];
          const own = members.map(manifestOf);
          const description = own.find((manifest) => manifest.description)?.description;
          const author = own.find((manifest) => manifest.author)?.author;
          let origin: string | undefined;
          let repo: string | undefined;
          for (const entry of members) {
            if (repo !== undefined) break;
            origin = yield* originOf(entry.manifest, ceilings, origins);
            repo = origin === undefined ? undefined : repoLabel(origin);
          }
          const checkout = repo !== undefined;
          // A record counts only where the files give no source of their own, and the
          // installer's lock file only where T3 has none.
          const record = checkout ? undefined : records.get(name);
          const known =
            record?.url || record?.mine ? record : checkout ? undefined : lock.get(name);
          const sourceUrl = record?.url;
          if (known?.url !== undefined) repo = repoLabel(known.url);
          const files = new Set(members.map((entry) => identity(entry.manifest)));
          // The name and the whole description of one copy.
          const describes = (skill: Reported) =>
            skill.description !== "" &&
            members.some((entry) => {
              const manifest = manifestOf(entry);
              return (
                (skill.name === entry.name || skill.name === manifest.name) &&
                skill.description === comparable(manifest.description)
              );
            });
          // What a switch has to name: each agent has its own idea of what this is called.
          const invokedAs = [
            ...new Set([
              ...members.flatMap((entry) => [entry.name, manifestOf(entry).name ?? entry.name]),
              ...[...reports.values()]
                .flat()
                .filter(
                  (skill) => files.has(skill.file) || (!listed.has(skill.file) && describes(skill)),
                )
                .map((skill) =>
                  skill.plugin === undefined ? skill.name : `${skill.plugin}:${skill.name}`,
                ),
            ]),
          ].toSorted();
          const summary: SkillSummary = {
            name,
            invokedAs,
            ...(description === undefined ? {} : { description: shortened(description) }),
            ...(repo === undefined ? {} : { repo }),
            ...(sourceUrl === undefined ? {} : { sourceUrl }),
            ...(known?.mine ? { mine: true } : {}),
            ...(author === undefined ? {} : { author }),
            copies: members.map((entry) => ({
              name: entry.name,
              path: display(entry.path),
              folder: display(entry.folder),
              location: identity(display(entry.location)),
              ...(entry.isLink ? { linkTarget: display(entry.realPath) } : {}),
              ...Option.match(versions.get(entry.realPath) ?? Option.some("only"), {
                onNone: () => ({}),
                onSome: (version) => ({ version }),
              }),
              removable: isRemovable(entry, byName.get(entry.name)!, needed),
            })),
            ...(checkout ? { checkout } : {}),
            readBy: [...agents.keys()].flatMap((driver) => {
              const reads = folders.get(driver)!.read;
              const own = members.filter((entry) => reads.includes(entry.folder));
              const read = new Set(own.map((entry) => entry.realPath));
              // A folder is off only when every entry leading to it is.
              const stillOn = new Set(
                own.filter((entry) => !isOff(driver, entry)).map((entry) => entry.realPath),
              );
              const off = read.size - stillOn.size;
              // Claude's report is read now. Others are cached and name a file by where it
              // leads, so one can outlive its link: only plugins and built-ins, which
              // no link here provides, say something the folders above do not.
              const independent = (skill: Reported) => skill.plugin !== undefined || skill.builtIn;
              const reported = (reports.get(driver) ?? []).filter(
                (skill) => driver === "claudeAgent" || independent(skill),
              );
              const same = reported.filter((skill) => files.has(skill.file));
              // Outside the listed folders there is only the agent's word for it.
              const outside = reported.filter(
                (skill) => !listed.has(skill.file) && describes(skill),
              );
              const other =
                [...same, ...outside].find((skill) => skill.plugin !== undefined) ??
                [...same, ...outside].find(independent) ??
                outside[0];
              if (read.size === 0 && same.length === 0 && other === undefined) return [];
              return [
                {
                  driver,
                  folders: read.size,
                  ...(off > 0 ? { off } : {}),
                  ...(other === undefined
                    ? {}
                    : { elsewhere: other.plugin === undefined ? {} : { plugin: other.plugin } }),
                },
              ];
            }),
          };
          return {
            summary,
            members,
            declared: [...new Set(members.map((entry) => manifestOf(entry).name ?? entry.name))],
            checkout,
            record: known,
            cloneUrl: known?.url ?? (origin === undefined ? undefined : cloneableUrl(origin)),
          };
        }),
      { concurrency: 1 },
    );
    return {
      agents: [...agents.values()],
      rows: surveyed.toSorted((left, right) => left.summary.name.localeCompare(right.summary.name)),
      folders,
      claude,
      codex,
      home,
    };
  });

  type Row = Effect.Success<ReturnType<typeof survey>>["rows"][number];

  /** A skill nobody has said anything about the origin of. */
  const isUnsourced = (row: Row) =>
    !row.checkout && !row.record?.mine && row.record?.files === undefined;

  /** A regular file of a size worth comparing, or nothing. */
  const bytesOf = (file: string) =>
    fs.stat(file).pipe(
      Effect.flatMap((stat) =>
        stat.type === "File" && stat.size <= MAX_COPIED_BYTES
          ? fs.readFile(file)
          : Effect.undefined,
      ),
      Effect.orElseSucceed(() => undefined),
    );

  /** What each different folder behind a skill holds, as git would identify it. */
  const localCopies = Effect.fnUntraced(function* (row: Row) {
    const aliases = new Set([...row.declared, ...row.members.map((entry) => entry.name)]);
    const folders = new Map(row.members.map((entry) => [entry.realPath, entry.manifest]));
    return yield* Effect.forEach(
      folders,
      ([realPath, manifest]) =>
        Effect.gen(function* () {
          const found = yield* filesIn(realPath, MAX_COPIED_FILES);
          // The SKILL.md can be a link to somewhere else, which the walk leaves alone.
          const files = [
            { path: "SKILL.md", absolute: manifest },
            ...found.files.filter((file) => file.path !== "SKILL.md"),
          ];
          let truncated = found.truncated;
          const read = yield* Effect.forEach(
            files,
            (file) =>
              bytesOf(file.absolute).pipe(
                Effect.map((data) => {
                  if (data === undefined) {
                    truncated = true;
                    return undefined;
                  }
                  return { path: file.path, ids: blobIds(data), bytes: data.length };
                }),
              ),
            { concurrency: 8 },
          );
          return {
            aliases,
            files: read.flatMap((file) => (file === undefined ? [] : [file])),
            truncated,
          } satisfies LocalSkill;
        }),
      { concurrency: 4 },
    );
  });

  /**
   * Where the skill came from, out of these repositories: the one that has had its exact
   * SKILL.md, or else most of its files. Nothing when two do equally well.
   */
  const matchAmong = (
    row: Row,
    copies: ReadonlyArray<LocalSkill>,
    indexes: ReadonlyArray<RepositoryIndex>,
  ) => {
    const wanted = row.record?.url;
    const matches = indexes.flatMap((index) => {
      // A source already named is only looked up in that repository.
      if (wanted !== undefined && repositoryKey(wanted) !== repositoryKey(index.url)) return [];
      for (const copy of copies) {
        const match = matchSkill(copy, index);
        if (match !== undefined) return [{ index, match }];
      }
      return [];
    });
    const score = ({ match }: { readonly match: SkillMatch }) =>
      (match.commit === undefined ? 0 : 1_000_000) + Object.keys(match.files).length;
    const [best, next] = matches.toSorted((left, right) => score(right) - score(left));
    return best === undefined || (next !== undefined && score(next) === score(best))
      ? undefined
      : best;
  };

  const stateIn = (
    row: Row,
    copies: ReadonlyArray<LocalSkill>,
    index: RepositoryIndex,
    match: SkillMatch | undefined,
  ): SkillUpdate["state"] => {
    const upstream = upstreamSkill(copies[0]!, index, row.record?.folder ?? match?.folder);
    if (upstream === undefined) return "missing";
    const states = copies.map((copy) =>
      skillState(compareSkill(copy, upstream.skill, row.record?.files)),
    );
    return URGENCY.find((state) => states.includes(state))!;
  };

  /** Keeps what was found, never over what the user said since. */
  const recordFound = Effect.fnUntraced(function* (
    found: ReadonlyArray<readonly [string, SourceRecord]>,
  ) {
    const records = yield* readRecords;
    for (const [name, next] of found) {
      const current = records.get(name);
      if (current?.mine) continue;
      if (current?.url !== undefined && repositoryKey(current.url) !== repositoryKey(next.url!)) {
        continue;
      }
      records.set(name, { ...next, url: current?.url ?? next.url! });
    }
    yield* writeRecords(records);
  }, writes.withPermits(1));

  /** Takes no lock when there is nothing to keep, as a scan often finds nothing. */
  const record = (found: ReadonlyArray<readonly [string, SourceRecord]>) =>
    found.length === 0 ? Effect.void : recordFound(found);

  const recordOf = (url: string, match: SkillMatch): SourceRecord => ({
    url,
    folder: match.folder,
    ...(match.commit === undefined ? {} : { commit: match.commit }),
    files: match.files,
  });

  /** Names the source of new skills from repositories read before, with no network. */
  const recognise = Effect.fnUntraced(function* (rows: ReadonlyArray<Row>) {
    const unsourced = rows.filter(isUnsourced);
    if (unsourced.length === 0) return new Map<string, string>();
    const indexes = yield* provided(savedIndexes(indexDirectory));
    const published = new Set(
      indexes.flatMap((index) =>
        Object.values(index.skills).flatMap((skill) => Object.keys(skill.manifests)),
      ),
    );
    const matched = yield* Effect.forEach(
      unsourced,
      (row) =>
        Effect.gen(function* () {
          // Only an exact SKILL.md is worth reading the whole folder for.
          const manifest = yield* fs
            .readFile(row.members[0]!.manifest)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (manifest === undefined || !blobIds(manifest).some((id) => published.has(id))) {
            return [];
          }
          const found = matchAmong(row, yield* localCopies(row), indexes);
          return found === undefined
            ? []
            : [[row.summary.name, recordOf(found.index.url, found.match)] as const];
        }),
      { concurrency: 8 },
    );
    const found = matched.flat();
    yield* record(found).pipe(Effect.ignore({ log: true }));
    return new Map(found.map(([name, next]) => [name, next.url!]));
  });

  const list = Effect.fn("SkillLibrary.list")(function* (
    providers: ReadonlyArray<ProviderSummary>,
  ) {
    const { agents, rows } = yield* survey(providers);
    const found = yield* recognise(rows);
    return {
      agents,
      skills: rows.map(({ summary }) => {
        const url = found.get(summary.name);
        const repo = url === undefined ? undefined : repoLabel(url);
        return url === undefined || repo === undefined
          ? summary
          : { ...summary, repo, sourceUrl: url };
      }),
    };
  });

  /** The surveyed rows with these names, or an error for the first that isn't there. */
  const rowsNamed = Effect.fnUntraced(function* (names: ReadonlyArray<string>) {
    const surveyed = yield* survey([]);
    const byRow = new Map(surveyed.rows.map((row) => [row.summary.name, row]));
    const missing = names.find((name) => !byRow.has(name));
    if (missing !== undefined) {
      return yield* new SkillLibraryError({ reason: "notFound", path: missing });
    }
    return { ...surveyed, selected: [...new Set(names)].map((name) => byRow.get(name)!) };
  });

  const usage = Effect.fn("SkillLibrary.usage")(function* (
    providers: ReadonlyArray<ProviderSummary>,
  ) {
    const { agents, rows, claude, codex, home } = yield* survey(providers);
    const has = (driver: string) => agents.some((agent) => agent.driver === driver);
    const now = yield* DateTime.now;
    const history = yield* provided(
      collectSkillUses({
        sources: [
          ...(has("claudeAgent")
            ? [{ format: "claude" as const, directory: path.join(claude, "projects") }]
            : []),
          ...(has("codex")
            ? ["sessions", "archived_sessions"].map((folder) => ({
                format: "codex" as const,
                directory: path.join(codex, folder),
              }))
            : []),
        ],
        cacheFile: path.join(stateDir, "skill-usage.json"),
        sinceMs: DateTime.toEpochMillis(DateTime.subtractDuration(now, USAGE_WINDOW)),
      }),
    ).pipe(readingHistory.withPermits(1));

    const byFolder = new Map<string, string>();
    for (const { summary, members } of rows) {
      for (const entry of members) {
        for (const folder of [
          entry.path,
          entry.location,
          entry.realPath,
          path.dirname(entry.manifest),
        ]) {
          byFolder.set(identity(folder), summary.name);
        }
      }
    }
    const expand = (folder: string) =>
      folder
        .replace(/^(~|\$HOME|\$\{HOME\})(?=\/)/, () => home)
        .replace(/^(\$CODEX_HOME|\$\{CODEX_HOME\})(?=\/)/, () => codex);
    // A plugin's skill is used from the plugin's own copy, wherever the listed one sits.
    const fromPlugin = (folder: string, driver: string) => {
      const match = /\/plugins\/cache\/[^/]+\/([^/]+)\/[^/]+\/skills\/([^/]+)$/.exec(folder);
      if (match === null) return undefined;
      return rows.find(
        (row) =>
          (row.declared.includes(match[2]!) ||
            row.members.some((entry) => entry.name === match[2])) &&
          row.summary.readBy.some(
            (reader) => reader.driver === driver && reader.elsewhere?.plugin === match[1],
          ),
      )?.summary.name;
    };

    const formats = [
      { format: "claude", driver: ProviderDriverKind.make("claudeAgent"), estimated: false },
      { format: "codex", driver: ProviderDriverKind.make("codex"), estimated: true },
    ] as const;
    const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
    return {
      history: formats.flatMap(({ format, driver, estimated }) => {
        const found = history.get(format);
        return found === undefined ? [] : [{ driver, since: iso(found.since), estimated }];
      }),
      uses: formats.flatMap(({ format, driver }) => {
        const totals = new Map<string, { count: number; lastUsedAt: number }>();
        for (const [folder, use] of history.get(format)?.folders ?? []) {
          const expanded = expand(folder);
          const name = byFolder.get(identity(expanded)) ?? fromPlugin(expanded, driver);
          if (name === undefined) continue;
          const total = totals.get(name) ?? { count: 0, lastUsedAt: 0 };
          totals.set(name, {
            count: total.count + use.count,
            lastUsedAt: Math.max(total.lastUsedAt, use.lastUsedAt),
          });
        }
        return [...totals].map(([name, total]) => ({
          name,
          driver,
          count: total.count,
          lastUsedAt: iso(total.lastUsedAt),
        }));
      }),
    };
  });

  const uninstall = Effect.fn("SkillLibrary.uninstall")(function* (
    input: SkillLibraryUninstallInput,
  ) {
    const { selected, rows, folders } = yield* rowsNamed(input.names);
    // Two skill folders that are one list the same entry twice.
    const moving = new Map(
      selected.flatMap((row) =>
        row.members.map((entry) => [identity(entry.location), entry.location] as const),
      ),
    );
    const moves = (file: string) => {
      const folded = identity(file);
      return [...moving.keys()].some(
        (key) => folded === key || folded.startsWith(`${key}${path.sep}`),
      );
    };
    // What stays must still lead where it did.
    const users = rows
      .filter((row) =>
        row.members.some(
          (entry) =>
            !moving.has(identity(entry.location)) &&
            [entry.location, entry.realPath, entry.manifest, ...entry.via].some(moves),
        ),
      )
      .map((row) => row.summary.name);
    for (const folder of new Set([...folders.values()].flatMap((agent) => agent.read))) {
      const reached = yield* follow(folder);
      if (reached.links.size > 0 && [reached.path, ...reached.links].some(moves)) {
        users.push(folder);
      }
    }
    const names = selected.map((row) => row.summary.name);
    if (users.length > 0) {
      return yield* new SkillLibraryError({
        reason: "inUse",
        path: names.length === 1 ? names[0]! : `${names.length} skills`,
        users,
      });
    }
    const id = yield* provided(moveToBin(binDirectory, names, [...moving.values()]));
    return { id };
  }, writes.withPermits(1));

  const restore = Effect.fn("SkillLibrary.restore")(function* (input: SkillLibraryRestoreInput) {
    const { display } = yield* roots;
    const { occupied } = yield* provided(restoreFromBin(binDirectory, input.id));
    return { occupied: occupied.map(display) };
  }, writes.withPermits(1));

  const setSource = Effect.fn("SkillLibrary.setSource")(function* (
    input: SkillLibrarySetSourceInput,
  ) {
    const url = input.url.trim() === "" ? "" : parseSource(input.url);
    // What was typed is not repeated: it can hold a password.
    if (url === undefined) {
      return yield* new SkillLibraryError({ reason: "invalidSource", path: input.names[0] });
    }
    const records = yield* readRecords;
    for (const name of input.names) {
      if (input.mine) records.set(name, { mine: true });
      else if (url === "") records.delete(name);
      // A new address says nothing about the version, which the next look finds.
      else records.set(name, { url });
    }
    yield* writeRecords(records);
  }, writes.withPermits(1));

  /** Reads each repository once, keyed by its address. */
  const fetchAll = (urls: ReadonlyArray<string>) =>
    Effect.forEach(
      urls,
      (url) =>
        provided(fetchIndex(url, indexDirectory)).pipe(
          Effect.map((index) => [url, index] as const),
        ),
      { concurrency: 4 },
    ).pipe(Effect.map((fetched) => new Map(fetched)));

  const checkUpdates = Effect.gen(function* () {
    const { rows } = yield* survey([]);
    const sourced = rows.filter((row) => row.cloneUrl !== undefined);
    const indexes = yield* fetchAll([...new Set(sourced.map((row) => row.cloneUrl!))]);
    const checked = yield* Effect.forEach(
      sourced,
      (row) =>
        Effect.gen(function* () {
          const name = row.summary.name;
          const index = indexes.get(row.cloneUrl!);
          if (index === undefined) return { name, state: "unreachable" as const, next: undefined };
          const copies = yield* localCopies(row);
          const match = matchAmong(row, copies, [index]);
          return {
            name,
            state: stateIn(row, copies, index, match?.match),
            // A source set by hand gets its version the first time it is read.
            next:
              match === undefined || !isUnsourced(row)
                ? undefined
                : recordOf(index.url, match.match),
          };
        }),
      { concurrency: 8 },
    );
    yield* record(
      checked.flatMap(({ name, next }) => (next === undefined ? [] : [[name, next] as const])),
    ).pipe(Effect.ignore({ log: true }));
    return { results: checked.map(({ name, state }) => ({ name, state })) };
  }).pipe(Effect.withSpan("SkillLibrary.checkUpdates"));

  /** The origin of a checkout in a project that holds one of these exact SKILL.md files. */
  const originsInProjects = Effect.fnUntraced(function* (
    projects: ReadonlyArray<string>,
    wanted: ReadonlySet<string>,
  ) {
    const { home } = yield* roots;
    const ceilings = new Set([identity((yield* follow(home)).path)]);
    const known = new Map<string, string | undefined>();
    const urls = new Set<string>();
    for (const project of projects) {
      let visited = 0;
      const walk: (directory: string, depth: number) => Effect.Effect<void> = Effect.fnUntraced(
        function* (directory: string, depth: number) {
          if (visited++ >= MAX_PROJECT_FOLDERS) return;
          const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
          for (const name of names) {
            if (IGNORED_ENTRIES.has(name)) continue;
            const child = path.join(directory, name);
            // A link could lead anywhere, and back.
            if (Option.isSome(yield* linkTarget(child))) continue;
            const stat = yield* fs.stat(child).pipe(Effect.orElseSucceed(() => undefined));
            if (stat?.type === "Directory" && depth < PROJECT_DEPTH) {
              yield* walk(child, depth + 1);
            } else if (name === "SKILL.md" && stat?.type === "File") {
              const data = yield* fs.readFile(child).pipe(Effect.orElseSucceed(() => undefined));
              if (data === undefined || !blobIds(data).some((id) => wanted.has(id))) continue;
              const origin = yield* originOf(child, ceilings, known);
              const url = origin === undefined ? undefined : cloneableUrl(origin);
              if (url !== undefined) urls.add(url);
            }
          }
        },
      );
      yield* walk(project, 0);
    }
    return [...urls];
  });

  /** The repositories this machine already names, before anything is fetched. */
  const knownRepositories = Effect.fnUntraced(function* (
    rows: ReadonlyArray<Row>,
    candidates: ReadonlyArray<Row>,
    projects: ReadonlyArray<string>,
  ) {
    const { claude } = yield* roots;
    const marketplaces = path.join(claude, "plugins", "marketplaces");
    const fromPlugins = yield* Effect.forEach(
      yield* fs.readDirectory(marketplaces).pipe(Effect.orElseSucceed(() => [])),
      (name) =>
        textOf(path.join(marketplaces, name, ".git", "config")).pipe(
          Effect.map((config) => {
            const origin = config === undefined ? undefined : originUrl(config);
            return origin === undefined ? undefined : cloneableUrl(origin);
          }),
        ),
    );
    const manifests = yield* Effect.forEach(candidates, (row) =>
      fs.readFile(row.members[0]!.manifest).pipe(
        Effect.map(blobIds),
        Effect.orElseSucceed(() => []),
      ),
    );
    const urls = [
      // What skills already name, then checkouts known to hold one of these.
      ...rows.flatMap((row) => row.cloneUrl ?? []),
      ...(yield* originsInProjects(projects, new Set(manifests.flat()))),
      ...fromPlugins.flatMap((url) => url ?? []),
    ];
    const distinct = new Map(urls.map((url) => [repositoryKey(url), url] as const).toReversed());
    return [...distinct.values()].toReversed().slice(0, MAX_REPOSITORIES);
  });

  const findSources = Effect.fn("SkillLibrary.findSources")(function* (
    input: SkillLibraryFindSourcesInput,
    projects: ReadonlyArray<string>,
  ) {
    const named = input.repository === undefined ? undefined : parseSource(input.repository);
    if (input.repository !== undefined && named === undefined) {
      return yield* new SkillLibraryError({ reason: "invalidSource", path: "" });
    }
    const { rows } = yield* survey([]);
    const candidates = rows.filter(isUnsourced);
    const urls =
      named !== undefined ? [named] : yield* knownRepositories(rows, candidates, projects);
    const indexes = yield* fetchAll(urls);
    const read = [...indexes.values()].flatMap((index) => index ?? []);
    const matched = yield* Effect.forEach(
      candidates,
      (row) =>
        Effect.gen(function* () {
          const copies = yield* localCopies(row);
          const found = matchAmong(row, copies, read);
          if (found === undefined) return [];
          return [
            {
              name: row.summary.name,
              next: recordOf(found.index.url, found.match),
              result: {
                name: row.summary.name,
                repo: repoLabel(found.index.url) ?? found.index.url,
                state: stateIn(row, copies, found.index, found.match),
              },
            },
          ];
        }),
      { concurrency: 8 },
    );
    const found = matched.flat();
    yield* record(found.map(({ name, next }) => [name, next] as const));
    const recorded = new Set(found.map(({ name }) => name));
    return {
      found: found.map(({ result }) => result),
      unreachable: urls.flatMap((url) =>
        indexes.get(url) === undefined ? [repoLabel(url) ?? url] : [],
      ),
      remaining: candidates.filter(
        (row) => row.summary.repo === undefined && !recorded.has(row.summary.name),
      ).length,
    };
  });

  /** Whether the folder sits in a repository of its own, which git should be moving. */
  const inCheckout = Effect.fnUntraced(function* (folder: string) {
    const { agents, home } = yield* roots;
    // A skill folder or home that is itself a checkout is the user keeping their files.
    const ceilings = new Set(
      yield* Effect.forEach(
        [home, ...[...agents.values()].flatMap((agent) => agent.read)],
        (directory) => follow(directory).pipe(Effect.map((reached) => identity(reached.path))),
      ),
    );
    for (
      let directory = folder;
      !ceilings.has(identity(directory)) && directory !== path.dirname(directory);
      directory = path.dirname(directory)
    ) {
      const marker = path.join(directory, ".git");
      if (yield* fs.exists(marker).pipe(Effect.orElseSucceed(() => true))) return true;
    }
    return false;
  });

  /** One folder behind a skill and what the source has changed about it. */
  interface PlannedCopy {
    readonly folder: string;
    readonly changes: ReadonlyArray<FileChange>;
    readonly blocked?: SkillUpdateBlock;
  }

  const planCopies = Effect.fnUntraced(function* (row: Row, index: RepositoryIndex) {
    const copies = yield* localCopies(row);
    const folders = [...new Set(row.members.map((entry) => entry.realPath))];
    const match = matchAmong(row, copies, [index]);
    const upstream = upstreamSkill(copies[0]!, index, row.record?.folder ?? match?.match.folder);
    if (upstream === undefined) return undefined;
    const head = Object.keys(upstream.skill.head!);
    const planned = yield* Effect.forEach(folders, (folder, position) =>
      Effect.gen(function* () {
        const copy = copies[position]!;
        const changes = compareSkill(copy, upstream.skill, row.record?.files);
        const manifest = row.members.find((entry) => entry.realPath === folder)!.manifest;
        const written = changes.filter((change) => change.theirs);
        const block = Effect.gen(function* () {
          if (isManagedFile(manifest)) return "managed" as const;
          if (yield* inCheckout(folder)) return "checkout" as const;
          if (copy.truncated || head.length > MAX_COPIED_FILES) return "tooLarge" as const;
          // A name from the repository must stay inside, and nothing may be a link.
          if (manifest !== path.join(folder, "SKILL.md")) return "linked" as const;
          for (const change of written) {
            if (!staysInside(change.path)) return "linked" as const;
            if (yield* provided(leavesFolder(folder, change.path))) return "linked" as const;
          }
          return undefined;
        });
        const blocked = yield* block;
        return {
          folder,
          changes,
          ...(blocked === undefined ? {} : { blocked }),
        } satisfies PlannedCopy;
      }),
    );
    return { upstream, copies: planned };
  });

  /** What to say about a skill that can't be planned at all. */
  const unplannable = (row: Row): SkillUpdateBlock | undefined =>
    row.checkout ? "checkout" : row.cloneUrl === undefined ? "noSource" : undefined;

  /** A copy is out of date when the source moved past more than files it never had. */
  const outdated = (copy: PlannedCopy) =>
    copy.changes.some((change) => change.theirs && !change.added);

  const planUpdate = Effect.fn("SkillLibrary.planUpdate")(function* (
    input: SkillLibraryPlanUpdateInput,
  ) {
    const { selected } = yield* rowsNamed(input.names);
    const indexes = yield* fetchAll([
      ...new Set(selected.flatMap((row) => (unplannable(row) ? [] : [row.cloneUrl!]))),
    ]);
    const plans = yield* Effect.forEach(selected, (row) =>
      Effect.gen(function* () {
        const name = row.summary.name;
        const repo = row.summary.repo === undefined ? {} : { repo: row.summary.repo };
        const stop = (blocked: SkillUpdateBlock): SkillUpdatePlan => ({
          name,
          ...repo,
          files: [],
          blocked,
        });
        const early = unplannable(row);
        if (early !== undefined) return stop(early);
        const index = indexes.get(row.cloneUrl!);
        if (index === undefined) return stop("unreachable");
        const planned = yield* planCopies(row, index);
        if (planned === undefined) return stop("missing");
        const open = planned.copies.filter((copy) => copy.blocked === undefined);
        if (open.length === 0) return stop(planned.copies[0]!.blocked!);
        const head = planned.upstream.skill.head!;
        const files = new Map<string, SkillUpdatePlan["files"][number]>();
        for (const change of open.filter(outdated).flatMap((copy) => copy.changes)) {
          const kind = !change.theirs
            ? "keep"
            : !Object.hasOwn(head, change.path)
              ? "remove"
              : change.added
                ? "add"
                : "change";
          const seen = files.get(change.path);
          files.set(change.path, {
            path: change.path,
            // One copy lacking a file the others have is still a change to them.
            change: seen !== undefined && seen.change !== "keep" ? seen.change : kind,
            runnable:
              kind !== "keep" &&
              kind !== "remove" &&
              (SCRIPT.test(change.path) || head[change.path]!.executable),
            conflict: (change.mine && change.theirs) || seen?.conflict === true,
          });
        }
        return {
          name,
          ...repo,
          commit: index.commit,
          files: [...files.values()].toSorted((left, right) =>
            left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
          ),
        } satisfies SkillUpdatePlan;
      }),
    );
    return { plans };
  });

  const update = Effect.fn("SkillLibrary.update")(function* (input: SkillLibraryUpdateInput) {
    const { selected } = yield* rowsNamed(input.updates.map((entry) => entry.name));
    const wanted = new Map(input.updates.map((entry) => [entry.name, entry.commit]));
    const pending: Array<FileWrite> = [];
    const updated: Array<string> = [];
    const left: Array<SkillLibraryUpdateResult["left"][number]> = [];
    const next = new Map<string, SourceRecord>();
    const byUrl = Map.groupBy(selected, (row) => (unplannable(row) ? "" : row.cloneUrl!));

    // Everything to write is read before anything is written.
    yield* Effect.forEach(
      byUrl,
      ([url, rows]) =>
        Effect.gen(function* () {
          const leave = (row: Row, reason: SkillLibraryUpdateResult["left"][number]["reason"]) =>
            left.push({ name: row.summary.name, reason });
          if (url === "") {
            for (const row of rows) leave(row, unplannable(row)!);
            return;
          }
          yield* provided(
            withClone(url, ({ directory, git }) =>
              Effect.gen(function* () {
                const index = yield* indexClone(url, git);
                // Which copies get which files, before any of them are downloaded.
                const ready = [];
                const wantedFiles = new Map<string, string>();
                for (const row of rows) {
                  // Never anything but what was shown.
                  if (wanted.get(row.summary.name) !== index.commit) {
                    leave(row, "moved");
                    continue;
                  }
                  const planned = yield* planCopies(row, index);
                  if (planned === undefined) {
                    leave(row, "missing");
                    continue;
                  }
                  const { folder: from, skill } = planned.upstream;
                  const head = skill.head!;
                  const open: Array<PlannedCopy> = [];
                  let held = false;
                  for (const copy of planned.copies) {
                    const conflicts = copy.changes.some((change) => change.mine && change.theirs);
                    const reason =
                      copy.blocked ??
                      (conflicts && !input.replaceEdited ? ("edited" as const) : undefined);
                    if (!outdated(copy)) continue;
                    if (reason === undefined) open.push(copy);
                    else {
                      held = true;
                      leave(row, reason);
                    }
                  }
                  if (open.length === 0) continue;
                  const needed = [
                    ...new Set(
                      open.flatMap((copy) =>
                        copy.changes.flatMap((change) =>
                          change.theirs && Object.hasOwn(head, change.path) ? [change.path] : [],
                        ),
                      ),
                    ),
                  ];
                  const inRepository = (file: string) => (from === "" ? file : `${from}/${file}`);
                  for (const file of needed) {
                    wantedFiles.set(inRepository(file), head[file]!.blob);
                  }
                  ready.push({ row, from, skill, head, open, held, needed, inRepository });
                }
                yield* checkoutFiles(git, wantedFiles);
                for (const { row, from, skill, head, open, held, needed, inRepository } of ready) {
                  const contents = new Map<string, Uint8Array>();
                  let bytes = 0;
                  for (const file of needed) {
                    const data = yield* bytesOf(path.join(directory, inRepository(file)));
                    // What is written must be exactly what the repository holds.
                    if (data === undefined || !blobIds(data).includes(head[file]!.blob)) break;
                    bytes += data.length;
                    contents.set(file, data);
                  }
                  if (contents.size !== needed.length || bytes > MAX_COPIED_BYTES) {
                    leave(row, "tooLarge");
                    continue;
                  }
                  for (const copy of open) {
                    for (const change of copy.changes) {
                      if (!change.theirs) continue;
                      const data = contents.get(change.path);
                      pending.push({
                        folder: copy.folder,
                        path: change.path,
                        ...(data === undefined
                          ? {}
                          : { data, executable: head[change.path]!.executable }),
                      });
                    }
                  }
                  updated.push(row.summary.name);
                  // A copy left behind is still measured from the version it came from.
                  if (held) continue;
                  const manifest = head["SKILL.md"]!.blob;
                  const commit = skill.manifests[manifest];
                  const had = new Set([
                    ...Object.keys(row.record?.files ?? {}),
                    ...needed,
                    ...(yield* localCopies(row)).flatMap((copy) =>
                      copy.files.map((file) => file.path),
                    ),
                  ]);
                  next.set(row.summary.name, {
                    url: row.cloneUrl!,
                    folder: from,
                    ...(commit === undefined ? {} : { commit }),
                    files: Object.fromEntries(
                      Object.entries(head).flatMap(([file, entry]) =>
                        had.has(file) ? [[file, entry.blob] as const] : [],
                      ),
                    ),
                  });
                }
              }),
            ),
          ).pipe(
            Effect.catchTags({
              // Nothing of this repository's was queued: its files are read after the download.
              RepositoryUnreachable: () =>
                Effect.sync(() => {
                  for (const row of rows) {
                    if (left.every((one) => one.name !== row.summary.name)) {
                      leave(row, "unreachable");
                    }
                  }
                }),
            }),
            Effect.mapError(
              (cause) =>
                new SkillLibraryError({ reason: "failed", path: rows[0]!.summary.name, cause }),
            ),
          );
        }),
      { concurrency: 4, discard: true },
    );

    if (pending.length === 0) return { updated: [], left };
    // Repositories finish in any order.
    updated.sort();
    const id = NodeCrypto.randomUUID();
    const records = yield* readRecords;
    const before = updated.map((name) => {
      const record = records.get(name);
      return record === undefined ? { name } : { name, record };
    });
    yield* provided(applyWrites(path.join(keptDirectory, id), pending, before)).pipe(
      Effect.mapError(
        (cause) => new SkillLibraryError({ reason: "failed", path: updated.join(", "), cause }),
      ),
      // A client that goes away midway must not leave half an update.
      Effect.uninterruptible,
    );
    for (const [name, record] of next) records.set(name, record);
    yield* writeRecords(records);
    return { updated, left, id } satisfies SkillLibraryUpdateResult;
    // Held from the first read, so nothing T3 writes can land between comparing and writing.
  }, writes.withPermits(1));

  const undoUpdate = Effect.fn("SkillLibrary.undoUpdate")(function* (
    input: SkillLibraryUndoUpdateInput,
  ) {
    const { display } = yield* roots;
    // The id names a folder here, so nothing but an id may be one.
    if (!/^[0-9a-f-]{36}$/.test(input.id)) {
      return yield* new SkillLibraryError({ reason: "notFound", path: input.id });
    }
    const result = yield* provided(revertWrites(path.join(keptDirectory, input.id))).pipe(
      Effect.mapError(
        (cause) => new SkillLibraryError({ reason: "failed", path: input.id, cause }),
      ),
      Effect.uninterruptible,
    );
    if (result.changed !== undefined) {
      return yield* new SkillLibraryError({ reason: "changed", path: display(result.changed) });
    }
    const records = yield* readRecords;
    for (const { name, record } of result.records) {
      if (record === undefined) records.delete(name);
      else records.set(name, record);
    }
    yield* writeRecords(records);
  }, writes.withPermits(1));

  const link = Effect.fn("SkillLibrary.link")(function* (input: SkillLibraryLinkInput) {
    const { agents, display } = yield* roots;
    const agent = agents.get(input.driver);
    if (agent === undefined) {
      return yield* new SkillLibraryError({ reason: "unsupportedAgent", path: input.name });
    }
    // The source must be a skill this scan found, so a client can never name a path of its own.
    const source = (yield* scan()).entries.find(
      (entry) => entry.name === input.name && display(entry.path) === input.from,
    );
    if (source === undefined) {
      return yield* new SkillLibraryError({ reason: "notFound", path: input.from });
    }
    const folder = agent.linkInto;
    const destination = path.join(folder, source.name);
    const occupied =
      Option.isSome(yield* linkTarget(destination)) ||
      (yield* fs.exists(destination).pipe(Effect.orElseSucceed(() => true)));
    if (occupied) {
      return yield* new SkillLibraryError({ reason: "occupied", path: display(destination) });
    }
    yield* fs.makeDirectory(folder, { recursive: true }).pipe(
      // symlink() itself refuses an existing path, so a racing write is never replaced.
      Effect.andThen(fs.symlink(source.realPath, destination)),
      Effect.mapError(
        (cause) => new SkillLibraryError({ reason: "failed", path: display(destination), cause }),
      ),
    );
  }, writes.withPermits(1));

  /**
   * The plain files in a skill folder, up to `limit`. Links are never followed, so what
   * is read is only what the folder itself holds.
   */
  const filesIn = Effect.fnUntraced(function* (root: string, limit: number) {
    const files: Array<{ path: string; absolute: string; bytes: number; executable: boolean }> = [];
    const skipped: Array<string> = [];
    let truncated = false;
    const walk: (relative: string) => Effect.Effect<void> = Effect.fnUntraced(function* (
      relative: string,
    ) {
      const names = yield* fs
        .readDirectory(path.join(root, relative))
        .pipe(Effect.orElseSucceed(() => []));
      for (const name of names.toSorted()) {
        if (IGNORED_ENTRIES.has(name)) continue;
        if (files.length >= limit) {
          truncated = true;
          return;
        }
        const child = relative === "" ? name : `${relative}/${name}`;
        const absolute = path.join(root, child);
        const stat = Option.isSome(yield* linkTarget(absolute))
          ? undefined
          : yield* fs.stat(absolute).pipe(Effect.orElseSucceed(() => undefined));
        if (stat?.type === "Directory") yield* walk(child);
        else if (stat?.type !== "File") skipped.push(child);
        else {
          files.push({
            path: child,
            absolute,
            bytes: Number(stat.size),
            executable: (stat.mode & 0o111) !== 0,
          });
        }
      }
    });
    yield* walk("");
    return { files, skipped, truncated };
  });

  const documents = Effect.fn("SkillLibrary.documents")(function* (
    input: SkillLibraryDocumentsInput,
  ) {
    const { display } = yield* roots;
    const { selected } = yield* rowsNamed([input.name]);
    const folders = Map.groupBy(selected[0]!.members, (entry) => entry.realPath);
    const read = yield* Effect.forEach(
      folders,
      ([realPath, entries]) =>
        Effect.gen(function* () {
          const found = yield* filesIn(realPath, MAX_LISTED_FILES);
          const files = yield* Effect.forEach(
            found.files,
            (file) =>
              (file.bytes > MAX_COPIED_BYTES
                ? Effect.succeed(`size:${file.bytes}`)
                : fs.readFile(file.absolute).pipe(
                    Effect.map((data) =>
                      NodeCrypto.createHash("sha256").update(data).digest("hex").slice(0, 16),
                    ),
                    Effect.orElseSucceed(() => "unreadable"),
                  )
              ).pipe(Effect.map((digest) => ({ path: file.path, digest }))),
            { concurrency: 8 },
          );
          const skillMd = (yield* textOf(entries[0]!.manifest)) ?? "";
          return {
            paths: entries.map((entry) => display(entry.path)),
            skillMd: skillMd.slice(0, MAX_SHOWN_CHARACTERS),
            files,
            truncated: found.truncated,
            // Saving text that was cut off would cut the file.
            editablePaths:
              skillMd.length > MAX_SHOWN_CHARACTERS
                ? []
                : entries
                    .filter((entry) => !isManagedFile(entry.manifest))
                    .map((entry) => display(entry.path)),
          };
        }),
      { concurrency: 4 },
    );
    // Folders holding the same files are one version, shown once.
    const versions = Map.groupBy(read, (version) =>
      JSON.stringify([version.skillMd, version.files]),
    );
    return {
      versions: [...versions.values()].map((same) => ({
        ...same[0]!,
        paths: same.flatMap((version) => version.paths),
        editablePaths: same.flatMap((version) => version.editablePaths),
      })),
    };
  });

  const save = Effect.fn("SkillLibrary.save")(function* (input: SkillLibrarySaveInput) {
    const { display } = yield* roots;
    // As with linking, only copies this scan found, never a path of the client's own.
    const { selected } = yield* rowsNamed([input.name]);
    const members = new Map(selected[0]!.members.map((entry) => [display(entry.path), entry]));
    const files = new Map<string, string>();
    for (const shown of input.paths) {
      const entry = members.get(shown);
      if (entry === undefined || isManagedFile(entry.manifest)) {
        return yield* new SkillLibraryError({ reason: "notFound", path: shown });
      }
      // Links can lead several copies to one file.
      files.set(entry.manifest, shown);
    }
    const before = parseManifest(input.previous);
    const after = parseManifest(input.content);
    if (
      after.name !== before.name ||
      (before.description !== undefined && after.description === undefined)
    ) {
      return yield* new SkillLibraryError({ reason: "invalidSkill", path: input.paths[0] });
    }
    // Every copy is checked before any is written, so a refusal leaves them all alike.
    for (const [file, shown] of files) {
      const current = yield* textOf(file);
      if (current !== input.previous && current !== input.content) {
        return yield* new SkillLibraryError({ reason: "changed", path: shown });
      }
    }
    yield* Effect.forEach(
      files,
      ([file, shown]) =>
        provided(writeFileStringAtomically({ filePath: file, contents: input.content })).pipe(
          Effect.mapError(
            (cause) => new SkillLibraryError({ reason: "failed", path: shown, cause }),
          ),
        ),
      { discard: true },
    ).pipe(Effect.uninterruptible);
  }, writes.withPermits(1));

  const exportCopy = Effect.fn("SkillLibrary.exportCopy")(function* (
    input: SkillLibraryExportInput,
  ) {
    const { display } = yield* roots;
    // As with linking, only a copy this scan found, never a path of the client's own.
    const source = (yield* scan()).entries.find(
      (entry) => entry.name === input.name && display(entry.path) === input.from,
    );
    if (source === undefined) {
      return yield* new SkillLibraryError({ reason: "notFound", path: input.from });
    }
    const found = yield* filesIn(source.realPath, MAX_COPIED_FILES);
    const bytes = found.files.reduce((sum, file) => sum + file.bytes, 0);
    if (found.truncated || bytes > MAX_COPIED_BYTES) {
      return yield* new SkillLibraryError({ reason: "tooLarge", path: input.from });
    }
    const files = yield* Effect.forEach(
      found.files,
      (file) =>
        fs.readFile(file.absolute).pipe(
          Effect.map((data) => ({
            path: file.path,
            base64: Base64.encode(data),
            executable: file.executable,
          })),
          Effect.mapError(
            (cause) => new SkillLibraryError({ reason: "failed", path: input.from, cause }),
          ),
        ),
      { concurrency: 8 },
    );
    return { folder: source.name, files, skipped: found.skipped };
  });

  const install = Effect.fn("SkillLibrary.install")(function* (input: SkillLibraryInstallInput) {
    const { agents, display } = yield* roots;
    const agent = agents.get(input.driver);
    if (agent === undefined) {
      return yield* new SkillLibraryError({ reason: "unsupportedAgent", path: input.folder });
    }
    const destination = path.join(agent.linkInto, input.folder);
    const shown = display(destination);
    const invalid = () => new SkillLibraryError({ reason: "invalidFiles", path: shown });
    const paths = input.files.map((file) => file.path);
    if (
      !FOLDER_NAME.test(input.folder) ||
      /\.$/.test(input.folder) ||
      !paths.every(staysInside) ||
      !paths.includes("SKILL.md") ||
      new Set(paths.map(identity)).size !== paths.length
    ) {
      return yield* invalid();
    }
    const files: Array<{ path: string; data: Uint8Array; executable: boolean }> = [];
    for (const file of input.files) {
      const data = Base64.decode(file.base64);
      if (Result.isFailure(data)) return yield* invalid();
      files.push({ path: file.path, data: data.success, executable: file.executable });
    }
    if (
      files.length > MAX_COPIED_FILES ||
      files.reduce((sum, file) => sum + file.data.length, 0) > MAX_COPIED_BYTES
    ) {
      return yield* new SkillLibraryError({ reason: "tooLarge", path: shown });
    }
    const occupied =
      Option.isSome(yield* linkTarget(destination)) ||
      (yield* fs.exists(destination).pipe(Effect.orElseSucceed(() => true)));
    if (occupied) return yield* new SkillLibraryError({ reason: "occupied", path: shown });

    // Written aside and renamed in, so an agent never reads half a skill.
    const staging = path.join(agent.linkInto, `.t3-installing-${NodeCrypto.randomUUID()}`);
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(staging, { recursive: true });
      for (const file of files) {
        const target = path.join(staging, file.path);
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* fs.writeFile(target, file.data);
        if (file.executable) yield* fs.chmod(target, 0o755);
      }
      yield* fs.rename(staging, destination);
    }).pipe(
      Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
      Effect.mapError((cause) => new SkillLibraryError({ reason: "failed", path: shown, cause })),
      Effect.uninterruptible,
    );
    return { path: shown };
  }, writes.withPermits(1));

  const unlink = Effect.fn("SkillLibrary.unlink")(function* (input: SkillLibraryUnlinkInput) {
    const { display } = yield* roots;
    const { entries, needed } = yield* scan();
    const sameName = entries.filter((entry) => entry.name === input.name);
    const entry = sameName.find((candidate) => display(candidate.path) === input.path);
    if (entry === undefined) {
      return yield* new SkillLibraryError({ reason: "notFound", path: input.path });
    }
    if (!isRemovable(entry, sameName, needed)) {
      return yield* new SkillLibraryError({ reason: "notRemovable", path: input.path });
    }
    const failed = (cause?: unknown) =>
      new SkillLibraryError({ reason: "failed", path: input.path, cause });
    // Move it aside first: what moved is what gets checked, so a file or folder swapped in
    // since the scan is put back instead of deleted.
    const aside = path.join(path.dirname(entry.path), `.t3-removing-${NodeCrypto.randomUUID()}`);
    // A client that disconnects midway must not leave the entry under its temporary name.
    yield* Effect.gen(function* () {
      yield* fs.rename(entry.path, aside).pipe(Effect.mapError(failed));
      const unchanged =
        Option.isSome(yield* linkTarget(aside)) &&
        identity((yield* follow(aside)).path) === identity(entry.realPath);
      if (!unchanged) {
        yield* fs.rename(aside, entry.path).pipe(Effect.mapError(failed));
        return yield* failed();
      }
      // Not recursive: on a link this removes the link and nothing behind it.
      yield* fs.remove(aside).pipe(Effect.mapError(failed));
    }).pipe(Effect.uninterruptible);
  }, writes.withPermits(1));

  /** The folder name a skill is installed under: its own, or the repository's for one at the top. */
  const installName = (folder: string, url: string) =>
    folder === ""
      ? (repoLabel(url)?.split("/").pop() ?? "")
      : folder.slice(folder.lastIndexOf("/") + 1);

  /** The skills in an index, one for each name: a repository often carries a copy per agent. */
  const installable = (index: RepositoryIndex) => {
    const byName = new Map<string, string>();
    for (const folder of Object.keys(index.skills).toSorted(
      (left, right) =>
        Number(left.startsWith(".")) - Number(right.startsWith(".")) ||
        left.length - right.length ||
        (left < right ? -1 : 1),
    )) {
      const name = installName(folder, index.url);
      if (index.skills[folder]!.head === undefined || !FOLDER_NAME.test(name)) continue;
      if (!byName.has(name)) byName.set(name, folder);
    }
    return byName;
  };

  const unreachable = (path: string) => new SkillLibraryError({ reason: "unreachable", path });

  const repository = Effect.fn("SkillLibrary.repository")(function* (
    input: SkillLibraryRepositoryInput,
  ) {
    const url = parseSource(input.repository);
    if (url === undefined)
      return yield* new SkillLibraryError({ reason: "invalidSource", path: "" });
    const { rows } = yield* survey([]);
    const have = new Set(rows.flatMap((row) => [row.summary.name, ...row.declared]));
    return yield* provided(
      withClone(url, ({ directory, git }) =>
        Effect.gen(function* () {
          const index = yield* indexClone(url, git);
          yield* keepIndex(index, indexDirectory);
          const all = [...installable(index)];
          const listed = all.slice(0, MAX_LISTED_SKILLS);
          const file = (folder: string) => (folder === "" ? "SKILL.md" : `${folder}/SKILL.md`);
          // Only the SKILL.md of each, for the name and description.
          yield* git([
            "checkout",
            "--quiet",
            "HEAD",
            "--",
            ...listed.map(([, folder]) => `:(literal)${file(folder)}`),
          ]);
          const skills = yield* Effect.forEach(
            listed,
            ([name, folder]) =>
              Effect.gen(function* () {
                const text = yield* textOf(path.join(directory, file(folder)));
                const manifest = parseManifest(text ?? "");
                const head = index.skills[folder]!.head!;
                const paths = Object.keys(head);
                return {
                  folder,
                  name,
                  ...(manifest.description === undefined
                    ? {}
                    : { description: shortened(manifest.description) }),
                  files: paths.length,
                  runnable: paths.filter((entry) => SCRIPT.test(entry) || head[entry]!.executable),
                  installed:
                    have.has(name) || (manifest.name !== undefined && have.has(manifest.name)),
                };
              }),
            { concurrency: 8 },
          );
          return {
            repo: repoLabel(url) ?? url,
            commit: index.commit,
            skills: skills.toSorted((left, right) => (left.name < right.name ? -1 : 1)),
            truncated: all.length > listed.length,
          } satisfies SkillLibraryRepository;
        }),
      ),
    ).pipe(
      Effect.catchTags({
        RepositoryUnreachable: () => Effect.fail(unreachable(repoLabel(url) ?? "")),
        PlatformError: (cause) =>
          Effect.fail(new SkillLibraryError({ reason: "failed", path: "", cause })),
      }),
    );
  });

  const addFromRepository = Effect.fn("SkillLibrary.addFromRepository")(function* (
    input: SkillLibraryAddInput,
  ) {
    const url = parseSource(input.repository);
    if (url === undefined)
      return yield* new SkillLibraryError({ reason: "invalidSource", path: "" });
    const { agents } = yield* roots;
    const [first, ...others] = [...new Set(input.drivers)];
    if (!agents.has(first!) || others.some((driver) => !agents.has(driver))) {
      return yield* new SkillLibraryError({ reason: "unsupportedAgent", path: input.folders[0] });
    }
    // Read and checked completely before anything is installed.
    const ready = yield* provided(
      withClone(url, ({ directory, git }) =>
        Effect.gen(function* () {
          const index = yield* indexClone(url, git);
          const found: Array<{
            name: string;
            files: Array<{ path: string; data: Uint8Array; executable: boolean }>;
            record: SourceRecord;
          }> = [];
          const left: Array<SkillLibraryAddResult["left"][number]> = [];
          const names = installable(index);
          const chosen = [];
          const wantedFiles = new Map<string, string>();
          for (const folder of input.folders) {
            const name = installName(folder, url);
            const skill = index.skills[folder];
            if (index.commit !== input.commit) {
              left.push({ name, reason: "moved" });
              continue;
            }
            if (skill?.head === undefined || names.get(name) !== folder) {
              left.push({ name, reason: "missing" });
              continue;
            }
            const head = Object.entries(skill.head);
            if (head.length > MAX_COPIED_FILES || !head.every(([file]) => staysInside(file))) {
              left.push({ name, reason: "tooLarge" });
              continue;
            }
            const inRepository = (file: string) => (folder === "" ? file : `${folder}/${file}`);
            chosen.push({ name, folder, skill, head, inRepository });
            for (const [file, entry] of head) wantedFiles.set(inRepository(file), entry.blob);
          }
          yield* checkoutFiles(git, wantedFiles);
          for (const { name, folder, skill, head, inRepository } of chosen) {
            const files: Array<{ path: string; data: Uint8Array; executable: boolean }> = [];
            let bytes = 0;
            let unreadable = false;
            for (const [file, entry] of head) {
              const data = yield* bytesOf(path.join(directory, inRepository(file)));
              // Exactly what the repository holds, or nothing.
              if (data === undefined || !blobIds(data).includes(entry.blob)) {
                unreadable = true;
                break;
              }
              bytes += data.length;
              files.push({ path: file, data, executable: entry.executable });
            }
            if (unreadable || !files.some((file) => file.path === "SKILL.md")) {
              left.push({ name, reason: "unreadable" });
            } else if (bytes > MAX_COPIED_BYTES) left.push({ name, reason: "tooLarge" });
            else {
              const commit = skill.manifests[skill.head!["SKILL.md"]!.blob];
              found.push({
                name,
                files,
                record: {
                  url,
                  folder,
                  ...(commit === undefined ? {} : { commit }),
                  files: Object.fromEntries(head.map(([file, entry]) => [file, entry.blob])),
                },
              });
            }
          }
          return { found, left };
        }),
      ),
    ).pipe(
      Effect.catchTags({
        RepositoryUnreachable: () => Effect.fail(unreachable(repoLabel(url) ?? "")),
        PlatformError: (cause) =>
          Effect.fail(new SkillLibraryError({ reason: "failed", path: "", cause })),
      }),
    );

    const added: Array<{ name: string; path: string }> = [];
    const left = [...ready.left];
    for (const skill of ready.found) {
      // Never empty: only a folder with a SKILL.md got this far.
      const [manifest, ...rest] = skill.files.map((file) => ({
        path: file.path,
        base64: Base64.encode(file.data),
        executable: file.executable,
      }));
      const installed = yield* install({
        folder: skill.name,
        driver: first!,
        files: [manifest!, ...rest],
      }).pipe(Effect.result);
      if (Result.isFailure(installed)) {
        left.push({
          name: skill.name,
          reason: installed.failure.reason === "occupied" ? "occupied" : "tooLarge",
        });
        continue;
      }
      // An agent that already reads the folder it went into has it.
      const into = agents.get(first!)!.linkInto;
      for (const driver of others.filter((other) => !agents.get(other)!.read.includes(into))) {
        yield* link({ name: skill.name, driver, from: installed.success.path }).pipe(Effect.ignore);
      }
      yield* record([[skill.name, skill.record]]).pipe(Effect.ignore({ log: true }));
      added.push({ name: skill.name, path: installed.success.path });
    }
    return { added, left };
  });

  return SkillLibrary.of({
    list,
    link,
    unlink,
    usage,
    uninstall,
    documents,
    exportCopy,
    install,
    save,
    bin: provided(listBin(binDirectory)),
    restore,
    setSource,
    checkUpdates,
    findSources,
    planUpdate,
    repository,
    addFromRepository,
    update,
    undoUpdate,
  });
});

export const layer = Layer.effect(SkillLibrary, make);
