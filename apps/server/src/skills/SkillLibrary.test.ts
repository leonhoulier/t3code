// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as SkillLibrary from "./SkillLibrary.ts";

const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const providers = [
  { driver: claude, enabled: true, displayName: "Claude" },
  { driver: codex, enabled: true, displayName: "Codex" },
];

/** A temporary home folder with the given files, relative to it. */
const temporaryHome = Effect.fn(function* (files: Readonly<Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  for (const [file, contents] of Object.entries(files)) {
    yield* fs.makeDirectory(path.dirname(path.join(home, file)), { recursive: true });
    yield* fs.writeFileString(path.join(home, file), contents);
  }
  return home;
});

const inHome =
  (home: string, env: Readonly<Record<string, string>> = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, env),
    );

/** Creates `link` under the home folder, pointing at `target` under it. */
const linkIn = Effect.fn(function* (home: string, target: string, link: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(path.join(home, link)), { recursive: true });
  yield* fs.symlink(path.join(home, target), path.join(home, link));
});

const serverConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-skills-test-" });
const layerWith = <E, R>(runner: Layer.Layer<ProcessRunner.ProcessRunner, E, R>) =>
  SkillLibrary.layer.pipe(
    Layer.provide(runner),
    Layer.provideMerge(serverConfig),
    Layer.provideMerge(NodeServices.layer),
  );
/** For a test that swaps the file system under a library of its own. */
const dependencies = Layer.merge(ProcessRunner.layer, serverConfig);
const layer = layerWith(ProcessRunner.layer);
const skill = "---\nname: review\ndescription: Review a change.\n---\nReview it.\n";
const named = (name: string, description: string, body = "") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;

it.effect("tells copies apart by every file, not only SKILL.md", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({
      ".claude/skills/review/SKILL.md": skill,
      ".claude/skills/review/run.sh": "echo one",
      ".agents/skills/review/SKILL.md": skill,
      ".agents/skills/review/run.sh": "echo two",
    });
    const library = yield* SkillLibrary.SkillLibrary;
    const [review] = (yield* library.list(providers).pipe(inHome(home))).skills;

    assert.strictEqual(new Set(review?.copies.map((copy) => copy.version)).size, 2);
    assert.strictEqual(review?.description, "Review a change.");
  }).pipe(Effect.provide(layer)),
);

it.effect("links a skill to an agent that lacks it, and takes the link back", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* temporaryHome({ ".agents/skills/review/SKILL.md": skill });
    const library = yield* SkillLibrary.SkillLibrary;
    const from = "~/.agents/skills/review";
    const added = "~/.claude/skills/review";

    yield* library.link({ name: "review", driver: claude, from }).pipe(inHome(home));
    const [linked] = (yield* library.list(providers).pipe(inHome(home))).skills;
    assert.deepStrictEqual(
      linked?.readBy.map((agent) => agent.driver),
      [claude, codex],
    );
    assert.deepStrictEqual(linked?.copies.map((copy) => [copy.path, copy.removable]).toSorted(), [
      [from, false],
      [added, true],
    ]);

    const lastCopy = yield* library
      .unlink({ name: "review", path: from })
      .pipe(inHome(home), Effect.flip);
    assert.strictEqual(lastCopy.reason, "notRemovable");

    yield* library.unlink({ name: "review", path: added }).pipe(inHome(home));
    assert.isFalse(yield* fs.exists(path.join(home, ".claude/skills/review")));
    assert.isTrue(yield* fs.exists(path.join(home, ".agents/skills/review/SKILL.md")));
  }).pipe(Effect.provide(layer)),
);

it.effect("never replaces what is already in an agent's folder", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* temporaryHome({
      ".agents/skills/review/SKILL.md": skill,
      ".claude/skills/review/notes.md": "mine",
    });
    const library = yield* SkillLibrary.SkillLibrary;
    const error = yield* library
      .link({ name: "review", driver: claude, from: "~/.agents/skills/review" })
      .pipe(inHome(home), Effect.flip);

    assert.strictEqual(error.reason, "occupied");
    assert.strictEqual(
      yield* fs.readFileString(path.join(home, ".claude/skills/review/notes.md")),
      "mine",
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps the only link to files outside every agent folder", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* temporaryHome({ "repo/review/SKILL.md": skill });
    yield* fs.makeDirectory(path.join(home, ".agents/skills"), { recursive: true });
    yield* fs.makeDirectory(path.join(home, ".codex"));
    yield* fs.symlink(path.join(home, "repo/review"), path.join(home, ".agents/skills/review"));
    // One folder under two names: its entries must not count as each other's spare.
    yield* fs.symlink(path.join(home, ".agents/skills"), path.join(home, ".codex/skills"));
    const library = yield* SkillLibrary.SkillLibrary;

    const [review] = (yield* library.list(providers).pipe(inHome(home))).skills;
    assert.isFalse(review?.copies.some((copy) => copy.removable));
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a link that another skill entry goes through", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({ ".claude/skills/review/SKILL.md": skill });
    yield* linkIn(home, ".claude/skills/review", ".agents/skills/review");
    yield* linkIn(home, ".agents/skills/review", ".cursor/skills/review");
    const library = yield* SkillLibrary.SkillLibrary;

    const error = yield* library
      .unlink({ name: "review", path: "~/.agents/skills/review" })
      .pipe(inHome(home), Effect.flip);
    assert.strictEqual(error.reason, "notRemovable");
    // The end of the chain depends on nothing, so it can still go.
    yield* library.unlink({ name: "review", path: "~/.cursor/skills/review" }).pipe(inHome(home));
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a link that an agent's skill folder goes through", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({ "vault/review/SKILL.md": skill });
    yield* linkIn(home, "vault/review", ".agents/skills/review");
    yield* linkIn(home, "vault/review", "vault/review/aliases/review");
    yield* linkIn(home, ".agents/skills/review/aliases", ".claude/skills");
    const library = yield* SkillLibrary.SkillLibrary;

    const error = yield* library
      .unlink({ name: "review", path: "~/.agents/skills/review" })
      .pipe(inHome(home), Effect.flip);
    assert.strictEqual(error.reason, "notRemovable");
  }).pipe(Effect.provide(layer)),
);

it.effect("puts back a file that replaced the link just before removal", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* temporaryHome({ ".agents/skills/review/SKILL.md": skill });
    yield* linkIn(home, ".agents/skills/review", ".claude/skills/review");
    const link = path.join(home, ".claude/skills/review");
    let swapped = false;
    // Stands in for a sync tool writing between the scan and the removal.
    const racing = FileSystem.FileSystem.of({
      ...fs,
      rename: (from, to) =>
        swapped
          ? fs.rename(from, to)
          : Effect.suspend(() => {
              swapped = true;
              return fs.remove(link).pipe(Effect.andThen(fs.writeFileString(link, "synced")));
            }).pipe(Effect.andThen(fs.rename(from, to))),
    });

    const error = yield* SkillLibrary.SkillLibrary.pipe(
      Effect.flatMap((library) =>
        library.unlink({ name: "review", path: "~/.claude/skills/review" }),
      ),
      inHome(home),
      Effect.flip,
      Effect.provide(Layer.fresh(SkillLibrary.layer).pipe(Layer.provide(dependencies))),
      Effect.provideService(FileSystem.FileSystem, racing),
    );
    assert.strictEqual(error.reason, "failed");
    assert.strictEqual(yield* fs.readFileString(link), "synced");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("moves only an agent's own folder with its config override", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({
      ".claude/skills/review/SKILL.md": skill,
      "work/skills/deploy/SKILL.md": named("deploy", "Deploy."),
    });
    const library = yield* SkillLibrary.SkillLibrary;
    const cursor = ProviderDriverKind.make("cursor");
    const readers = (env: Readonly<Record<string, string>>) =>
      library.list([...providers, { driver: cursor, enabled: true }]).pipe(
        inHome(home, env),
        Effect.map(({ skills }) =>
          skills.map((entry) => [entry.name, entry.readBy.map((agent) => agent.driver)]),
        ),
      );

    for (const configDir of [`${home}/work`, "~/work"]) {
      assert.deepStrictEqual(yield* readers({ CLAUDE_CONFIG_DIR: configDir }), [
        ["deploy", [claude]],
        ["review", [cursor]],
      ]);
    }
    // A relative path is ignored rather than read against the server's directory.
    assert.deepStrictEqual(yield* readers({ CLAUDE_CONFIG_DIR: "work" }), [
      ["review", [claude, cursor]],
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses an agent it has no folders for", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({ ".agents/skills/review/SKILL.md": skill });
    const library = yield* SkillLibrary.SkillLibrary;
    const error = yield* library
      .link({
        name: "review",
        driver: ProviderDriverKind.make("constructor"),
        from: "~/.agents/skills/review",
      })
      .pipe(inHome(home), Effect.flip);
    assert.strictEqual(error.reason, "unsupportedAgent");
  }).pipe(Effect.provide(layer)),
);

it.effect("does not call two copies equal when the same link text leads elsewhere", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* temporaryHome({
      ".claude/skills/review/SKILL.md": skill,
      ".claude/skills/shared/run.sh": "echo one",
      ".agents/skills/review/SKILL.md": skill,
      ".agents/skills/shared/run.sh": "echo two",
    });
    for (const folder of [".claude/skills", ".agents/skills"]) {
      yield* fs.symlink("../shared/run.sh", path.join(home, folder, "review/run.sh"));
    }
    const library = yield* SkillLibrary.SkillLibrary;
    const [review] = (yield* library.list(providers).pipe(inHome(home))).skills;

    assert.strictEqual(new Set(review?.copies.map((copy) => copy.version)).size, 2);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a link that another skill's SKILL.md goes through", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({
      "vault/review/SKILL.md": skill,
      ".cursor/skills/helper/notes.md": "mine",
    });
    yield* linkIn(home, "vault/review", ".agents/skills/review");
    yield* linkIn(home, "vault/review", ".claude/skills/review");
    yield* linkIn(home, ".agents/skills/review/SKILL.md", ".cursor/skills/helper/SKILL.md");
    const library = yield* SkillLibrary.SkillLibrary;

    const error = yield* library
      .unlink({ name: "review", path: "~/.agents/skills/review" })
      .pipe(inHome(home), Effect.flip);
    assert.strictEqual(error.reason, "notRemovable");
  }).pipe(Effect.provide(layer)),
);

it.effect("finishes a removal whose caller goes away midway", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* temporaryHome({ ".agents/skills/review/SKILL.md": skill });
    yield* linkIn(home, ".agents/skills/review", ".claude/skills/review");
    const moved = yield* Deferred.make<void>();
    const pausing = FileSystem.FileSystem.of({
      ...fs,
      rename: (from, to) =>
        fs
          .rename(from, to)
          .pipe(
            Effect.andThen(Deferred.succeed(moved, undefined)),
            Effect.andThen(Effect.yieldNow),
          ),
    });

    const removal = yield* SkillLibrary.SkillLibrary.pipe(
      Effect.flatMap((library) =>
        library.unlink({ name: "review", path: "~/.claude/skills/review" }),
      ),
      inHome(home),
      Effect.provide(Layer.fresh(SkillLibrary.layer).pipe(Layer.provide(dependencies))),
      Effect.provideService(FileSystem.FileSystem, pausing),
      Effect.forkChild,
    );
    yield* Deferred.await(moved);
    yield* Fiber.interrupt(removal);
    assert.deepStrictEqual(yield* fs.readDirectory(path.join(home, ".claude/skills")), []);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("skips a folder whose SKILL.md is not a file", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({ ".agents/skills/odd/SKILL.md/notes.md": "x" });
    const library = yield* SkillLibrary.SkillLibrary;
    assert.deepStrictEqual((yield* library.list(providers).pipe(inHome(home))).skills, []);
  }).pipe(Effect.provide(layer)),
);

it.effect("follows `..` after the link in front of it, as the system does", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* temporaryHome({
      "vault/review/SKILL.md": skill,
      ".agents/skills/subdir/notes.md": "x",
      ".cursor/skills/helper/notes.md": "x",
    });
    yield* linkIn(home, "vault/review", ".agents/skills/review");
    yield* linkIn(home, "vault/review", ".claude/skills/review");
    yield* linkIn(home, ".agents/skills/subdir", "hop");
    // Spelled by hand: `path.join` would drop the `..` this is about.
    yield* fs.symlink(
      `${home}/hop/../review/SKILL.md`,
      path.join(home, ".cursor/skills/helper/SKILL.md"),
    );
    const library = yield* SkillLibrary.SkillLibrary;

    const error = yield* library
      .unlink({ name: "review", path: "~/.agents/skills/review" })
      .pipe(inHome(home), Effect.flip);
    assert.strictEqual(error.reason, "notRemovable");
  }).pipe(Effect.provide(layer)),
);

it.effect("compares where a link really leads when it climbs out through another", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* temporaryHome({
      ".claude/skills/review/SKILL.md": skill,
      ".claude/skills/review/node_modules/keep": "x",
      ".agents/skills/review/SKILL.md": skill,
      ".agents/skills/review/node_modules/keep": "x",
      "one/sub/keep": "x",
      "one/run.sh": "echo one",
      "two/sub/keep": "x",
      "two/run.sh": "echo two",
    });
    for (const [folder, outside] of [
      [".claude/skills/review", "one"],
      [".agents/skills/review", "two"],
    ] as const) {
      yield* linkIn(home, `${outside}/sub`, `${folder}/node_modules/hop`);
      yield* fs.symlink("node_modules/hop/../run.sh", path.join(home, folder, "run.sh"));
    }
    const library = yield* SkillLibrary.SkillLibrary;
    const [review] = (yield* library.list(providers).pipe(inHome(home))).skills;

    assert.strictEqual(new Set(review?.copies.map((copy) => copy.version)).size, 2);
  }).pipe(Effect.provide(layer)),
);

it.effect("sees through a link spelled in another case where the disk ignores case", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* temporaryHome({
      "vault/review/SKILL.md": skill,
      ".cursor/skills/helper/notes.md": "x",
    });
    yield* linkIn(home, "vault/review", ".agents/skills/review");
    yield* linkIn(home, "vault/review", ".claude/skills/review");
    // On a case-sensitive disk this spelling names nothing, so there is no hazard to test.
    if (!(yield* fs.exists(path.join(home, ".AGENTS/skills/review")))) return;
    yield* linkIn(home, ".AGENTS/skills/review/SKILL.md", ".cursor/skills/helper/SKILL.md");
    const library = yield* SkillLibrary.SkillLibrary;

    const error = yield* library
      .unlink({ name: "review", path: "~/.agents/skills/review" })
      .pipe(inHome(home), Effect.flip);
    assert.strictEqual(error.reason, "notRemovable");
  }).pipe(Effect.provide(layer)),
);

it.effect("counts two spellings of one folder as the same files where case is ignored", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* temporaryHome({ "vault/review/SKILL.md": skill });
    if (!(yield* fs.exists(path.join(home, "VAULT")))) return;
    yield* linkIn(home, "vault/review", ".agents/skills/review");
    yield* linkIn(home, "VAULT/review", ".claude/skills/review");
    const library = yield* SkillLibrary.SkillLibrary;
    const [review] = (yield* library.list(providers).pipe(inHome(home))).skills;

    assert.deepStrictEqual(
      review?.copies.map((copy) => [copy.removable, copy.location.startsWith("~/")]),
      [
        [true, true],
        [true, true],
      ],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a link that a differently cased link goes through where case matters", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* temporaryHome({ "vault/review/SKILL.md": skill });
    // Where case is ignored, `review` and `Review` cannot both exist.
    if (yield* fs.exists(path.join(home, "VAULT"))) return;
    yield* linkIn(home, "vault/review", ".agents/skills/review");
    yield* linkIn(home, ".agents/skills/review", ".agents/skills/Review");
    yield* linkIn(home, "vault/review", ".claude/skills/review");
    const library = yield* SkillLibrary.SkillLibrary;

    const error = yield* library
      .unlink({ name: "review", path: "~/.agents/skills/review" })
      .pipe(inHome(home), Effect.flip);
    assert.strictEqual(error.reason, "notRemovable");
  }).pipe(Effect.provide(layer)),
);

it.effect("makes one skill of folders that declare the same name, and compares them", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({
      ".claude/skills/review/SKILL.md": named("review", "Review.", "Claude's build"),
      ".codex/skills/gstack-review/SKILL.md": named("review", "Review.", "Codex's build"),
      // One folder name whose copies declare different names stays apart.
      ".claude/skills/notes/SKILL.md": named("notes", "Notes."),
      ".codex/skills/notes/SKILL.md": named("other-notes", "Other notes."),
      ".agents/skills/team-notes/SKILL.md": named("notes", "Team notes."),
    });
    const library = yield* SkillLibrary.SkillLibrary;
    const { skills } = yield* library.list(providers).pipe(inHome(home));

    assert.deepStrictEqual(
      skills.map((entry) => [entry.name, entry.copies.map((copy) => copy.name)]),
      [
        ["notes", ["notes", "notes"]],
        ["review", ["review", "gstack-review"]],
        ["team-notes", ["team-notes"]],
      ],
    );
    const review = skills.find((entry) => entry.name === "review")!;
    assert.strictEqual(new Set(review.copies.map((copy) => copy.version)).size, 2);
    assert.deepStrictEqual(
      review.readBy.map((reader) => [reader.driver, reader.folders]),
      [
        [claude, 1],
        [codex, 1],
      ],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("counts a plugin's skill only when its name, description and file all hold up", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({
      ".claude/skills/wiki/SKILL.md": named("wiki", "Keep a wiki: pages and links."),
      ".claude/skills/docs/SKILL.md": named("docs", "This skill should be used for our docs."),
      ".claude/skills/bare/SKILL.md": "---\nname: bare\n---\n",
      ".claude/skills/gone/SKILL.md": named("gone", "Gone."),
      "plugins/wiki/SKILL.md": "x",
      "plugins/docs/SKILL.md": "x",
      "plugins/bare/SKILL.md": "x",
    });
    const reported = (name: string, folder: string, description?: string) => ({
      name,
      ...(description === undefined ? {} : { description }),
      path: `${home}/plugins/${folder}/SKILL.md`,
      enabled: true,
    });
    const library = yield* SkillLibrary.SkillLibrary;
    const { skills } = yield* library
      .list([
        providers[0]!,
        {
          ...providers[1]!,
          skills: [
            reported("obsidian:wiki", "wiki", "Keep a wiki: pages and links."),
            reported("vendor:docs", "docs", "This skill should be used for the vendor's docs."),
            reported("vendor:bare", "bare"),
            // Reported before the file was removed.
            reported("vendor:gone", "gone", "Gone."),
          ],
        },
      ])
      .pipe(inHome(home));

    assert.deepStrictEqual(
      skills.map((entry) => [entry.name, entry.readBy.find((r) => r.driver === codex)]),
      [
        ["bare", undefined],
        ["docs", undefined],
        ["gone", undefined],
        ["wiki", { driver: codex, folders: 0, elsewhere: { plugin: "obsidian" } }],
      ],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("takes only plugins and built-ins from a cached report", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({
      ".claude/skills/review/SKILL.md": skill,
      "vault/audit/SKILL.md": named("audit", "Audit."),
      ".claude/skills/audit/SKILL.md": named("audit", "Audit."),
      ".codex/plugins/obsidian/wiki/SKILL.md": named("wiki", "Keep a wiki."),
      ".codex/skills/.system/imagegen/SKILL.md": named("imagegen", "Make images."),
    });
    yield* linkIn(home, ".codex/plugins/obsidian/wiki", ".claude/skills/wiki");
    yield* linkIn(home, ".codex/skills/.system/imagegen", ".claude/skills/imagegen");
    const library = yield* SkillLibrary.SkillLibrary;
    const reported = (name: string, description: string, file: string, scope = "user") => ({
      name,
      description,
      path: `${home}/${file}/SKILL.md`,
      scope,
      enabled: true,
    });
    const { skills } = yield* library
      .list([
        providers[0]!,
        {
          ...providers[1]!,
          skills: [
            // Codex reports where a link led, so both outlive a link that was just removed.
            reported("review", "Review a change.", ".claude/skills/review"),
            reported("audit", "Audit.", "vault/audit"),
            reported("obsidian:wiki", "Keep a wiki.", ".codex/plugins/obsidian/wiki"),
            reported("imagegen", "Make images.", ".codex/skills/.system/imagegen", "system"),
          ],
        },
      ])
      .pipe(inHome(home));

    assert.deepStrictEqual(
      skills.map((entry) => [entry.name, entry.readBy.find((r) => r.driver === codex)]),
      [
        ["audit", undefined],
        ["imagegen", { driver: codex, folders: 0, elsewhere: {} }],
        ["review", undefined],
        ["wiki", { driver: codex, folders: 0, elsewhere: { plugin: "obsidian" } }],
      ],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("says where a skill came from, without credentials or the home folder's own repo", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({
      ".git/config": '[remote "origin"]\n\turl = https://github.com/me/dotfiles\n',
      "checkout/.git/config":
        '[remote "origin"]\n\turl = https://user:s3cret@github.com/owner/repo.git\n',
      "checkout/skills/review/SKILL.md": skill,
      // A worktree of that checkout, and a skill folder that is itself a checkout.
      "checkout/.git/worktrees/side/commondir": "../..\n",
      "side/.git": "gitdir: ../checkout/.git/worktrees/side\n",
      "side/audit/SKILL.md": named("audit", "Audit."),
      ".claude/.git/config": '[remote "origin"]\n\turl = https://github.com/me/claude-config\n',
      ".claude/skills/.git/config": '[remote "origin"]\n\turl = https://github.com/me/skills\n',
      ".claude/skills/own/SKILL.md": "---\nname: own\nmetadata:\n  author: Ada\n---\n",
    });
    yield* linkIn(home, "checkout/skills/review", ".agents/skills/review");
    yield* linkIn(home, "side/audit", ".agents/skills/audit");
    const library = yield* SkillLibrary.SkillLibrary;
    const { skills } = yield* library.list(providers).pipe(inHome(home));

    assert.deepStrictEqual(
      skills.map((entry) => [entry.name, entry.repo, entry.author]),
      [
        ["audit", "owner/repo", undefined],
        ["own", undefined, "Ada"],
        ["review", "owner/repo", undefined],
      ],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("reads what an agent's own settings turn off, and every name a switch needs", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({
      // The folder and the skill disagree about the name, as renamed installs do.
      ".claude/skills/old-review/SKILL.md": skill,
      ".claude/settings.json": '{ "skillOverrides": { "old-review": "off" } }',
      ".agents/skills/wiki/SKILL.md": named("wiki", "Keep a wiki: pages and links."),
      ".codex/skills/wiki/SKILL.md": named("wiki", "Keep a wiki: pages and links."),
      "plugins/wiki/SKILL.md": "x",
    });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.writeFileString(
      path.join(home, ".codex/config.toml"),
      `[[skills.config]]\npath = "${path.join(home, ".codex/skills/wiki/SKILL.md")}"\nenabled = false\n`,
    );
    const library = yield* SkillLibrary.SkillLibrary;
    const { skills } = yield* library
      .list([
        providers[0]!,
        {
          ...providers[1]!,
          skills: [
            {
              name: "obsidian:wiki",
              description: "Keep a wiki: pages and links.",
              path: `${home}/plugins/wiki/SKILL.md`,
              enabled: true,
            },
          ],
        },
      ])
      .pipe(inHome(home));

    assert.deepStrictEqual(
      skills.map((entry) => [
        entry.name,
        entry.invokedAs,
        entry.readBy.flatMap((reader) => (reader.off ? [[reader.driver, reader.off]] : [])),
      ]),
      [
        ["old-review", ["old-review", "review"], [[claude, 1]]],
        ["wiki", ["obsidian:wiki", "wiki"], [[codex, 1]]],
      ],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("uninstalls into a bin and puts everything back as it was", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({
      ".agents/skills/review/SKILL.md": skill,
      ".agents/skills/review/run.sh": "echo",
    });
    yield* linkIn(home, ".agents/skills/review", ".claude/skills/review");
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const library = yield* SkillLibrary.SkillLibrary;
    const names = library.list(providers).pipe(
      Effect.map(({ skills }) => skills.map((entry) => entry.name)),
      inHome(home),
    );

    const { id } = yield* library.uninstall({ names: ["review"] }).pipe(inHome(home));
    assert.deepStrictEqual(yield* names, []);
    assert.isFalse(yield* fs.exists(path.join(home, ".agents/skills/review")));
    assert.deepStrictEqual(
      (yield* library.bin).map((entry) => [entry.id, entry.names]),
      [[id, ["review"]]],
    );

    yield* library.restore({ id }).pipe(inHome(home));
    assert.deepStrictEqual(yield* names, ["review"]);
    assert.strictEqual(
      yield* fs.readLink(path.join(home, ".claude/skills/review")),
      path.join(home, ".agents/skills/review"),
    );
    assert.strictEqual(
      yield* fs.readFileString(path.join(home, ".agents/skills/review/run.sh")),
      "echo",
    );
    assert.deepStrictEqual(yield* library.bin, []);
  }).pipe(Effect.provide(layer)),
);

it.effect("puts back what it can, and never over a newer copy", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({
      ".agents/skills/review/SKILL.md": skill,
      ".claude/skills/review/SKILL.md": skill,
    });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const library = yield* SkillLibrary.SkillLibrary;
    const { id } = yield* library.uninstall({ names: ["review"] }).pipe(inHome(home));
    // A pack update brings one copy back.
    const reinstalled = path.join(home, ".claude/skills/review");
    yield* fs.makeDirectory(reinstalled, { recursive: true });
    yield* fs.writeFileString(path.join(reinstalled, "SKILL.md"), "newer");

    const restored = yield* library.restore({ id }).pipe(inHome(home));

    assert.deepStrictEqual(restored.occupied, ["~/.claude/skills/review"]);
    assert.strictEqual(yield* fs.readFileString(path.join(reinstalled, "SKILL.md")), "newer");
    assert.isTrue(yield* fs.exists(path.join(home, ".agents/skills/review/SKILL.md")));
    // The part that could not go back is still there to ask for.
    assert.strictEqual((yield* library.bin).length, 1);
    const error = yield* library.restore({ id }).pipe(inHome(home), Effect.flip);
    assert.strictEqual(error.reason, "occupied");
    const outside = yield* library.restore({ id: "../skills-bin" }).pipe(Effect.flip);
    assert.strictEqual(outside.reason, "notFound");
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a skill that others go through until they go too", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({
      ".claude/skills/pack/SKILL.md": named("pack", "The pack."),
      ".claude/skills/pack/review/SKILL.md": skill,
    });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.join(home, ".claude/skills/review"));
    yield* linkIn(home, ".claude/skills/pack/review/SKILL.md", ".claude/skills/review/SKILL.md");
    const library = yield* SkillLibrary.SkillLibrary;

    const error = yield* library.uninstall({ names: ["pack"] }).pipe(inHome(home), Effect.flip);
    assert.strictEqual(error.reason, "inUse");
    assert.deepStrictEqual(error.users, ["review"]);
    assert.isTrue(yield* fs.exists(path.join(home, ".claude/skills/pack")));
    assert.deepStrictEqual(yield* library.bin, []);

    const { id } = yield* library.uninstall({ names: ["pack", "review"] }).pipe(inHome(home));
    assert.deepStrictEqual(yield* fs.readDirectory(path.join(home, ".claude/skills")), []);
    yield* library.restore({ id }).pipe(inHome(home));
    assert.strictEqual(
      yield* fs.readFileString(path.join(home, ".claude/skills/review/SKILL.md")),
      skill,
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("counts use from each agent's session files", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({
      ".claude/skills/review/SKILL.md": skill,
      ".agents/skills/review/SKILL.md": skill,
      ".agents/skills/audit/SKILL.md": named("audit", "Audit."),
    });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const write = (file: string, lines: ReadonlyArray<unknown>) =>
      fs
        .makeDirectory(path.dirname(path.join(home, file)), { recursive: true })
        .pipe(
          Effect.andThen(
            fs.writeFileString(
              path.join(home, file),
              lines.map((line) => JSON.stringify(line)).join("\n"),
            ),
          ),
        );
    const loaded = (timestamp: string, folder: string) => ({
      type: "user",
      isMeta: true,
      timestamp,
      message: {
        content: [{ type: "text", text: `Base directory for this skill: ${folder}\n\nReview.` }],
      },
    });
    const first = loaded("2026-12-01T10:00:00.000Z", path.join(home, ".claude/skills/review"));
    yield* write(".claude/projects/one/a.jsonl", [
      first,
      loaded("2026-12-02T10:00:00.000Z", path.join(home, ".claude/skills/review")),
      // Quoted in a message the user typed, and a skill that is not listed.
      { ...first, isMeta: false, timestamp: "2026-12-03T10:00:00.000Z" },
      loaded("2026-12-03T11:00:00.000Z", "/tmp/bundled-skills/review"),
    ]);
    // A resumed session repeats what came before.
    yield* write(".claude/projects/one/b.jsonl", [first]);

    const item = (timestamp: string, payload: unknown) => ({
      timestamp,
      type: "response_item",
      payload,
    });
    const call = (timestamp: string, cmd: string, name = "exec") =>
      item(timestamp, { type: "custom_tool_call", name, input: `run({cmd:"${cmd}"})` });
    const turn = { timestamp: "2026-12-04T09:00:00.000Z", type: "turn_context", payload: {} };
    yield* write(".codex/sessions/2026/12/04/rollout.jsonl", [
      turn,
      call("2026-12-04T10:00:00.000Z", "sed -n 1,200p ~/.agents/skills/review/SKILL.md"),
      call("2026-12-04T10:00:01.000Z", "sed -n 200,400p ~/.agents/skills/review/SKILL.md"),
      call("2026-12-04T10:00:02.000Z", "ls ~/.agents/skills/*/SKILL.md"),
      call(
        "2026-12-04T10:00:03.000Z",
        "*** Update File: ~/.agents/skills/audit/SKILL.md",
        "apply_patch",
      ),
      item("2026-12-04T10:00:04.000Z", {
        type: "custom_tool_call_output",
        output: `${home}/.agents/skills/audit/SKILL.md`,
      }),
      turn,
      call("2026-12-05T10:00:00.000Z", "cat $HOME/.agents/skills/review/SKILL.md"),
    ]);
    const archived = path.join(home, ".codex/archived_sessions/old.jsonl.zst");
    yield* fs.makeDirectory(path.dirname(archived), { recursive: true });
    yield* fs.writeFile(
      archived,
      NodeZlib.zstdCompressSync(
        Buffer.from(
          `${JSON.stringify(
            item("2026-11-20T10:00:00.000Z", {
              type: "function_call",
              arguments: JSON.stringify({ cmd: `cat ${home}/.agents/skills/audit/SKILL.md` }),
            }),
          )}\n`,
        ),
      ),
    );
    const library = yield* SkillLibrary.SkillLibrary;

    const usage = yield* library.usage(providers).pipe(inHome(home));

    assert.deepStrictEqual(usage.uses, [
      { name: "review", driver: claude, count: 2, lastUsedAt: "2026-12-02T10:00:00.000Z" },
      { name: "review", driver: codex, count: 2, lastUsedAt: "2026-12-05T10:00:00.000Z" },
      { name: "audit", driver: codex, count: 1, lastUsedAt: "2026-11-20T10:00:00.000Z" },
    ]);
    assert.deepStrictEqual(
      usage.history.map((entry) => [entry.driver, entry.since, entry.estimated]),
      [
        [claude, "2026-12-01T10:00:00.000Z", false],
        [codex, "2026-11-20T10:00:00.000Z", true],
      ],
    );
    // Read again from what was remembered.
    assert.deepStrictEqual(yield* library.usage(providers).pipe(inHome(home)), usage);
  }).pipe(Effect.provide(layer)),
);

it.effect("remembers a source the user set, only where the files name none", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({
      ".claude/skills/review/SKILL.md": skill,
      "checkout/.git/config": '[remote "origin"]\n\turl = https://github.com/real/repo\n',
      "checkout/audit/SKILL.md": named("audit", "Audit."),
    });
    yield* linkIn(home, "checkout/audit", ".claude/skills/audit");
    const library = yield* SkillLibrary.SkillLibrary;
    const repos = library.list(providers).pipe(
      Effect.map(({ skills }) => skills.map((entry) => [entry.repo, entry.sourceUrl])),
      inHome(home),
    );

    yield* library
      .setSource({ names: ["audit", "review"], url: "owner/skills" })
      .pipe(inHome(home));
    assert.deepStrictEqual(yield* repos, [
      ["real/repo", undefined],
      ["owner/skills", "https://github.com/owner/skills"],
    ]);

    const error = yield* library
      .setSource({ names: ["review"], url: "ext::sh -c id" })
      .pipe(Effect.flip);
    assert.strictEqual(error.reason, "invalidSource");

    yield* library.setSource({ names: ["review"], url: "" });
    assert.deepStrictEqual(yield* repos, [
      ["real/repo", undefined],
      [undefined, undefined],
    ]);
  }).pipe(Effect.provide(layer)),
);

/** Stands in for `git clone`: writes the repository's files where git was told to. */
const clones: Array<ProcessRunner.ProcessRunInput> = [];
const fakeGit = Layer.succeed(ProcessRunner.ProcessRunner, {
  run: (input) =>
    Effect.promise(async () => {
      clones.push(input);
      const [url, checkout] = input.args.slice(-2) as [string, string];
      const reachable = url === "https://github.com/owner/skills";
      if (reachable) {
        for (const [file, contents] of Object.entries({
          "skills/review/SKILL.md": skill.replaceAll("\n", "\r\n"),
          "skills/audit/SKILL.md": named("audit", "A newer audit."),
        })) {
          await NodeFSP.mkdir(NodePath.dirname(NodePath.join(checkout, file)), { recursive: true });
          await NodeFSP.writeFile(NodePath.join(checkout, file), contents);
        }
      }
      return {
        stdout: "",
        stderr: "",
        code: ChildProcessSpawner.ExitCode(reachable ? 0 : 128),
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      };
    }),
});

it.effect("compares installed skills with a fresh copy of their source", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({
      ".claude/skills/review/SKILL.md": skill,
      ".claude/skills/audit/SKILL.md": named("audit", "Audit."),
      ".claude/skills/gone/SKILL.md": named("gone", "Gone."),
      ".claude/skills/private/SKILL.md": named("private", "Private."),
      ".claude/skills/own/SKILL.md": named("own", "No source."),
    });
    const library = yield* SkillLibrary.SkillLibrary;
    yield* library
      .setSource({ names: ["review", "audit", "gone"], url: "owner/skills" })
      .pipe(inHome(home));
    yield* library.setSource({ names: ["private"], url: "owner/private" }).pipe(inHome(home));

    const { results } = yield* library.checkUpdates.pipe(inHome(home));

    assert.deepStrictEqual(
      results.toSorted((left, right) => left.name.localeCompare(right.name)),
      [
        { name: "audit", state: "differs" },
        { name: "gone", state: "missing" },
        { name: "private", state: "unreachable" },
        { name: "review", state: "current" },
      ],
    );
    // One fetch per source, which can only be a network address and can never prompt.
    assert.strictEqual(clones.length, 2);
    for (const { args, env } of clones) {
      assert.strictEqual(args.at(-3), "--");
      assert.strictEqual(env?.GIT_ALLOW_PROTOCOL, "https:ssh");
      assert.strictEqual(env?.GIT_TERMINAL_PROMPT, "0");
    }
  }).pipe(Effect.provide(layerWith(fakeGit))),
);

it.effect("shows each different version of a skill once, with the files it holds", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({
      ".claude/skills/review/SKILL.md": skill,
      ".agents/skills/review/SKILL.md": skill,
      ".codex/skills/review/SKILL.md": named("review", "Review a change.", "Look harder."),
      ".codex/skills/review/scripts/run.sh": "echo",
    });
    const library = yield* SkillLibrary.SkillLibrary;
    const { versions } = yield* library.documents({ name: "review" }).pipe(inHome(home));

    assert.deepStrictEqual(
      versions
        .map((version) => [version.paths.toSorted(), version.files.map((file) => file.path)])
        .toSorted(),
      [
        [["~/.agents/skills/review", "~/.claude/skills/review"], ["SKILL.md"]],
        [["~/.codex/skills/review"], ["SKILL.md", "scripts/run.sh"]],
      ],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("copies a skill from one home to another, as it was and never over another", () =>
  Effect.gen(function* () {
    const here = yield* temporaryHome({
      ".claude/skills/review/SKILL.md": skill,
      ".claude/skills/review/scripts/run.sh": "echo hi",
      ".claude/skills/review/node_modules/dep/index.js": "x",
      "secret.txt": "token",
    });
    const there = yield* temporaryHome({});
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.chmod(path.join(here, ".claude/skills/review/scripts/run.sh"), 0o755);
    // A link out of the skill must not carry what is behind it to another machine.
    yield* linkIn(here, "secret.txt", ".claude/skills/review/secret.txt");
    const library = yield* SkillLibrary.SkillLibrary;

    const copied = yield* library
      .exportCopy({ name: "review", from: "~/.claude/skills/review" })
      .pipe(inHome(here));
    assert.deepStrictEqual(
      copied.files.map((file) => [file.path, file.executable]),
      [
        ["SKILL.md", false],
        ["scripts/run.sh", true],
      ],
    );
    assert.deepStrictEqual(copied.skipped, ["secret.txt"]);

    const [first, ...rest] = copied.files;
    const input = { folder: copied.folder, driver: codex, files: [first!, ...rest] as const };
    const installed = yield* library.install(input).pipe(inHome(there));
    assert.strictEqual(installed.path, "~/.agents/skills/review");
    const target = path.join(there, ".agents/skills/review");
    assert.strictEqual(yield* fs.readFileString(path.join(target, "SKILL.md")), skill);
    assert.strictEqual(
      Number((yield* fs.stat(path.join(target, "scripts/run.sh"))).mode) & 0o111,
      0o111,
    );
    assert.deepStrictEqual(yield* fs.readDirectory(path.join(there, ".agents/skills")), ["review"]);

    const again = yield* library.install(input).pipe(inHome(there), Effect.flip);
    assert.strictEqual(again.reason, "occupied");
  }).pipe(Effect.provide(layer)),
);

it.effect("writes nothing for files that could land outside the skill's folder", () =>
  Effect.gen(function* () {
    const home = yield* temporaryHome({});
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const library = yield* SkillLibrary.SkillLibrary;
    const file = (name: string) => ({ path: name, base64: "eA==", executable: false });
    const refused = (folder: string, ...names: Array<string>) =>
      library
        .install({ folder, driver: codex, files: [file("SKILL.md"), ...names.map(file)] })
        .pipe(
          inHome(home),
          Effect.flip,
          Effect.map((error) => error.reason),
        );

    for (const name of [
      "../x",
      "a/../../x",
      "/etc/x",
      "a\\..\\x",
      "C:x",
      ".. /x",
      ".git/config",
      "skill.md",
    ]) {
      assert.strictEqual(yield* refused("review", name), "invalidFiles", name);
    }
    for (const folder of ["..", "a/b", ".hidden", "review."]) {
      assert.strictEqual(yield* refused(folder), "invalidFiles", folder);
    }
    assert.isFalse(yield* fs.exists(path.join(home, ".agents")));
  }).pipe(Effect.provide(layer)),
);

it.effect("saves an edit to every copy of a version, through links, and to no other", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const other = named("review", "Review a change.", "Look harder.");
    const home = yield* temporaryHome({
      ".claude/skills/review/SKILL.md": skill,
      "checkout/review/SKILL.md": skill,
      ".codex/skills/review/SKILL.md": other,
      ".claude/plugins/cache/market/pack/1/skills/review/SKILL.md": skill,
    });
    yield* linkIn(home, "checkout/review", ".agents/skills/review");
    yield* linkIn(
      home,
      ".claude/plugins/cache/market/pack/1/skills/review",
      ".codex/skills/pack-review",
    );
    const library = yield* SkillLibrary.SkillLibrary;
    const read = (file: string) => fs.readFileString(path.join(home, file));
    const { versions } = yield* library.documents({ name: "review" }).pipe(inHome(home));
    const version = versions.find((entry) => entry.skillMd === skill)!;

    // The plugin's copy reads the same but is not one a save writes.
    assert.include(version.paths, "~/.codex/skills/pack-review");
    assert.deepStrictEqual(version.editablePaths.toSorted(), [
      "~/.agents/skills/review",
      "~/.claude/skills/review",
    ]);

    const content = named("review", "Review a change well.", "Review it twice.");
    const [first, ...rest] = version.editablePaths;
    const input = {
      name: "review",
      paths: [first!, ...rest] as const,
      previous: skill,
      content,
    };
    yield* library.save(input).pipe(inHome(home));

    assert.strictEqual(yield* read(".claude/skills/review/SKILL.md"), content);
    assert.strictEqual(yield* read("checkout/review/SKILL.md"), content);
    assert.strictEqual(yield* read(".codex/skills/review/SKILL.md"), other);
    assert.strictEqual(yield* read(".codex/skills/pack-review/SKILL.md"), skill);
    assert.strictEqual(
      yield* fs.readLink(path.join(home, ".agents/skills/review")),
      path.join(home, "checkout/review"),
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("saves nothing over a newer file, a broken header or a path of the client's own", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const newer = named("review", "Changed by someone else.");
    const home = yield* temporaryHome({
      ".claude/skills/review/SKILL.md": skill,
      ".agents/skills/review/SKILL.md": newer,
      "notes/SKILL.md": skill,
    });
    const library = yield* SkillLibrary.SkillLibrary;
    const refused = (paths: readonly [string, ...Array<string>], content: string) =>
      library.save({ name: "review", paths, previous: skill, content }).pipe(
        inHome(home),
        Effect.flip,
        Effect.map((error) => error.reason),
      );
    const both = ["~/.claude/skills/review", "~/.agents/skills/review"] as const;
    const edit = named("review", "Mine.");

    // One copy moved on, so neither is written.
    assert.strictEqual(yield* refused(both, edit), "changed");
    for (const content of ["No header.", named("other", "Renamed."), "---\nname: review\n---\n"]) {
      assert.strictEqual(yield* refused([both[0]], content), "invalidSkill", content);
    }
    assert.strictEqual(yield* refused(["~/notes"], edit), "notFound");
    assert.strictEqual(
      yield* fs.readFileString(path.join(home, ".claude/skills/review/SKILL.md")),
      skill,
    );
    assert.strictEqual(yield* fs.readFileString(path.join(home, "notes/SKILL.md")), skill);
  }).pipe(Effect.provide(layer)),
);
