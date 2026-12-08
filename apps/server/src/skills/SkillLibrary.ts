// @effect-diagnostics nodeBuiltinImport:off
/**
 * The user's own skills across every agent's home folder: where each one sits, where it came
 * from, whether the copies match, and which agents have it. The only writes are adding a link where nothing
 * exists and removing a link whose files stay reachable, so no skill file can be lost.
 */
import * as NodeCrypto from "node:crypto";

import {
  ProviderDriverKind,
  SkillLibraryError,
  type SkillLibraryAgent,
  type SkillLibraryLinkInput,
  type SkillLibraryList,
  type SkillLibraryUnlinkInput,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { discoverClaudeSkills, parseSkillYaml } from "../provider/Drivers/ClaudeSkills.ts";
import { repoLabel } from "./skillRepoLabel.ts";

interface AgentFolders {
  /** Folders under the home folder, in the order the agent looks. */
  readonly read: ReadonlyArray<string>;
  /** Where a new link goes for this agent. */
  readonly linkInto: string;
}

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

/** Installed dependencies and VCS data say nothing about whether two skills match. */
const IGNORED_ENTRIES = new Set([".git", "node_modules", ".venv", "__pycache__", ".DS_Store"]);
const MAX_COMPARED_FILES = 1_000;
const MAX_COMPARED_BYTES = 16 * 1024 * 1024;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/;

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
  }
>()("t3/skills/SkillLibrary") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const writes = yield* Semaphore.make(1);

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
    return { agents, display, home };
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
      Effect.map((contents): Manifest => {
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
      }),
      Effect.orElseSucceed((): Manifest => ({})),
    );

  /** A regular file's text, or nothing: reading a pipe would wait for ever. */
  const textOf = (file: string) =>
    fs.stat(file).pipe(
      Effect.flatMap((info) =>
        info.type === "File" ? fs.readFileString(file) : Effect.succeed(undefined),
      ),
      Effect.orElseSucceed(() => undefined),
    );

  /** The origin of the git checkout holding `file`, looking below `ceilings` only. */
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
      origin = config === undefined ? undefined : repoLabel(config);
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

  const list = Effect.fn("SkillLibrary.list")(function* (
    providers: ReadonlyArray<ProviderSummary>,
  ) {
    const { agents: folders, display, home } = yield* roots;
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

    const skills = yield* Effect.forEach(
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
          let repo: string | undefined;
          for (const entry of members) {
            repo ??= yield* originOf(entry.manifest, ceilings, origins);
          }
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
          return {
            name,
            ...(description === undefined ? {} : { description: description.slice(0, 200) }),
            ...(repo === undefined ? {} : { repo }),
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
            readBy: [...agents.keys()].flatMap((driver) => {
              const reads = folders.get(driver)!.read;
              const read = new Set(
                members
                  .filter((entry) => reads.includes(entry.folder))
                  .map((entry) => entry.realPath),
              );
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
                  ...(other === undefined
                    ? {}
                    : { elsewhere: other.plugin === undefined ? {} : { plugin: other.plugin } }),
                },
              ];
            }),
          };
        }),
      { concurrency: 1 },
    );
    return {
      agents: [...agents.values()],
      skills: skills.toSorted((left, right) => left.name.localeCompare(right.name)),
    };
  });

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

  return SkillLibrary.of({
    list,
    link,
    unlink,
  });
});

export const layer = Layer.effect(SkillLibrary, make);
