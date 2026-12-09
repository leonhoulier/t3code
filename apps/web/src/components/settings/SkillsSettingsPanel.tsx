import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type SkillBinEntry,
  type SkillLibraryFindSourcesResult,
  type SkillSummary,
} from "@t3tools/contracts";
import { mergeProjectDisabledSkills } from "@t3tools/shared/projectSettings";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useContext, useState, type FormEvent, type ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useManagedPolicy } from "../../state/managedPolicy";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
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
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { DeviceTable, useDeviceLists, useOtherDevices, useSkillCopy } from "./SkillDevices";
import { AddFromRepositoryDialog } from "./SkillRepository";
import { useSkillUpdate } from "./SkillUpdates";
import { SkillPage } from "./SkillPage";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  filterSkills,
  groupSkills,
  canUpdateHere,
  namesToSwitchOff,
  settledHistory,
  sortByUsage,
  trimCandidates,
  usageBySkill,
  type SkillFilter,
  type SkillUpdateState,
} from "./skillsSettings.logic";
import {
  PAGE_SIZE,
  SkillGroupRows,
  SkillRows,
  SkillTable,
  UnusedSkills,
  type SkillTableContext,
  type SourceTarget,
} from "./SkillsTable";
import { useSkillActions } from "./useSkillActions";

/** Settings → Skills: the environment's skills, which agents read each, and where copies differ. */
export function SkillsSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="skills" title={gt`Skills`}>
          {null}
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return <SkillAccess key={environment.environmentId} environmentId={environment.environmentId} />;
}

/** Listing the folders needs the same permission as changing them. */
function SkillAccess({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const canManage = useAtomValue(serverEnvironment.skillLibraryLink.permissionAtom(environmentId));
  if (canManage) return <SkillList environmentId={environmentId} />;
  return (
    <SettingsPageContainer>
      <SettingsSection id="skills" title={gt`Skills`}>
        <SettingsRow
          title={<T>This connection lacks permission to manage skills on this environment.</T>}
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function SkillList({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const query = useEnvironmentQuery(
    serverEnvironment.skillLibrary({ environmentId, input: {} }),
    m,
  );
  const usageQuery = useEnvironmentQuery(
    serverEnvironment.skillLibraryUsage({ environmentId, input: {} }),
    m,
  );
  const binQuery = useEnvironmentQuery(
    serverEnvironment.skillLibraryBin({ environmentId, input: {} }),
    m,
  );
  const checkUpdates = useAtomCommand(serverEnvironment.skillLibraryCheckUpdates, {
    reportFailure: false,
  });
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<SkillFilter>("all");
  const [grouped, setGrouped] = useState(false);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [updates, setUpdates] = useState<ReadonlyMap<string, SkillUpdateState> | null>(null);
  const [checking, setChecking] = useState(false);
  const [finding, setFinding] = useState(false);
  const [adding, setAdding] = useState(false);
  const setSource = useAtomCommand(serverEnvironment.skillLibrarySetSource, {
    reportFailure: false,
  });
  const [showRemoved, setShowRemoved] = useState(false);
  const [sourceTarget, setSourceTarget] = useState<SourceTarget | null>(null);
  const registry = useContext(RegistryContext);
  const others = useOtherDevices(environmentId);
  const refresh = () => {
    query.refresh();
    usageQuery.refresh();
    binQuery.refresh();
    for (const device of others) {
      registry.refresh(
        serverEnvironment.skillLibrary({ environmentId: device.environmentId, input: {} }),
      );
    }
  };
  const { scope, environment } = useSettingsScope();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const policy = useManagedPolicy(environmentId);
  // With a project picked, the switches are that project's own.
  const projectIds =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members
          .filter((member) => member.environmentId === environmentId)
          .map((member) => member.id)
      : null;
  const disabled =
    settings === null
      ? []
      : projectIds === null
        ? [settings.disabledSkills]
        : projectIds.map((id) =>
            mergeProjectDisabledSkills(
              settings.disabledSkills,
              settings.projectSettingsOverrides[id]?.disabledSkills,
            ),
          );
  const switchesBlocked =
    settings === null
      ? gt`Reading this environment's settings`
      : !canWriteSettings
        ? gt`This connection lacks permission to change settings on the selected environment.`
        : policy?.lockedSettings.includes("disabledSkills")
          ? gt`Managed by ${{ organization: policy.organization }}.`
          : projectIds?.length === 0
            ? gt`This project isn't on this environment.`
            : undefined;
  const actions = useSkillActions(environmentId, projectIds, refresh);
  const [reading, setReading] = useState<string | null>(null);
  const [acrossDevices, setAcrossDevices] = useState(false);
  const here = { environmentId, label: environment?.label ?? gt`This device` };
  const showDevices = acrossDevices && others.length > 0;
  const deviceLists = useDeviceLists([here, ...others]);
  const copy = useSkillCopy(refresh);
  const update = useSkillUpdate(environmentId, (current) => {
    const mark = (states: ReadonlyArray<readonly [string, SkillUpdateState]>) => {
      setUpdates((checked) => (checked === null ? null : new Map([...checked, ...states])));
      refresh();
    };
    const before = current.flatMap((name) => {
      const state = updates?.get(name);
      return state === undefined ? [] : [[name, state] as const];
    });
    mark(current.map((name) => [name, "current"] as const));
    return () => mark(before);
  });
  const data = query.data;
  const agents = data?.agents ?? [];
  const usage = usageBySkill(usageQuery.data);
  const filterLabels: Partial<Record<SkillFilter, string>> = {
    all: gt`All skills`,
    off: gt`Turned off`,
    ...(updates === null ? {} : { outdated: gt`Has updates` }),
    missing: gt`Missing from an agent`,
    every: gt`In every agent`,
    differ: gt`Copies differ`,
    ...Object.fromEntries(
      agents.map((agent) => [`only:${agent.driver}`, gt`Only in ${{ agent: agent.label }}`]),
    ),
  };

  // Until usage is read the list stays by name, so it only reorders once.
  const items =
    usageQuery.data === null ? (data?.skills ?? []) : sortByUsage(data?.skills ?? [], usage);
  const shown =
    data === null
      ? []
      : filterSkills(items, agents, filter, search, updates ?? new Map(), disabled);
  const idle =
    switchesBlocked === undefined
      ? trimCandidates(items, agents, usageQuery.data, disabled, nowMs)
      : [];
  const table: SkillTableContext = {
    environmentId,
    agents,
    usage: usageQuery.data === null ? null : usage,
    updates,
    nowMs,
    disabled,
    switchesBlocked,
    actions,
    onRead: (skill) => {
      // A thread may have edited it since it was last read.
      registry.refresh(
        serverEnvironment.skillLibraryDocuments({ environmentId, input: { name: skill.name } }),
      );
      setReading(skill.name);
    },
    // A device whose skills couldn't be read has nowhere to copy to.
    devices: deviceLists.slice(1).filter((device) => device.list !== null),
    onCopy: (skill, device) => {
      const target = deviceLists.find((entry) => entry.environmentId === device.environmentId);
      if (target !== undefined) void copy.start(skill, here, target);
    },
    onSetSource: setSourceTarget,
    onUpdate: (skills) => void update.start(skills),
    onSetMine: (skill, mine) => void setMine(skill, mine),
    onChanged: refresh,
  };
  const updatable = items.filter((skill) => canUpdateHere(skill, updates?.get(skill.name)));
  const searching = search.trim() !== "";
  const { groups, loose } = grouped
    ? groupSkills(shown, items, usage)
    : { groups: [], loose: shown };
  // Without any history, nothing can be told apart as unused.
  const split = (usageQuery.data?.history.length ?? 0) > 0;
  const used = split ? loose.filter((skill) => usage.has(skill.name)) : loose;
  const unused = split ? loose.filter((skill) => !usage.has(skill.name)) : [];

  const setMine = async (skill: SkillSummary, mine: boolean) => {
    const result = await setSource({
      environmentId,
      input: { names: [skill.name], url: "", mine },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't change ${{ skill: skill.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    setUpdates(null);
    setFilter("all");
    refresh();
  };

  const check = async () => {
    setChecking(true);
    const result = await checkUpdates({ environmentId, input: {} });
    setChecking(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't check for updates`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    const states = new Map(result.value.results.map((entry) => [entry.name, entry.state]));
    setUpdates(states);
    const count = (state: SkillUpdateState) =>
      result.value.results.filter((entry) => entry.state === state).length;
    toastManager.add({
      type: "info",
      title:
        states.size === 0
          ? gt`No skill names a source to check`
          : gt`${{ count: count("behind") + count("differs") }} of ${{ total: states.size }} have updates`,
      description:
        states.size === 0
          ? gt`Set one from a skill's menu.`
          : count("unreachable") > 0
            ? gt`${{ count: count("unreachable") }} couldn't be reached.`
            : undefined,
    });
  };

  const day = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" });
  const history = (usageQuery.data?.history ?? [])
    .map((entry) => {
      const agent = agents.find((candidate) => candidate.driver === entry.driver)?.label;
      const since = day.format(new Date(entry.since));
      return entry.estimated
        ? gt`${{ agent }} since ${{ since }} (estimated from the skill files it opens)`
        : gt`${{ agent }} since ${{ since }}`;
    })
    .join(", ");
  // Every history Trim goes by reaches back at least this far.
  const recordedSince = settledHistory(usageQuery.data, nowMs)
    .map((entry) => entry.since)
    .toSorted()
    .at(-1);
  const trim = () => {
    if (recordedSince === undefined) return;
    void actions.trim(idle, namesToSwitchOff(idle, items), day.format(new Date(recordedSince)));
  };
  const usageNote =
    history === ""
      ? gt`No session history found, so skills are listed by name.`
      : gt`Most used first, counted from session history: ${{ history }}.`;
  const status: ReactNode =
    usageQuery.data !== null ? (
      history === "" ? (
        usageNote
      ) : undefined
    ) : usageQuery.error === null ? (
      <span className="inline-flex items-center gap-2" role="status">
        <Spinner size="sm" tone="muted" />
        <T>Reading session history to sort by use. The first time can take a few minutes.</T>
      </span>
    ) : (
      gt`Couldn't read session history, so skills are listed by name.`
    );
  const removed = binQuery.data ?? [];

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="skills"
        title={gt`Skills`}
        description={
          projectIds === null ? (
            <T>
              Add links a skill into an agent's folder. The switch hides it from Claude, Codex and
              OpenCode sessions started from T3 Code, without editing their files.
            </T>
          ) : (
            <T>
              The switches here are for <Var>{scope.label}</Var> only. They hide skills from Claude,
              Codex and OpenCode sessions started from T3 Code.
            </T>
          )
        }
        headerAction={
          <div className="flex flex-wrap justify-end gap-2">
            {removed.length > 0 ? (
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={showRemoved}
                onClick={() => setShowRemoved(!showRemoved)}
              >
                {gt`Removed (${{ count: removed.length }})`}
              </Button>
            ) : null}
            {idle.length > 0 && recordedSince !== undefined ? (
              <Button variant="outline" size="sm" onClick={trim}>
                {gt`Trim unused (${{ count: idle.length }})`}
              </Button>
            ) : null}
            <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
              <T>Add from repository</T>
            </Button>
            {updatable.length > 0 ? (
              <Button
                variant="outline"
                size="sm"
                disabled={update.planning}
                onClick={() => void update.start(updatable)}
              >
                {update.planning ? <Spinner size="sm" tone="muted" /> : null}
                {gt`Update (${{ count: updatable.length }})…`}
              </Button>
            ) : null}
            {items.some((skill) => skill.repo === undefined && !skill.mine) ? (
              <Button variant="outline" size="sm" onClick={() => setFinding(true)}>
                <T>Find sources</T>
              </Button>
            ) : null}
            <Button variant="outline" size="sm" disabled={checking} onClick={() => void check()}>
              {checking ? <Spinner size="sm" tone="muted" /> : null}
              <T>Check for updates</T>
            </Button>
            <Button variant="outline" size="sm" disabled={query.isPending} onClick={refresh}>
              <T>Rescan</T>
            </Button>
          </div>
        }
      >
        {data === null ? (
          query.error === null ? (
            <SettingsRow
              title={
                <span className="inline-flex items-center gap-2">
                  <Spinner size="sm" tone="muted" />
                  <T>Reading your skill folders…</T>
                </span>
              }
              role="status"
              aria-busy="true"
            />
          ) : (
            <SettingsRow
              title={<T>Couldn't read your skill folders</T>}
              description={<span role="alert">{query.error}</span>}
            />
          )
        ) : (
          <>
            <SettingsRow
              title={
                showDevices
                  ? gt`${{ count: deviceLists.length }} devices`
                  : gt`${{ shown: shown.length }} of ${{ total: items.length }} skills`
              }
              description={status}
              control={
                <div className="flex flex-wrap gap-2">
                  {others.length > 0 ? (
                    <Select
                      value={showDevices ? "all" : "here"}
                      onValueChange={(value) => {
                        if (value === null) return;
                        setAcrossDevices(value === "all");
                        setLimit(PAGE_SIZE);
                      }}
                    >
                      <SelectTrigger aria-label={gt`Devices`} className="w-auto" size="sm">
                        <SelectValue>
                          {showDevices ? gt`Across devices` : gt`This device`}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value="here">{gt`This device`}</SelectItem>
                        <SelectItem value="all">{gt`Across devices`}</SelectItem>
                      </SelectPopup>
                    </Select>
                  ) : null}
                  <Input
                    aria-label={gt`Search skills`}
                    placeholder={gt`Search skills`}
                    size="sm"
                    className="w-32"
                    value={search}
                    onChange={(event) => {
                      setSearch(event.target.value);
                      setLimit(PAGE_SIZE);
                    }}
                  />
                  {showDevices ? null : (
                    <>
                      <Select
                        value={filter}
                        onValueChange={(value) => {
                          if (value === null) return;
                          setFilter(value as SkillFilter);
                          setLimit(PAGE_SIZE);
                        }}
                      >
                        <SelectTrigger aria-label={gt`Show`} className="w-auto min-w-28" size="sm">
                          <SelectValue>{filterLabels[filter]}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {Object.entries(filterLabels).map(([value, label]) => (
                            <SelectItem key={value} value={value}>
                              {label}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                      <Select
                        value={grouped ? "source" : "none"}
                        onValueChange={(value) => {
                          if (value === null) return;
                          setGrouped(value === "source");
                          setLimit(PAGE_SIZE);
                        }}
                      >
                        <SelectTrigger
                          aria-label={gt`Group by`}
                          className="w-auto min-w-28"
                          size="sm"
                        >
                          <SelectValue>{grouped ? gt`By source` : gt`Not grouped`}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="none">{gt`Not grouped`}</SelectItem>
                          <SelectItem value="source">{gt`By source`}</SelectItem>
                        </SelectPopup>
                      </Select>
                    </>
                  )}
                </div>
              }
            />
            {showDevices ? (
              <DeviceTable
                devices={deviceLists}
                search={search}
                limit={limit}
                onMore={() => setLimit(limit + PAGE_SIZE)}
                onCopy={(skill, from, to) => void copy.start(skill, from, to)}
              />
            ) : (
              <SkillTable agents={agents} usageNote={usageNote}>
                {groups.map((group) => (
                  <SkillGroupRows
                    // Starting or ending a search forgets what was opened or closed by hand.
                    key={`${group.id}:${searching}`}
                    group={group}
                    // A search is looking for particular skills, so show them.
                    openByDefault={searching}
                    table={table}
                  />
                ))}
                <SkillRows items={used} limit={limit} onMore={setLimit} table={table} />
                {unused.length === 0 ? null : (
                  <UnusedSkills
                    key={`${filter}:${searching}`}
                    items={unused}
                    // Narrowing the list is asking for these too.
                    openByDefault={
                      searching || filter !== "all" || used.length + groups.length === 0
                    }
                    table={table}
                  />
                )}
              </SkillTable>
            )}
          </>
        )}
      </SettingsSection>
      {showRemoved && removed.length > 0 ? (
        <RemovedSkills entries={removed} nowMs={nowMs} onRestore={actions.restore} />
      ) : null}
      <SkillPage
        environmentId={environmentId}
        skill={data?.skills.find((skill) => skill.name === reading) ?? null}
        onClose={() => setReading(null)}
        onImprove={(skill) => void actions.improve(skill)}
        onSave={actions.save}
      />
      {copy.dialog}
      {update.dialog}
      {adding ? (
        <AddFromRepositoryDialog
          environmentId={environmentId}
          agents={agents}
          onClose={() => setAdding(false)}
          onAdded={() => {
            // The list gained skills, and what was checked says nothing about them.
            setUpdates(null);
            refresh();
          }}
        />
      ) : null}
      {finding ? (
        <FindSourcesDialog
          environmentId={environmentId}
          onClose={() => setFinding(false)}
          onFound={(found) => {
            // A search says how what it found stands, so show that at once.
            setUpdates(
              new Map([
                ...(updates ?? []),
                ...found.map((item) => [item.name, item.state] as const),
              ]),
            );
            refresh();
          }}
        />
      ) : null}
      <SourceDialog
        key={sourceTarget?.names.join("/") ?? ""}
        environmentId={environmentId}
        target={sourceTarget}
        onClose={() => setSourceTarget(null)}
        onSaved={() => {
          // What was checked against the old source no longer says anything.
          setUpdates(null);
          setFilter("all");
          refresh();
        }}
      />
    </SettingsPageContainer>
  );
}

function RemovedSkills({
  entries,
  nowMs,
  onRestore,
}: {
  readonly entries: ReadonlyArray<SkillBinEntry>;
  readonly nowMs: number;
  readonly onRestore: (id: string) => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <SettingsSection
      title={gt`Removed skills`}
      description={
        <T>Kept in T3 Code's data folder on this environment until you put them back.</T>
      }
    >
      {entries.map((entry) => (
        <SettingsRow
          key={entry.id}
          title={
            entry.names.length > 4
              ? gt`${{ names: entry.names.slice(0, 4).join(", ") }} and ${{ count: entry.names.length - 4 }} more`
              : entry.names.join(", ")
          }
          description={formatRelativeTimeLabel(entry.removedAt, nowMs, m)}
          control={
            <Button variant="outline" size="sm" onClick={() => void onRestore(entry.id)}>
              <T>Put back</T>
            </Button>
          }
        />
      ))}
    </SettingsSection>
  );
}

function FindSourcesDialog({
  environmentId,
  onClose,
  onFound,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
  readonly onFound: (found: SkillLibraryFindSourcesResult["found"]) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const findSources = useAtomCommand(serverEnvironment.skillLibraryFindSources, {
    reportFailure: false,
  });
  const [repository, setRepository] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const find = async (event: FormEvent) => {
    event.preventDefault();
    setSearching(true);
    setError(null);
    const named = repository.trim();
    const result = await findSources({
      environmentId,
      input: named === "" ? {} : { repository: named },
    });
    setSearching(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    const { found, remaining, unreachable } = result.value;
    onFound(found);
    toastManager.add({
      type: unreachable.length > 0 && found.length === 0 ? "warning" : "success",
      title: gt`Found a source for ${{ count: found.length }} skills`,
      description: [
        remaining === 0 ? "" : gt`${{ count: remaining }} still have none.`,
        unreachable.length === 0
          ? ""
          : gt`Couldn't read ${{ repositories: unreachable.join(", ") }}.`,
      ]
        .filter(Boolean)
        .join(" "),
    });
    // Another repository is often next.
    if (named === "") onClose();
    else setRepository("");
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup>
        <form className="flex min-h-0 flex-col" onSubmit={(event) => void find(event)}>
          <DialogHeader>
            <DialogTitle>
              <T>Find sources</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                T3 Code looks for your skills' files in a repository and records which version each
                one is. Name one, or leave this empty to try the repositories this environment
                already points to. No skill file is changed.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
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
            {error === null ? null : (
              <p role="alert" className="pt-2 text-xs text-destructive-foreground">
                {error}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" type="button" />}>
              <T>Close</T>
            </DialogClose>
            <Button type="submit" disabled={searching}>
              {searching ? <Spinner size="sm" tone="muted" /> : null}
              <T>Find</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function SourceDialog({
  environmentId,
  target,
  onClose,
  onSaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly target: SourceTarget | null;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const setSource = useAtomCommand(serverEnvironment.skillLibrarySetSource, {
    reportFailure: false,
  });
  const [url, setUrl] = useState(target?.current ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (target === null) return;
    setSaving(true);
    const result = await setSource({
      environmentId,
      input: { names: target.names as [string, ...Array<string>], url },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    onClose();
    onSaved();
  };
  return (
    <Dialog open={target !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup>
        <form className="flex min-h-0 flex-col" onSubmit={(event) => void save(event)}>
          <DialogHeader>
            <DialogTitle>
              <T>Where did it come from?</T>
            </DialogTitle>
            <DialogDescription>
              {target?.names.length === 1
                ? gt`The repository ${{ skill: target.names[0] }} came from: owner/repo, or an https or ssh address. Leave it empty to forget it.`
                : gt`The repository these ${{ count: target?.names.length ?? 0 }} skills came from: owner/repo, or an https or ssh address. Leave it empty to forget it.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Input
              nativeInput
              autoFocus
              aria-label={gt`Repository`}
              placeholder="owner/repo"
              value={url}
              onChange={(event) => {
                setUrl(event.target.value);
                setError(null);
              }}
            />
            {error === null ? null : (
              <p role="alert" className="pt-2 text-xs text-destructive-foreground">
                {error}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" type="button" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button type="submit" disabled={saving}>
              <T>Save</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
