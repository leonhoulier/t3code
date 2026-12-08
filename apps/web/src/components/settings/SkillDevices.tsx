import type {
  EnvironmentId,
  ProviderDriverKind,
  SkillCopy,
  SkillLibraryExport,
  SkillLibraryList,
  SkillSummary,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { copiesToChooseFrom, skillsAcrossDevices } from "./skillsSettings.logic";

export interface Device {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export interface DeviceList extends Device {
  /** Null until read, or when it couldn't be. */
  readonly list: SkillLibraryList | null;
  readonly failed: boolean;
}

/** The other environments that are connected right now. */
export function useOtherDevices(environmentId: EnvironmentId): ReadonlyArray<Device> {
  const { environments } = useEnvironments();
  return environments.filter(
    (environment) =>
      environment.environmentId !== environmentId && environment.connection.phase === "connected",
  );
}

const deviceListsAtom = Atom.family((key: string) => {
  const ids = JSON.parse(key) as ReadonlyArray<EnvironmentId>;
  return Atom.make((get) =>
    ids.map((environmentId) => get(serverEnvironment.skillLibrary({ environmentId, input: {} }))),
  );
});

export function useDeviceLists(devices: ReadonlyArray<Device>): ReadonlyArray<DeviceList> {
  const results = useAtomValue(
    deviceListsAtom(JSON.stringify(devices.map((device) => device.environmentId))),
  );
  return devices.map(({ environmentId, label }, index) => ({
    environmentId,
    label,
    list: AsyncResult.getOrElse(results[index]!, () => null),
    failed: results[index]!._tag === "Failure",
  }));
}

interface PendingCopy {
  readonly name: string;
  readonly from: Device;
  readonly to: DeviceList;
  readonly sources: ReadonlyArray<SkillCopy>;
  readonly source: SkillCopy;
  readonly exported: SkillLibraryExport;
  readonly readers: ReadonlySet<string>;
}

/** Copies a skill from one device to another, after showing what would be written. */
export function useSkillCopy(onCopied: () => void) {
  const gt = useGT();
  const m = useMessages();
  const options = { reportFailure: false } as const;
  const exportCommand = useAtomCommand(serverEnvironment.skillLibraryExport, options);
  const installCommand = useAtomCommand(serverEnvironment.skillLibraryInstall, options);
  const [pending, setPending] = useState<PendingCopy | null>(null);
  const [driver, setDriver] = useState<ProviderDriverKind | null>(null);
  const [saving, setSaving] = useState(false);

  const read = async (request: Omit<PendingCopy, "exported">): Promise<PendingCopy | undefined> => {
    const result = await exportCommand({
      environmentId: request.from.environmentId,
      input: { name: request.source.name, from: request.source.path },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't read ${{ skill: request.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return undefined;
    }
    return { ...request, exported: result.value };
  };

  const start = async (skill: SkillSummary, from: Device, to: DeviceList) => {
    const sources = copiesToChooseFrom(skill);
    const source = sources[0];
    const agents = to.list?.agents ?? [];
    if (source === undefined) return;
    const readers = new Set<string>(skill.readBy.map((reader) => reader.driver));
    const next = await read({ name: skill.name, from, to, sources, source, readers });
    if (next === undefined) return;
    // The agent that has it here, so it lands in the same kind of folder there.
    setDriver((agents.find((agent) => readers.has(agent.driver)) ?? agents[0])?.driver ?? null);
    setPending(next);
  };

  const agents = pending?.to.list?.agents ?? [];
  const agent = agents.find((candidate) => candidate.driver === driver);

  const confirm = async () => {
    if (pending === null || agent === undefined) return;
    const [first, ...rest] = pending.exported.files;
    if (first === undefined) return;
    setSaving(true);
    const result = await installCommand({
      environmentId: pending.to.environmentId,
      input: { folder: pending.exported.folder, driver: agent.driver, files: [first, ...rest] },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't copy to ${{ device: pending.to.label }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Copied ${{ skill: pending.name }} to ${{ device: pending.to.label }}`,
      description: result.value.path,
    });
    setPending(null);
    onCopied();
  };

  const scripts = pending?.exported.files.filter((file) => file.executable) ?? [];
  const dialog = (
    <Dialog open={pending !== null} onOpenChange={(open) => (open ? undefined : setPending(null))}>
      <DialogPopup>
        {pending === null ? null : (
          <>
            <DialogHeader>
              <DialogTitle>
                {gt`Copy ${{ skill: pending.name }} to ${{ device: pending.to.label }}`}
              </DialogTitle>
              <DialogDescription>
                {gt`From ${{ device: pending.from.label }}. Agents there will be able to follow its instructions and run its files, so copy only what you trust.`}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="space-y-3 text-sm">
                {pending.sources.length > 1 ? (
                  <Select
                    value={pending.source.path}
                    onValueChange={(path) => {
                      const source = pending.sources.find((entry) => entry.path === path);
                      if (source === undefined) return;
                      void read({ ...pending, source }).then((next) => next && setPending(next));
                    }}
                  >
                    <SelectTrigger aria-label={gt`Version to copy`} size="sm">
                      <SelectValue>{pending.source.path}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {pending.sources.map((source) => (
                        <SelectItem key={source.path} value={source.path}>
                          {source.path}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                ) : null}
                <div className="flex items-center gap-2">
                  <T>Install for</T>
                  <Select
                    value={driver}
                    onValueChange={(value) => value !== null && setDriver(value)}
                  >
                    <SelectTrigger
                      aria-label={gt`Install for`}
                      size="sm"
                      className="w-auto min-w-40"
                    >
                      <SelectValue>{agent?.label}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {agents.map((candidate) => (
                        <SelectItem key={candidate.driver} value={candidate.driver}>
                          {candidate.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <p className="text-xs text-muted-foreground">
                  {agent === undefined
                    ? gt`No agent there reads skills.`
                    : gt`Writes ${{ count: pending.exported.files.length }} files to ${{ folder: `${agent.linkFolder}/${pending.exported.folder}` }}. Nothing already there is replaced.`}
                </p>
                <ul className="max-h-40 overflow-auto text-xs text-muted-foreground">
                  {pending.exported.files.map((file) => (
                    <li key={file.path}>
                      <code className="break-all">{file.path}</code>
                      {file.executable ? ` · ${gt`can be run`}` : null}
                    </li>
                  ))}
                </ul>
                {scripts.length > 0 ? (
                  <p className="text-xs text-warning-foreground">
                    {gt`${{ count: scripts.length }} of these can be run.`}
                  </p>
                ) : null}
                {pending.exported.skipped.length > 0 ? (
                  <p className="text-xs text-warning-foreground">
                    {gt`Links are not copied: ${{ paths: pending.exported.skipped.join(", ") }}`}
                  </p>
                ) : null}
              </div>
            </DialogPanel>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" type="button" />}>
                <T>Cancel</T>
              </DialogClose>
              <Button disabled={saving || agent === undefined} onClick={() => void confirm()}>
                <T>Copy</T>
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
  return { start, dialog };
}

/** Which device has which skill, with a way to copy each where it is missing. */
export function DeviceTable({
  devices,
  search,
  limit,
  onMore,
  onCopy,
}: {
  /** This environment first. */
  readonly devices: ReadonlyArray<DeviceList>;
  readonly search: string;
  readonly limit: number;
  readonly onMore: () => void;
  readonly onCopy: (skill: SkillSummary, from: Device, to: DeviceList) => void;
}) {
  const gt = useGT();
  const needle = search.trim().toLowerCase();
  const rows = skillsAcrossDevices(devices.map((device) => device.list?.skills ?? null)).filter(
    (row) =>
      needle === "" ||
      row.name.toLowerCase().includes(needle) ||
      row.description?.toLowerCase().includes(needle),
  );
  const columns = `minmax(9rem,1fr) ${devices.map(() => "minmax(7rem,max-content)").join(" ")}`;
  const row = "col-span-full grid grid-cols-subgrid gap-x-3 border-t border-border/50 px-4 py-2";
  return (
    <div className="overflow-x-auto">
      <div className="grid" style={{ gridTemplateColumns: columns }}>
        <div className={cn(row, "text-xs text-muted-foreground")}>
          <span>
            <T context="table column heading for skill name">Skill</T>
          </span>
          {devices.map((device) => (
            <span key={device.environmentId} className="justify-self-center">
              {device.label}
              {device.failed ? ` · ${gt`couldn't read`}` : null}
            </span>
          ))}
        </div>
        {rows.slice(0, limit).map((entry) => {
          const holder = entry.on.findIndex((skill) => skill);
          return (
            <div key={entry.name} className={cn(row, "items-center text-sm")}>
              <span className="truncate">{entry.name}</span>
              {devices.map((device, index) => {
                const skill = entry.on[index];
                return (
                  <span key={device.environmentId} className="justify-self-center">
                    {skill ? (
                      <>
                        <CheckIcon aria-hidden className="size-3.5" />
                        <span className="sr-only">{gt`${{ device: device.label }} has it`}</span>
                      </>
                    ) : skill === null ? (
                      "…"
                    ) : (
                      <Button
                        variant="ghost"
                        size="xs"
                        aria-label={gt`Copy ${{ skill: entry.name }} to ${{ device: device.label }}`}
                        onClick={() => onCopy(entry.on[holder]!, devices[holder]!, devices[index]!)}
                      >
                        <T context="button that copies a skill to a device">Copy here</T>
                      </Button>
                    )}
                  </span>
                );
              })}
            </div>
          );
        })}
        {rows.length > limit ? (
          <div className="col-span-full flex items-center justify-between border-t border-border/50 px-4 py-2 text-xs text-muted-foreground">
            <span>{gt`${{ hidden: rows.length - limit }} more`}</span>
            <Button variant="outline" size="sm" onClick={onMore}>
              <T>Show more</T>
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
