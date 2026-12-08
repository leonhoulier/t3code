/**
 * Compares installed skills with the repository they came from, by fetching a fresh copy
 * into a temporary folder. Git is never run inside the user's own checkouts.
 */
import type { SkillLibraryUpdateCheck } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ProcessRunner } from "../processRunner.ts";

type State = SkillLibraryUpdateCheck["results"][number]["state"];

const MAX_DEPTH = 6;
const MAX_SKILLS = 2_000;
const MAX_SKILL_BYTES = 1024 * 1024;

export interface InstalledSkill {
  readonly name: string;
  readonly url: string;
  /** Every name the skill goes by: folder names and the declared one. */
  readonly aliases: ReadonlySet<string>;
  /** The text of each installed SKILL.md. */
  readonly texts: ReadonlyArray<string>;
}

export const comparableSkill = (text: string) => text.replace(/\r\n/g, "\n").trimEnd();

/** Each SKILL.md in a checkout, with the names it goes by. */
const skillsIn = Effect.fn("skillsInCheckout")(function* (
  root: string,
  declaredName: (text: string) => string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found: Array<{ readonly names: ReadonlyArray<string>; readonly text: string }> = [];
  // Recursion inside `skillsInCheckout`'s span: one span per directory would only add noise.
  const walk: (directory: string, depth: number) => Effect.Effect<void> = Effect.fnUntraced(
    function* (directory: string, depth: number) {
      for (const name of yield* fs.readDirectory(directory)) {
        if (name === ".git" || name === "node_modules" || found.length >= MAX_SKILLS) continue;
        const child = path.join(directory, name);
        const stat = yield* fs.stat(child).pipe(Effect.orElseSucceed(() => undefined));
        if (stat?.type === "Directory" && depth < MAX_DEPTH) yield* walk(child, depth + 1);
        else if (name === "SKILL.md" && stat?.type === "File" && stat.size <= MAX_SKILL_BYTES) {
          const text = yield* fs.readFileString(child);
          const declared = declaredName(text);
          found.push({
            // A SKILL.md at the top has no folder of its own to be named by.
            names: [
              ...(directory === root ? [] : [path.basename(directory)]),
              ...(declared === undefined ? [] : [declared]),
            ],
            text: comparableSkill(text),
          });
        }
      }
    },
    // What can't be read is left out of the comparison.
    Effect.orElseSucceed(() => undefined),
  );
  yield* walk(root, 0);
  return found;
});

export const checkSkillUpdates = Effect.fn("checkSkillUpdates")(function* (
  installed: ReadonlyArray<InstalledSkill>,
  declaredName: (text: string) => string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner;
  const env = yield* HostProcess.Environment;
  const results = yield* Effect.forEach(
    Map.groupBy(installed, (skill) => skill.url),
    ([url, skills]) =>
      Effect.gen(function* () {
        const checkout = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-source-" }),
          "repo",
        );
        const clone = yield* runner.run({
          command: "git",
          args: [
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.symlinks=false",
            "clone",
            "--depth",
            "1",
            "--no-tags",
            "--quiet",
            "--",
            url,
            checkout,
          ],
          env: {
            ...env,
            // No password prompt can be answered here, and no other transport is wanted.
            GIT_TERMINAL_PROMPT: "0",
            GCM_INTERACTIVE: "never",
            GIT_ALLOW_PROTOCOL: "https:ssh",
            GIT_SSH_COMMAND: env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
          },
          timeout: "60 seconds",
          maxOutputBytes: 64 * 1024,
          outputMode: "truncate",
        });
        if (clone.code !== 0) return yield* Effect.fail("clone failed");
        const upstream = yield* skillsIn(checkout, declaredName);
        return skills.map((skill) => {
          const same = upstream.filter((candidate) =>
            candidate.names.some((name) => skill.aliases.has(name)),
          );
          const state: State =
            same.length === 0
              ? "missing"
              : same.some((candidate) => skill.texts.includes(candidate.text))
                ? "current"
                : "differs";
          return { name: skill.name, state };
        });
      }).pipe(
        Effect.scoped,
        // The cause can quote the address, which may carry a token.
        Effect.orElseSucceed(() =>
          skills.map((skill) => ({ name: skill.name, state: "unreachable" as State })),
        ),
      ),
    { concurrency: 4 },
  );
  return { results: results.flat() } satisfies SkillLibraryUpdateCheck;
});
