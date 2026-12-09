import type {
  EnvironmentId,
  SkillLibraryUpdateResult,
  SkillSummary,
  SkillUpdateBlock,
  SkillUpdatePlan,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";

const SHOWN_FILES = 8;

/**
 * Updating skills from their source: shows what would be written, writes exactly that, and
 * offers to take it back.
 */
export function useSkillUpdate(
  environmentId: EnvironmentId,
  /** Told which skills are now up to date. Returns what puts the page back after an undo. */
  onWritten: (current: ReadonlyArray<string>) => () => void,
) {
  const gt = useGT();
  const m = useMessages();
  const options = { reportFailure: false } as const;
  const planCommand = useAtomCommand(serverEnvironment.skillLibraryPlanUpdate, options);
  const updateCommand = useAtomCommand(serverEnvironment.skillLibraryUpdate, options);
  const undoCommand = useAtomCommand(serverEnvironment.skillLibraryUndoUpdate, options);
  const [plans, setPlans] = useState<ReadonlyArray<SkillUpdatePlan> | null>(null);
  const [planning, setPlanning] = useState(false);
  const [replaceEdited, setReplaceEdited] = useState(false);
  const [writing, setWriting] = useState(false);

  const failed = (title: string, cause: Parameters<typeof formatEnvironmentQueryError>[0]) =>
    toastManager.add({
      type: "error",
      title,
      description: formatEnvironmentQueryError(cause, m),
    });

  const start = async (skills: ReadonlyArray<SkillSummary>) => {
    if (skills.length === 0) return;
    setPlanning(true);
    const result = await planCommand({
      environmentId,
      input: { names: skills.map((skill) => skill.name) as [string, ...Array<string>] },
    });
    setPlanning(false);
    if (result._tag === "Failure") {
      failed(gt`Couldn't read what would change`, result.cause);
      return;
    }
    const worth = result.value.plans.filter(
      (plan) => plan.blocked !== undefined || plan.files.some((file) => file.change !== "keep"),
    );
    if (worth.length === 0) {
      toastManager.add({ type: "info", title: gt`Already up to date` });
      return;
    }
    setReplaceEdited(false);
    setPlans(worth);
  };

  const undo = async (id: string, takeBack: () => void) => {
    const result = await undoCommand({ environmentId, input: { id } });
    if (result._tag === "Failure") failed(gt`Couldn't undo the update`, result.cause);
    else {
      takeBack();
      toastManager.add({ type: "success", title: gt`Update undone` });
    }
  };

  const reasons: Record<SkillUpdateBlock | "edited" | "moved", string> = {
    checkout: gt`In a git checkout. Update it with git, or in a thread.`,
    noSource: gt`No source is recorded for it.`,
    unreachable: gt`Its repository couldn't be read.`,
    missing: gt`The repository no longer has it.`,
    managed: gt`A plugin or app provides it, and replaces it itself.`,
    linked: gt`Part of it is a link, so it was left alone.`,
    tooLarge: gt`Too large to update here.`,
    edited: gt`Changed here and by the author. Choose to replace your changes to update it.`,
    moved: gt`The repository changed since this was shown.`,
  };

  const confirm = async () => {
    if (plans === null) return;
    const updates = plans.flatMap((plan) =>
      plan.blocked === undefined && plan.commit !== undefined
        ? [{ name: plan.name, commit: plan.commit }]
        : [],
    );
    if (updates.length === 0) return;
    setWriting(true);
    const result = await updateCommand({
      environmentId,
      input: {
        updates: updates as [(typeof updates)[number], ...typeof updates],
        ...(replaceEdited ? { replaceEdited } : {}),
      },
    });
    setWriting(false);
    setPlans(null);
    if (result._tag === "Failure") {
      onWritten([]);
      failed(gt`Couldn't update`, result.cause);
      return;
    }
    const { updated, left, id }: SkillLibraryUpdateResult = result.value;
    const first = left[0];
    // One skill can have several copies left.
    const kept = new Set(left.map((one) => one.name)).size;
    // A skill with one copy written and another left is not up to date.
    const takeBack = onWritten(updated.filter((name) => left.every((one) => one.name !== name)));
    const shown = toastManager.add({
      type: updated.length === 0 ? "warning" : "success",
      title:
        updated.length === 0
          ? gt`Nothing was updated`
          : updated.length === 1
            ? gt`Updated ${{ skill: updated[0] }}`
            : gt`Updated ${{ count: updated.length }} skills`,
      description:
        first === undefined
          ? undefined
          : kept === 1
            ? first.reason === "edited" && updated.includes(first.name)
              ? gt`Another copy of ${{ skill: first.name }} was changed here, so it was left as it is.`
              : `${first.name}: ${reasons[first.reason]}`
            : gt`${{ count: kept }} skills have a copy that was left as it was.`,
      // The only way back from the page, so it stays until dismissed.
      ...(id === undefined
        ? {}
        : {
            timeout: 0,
            actionProps: {
              children: gt`Undo`,
              onClick: () => {
                toastManager.close(shown);
                void undo(id, takeBack);
              },
            },
          }),
    });
  };

  const writable = plans?.filter((plan) => plan.blocked === undefined) ?? [];
  const runnable = writable.flatMap((plan) =>
    plan.files.filter((file) => file.runnable && file.change !== "keep"),
  );
  const conflicts = writable.flatMap((plan) => plan.files.filter((file) => file.conflict));
  const dialog = (
    <Dialog open={plans !== null} onOpenChange={(open) => (open ? undefined : setPlans(null))}>
      <DialogPopup>
        {plans === null ? null : (
          <>
            <DialogHeader>
              <DialogTitle>
                {plans.length === 1
                  ? gt`Update ${{ skill: plans[0]!.name }}`
                  : gt`Update ${{ count: plans.length }} skills`}
              </DialogTitle>
              <DialogDescription>
                <T>
                  Writes the author's current files. What each file was is kept, so the update can
                  be undone. Agents will follow these instructions and run these files, so update
                  only what you trust.
                </T>
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="space-y-4 text-sm">
                {plans.map((plan) => (
                  <div key={plan.name} className="space-y-1">
                    <p className="font-medium">
                      {plan.name}
                      {plan.repo === undefined ? null : (
                        <span className="font-normal text-muted-foreground">
                          {` · ${plan.repo}`}
                        </span>
                      )}
                    </p>
                    {plan.blocked === undefined ? (
                      <ul className="max-h-40 overflow-auto text-xs text-muted-foreground">
                        {plan.files.slice(0, SHOWN_FILES).map((file) => (
                          <li key={file.path}>
                            <code className="break-all">{file.path}</code>
                            {` · ${
                              file.change === "add"
                                ? gt`new`
                                : file.change === "remove"
                                  ? gt`removed`
                                  : file.change === "keep"
                                    ? gt`your changes stay`
                                    : gt`changed`
                            }`}
                            {file.runnable && file.change !== "keep"
                              ? ` · ${gt`can be run`}`
                              : null}
                            {file.conflict ? (
                              <span className="text-warning-foreground">
                                {` · ${gt`you changed it too`}`}
                              </span>
                            ) : null}
                          </li>
                        ))}
                        {plan.files.length > SHOWN_FILES ? (
                          <li>{gt`and ${{ count: plan.files.length - SHOWN_FILES }} more`}</li>
                        ) : null}
                      </ul>
                    ) : (
                      <p className="text-xs text-muted-foreground">{reasons[plan.blocked]}</p>
                    )}
                  </div>
                ))}
                {runnable.length > 0 ? (
                  <p className="text-xs text-warning-foreground">
                    {gt`${{ count: runnable.length }} of these files can be run.`}
                  </p>
                ) : null}
                {conflicts.length > 0 ? (
                  <label className="flex items-start gap-2 text-xs">
                    <Checkbox
                      checked={replaceEdited}
                      onCheckedChange={(checked) => setReplaceEdited(checked === true)}
                    />
                    <span>
                      {gt`Replace my changes (${{ count: conflicts.length }}). Otherwise skills where both of us changed a file are left as they are.`}
                    </span>
                  </label>
                ) : null}
              </div>
            </DialogPanel>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" type="button" />}>
                <T>Cancel</T>
              </DialogClose>
              <Button disabled={writing || writable.length === 0} onClick={() => void confirm()}>
                <T>Update</T>
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
  return { start, dialog, planning };
}
