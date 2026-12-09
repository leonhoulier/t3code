import { OrchestratorMcpFailure, type SkillSummary } from "@t3tools/contracts";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import { mergeProjectDisabledSkills } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";

import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as SkillLibrary from "../../../skills/SkillLibrary.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { resolveAgentTools } from "../../resolveAgentTools.ts";
import { newCommandId, unavailable } from "../../threadAccess.ts";
import { access, requireProject } from "../environment/handlers.ts";
import { SkillToolkit } from "./tools.ts";

const DEFAULT_LIMIT = 50;
/** Past this many results, file paths would drown the list. */
const WITH_FILES = 10;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const switchState = (skill: SkillSummary, disabled: ReadonlyArray<string>) => {
  const off = skill.invokedAs.filter((name) => isSkillDisabled(disabled, name)).length;
  return off === 0 ? "on" : off === skill.invokedAs.length ? "off" : "mixed";
};

const library = Effect.gen(function* () {
  const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
  const skills = yield* SkillLibrary.SkillLibrary;
  const { agents, skills: all } = yield* skills.list(providers);
  const label = (driver: string) =>
    agents.find((agent) => agent.driver === driver)?.label ?? driver;
  /** Agents the switch cannot hide a skill from: no switch there, or a Claude plugin. */
  const alwaysIn = (skill: SkillSummary) =>
    skill.readBy
      .filter(
        (reader) =>
          !agents.find((agent) => agent.driver === reader.driver)?.canTurnOff ||
          (reader.driver === "claudeAgent" && reader.elsewhere?.plugin !== undefined),
      )
      .map((reader) => label(reader.driver));
  return { providers, skills, all, label, alwaysIn };
});

/** What was listed, kept short: a repository can hold hundreds of skills. */
const LISTED = 100;

export const layer = McpToolAccess.toLayer(SkillToolkit, {
  t3_skill_repository: McpToolAccess.writesEnvironment(({ repository, add, agents }, check) =>
    Effect.gen(function* () {
      const { providers, skills } = yield* library;
      const failed = (error: { readonly message: string }) => invalid(error.message);
      if (add === undefined) {
        const listing = yield* skills.repository({ repository }).pipe(Effect.mapError(failed));
        return {
          commit: listing.commit,
          skills: listing.skills.slice(0, LISTED).map((entry) => ({
            folder: entry.folder,
            name: entry.name,
            ...(entry.description === undefined
              ? {}
              : { description: entry.description.slice(0, 200) }),
            ...(entry.runnable.length === 0 ? {} : { runnable: entry.runnable.slice(0, 10) }),
            ...(entry.installed ? { installed: true } : {}),
          })),
        };
      }
      // The turn may have ended, or the thread's modes changed, while this waited.
      yield* check;
      const known = (yield* skills.list(providers)).agents;
      const chosen =
        agents === undefined || agents.length === 0
          ? known
          : known.filter((agent) =>
              agents.some((name) =>
                [agent.label, agent.driver].some((own) => own.toLowerCase() === name.toLowerCase()),
              ),
            );
      if (chosen.length === 0) return yield* invalid("None of those agents reads skills here.");
      const result = yield* skills
        .addFromRepository({
          repository,
          commit: add.commit,
          folders: add.folders,
          drivers: chosen.map((agent) => agent.driver) as [
            (typeof chosen)[number]["driver"],
            ...Array<(typeof chosen)[number]["driver"]>,
          ],
        })
        .pipe(Effect.mapError(failed));
      return {
        added: result.added.map((entry) => entry.name),
        ...(result.left.length === 0 ? {} : { left: result.left }),
      };
    }),
  ),
  t3_skills_read: McpToolAccess.reads(({ projectId, search, usage, limit }) =>
    Effect.gen(function* () {
      const { settings, caller } = yield* access;
      if (projectId !== undefined) yield* requireProject(projectId);
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      const disabled =
        projectId === undefined
          ? current.disabledSkills
          : mergeProjectDisabledSkills(
              current.disabledSkills,
              current.projectSettingsOverrides[projectId]?.disabledSkills,
            );
      const here =
        caller === undefined
          ? undefined
          : resolveAgentTools(current, caller.projectId, caller.toolOverrides).disabledSkills;
      const { providers, skills, all, label, alwaysIn } = yield* library;
      const uses = new Map<string, { count: number; lastUsedAt: string }>();
      if (usage === true) {
        for (const use of (yield* skills.usage(providers)).uses) {
          const total = uses.get(use.name);
          uses.set(use.name, {
            count: (total?.count ?? 0) + use.count,
            lastUsedAt:
              total !== undefined && total.lastUsedAt > use.lastUsedAt
                ? total.lastUsedAt
                : use.lastUsedAt,
          });
        }
      }
      const needle = search?.trim().toLowerCase() ?? "";
      const found = all
        .filter(
          (skill) =>
            needle === "" ||
            [...skill.invokedAs, skill.name, skill.description, skill.repo].some((text) =>
              text?.toLowerCase().includes(needle),
            ),
        )
        .toSorted(
          (left, right) => (uses.get(right.name)?.count ?? 0) - (uses.get(left.name)?.count ?? 0),
        );
      return {
        total: found.length,
        skills: found.slice(0, limit ?? DEFAULT_LIMIT).map((skill) => {
          const always = alwaysIn(skill);
          const use = uses.get(skill.name);
          return {
            name: skill.name,
            ...(skill.description === undefined
              ? {}
              : { description: skill.description.slice(0, 200) }),
            ...(skill.repo === undefined ? {} : { repo: skill.repo }),
            on: switchState(skill, disabled),
            ...(here === undefined ? {} : { onHere: switchState(skill, here) }),
            agents: skill.readBy.map((reader) => label(reader.driver)),
            ...(always.length === 0 ? {} : { alwaysIn: always }),
            ...(usage === true ? { uses: use?.count ?? 0 } : {}),
            ...(use === undefined ? {} : { lastUsedAt: use.lastUsedAt }),
            ...(found.length > WITH_FILES
              ? {}
              : { files: skill.copies.map((copy) => copy.linkTarget ?? copy.path) }),
          };
        }),
      };
    }),
  ),
  t3_skill_switch: McpToolAccess.writesEnvironment(
    ({ names, enabled, projectId, thisThread }, check) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const { all, alwaysIn } = yield* library;
        const chosen = new Set<SkillSummary>();
        const unknown: Array<string> = [];
        for (const name of names) {
          const matches = all.filter(
            (skill) =>
              skill.name === name ||
              skill.invokedAs.some((other) => other.toLowerCase() === name.toLowerCase()),
          );
          if (matches.length === 0) unknown.push(name);
          for (const match of matches) chosen.add(match);
        }
        if (unknown.length > 0) return yield* invalid(`No skill named ${unknown.join(", ")}.`);
        const switching = [...new Set([...chosen].flatMap((skill) => skill.invokedAs))];
        const always = [...new Set([...chosen].flatMap(alwaysIn))];
        const result = (changed: ReadonlyArray<string>) => ({
          changed,
          ...(enabled || always.length === 0 ? {} : { alwaysIn: always }),
        });

        if (thisThread === true) {
          if (projectId !== undefined) return yield* invalid("Pass projectId or thisThread.");
          yield* check;
          const { caller, threads, settings } = yield* access;
          if (caller === undefined) return yield* invalid("There is no calling thread.");
          const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
          const off = resolveAgentTools(
            current,
            caller.projectId,
            caller.toolOverrides,
          ).disabledSkills;
          const changed = switching.filter((name) => isSkillDisabled(off, name) === enabled);
          if (changed.length === 0) return result(changed);
          const touched = new Set(changed.map((name) => name.toLowerCase()));
          const kept = Object.entries(caller.toolOverrides?.skills ?? {}).filter(
            ([name]) => !touched.has(name.toLowerCase()),
          );
          yield* threads
            .dispatch({
              type: "thread.tool-overrides.set",
              commandId: yield* newCommandId(),
              threadId: caller.id,
              toolOverrides: {
                ...caller.toolOverrides,
                skills: Object.fromEntries([...kept, ...changed.map((name) => [name, enabled])]),
              },
            })
            .pipe(Effect.mapError(unavailable));
          return result(changed);
        }

        const update = Effect.gen(function* () {
          // The turn may have ended, or the thread's modes changed, while this waited for the lock.
          yield* check;
          const { settings } = yield* access;
          if (projectId !== undefined) yield* requireProject(projectId);
          return result(
            yield* settings
              .updateSkillSwitches({ names: switching, enabled, projectId })
              .pipe(Effect.mapError(unavailable)),
          );
        });
        return yield* scope.thread === undefined
          ? update
          : executor.withLock(scope.thread.threadId, update);
      }),
  ),
});
