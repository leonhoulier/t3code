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

const layer = SkillLibrary.layer.pipe(Layer.provideMerge(NodeServices.layer));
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
      Effect.provide(Layer.fresh(SkillLibrary.layer)),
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
      Effect.provide(Layer.fresh(SkillLibrary.layer)),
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
