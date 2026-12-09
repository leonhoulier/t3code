import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as Settings from "../../../serverSettings.ts";
import * as SkillLibrary from "../../../skills/SkillLibrary.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    Settings.ServerSettingsService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    Project.ProjectService,
    ProviderRegistry.ProviderRegistry,
    SkillLibrary.SkillLibrary,
    SecureRandom.SecureRandom,
  ],
};

const SwitchState = Schema.Literals(["on", "off", "mixed"]);

const SkillsReadTool = Tool.make("t3_skills_read", {
  ...shared,
  description:
    "List the user's agent skills on this environment. `search` matches names, descriptions and source repositories. `on` is T3 Code's switch for the environment, or for `projectId`; `onHere` includes this thread's own. A search with ten results or fewer includes each skill's `files`: edit the SKILL.md there to improve a skill. `usage: true` adds recorded uses and is slow the first time.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    search: Schema.optional(Schema.String),
    usage: Schema.optional(Schema.Boolean),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300 }))),
  }),
  success: Schema.Struct({
    total: Schema.Number,
    skills: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        description: Schema.optionalKey(Schema.String),
        repo: Schema.optionalKey(Schema.String),
        on: SwitchState,
        onHere: Schema.optionalKey(SwitchState),
        agents: Schema.Array(Schema.String),
        /** Agents the switch cannot hide it from. */
        alwaysIn: Schema.optionalKey(Schema.Array(Schema.String)),
        uses: Schema.optionalKey(Schema.Number),
        lastUsedAt: Schema.optionalKey(Schema.String),
        files: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const SkillSwitchTool = Tool.make("t3_skill_switch", {
  ...shared,
  description:
    "Switch the user's skills on or off in T3 Code, by the names `t3_skills_read` gives. For the whole environment, one project (`projectId`) or only this thread (`thisThread`). Hides them from Claude, Codex and OpenCode sessions started by T3 Code, from their next turn, without touching files. Live full-access or default caller thread only.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    names: Schema.NonEmptyArray(TrimmedNonEmptyString),
    enabled: Schema.Boolean,
    projectId: Schema.optional(ProjectId),
    thisThread: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    /** What changed, so switching these back undoes it. */
    changed: Schema.Array(Schema.String),
    alwaysIn: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
}).annotate(Tool.Destructive, true);

const SkillRepositoryTool = Tool.make("t3_skill_repository", {
  ...shared,
  description:
    "List a git repository's skills (`repository`: owner/repo or an https/ssh address). With `add` (`commit` and `folders` from the listing), install them for `agents` (default all) and record the source for updates. Skills can run files: say which are `runnable` first. Live full-access or default caller thread only.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    repository: TrimmedNonEmptyString,
    add: Schema.optional(
      Schema.Struct({
        commit: TrimmedNonEmptyString,
        folders: Schema.NonEmptyArray(TrimmedNonEmptyString),
      }),
    ),
    agents: Schema.optional(Schema.Array(Schema.String)),
  }),
  success: Schema.Struct({
    commit: Schema.optionalKey(Schema.String),
    skills: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          folder: Schema.String,
          name: Schema.String,
          description: Schema.optionalKey(Schema.String),
          runnable: Schema.optionalKey(Schema.Array(Schema.String)),
          installed: Schema.optionalKey(Schema.Boolean),
        }),
      ),
    ),
    added: Schema.optionalKey(Schema.Array(Schema.String)),
    left: Schema.optionalKey(
      Schema.Array(Schema.Struct({ name: Schema.String, reason: Schema.String })),
    ),
  }),
}).annotate(Tool.Destructive, true);

export const SkillToolkit = Toolkit.make(SkillsReadTool, SkillSwitchTool, SkillRepositoryTool);
