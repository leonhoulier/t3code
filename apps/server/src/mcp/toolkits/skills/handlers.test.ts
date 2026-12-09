import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type Project,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type SkillSummary,
  ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Projects from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as Settings from "../../../serverSettings.ts";
import * as SkillLibrary from "../../../skills/SkillLibrary.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as SkillHandlers from "./handlers.ts";
import { SkillToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:skills");
const threadId = ThreadId.make("thread:skills");
const projectId = ProjectId.make("project:skills");
const claude = ProviderDriverKind.make("claudeAgent");

const skill = (name: string, over: Partial<SkillSummary> = {}): SkillSummary => ({
  name,
  invokedAs: [name],
  copies: [
    { name, path: `~/.claude/skills/${name}`, folder: "~", location: name, removable: false },
  ],
  readBy: [{ driver: claude, folders: 1 }],
  ...over,
});

const commands: Array<unknown> = [];

const layerSkills = McpToolAccess.HandlersLayer.layer(SkillHandlers.layer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ThreadCommandExecutor.layer,
      Settings.layerTest(),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size).fill(7)),
      ),
      Layer.mock(SkillLibrary.SkillLibrary)({
        repository: () =>
          Effect.succeed({
            repo: "owner/skills",
            commit: "a".repeat(40),
            skills: [
              {
                folder: "skills/review",
                name: "review",
                description: "Review a change.",
                files: 2,
                runnable: ["run.sh"],
                installed: false,
              },
            ],
            truncated: false,
          }),
        addFromRepository: (input) =>
          Effect.sync(() => {
            commands.push(input);
            return { added: [{ name: "review", path: "~/.claude/skills/review" }], left: [] };
          }),
        list: () =>
          Effect.succeed({
            agents: [
              {
                driver: claude,
                label: "Claude",
                readFolders: [],
                linkFolder: "~/.claude/skills",
                canTurnOff: true,
              },
            ],
            skills: [
              skill("seo-audit"),
              skill("seo-plan", {
                invokedAs: ["seo-plan", "seo:plan"],
                readBy: [{ driver: claude, folders: 1, elsewhere: { plugin: "seo" } }],
              }),
              skill("notes"),
            ],
          }),
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "provider:skills",
        thread: {
          threadId,
          providerSessionId: "provider:skills",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () =>
          Effect.succeed({
            ...liveThreadShell(threadId),
            toolOverrides: { mcpServers: { docs: false }, skills: { Notes: false } },
          }),
        dispatch: (command) =>
          Effect.sync(() => {
            commands.push(command);
            return { sequence: 1 } as never;
          }),
      }),
      Layer.mock(Environment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId,
          label: "Test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        }),
      }),
      Layer.mock(Projects.ProjectService)({
        getById: (id) =>
          id === projectId
            ? Effect.succeedSome({ id: projectId } as unknown as Project)
            : Effect.succeedNone,
      }),
    ),
  ),
);

const call = <Name extends keyof typeof SkillToolkit.tools>(
  name: Name,
  params: Parameters<Effect.Success<typeof SkillToolkit>["handle"]>[1],
) =>
  Effect.gen(function* () {
    const toolkit = yield* SkillToolkit;
    const results = yield* toolkit
      .handle(name, params as never)
      .pipe(Stream.unwrap, Stream.runCollect);
    return results.at(-1)?.result;
  });

it.effect("switches a pack for a project, and reads the result back", () =>
  Effect.gen(function* () {
    expect(
      yield* call("t3_skill_switch", {
        names: ["seo-audit", "seo-plan"],
        enabled: false,
        projectId,
      }),
    ).toEqual({ changed: ["seo-audit", "seo-plan", "seo:plan"], alwaysIn: ["Claude"] });

    expect(yield* call("t3_skills_read", { search: "seo", projectId })).toMatchObject({
      total: 2,
      skills: [
        { name: "seo-audit", on: "off", files: ["~/.claude/skills/seo-audit"] },
        { name: "seo-plan", on: "off", alwaysIn: ["Claude"] },
      ],
    });
    // The environment itself was not touched.
    expect(yield* call("t3_skills_read", { search: "seo-audit" })).toMatchObject({
      skills: [{ on: "on" }],
    });
  }).pipe(Effect.provide(layerSkills)),
);

it.effect("brings a skill back for one thread, keeping its other switches", () =>
  Effect.gen(function* () {
    commands.length = 0;
    expect(
      yield* call("t3_skill_switch", { names: ["notes"], enabled: true, thisThread: true }),
    ).toEqual({ changed: ["notes"] });
    expect(commands).toMatchObject([
      {
        type: "thread.tool-overrides.set",
        threadId,
        toolOverrides: { mcpServers: { docs: false }, skills: { notes: true } },
      },
    ]);
  }).pipe(Effect.provide(layerSkills)),
);

it.effect("switches nothing when a name is not a skill", () =>
  Effect.gen(function* () {
    expect(
      yield* call("t3_skill_switch", { names: ["notes", "nope"], enabled: false }),
    ).toMatchObject({ code: "invalid_request" });
    const settings = yield* (yield* Settings.ServerSettingsService).getSettings;
    expect(settings.disabledSkills).toEqual([]);
  }).pipe(Effect.provide(layerSkills)),
);

it.effect("lists a repository's skills, then installs the version listed", () =>
  Effect.gen(function* () {
    commands.length = 0;
    const listing = yield* call("t3_skill_repository", { repository: "owner/skills" });
    expect(listing).toMatchObject({
      skills: [{ folder: "skills/review", name: "review", runnable: ["run.sh"] }],
    });
    expect(commands).toEqual([]);

    expect(
      yield* call("t3_skill_repository", {
        repository: "owner/skills",
        add: { commit: "a".repeat(40), folders: ["skills/review"] },
        agents: ["claude"],
      }),
    ).toEqual({ added: ["review"] });
    expect(commands).toMatchObject([
      { commit: "a".repeat(40), folders: ["skills/review"], drivers: [claude] },
    ]);

    expect(
      yield* call("t3_skill_repository", {
        repository: "owner/skills",
        add: { commit: "a".repeat(40), folders: ["skills/review"] },
        agents: ["cursor"],
      }),
    ).toMatchObject({ code: "invalid_request" });
  }).pipe(Effect.provide(layerSkills)),
);
