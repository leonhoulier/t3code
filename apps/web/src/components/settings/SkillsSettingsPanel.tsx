import type { EnvironmentId, SkillCopy, SkillLibraryAgent, SkillSummary } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { ensureLocalApi } from "../../localApi";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  agentsAlsoReading,
  agentsLosing,
  distinctSources,
  filterSkills,
  groupSkills,
  skillVersions,
  type SkillFilter,
  type SkillGroup,
} from "./skillsSettings.logic";

const PAGE_SIZE = 50;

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
  const query = useEnvironmentQuery(
    serverEnvironment.skillLibrary({ environmentId, input: {} }),
    useMessages(),
  );
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<SkillFilter>("all");
  const [grouped, setGrouped] = useState(true);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const data = query.data;
  const agents = data?.agents ?? [];
  const filterLabels: Record<SkillFilter, string> = {
    all: gt`All skills`,
    missing: gt`Missing from an agent`,
    every: gt`In every agent`,
    differ: gt`Copies differ`,
    ...Object.fromEntries(
      agents.map((agent) => [`only:${agent.driver}`, gt`Only in ${{ agent: agent.label }}`]),
    ),
  };

  const items = data?.skills ?? [];
  const shown = data === null ? [] : filterSkills(items, agents, filter, search);
  const row = (skill: SkillSummary) => (
    <SkillRow
      key={skill.name}
      environmentId={environmentId}
      skill={skill}
      agents={agents}
      onChanged={query.refresh}
    />
  );

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="skills"
        title={gt`Skills`}
        description={
          <T>
            Skills in your agents' home folders. Adding one to an agent creates a link and never
            replaces a file.
          </T>
        }
        headerAction={
          <Button variant="outline" size="sm" disabled={query.isPending} onClick={query.refresh}>
            <T>Rescan</T>
          </Button>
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
              title={gt`${{ shown: shown.length }} of ${{ total: items.length }} skills`}
              control={
                <div className="flex flex-wrap gap-2">
                  <Input
                    aria-label={gt`Search skills`}
                    placeholder={gt`Search skills`}
                    size="sm"
                    className="w-40"
                    value={search}
                    onChange={(event) => {
                      setSearch(event.target.value);
                      setLimit(PAGE_SIZE);
                    }}
                  />
                  <Select
                    value={filter}
                    onValueChange={(value) => {
                      if (value === null) return;
                      setFilter(value as SkillFilter);
                      setLimit(PAGE_SIZE);
                    }}
                  >
                    <SelectTrigger aria-label={gt`Show`} className="w-auto min-w-40" size="sm">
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
                    <SelectTrigger aria-label={gt`Group by`} className="w-auto min-w-32" size="sm">
                      <SelectValue>{grouped ? gt`By source` : gt`Not grouped`}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="source">{gt`By source`}</SelectItem>
                      <SelectItem value="none">{gt`Not grouped`}</SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
              }
            />
            {grouped ? (
              groupSkills(shown, items).map((group) => (
                <SkillGroupRows
                  // Starting or ending a search forgets what was opened or closed by hand.
                  key={`${group.id}:${search.trim() !== ""}`}
                  group={group}
                  agents={agents}
                  // A search is looking for particular skills, so show them.
                  openByDefault={search.trim() !== ""}
                  row={row}
                />
              ))
            ) : (
              <SkillPage items={shown} limit={limit} onMore={setLimit} row={row} />
            )}
          </>
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function SkillPage({
  items,
  limit,
  onMore,
  row,
}: {
  readonly items: ReadonlyArray<SkillSummary>;
  readonly limit: number;
  readonly onMore: (limit: number) => void;
  readonly row: (skill: SkillSummary) => ReactNode;
}) {
  const gt = useGT();
  return (
    <>
      {items.slice(0, limit).map(row)}
      {items.length > limit ? (
        <SettingsRow
          title={gt`${{ hidden: items.length - limit }} more`}
          control={
            <Button variant="outline" size="sm" onClick={() => onMore(limit + PAGE_SIZE)}>
              <T>Show more</T>
            </Button>
          }
        />
      ) : null}
    </>
  );
}

function SkillGroupRows({
  group,
  agents,
  openByDefault,
  row,
}: {
  readonly group: SkillGroup;
  readonly agents: ReadonlyArray<SkillLibraryAgent>;
  readonly openByDefault: boolean;
  readonly row: (skill: SkillSummary) => ReactNode;
}) {
  const gt = useGT();
  const [toggled, setToggled] = useState<boolean | null>(null);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const open = toggled ?? openByDefault;
  const title =
    group.kind === "family"
      ? `${group.label}-…`
      : group.kind === "other"
        ? gt`Everything else`
        : group.label;
  const authors = group.authors.join(", ");
  const origin = {
    repo: gt`Repository`,
    author: gt`Author`,
    family: authors ? gt`Grouped by name · some by ${{ authors }}` : gt`Grouped by name`,
    other: gt`No repository or author found`,
  }[group.kind];
  const coverage = agents
    .map((agent) => {
      const count = group.items.filter((item) =>
        item.readBy.some((reader) => reader.driver === agent.driver),
      ).length;
      return `${agent.label} ${count}`;
    })
    .join(" · ");
  return (
    <>
      <SettingsRow
        title={
          <button
            type="button"
            aria-expanded={open}
            className="inline-flex items-center gap-2 font-semibold"
            onClick={() => setToggled(!open)}
          >
            {open ? (
              <ChevronDownIcon className="size-4" />
            ) : (
              <ChevronRightIcon className="size-4" />
            )}
            {title}
            <Badge variant="outline" size="sm">
              {group.items.length}
            </Badge>
          </button>
        }
        description={origin}
        control={<span className="text-xs text-muted-foreground">{coverage}</span>}
      />
      {open ? <SkillPage items={group.items} limit={limit} onMore={setLimit} row={row} /> : null}
    </>
  );
}

function SkillRow({
  environmentId,
  skill,
  agents,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly skill: SkillSummary;
  readonly agents: ReadonlyArray<SkillLibraryAgent>;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const link = useAtomCommand(serverEnvironment.skillLibraryLink, { reportFailure: false });
  const unlink = useAtomCommand(serverEnvironment.skillLibraryUnlink, { reportFailure: false });
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const versions = skillVersions(skill);
  const sources = distinctSources(skill);
  const otherNames = [...new Set(skill.copies.map((copy) => copy.name))]
    .filter((name) => name !== skill.name)
    .join(", ");
  const label = (agent: SkillLibraryAgent) => {
    const reader = skill.readBy.find((entry) => entry.driver === agent.driver);
    const plugin = reader?.elsewhere?.plugin;
    if (reader === undefined) return agent.label;
    if (reader.folders > 1) {
      return gt`${{ agent: agent.label }} (${{ count: reader.folders }} copies)`;
    }
    if (reader.folders === 1) return agent.label;
    if (plugin !== undefined) return gt`${{ agent: agent.label }} (${{ plugin }} plugin)`;
    return reader.elsewhere ? gt`${{ agent: agent.label }} (its own copy)` : agent.label;
  };
  const reading = agents.filter((agent) =>
    skill.readBy.some((entry) => entry.driver === agent.driver),
  );
  const missing = agents.filter((agent) => !reading.includes(agent));
  const versionName = (copy: SkillCopy) => {
    if (copy.version === undefined) return gt`not compared`;
    return versions.size > 1 ? gt`version ${{ letter: versions.get(copy.version) ?? "?" }}` : "";
  };

  const run = async (
    failure: string,
    command: () => ReturnType<typeof link> | ReturnType<typeof unlink>,
  ) => {
    setBusy(true);
    const result = await command();
    setBusy(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: failure,
        description: formatEnvironmentQueryError(result.cause, m),
      });
    }
    onChanged();
  };
  const remove = async (copy: SkillCopy) => {
    const losing = agentsLosing(skill, copy, agents)
      .map((agent) => agent.label)
      .join(", ");
    const confirmed = await ensureLocalApi().dialogs.confirm(
      losing === ""
        ? gt`Remove the link at ${{ path: copy.path }}? The skill's files are kept.`
        : gt`Remove the link at ${{ path: copy.path }}? This removes the skill from ${{ agents: losing }}. Its files are kept.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    await run(gt`Couldn't remove the link`, () =>
      unlink({ environmentId, input: { name: copy.name, path: copy.path } }),
    );
  };
  const linkHint = (agent: SkillLibraryAgent) => {
    const others = agentsAlsoReading(agent, missing)
      .map((other) => other.label)
      .join(", ");
    return others === ""
      ? gt`Adds a link in ${{ folder: agent.linkFolder }}`
      : gt`Adds a link in ${{ folder: agent.linkFolder }}, which also adds it to ${{ agents: others }}`;
  };
  const add = (agent: SkillLibraryAgent, source: SkillCopy) =>
    run(gt`Couldn't add ${{ skill: source.name }} to ${{ agent: agent.label }}`, () =>
      link({
        environmentId,
        input: { name: source.name, driver: agent.driver, from: source.path },
      }),
    );

  return (
    <SettingsRow
      title={
        <span className="inline-flex flex-wrap items-center gap-2">
          {skill.name}
          {versions.size > 1 ? (
            <Badge variant="warning" size="sm">
              {gt`${{ count: versions.size }} versions`}
            </Badge>
          ) : skill.copies.some((copy) => copy.version === undefined) ? (
            <Badge variant="outline" size="sm">
              <T>Not compared</T>
            </Badge>
          ) : null}
        </span>
      }
      description={skill.description}
      status={
        <span>
          {reading.length === 0
            ? gt`No enabled agent has it`
            : gt`In ${{ agents: reading.map(label).join(", ") }}`}
          {otherNames ? ` · ${gt`also installed as ${{ names: otherNames }}`}` : ""}
        </span>
      }
      control={
        <div className="flex flex-wrap gap-2">
          {missing.map((agent) =>
            sources.length === 1 ? (
              <Button
                key={agent.driver}
                variant="outline"
                size="sm"
                title={linkHint(agent)}
                disabled={busy}
                onClick={() => void add(agent, sources[0]!)}
              >
                {gt`Add to ${{ agent: agent.label }}`}
              </Button>
            ) : (
              <Menu key={agent.driver}>
                <MenuTrigger
                  render={
                    <Button variant="outline" size="sm" title={linkHint(agent)} disabled={busy} />
                  }
                >
                  {gt`Add to ${{ agent: agent.label }}`}
                  <ChevronDownIcon />
                </MenuTrigger>
                <MenuPopup>
                  {sources.map((source) => (
                    <MenuItem key={source.path} onClick={() => void add(agent, source)}>
                      {[source.path, versionName(source)].filter(Boolean).join(" · ")}
                    </MenuItem>
                  ))}
                </MenuPopup>
              </Menu>
            ),
          )}
          <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
            {gt`Folders (${{ count: skill.copies.length }})`}
          </Button>
        </div>
      }
    >
      {open ? (
        <ul className="space-y-2 pt-2 text-xs text-muted-foreground">
          {skill.copies.map((copy) => (
            <li key={copy.path} className="flex flex-wrap items-center gap-x-2">
              <code className="break-all">{copy.path}</code>
              {copy.linkTarget === undefined ? null : (
                <code className="break-all">→ {copy.linkTarget}</code>
              )}
              <span>{versionName(copy)}</span>
              {copy.removable ? (
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => void remove(copy)}>
                  <T>Remove link</T>
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </SettingsRow>
  );
}
