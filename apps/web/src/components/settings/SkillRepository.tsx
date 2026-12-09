import type {
  EnvironmentId,
  ProviderDriverKind,
  SkillLibraryAddResult,
  SkillLibraryAgent,
  SkillLibraryRepository,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState, type FormEvent } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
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
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

/** Past this many, the list can be searched. */
const SEARCHABLE = 10;

/**
 * Installs skills from a repository: lists what it holds, and writes the version that was
 * listed for the agents chosen, remembering where it came from so it can be updated.
 */
export function AddFromRepositoryDialog({
  environmentId,
  agents,
  onClose,
  onAdded,
}: {
  readonly environmentId: EnvironmentId;
  readonly agents: ReadonlyArray<SkillLibraryAgent>;
  readonly onClose: () => void;
  readonly onAdded: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const options = { reportFailure: false } as const;
  const list = useAtomCommand(serverEnvironment.skillLibraryRepository, options);
  const add = useAtomCommand(serverEnvironment.skillLibraryAddFromRepository, options);
  const [repository, setRepository] = useState("");
  const [listing, setListing] = useState<SkillLibraryRepository | null>(null);
  const [named, setNamed] = useState("");
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [drivers, setDrivers] = useState<ReadonlySet<ProviderDriverKind>>(
    new Set(agents.map((agent) => agent.driver)),
  );
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const look = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const result = await list({ environmentId, input: { repository } });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    setListing(result.value);
    setNamed(repository.trim());
    setChosen(new Set());
    setFilter("");
  };

  const reasons: Record<SkillLibraryAddResult["left"][number]["reason"], string> = {
    occupied: gt`one is already there`,
    tooLarge: gt`too large`,
    moved: gt`the repository changed`,
    missing: gt`no longer there`,
    unreadable: gt`couldn't be read`,
  };

  const install = async () => {
    if (listing === null || chosen.size === 0 || drivers.size === 0) return;
    setBusy(true);
    setError(null);
    const result = await add({
      environmentId,
      input: {
        repository: named,
        commit: listing.commit,
        folders: [...chosen] as [string, ...Array<string>],
        // The agents in the order the page lists them.
        drivers: agents.map((agent) => agent.driver).filter((driver) => drivers.has(driver)) as [
          ProviderDriverKind,
          ...ProviderDriverKind[],
        ],
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    const { added, left } = result.value;
    onAdded();
    toastManager.add({
      type: added.length === 0 ? "warning" : "success",
      title:
        added.length === 0
          ? gt`Nothing was added`
          : added.length === 1
            ? gt`Added ${{ skill: added[0]!.name }}`
            : gt`Added ${{ count: added.length }} skills`,
      description:
        left.length === 0
          ? undefined
          : gt`Left out: ${{ skills: left.map((entry) => `${entry.name} (${reasons[entry.reason]})`).join(", ") }}`,
    });
    if (left.length === 0) onClose();
    else
      setChosen(
        new Set(
          left.flatMap((entry) => listing.skills.find((s) => s.name === entry.name)?.folder ?? []),
        ),
      );
  };

  const needle = filter.trim().toLowerCase();
  const shown =
    listing?.skills.filter(
      (skill) =>
        needle === "" ||
        skill.name.toLowerCase().includes(needle) ||
        skill.description?.toLowerCase().includes(needle),
    ) ?? [];
  const selected = listing?.skills.filter((skill) => chosen.has(skill.folder)) ?? [];
  const scripts = selected.reduce((sum, skill) => sum + skill.runnable.length, 0);
  const toggle = <T,>(set: ReadonlySet<T>, value: T, on: boolean): ReadonlySet<T> => {
    const next = new Set(set);
    if (on) next.add(value);
    else next.delete(value);
    return next;
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Add from a repository</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Installs the skills you choose, as they are in the repository now. T3 Code remembers
              where they came from, so they can be updated and undone. Agents will follow their
              instructions and run their files, so add only what you trust.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-3 text-sm">
            <form className="flex gap-2" onSubmit={(event) => void look(event)}>
              <Input
                nativeInput
                autoFocus
                aria-label={gt`Repository`}
                placeholder="owner/repo"
                value={repository}
                onChange={(event) => {
                  setRepository(event.target.value);
                  setError(null);
                }}
              />
              <Button type="submit" variant="outline" disabled={busy || repository.trim() === ""}>
                {busy && listing === null ? <Spinner size="sm" tone="muted" /> : null}
                <T>Look</T>
              </Button>
            </form>
            {error === null ? null : (
              <p role="alert" className="text-xs text-destructive-foreground">
                {error}
              </p>
            )}
            {listing === null ? null : listing.skills.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {gt`${{ repo: listing.repo }} has no skills.`}
              </p>
            ) : (
              <>
                {listing.skills.length > SEARCHABLE ? (
                  <Input
                    nativeInput
                    aria-label={gt`Search this repository`}
                    placeholder={gt`Search this repository`}
                    value={filter}
                    onChange={(event) => setFilter(event.target.value)}
                  />
                ) : null}
                <ul className="max-h-64 space-y-1 overflow-auto">
                  {shown.map((skill) => (
                    <li key={skill.folder}>
                      <label className="flex items-start gap-2 rounded-md px-1 py-1 hover:bg-muted/50">
                        <Checkbox
                          className="mt-0.5"
                          checked={chosen.has(skill.folder)}
                          disabled={skill.installed}
                          onCheckedChange={(checked) =>
                            setChosen(toggle(chosen, skill.folder, checked === true))
                          }
                        />
                        <span className="min-w-0 flex-1">
                          <span className="font-medium">{skill.name}</span>
                          {skill.installed ? (
                            <Badge variant="outline" size="sm" className="ms-2">
                              <T>Installed</T>
                            </Badge>
                          ) : null}
                          {skill.runnable.length > 0 ? (
                            <Badge variant="warning" size="sm" className="ms-2">
                              <T>Can run files</T>
                            </Badge>
                          ) : null}
                          {skill.description === undefined ? null : (
                            <span className="line-clamp-2 block text-xs text-muted-foreground">
                              {skill.description}
                            </span>
                          )}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
                {listing.truncated ? (
                  <p className="text-xs text-muted-foreground">
                    <T>Only the first skills are listed.</T>
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  <span className="text-xs text-muted-foreground">
                    <T>For</T>
                  </span>
                  {agents.map((agent) => (
                    <label key={agent.driver} className="flex items-center gap-1.5 text-xs">
                      <Checkbox
                        checked={drivers.has(agent.driver)}
                        onCheckedChange={(checked) =>
                          setDrivers(toggle(drivers, agent.driver, checked === true))
                        }
                      />
                      {agent.label}
                    </label>
                  ))}
                </div>
                {scripts > 0 ? (
                  <p className="text-xs text-warning-foreground">
                    {gt`${{ count: scripts }} of the files in your choice can be run.`}
                  </p>
                ) : null}
              </>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" type="button" />}>
            <T>Close</T>
          </DialogClose>
          <Button
            disabled={busy || chosen.size === 0 || drivers.size === 0}
            onClick={() => void install()}
          >
            {busy && listing !== null ? <Spinner size="sm" tone="muted" /> : null}
            {gt`Add (${{ count: chosen.size }})`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
