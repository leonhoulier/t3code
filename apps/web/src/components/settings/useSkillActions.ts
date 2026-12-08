import type { EnvironmentId, ProjectId, SkillLibraryAgent, SkillSummary } from "@t3tools/contracts";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { useGT, useMessages } from "gt-react";
import { useContext } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { ensureLocalApi } from "../../localApi";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";

/** Requests put into a draft that the user has not touched can be replaced. */
const seededPrompts = new Set<string>();

/** Everything the Skills page can do to a skill, with its confirmations and messages. */
export function useSkillActions(
  environmentId: EnvironmentId,
  /** The projects the switches are for, or null for the whole environment. */
  projectIds: ReadonlyArray<ProjectId> | null,
  onChanged: () => void,
) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const options = { reportFailure: false } as const;
  const setSwitches = useAtomCommand(serverEnvironment.skillLibrarySetSwitches, options);
  const uninstallCommand = useAtomCommand(serverEnvironment.skillLibraryUninstall, options);
  const restoreCommand = useAtomCommand(serverEnvironment.skillLibraryRestore, options);
  const saveCommand = useAtomCommand(serverEnvironment.skillLibrarySave, options);
  const registry = useContext(RegistryContext);
  const handleNewThread = useNewThreadHandler();
  const { openScratchProject } = useScratchProject();

  const failed = (title: string, cause: Parameters<typeof formatEnvironmentQueryError>[0]) =>
    toastManager.add({
      type: "error",
      title,
      description: formatEnvironmentQueryError(cause, m),
    });

  /** Switches names on or off, and returns what changed in each place. */
  const writeSwitches = async (
    places: ReadonlyArray<{
      readonly projectId?: ProjectId;
      readonly names: ReadonlyArray<string>;
    }>,
    enabled: boolean,
  ) => {
    const changes: Array<{ projectId?: ProjectId; names: ReadonlyArray<string> }> = [];
    for (const { projectId, names } of places) {
      if (names.length === 0) continue;
      const result = await setSwitches({
        environmentId,
        input: {
          names: names as [string, ...Array<string>],
          enabled,
          ...(projectId === undefined ? {} : { projectId }),
        },
      });
      if (result._tag === "Failure") {
        failed(enabled ? gt`Couldn't switch it on` : gt`Couldn't switch it off`, result.cause);
        break;
      }
      const { changed } = result.value;
      if (changed.length > 0) {
        changes.push({ ...(projectId === undefined ? {} : { projectId }), names: changed });
      }
    }
    return changes;
  };

  const switchNames = async (names: ReadonlyArray<string>, enabled: boolean, what: string) => {
    const changes = await writeSwitches(
      projectIds === null ? [{ names }] : projectIds.map((projectId) => ({ projectId, names })),
      enabled,
    );
    if (changes.length === 0) return;
    toastManager.add({
      type: "success",
      title: enabled ? gt`Switched ${{ what }} on` : gt`Switched ${{ what }} off`,
      description: gt`Takes effect in new sessions.`,
      actionProps: { children: gt`Undo`, onClick: () => void writeSwitches(changes, !enabled) },
    });
  };

  const trim = async (
    skills: ReadonlyArray<SkillSummary>,
    names: ReadonlyArray<string>,
    since: string,
  ) => {
    const listed = skills.slice(0, 8).map((skill) => skill.name);
    const characters = skills.reduce((sum, skill) => sum + (skill.description?.length ?? 0), 0);
    const message = [
      gt`Switch off ${{ count: skills.length }} skills with no recorded use since ${{ since }}?`,
      `${listed.join(", ")}${skills.length > listed.length ? ", …" : ""}`,
      gt`Their descriptions add up to ${{ characters: characters.toLocaleString(locale) }} characters. Skills you added recently are included. Nothing is deleted.`,
    ].join("\n\n");
    if (!(await ensureLocalApi().dialogs.confirm(message))) return;
    await switchNames(names, false, gt`${{ count: skills.length }} unused skills`);
  };

  const restore = async (id: string) => {
    const result = await restoreCommand({ environmentId, input: { id } });
    if (result._tag === "Failure") failed(gt`Couldn't put it back`, result.cause);
    else if (result.value.occupied.length > 0) {
      toastManager.add({
        type: "warning",
        title: gt`Put back all but ${{ count: result.value.occupied.length }}`,
        description: gt`Something is at ${{ path: result.value.occupied[0] }} now. What was there before stays under Removed.`,
      });
    }
    onChanged();
  };

  const uninstall = async (
    skills: ReadonlyArray<SkillSummary>,
    agents: ReadonlyArray<SkillLibraryAgent>,
  ) => {
    const names = skills.map((skill) => skill.name);
    const what =
      names.length === 1
        ? names[0]!
        : gt`${{ count: names.length }} skills (${{ names: names.slice(0, 6).join(", ") }}${{ more: names.length > 6 ? ", …" : "" }})`;
    const losing = agents
      .filter((agent) =>
        skills.some((skill) =>
          skill.readBy.some((reader) => reader.driver === agent.driver && reader.folders > 0),
        ),
      )
      .map((agent) => agent.label)
      .join(", ");
    const plugins = [
      ...new Set(
        skills.flatMap((skill) => skill.readBy.flatMap((reader) => reader.elsewhere?.plugin ?? [])),
      ),
    ].join(", ");
    const message = [
      gt`Uninstall ${{ what }}?`,
      losing ? gt`This removes it from ${{ agents: losing }}.` : "",
      gt`Its folders and links move to a bin where you can put them back. Updating the pack it came from can install it again.`,
      plugins ? gt`The copy from the ${{ plugins }} plugin stays.` : "",
    ]
      .filter(Boolean)
      .join(" ");
    const confirmed = await ensureLocalApi().dialogs.confirm(message, { variant: "destructive" });
    if (!confirmed) return;
    const result = await uninstallCommand({
      environmentId,
      input: { names: names as [string, ...Array<string>] },
    });
    if (result._tag === "Failure") {
      failed(gt`Couldn't uninstall`, result.cause);
    } else {
      const { id } = result.value;
      toastManager.add({
        type: "success",
        title: gt`Uninstalled ${{ what }}`,
        actionProps: { children: gt`Undo`, onClick: () => void restore(id) },
      });
    }
    onChanged();
  };

  /** Writes a SKILL.md to its copies, and says why when it can't. */
  const save = async (
    name: string,
    paths: readonly [string, ...Array<string>],
    previous: string,
    content: string,
  ) => {
    const write = async (from: string, to: string) => {
      const result = await saveCommand({
        environmentId,
        input: { name, paths, previous: from, content: to },
      });
      // Read again either way: a refusal means the page shows old text.
      registry.refresh(serverEnvironment.skillLibraryDocuments({ environmentId, input: { name } }));
      onChanged();
      return result;
    };
    const result = await write(previous, content);
    if (result._tag === "Failure") return formatEnvironmentQueryError(result.cause, m);
    toastManager.add({
      type: "success",
      title: gt`Saved ${{ name }}`,
      description: gt`Takes effect in new sessions.`,
      actionProps: {
        children: gt`Undo`,
        onClick: () =>
          void write(content, previous).then((undone) => {
            if (undone._tag === "Failure") failed(gt`Couldn't undo`, undone.cause);
          }),
      },
    });
    return null;
  };

  /** A new thread without a project, with the request written but not sent. */
  const startThread = async (prompt: string) => {
    const project = await openScratchProject(environmentId);
    if (project === null) return;
    const opened = await handleNewThread(scopeProjectRef(project.environmentId, project.id), {
      prompt,
    });
    if (opened === null) return;
    const drafts = useComposerDraftStore.getState();
    const current = drafts.getComposerDraft(opened.draftId)?.prompt ?? "";
    if (current !== prompt && seededPrompts.has(current)) {
      drafts.setPrompt(opened.draftId, prompt);
    } else if (current !== prompt) {
      toastManager.add({
        type: "info",
        title: gt`Your unsent draft was kept`,
        description: gt`Clear it and try again to get the request about this skill.`,
      });
      return;
    }
    seededPrompts.add(prompt);
  };

  const files = (skills: ReadonlyArray<SkillSummary>) =>
    skills
      .flatMap((skill) =>
        skill.copies.map((copy) =>
          copy.linkTarget === undefined ? `- ${copy.path}` : `- ${copy.path} → ${copy.linkTarget}`,
        ),
      )
      .join("\n");

  // Requests to an agent stay in English, like every other prompt T3 writes.
  const improve = (skill: SkillSummary) =>
    startThread(
      [
        `I want to improve my skill "${skill.name}". It is installed here:`,
        files([skill]),
        "Read its SKILL.md, then ask me what to change. Show me the diff before writing, and keep the copies consistent unless I say otherwise.",
      ].join("\n\n"),
    );

  const update = (skills: ReadonlyArray<SkillSummary>) => {
    const sources = [...new Set(skills.flatMap((skill) => skill.sourceUrl ?? skill.repo ?? []))];
    const names = skills.map((skill) => skill.name).join(", ");
    return startThread(
      [
        `Update these skills from ${sources.join(", ")}: ${names}. They are installed here:`,
        files(skills),
        "Fetch the source into a temporary folder and show me what changed before writing anything. Keep my local edits, and tell me where they conflict.",
        "Where the files belong to a git checkout or a pack with its own upgrade command, update it that way instead of copying files over it.",
      ].join("\n\n"),
    );
  };

  return { switchNames, trim, restore, uninstall, save, improve, update };
}

export type SkillActions = ReturnType<typeof useSkillActions>;
