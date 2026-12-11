import type { EnvironmentId, SkillCopy, SkillLibraryAgent, SkillSummary } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisIcon,
  EyeOffIcon,
  TriangleAlertIcon,
  InfoIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { ensureLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipProvider, SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  agentsAlsoReading,
  agentsLosing,
  agentState,
  copiesToChooseFrom,
  skillSwitch,
  skillVersions,
  switchReaches,
  type SkillGroup,
  type SkillSwitch,
  canUpdateHere,
  hasUpdate,
  type SkillUpdateState,
  type SkillUseTotal,
} from "./skillsSettings.logic";
import type { Device } from "./SkillDevices";
import type { SkillActions } from "./useSkillActions";

export const PAGE_SIZE = 50;

/** The names whose source is being set, and what it is now. */
export interface SourceTarget {
  readonly names: ReadonlyArray<string>;
  readonly current: string;
}

/** What every row of the table shares. */
export interface SkillTableContext {
  readonly environmentId: EnvironmentId;
  readonly agents: ReadonlyArray<SkillLibraryAgent>;
  /** Null until session history has been read. */
  readonly usage: ReadonlyMap<string, SkillUseTotal> | null;
  readonly updates: ReadonlyMap<string, SkillUpdateState> | null;
  readonly nowMs: number;
  /** The names switched off in each place being edited. */
  readonly disabled: ReadonlyArray<ReadonlyArray<string>>;
  /** Why the switches can't be used here, if they can't. */
  readonly switchesBlocked: string | undefined;
  readonly actions: SkillActions;
  readonly onRead: (skill: SkillSummary) => void;
  /** Other connected devices a skill can be copied to. */
  readonly devices: ReadonlyArray<Device>;
  readonly onCopy: (skill: SkillSummary, device: Device) => void;
  readonly onSetSource: (target: SourceTarget) => void;
  /** Shows what updating these from their source would write, then writes it. */
  readonly onUpdate: (skills: ReadonlyArray<SkillSummary>) => void;
  /** Marks a skill as the user's own, or takes that back. */
  readonly onSetMine: (skill: SkillSummary, mine: boolean) => void;
  readonly onChanged: () => void;
}

// Wide enough, every row shares the table's columns; narrower, a row stacks and wraps.
const FULL_WIDTH = "w-full @min-[42rem]/skills-table:col-span-full";
const SUBGRID =
  "gap-x-3 px-4 @min-[42rem]/skills-table:col-span-full @min-[42rem]/skills-table:grid-cols-subgrid";
const ROW = `flex flex-wrap items-center gap-y-1 border-t border-border/50 py-2 @min-[42rem]/skills-table:grid ${SUBGRID}`;
// Narrow, the name, uses and menu share the first line and the rest follow.
const CELL = {
  name: "order-1 min-w-0 flex-1 @min-[42rem]/skills-table:order-none",
  uses: "order-2 text-xs whitespace-nowrap tabular-nums text-muted-foreground @min-[42rem]/skills-table:order-none @min-[42rem]/skills-table:justify-self-end",
  on: "order-3 flex items-center @min-[42rem]/skills-table:order-none",
  menu: "order-4 @min-[42rem]/skills-table:order-none",
  blurb: "order-5 flex w-full min-w-0 items-center gap-2 @min-[42rem]/skills-table:order-none",
  agent:
    "order-6 flex items-center gap-1.5 @min-[42rem]/skills-table:order-none @min-[42rem]/skills-table:justify-self-center",
};

/** The skills the user can set a source for: their own files name none. */
const sourceTargetFor = (skills: ReadonlyArray<SkillSummary>): SourceTarget | null => {
  const open = skills.filter((skill) => skill.repo === undefined || skill.sourceUrl !== undefined);
  if (open.length === 0) return null;
  const urls = new Set(open.map((skill) => skill.sourceUrl ?? ""));
  return { names: open.map((skill) => skill.name), current: urls.size === 1 ? [...urls][0]! : "" };
};

function AgentIcon({ agent }: { readonly agent: SkillLibraryAgent }) {
  return (
    <ProviderInstanceIcon
      driverKind={agent.driver}
      displayName={agent.label}
      badgeContent="none"
      iconClassName="size-3.5"
    />
  );
}

/** One row per skill, with a column per agent. */
export function SkillTable({
  agents,
  usageNote,
  children,
}: {
  readonly agents: ReadonlyArray<SkillLibraryAgent>;
  /** Where the use counts come from. */
  readonly usageNote: string;
  readonly children: ReactNode;
}) {
  // Past three, names would crowd out the descriptions.
  const named = agents.length <= 3;
  const columns = [
    "minmax(9rem,13rem)",
    "minmax(0,1fr)",
    ...agents.map(() => "max-content"),
    "max-content",
    "max-content",
    "max-content",
  ].join(" ");
  return (
    <SharedTooltipProvider>
      <div className="@container/skills-table">
        <div className="@min-[42rem]/skills-table:grid" style={{ gridTemplateColumns: columns }}>
          <div
            className={cn(
              "hidden items-center border-t border-border/50 py-2 text-xs text-muted-foreground @min-[42rem]/skills-table:grid",
              SUBGRID,
            )}
          >
            <span>
              <T context="table column heading for skill name">Skill</T>
            </span>
            <span />
            {agents.map((agent) => (
              <SharedTooltipTrigger
                key={agent.driver}
                label={agent.label}
                disabled={named}
                render={<span className="inline-flex items-center gap-1 justify-self-center" />}
              >
                <AgentIcon agent={agent} />
                <span className={named ? undefined : "sr-only"}>{agent.label}</span>
              </SharedTooltipTrigger>
            ))}
            <SharedTooltipTrigger
              label={usageNote}
              className="max-w-72 whitespace-normal"
              render={<button type="button" className="inline-flex gap-1 justify-self-end" />}
            >
              <T context="table column heading for how often a skill was used">Uses</T>
              <InfoIcon className="size-3 self-center" />
            </SharedTooltipTrigger>
            <span>
              <T context="table column heading for the switch that turns a skill on or off">On</T>
            </span>
            <span />
          </div>
          {children}
        </div>
      </div>
    </SharedTooltipProvider>
  );
}

export function SkillRows({
  items,
  limit,
  onMore,
  table,
  nested = false,
}: {
  readonly items: ReadonlyArray<SkillSummary>;
  readonly limit: number;
  readonly onMore: (limit: number) => void;
  readonly table: SkillTableContext;
  readonly nested?: boolean;
}) {
  const gt = useGT();
  return (
    <>
      {items.slice(0, limit).map((skill) => (
        <SkillRow key={skill.name} skill={skill} table={table} nested={nested} />
      ))}
      {items.length > limit ? (
        <div
          className={cn(
            "flex items-center justify-between border-t border-border/50 px-4 py-2 text-xs text-muted-foreground",
            FULL_WIDTH,
          )}
        >
          <span>{gt`${{ hidden: items.length - limit }} more`}</span>
          <Button variant="outline" size="sm" onClick={() => onMore(limit + PAGE_SIZE)}>
            <T>Show more</T>
          </Button>
        </div>
      ) : null}
    </>
  );
}

/** The skills no session history mentions, folded away until asked for. */
export function UnusedSkills({
  items,
  openByDefault,
  table,
}: {
  readonly items: ReadonlyArray<SkillSummary>;
  readonly openByDefault: boolean;
  readonly table: SkillTableContext;
}) {
  const [toggled, setToggled] = useState<boolean | null>(null);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const open = toggled ?? openByDefault;
  return (
    <>
      <div className={cn("border-t border-border/50 px-2 py-1", FULL_WIDTH)}>
        <CollapsibleSectionHeader
          expanded={open}
          onClick={() => setToggled(!open)}
          accessory={<span className="tabular-nums">{items.length}</span>}
        >
          <T>No recorded use</T>
        </CollapsibleSectionHeader>
      </div>
      {open ? <SkillRows items={items} limit={limit} onMore={setLimit} table={table} /> : null}
    </>
  );
}

export function SkillGroupRows({
  group,
  openByDefault,
  table,
}: {
  readonly group: SkillGroup;
  readonly openByDefault: boolean;
  readonly table: SkillTableContext;
}) {
  const gt = useGT();
  const { agents, actions } = table;
  const [toggled, setToggled] = useState<boolean | null>(null);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const open = toggled ?? openByDefault;
  const title = group.kind === "family" ? `${group.label}-…` : group.label;
  const authors = group.authors.join(", ");
  const origin = {
    repo: gt`Repository`,
    author: gt`Author`,
    family: authors ? gt`Grouped by name · some by ${{ authors }}` : gt`Grouped by name`,
  }[group.kind];
  const outdated = group.items.filter((item) => hasUpdate(table.updates?.get(item.name)));
  const writable = outdated.filter((item) => !item.checkout);
  const uses = group.items.reduce(
    (sum, item) => sum + (table.usage?.get(item.name)?.count ?? 0),
    0,
  );
  const sourceTarget = sourceTargetFor(group.items);
  const switched = skillSwitch(group.items, table.disabled);
  return (
    <>
      <div className={cn(ROW, "bg-muted/32")}>
        <button
          type="button"
          aria-expanded={open}
          className={cn(CELL.name, "flex items-center gap-1 text-left text-sm font-semibold")}
          onClick={() => setToggled(!open)}
        >
          {open ? (
            <ChevronDownIcon className="size-3.5 shrink-0" />
          ) : (
            <ChevronRightIcon className="size-3.5 shrink-0" />
          )}
          <span className="truncate">{title}</span>
          <Badge variant="outline" size="sm">
            {group.items.length}
          </Badge>
        </button>
        <div className={cn(CELL.blurb, "text-xs text-muted-foreground")}>
          {outdated.length > 0 ? (
            <Badge variant="warning" size="sm">
              {gt`${{ count: outdated.length }} to update`}
            </Badge>
          ) : null}
          <span className="truncate">{origin}</span>
        </div>
        {agents.map((agent) => (
          <span key={agent.driver} className={cn(CELL.agent, "text-xs tabular-nums")}>
            <span className="text-muted-foreground @min-[42rem]/skills-table:sr-only">
              {agent.label}
            </span>
            {
              group.items.filter((item) =>
                item.readBy.some((reader) => reader.driver === agent.driver),
              ).length
            }
          </span>
        ))}
        <span className={CELL.uses}>{table.usage === null ? null : uses}</span>
        <SkillSwitchControl
          label={title}
          switched={switched}
          note={undefined}
          table={table}
          onChange={(enabled) =>
            void actions.switchNames(
              group.items.flatMap((item) => item.invokedAs),
              enabled,
              title,
            )
          }
        />
        <Menu>
          <MenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                className={CELL.menu}
                aria-label={gt`Actions for ${{ group: title }}`}
              />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            {outdated.length > 0 ? (
              <>
                {writable.length > 0 ? (
                  <MenuItem onClick={() => table.onUpdate(writable)}>
                    {gt`Update ${{ count: writable.length }}…`}
                  </MenuItem>
                ) : null}
                <MenuItem onClick={() => void actions.update(outdated)}>
                  {gt`Update ${{ count: outdated.length }} in a thread`}
                </MenuItem>
              </>
            ) : null}
            {sourceTarget === null ? null : (
              <MenuItem onClick={() => table.onSetSource(sourceTarget)}>
                <T>Set source…</T>
              </MenuItem>
            )}
            <MenuItem
              variant="destructive"
              onClick={() => void actions.uninstall(group.items, agents)}
            >
              {gt`Uninstall all ${{ count: group.items.length }}…`}
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
      {open ? (
        <SkillRows items={group.items} limit={limit} onMore={setLimit} table={table} nested />
      ) : null}
    </>
  );
}

function SkillSwitchControl({
  label,
  switched,
  note,
  table,
  onChange,
}: {
  readonly label: string;
  readonly switched: SkillSwitch;
  /** What the switch doesn't reach. */
  readonly note: string | undefined;
  readonly table: SkillTableContext;
  readonly onChange: (enabled: boolean) => void;
}) {
  const gt = useGT();
  const hint =
    table.switchesBlocked ??
    note ??
    (switched === "mixed" ? gt`On in some places and off in others` : undefined);
  return (
    // The wrapper keeps the hint reachable when the switch is disabled.
    <SharedTooltipTrigger
      label={hint}
      disabled={hint === undefined}
      className="max-w-72 whitespace-normal"
      render={<span className={CELL.on} />}
    >
      <Switch
        size="sm"
        aria-label={gt`${{ skill: label }} on`}
        checked={switched !== "off"}
        mixed={switched === "mixed"}
        disabled={table.switchesBlocked !== undefined}
        onCheckedChange={(checked) => onChange(switched === "mixed" ? true : checked)}
      />
    </SharedTooltipTrigger>
  );
}

/** What one agent gets of a skill, with a way to add it where it is missing. */
function AgentControl({
  skill,
  agent,
  agents,
  switched,
  busy,
  versionName,
  onAdd,
}: {
  readonly skill: SkillSummary;
  readonly agent: SkillLibraryAgent;
  readonly agents: ReadonlyArray<SkillLibraryAgent>;
  readonly switched: SkillSwitch;
  readonly busy: boolean;
  readonly versionName: (copy: SkillCopy) => string;
  readonly onAdd: (source: SkillCopy) => void;
}) {
  const gt = useGT();
  const state = agentState(skill, agent, switched);
  const reader = skill.readBy.find((entry) => entry.driver === agent.driver);
  const name = gt`Add ${{ skill: skill.name }} to ${{ agent: agent.label }}`;
  const plugin = reader?.elsewhere?.plugin;

  if (state === "add") {
    const choices = copiesToChooseFrom(skill);
    const others = agentsAlsoReading(
      agent,
      agents.filter((other) => agentState(skill, other, switched) === "add"),
    )
      .map((other) => other.label)
      .join(", ");
    const added =
      others === ""
        ? gt`Adds a link in ${{ folder: agent.linkFolder }}`
        : gt`Adds a link in ${{ folder: agent.linkFolder }}, which also adds it to ${{ agents: others }}`;
    const text = <T context="button that adds a skill to an agent">Add</T>;
    if (choices.length > 1) {
      return (
        <Menu>
          <MenuTrigger
            render={<Button variant="ghost" size="xs" disabled={busy} aria-label={name} />}
          >
            {text}
            <ChevronDownIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            {choices.map((source) => (
              <MenuItem key={source.path} onClick={() => onAdd(source)}>
                {[source.path, versionName(source)].filter(Boolean).join(" · ")}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      );
    }
    return (
      <SharedTooltipTrigger
        label={added}
        className="max-w-72 whitespace-normal"
        render={
          <Button
            variant="ghost"
            size="xs"
            disabled={busy || choices[0] === undefined}
            aria-label={name}
            onClick={() => choices[0] !== undefined && onAdd(choices[0])}
          />
        }
      >
        {text}
      </SharedTooltipTrigger>
    );
  }

  const where =
    plugin !== undefined
      ? gt`${{ agent: agent.label }} has it from the ${{ plugin }} plugin`
      : (reader?.folders ?? 0) > 1
        ? gt`${{ agent: agent.label }} has ${{ count: reader?.folders }} copies`
        : gt`${{ agent: agent.label }} has it`;
  // Codex adds no instructions for a name that two enabled files share. A link counts once.
  const clash =
    state !== "ownOff" &&
    state !== "hidden" &&
    agent.driver === "codex" &&
    (reader?.folders ?? 0) - (reader?.off ?? 0) > 1;
  const hint = clash
    ? gt`${{ agent: agent.label }} loads none of them: it has several files with this name`
    : state === "ownOff"
      ? gt`Turned off in ${{ agent: agent.label }}'s own settings`
      : state === "hidden"
        ? gt`Hidden from ${{ agent: agent.label }} by the switch`
        : switched === "off" && !switchReaches(skill, agent)
          ? gt`${where}. The switch can't hide it there.`
          : reader?.off === undefined
            ? where
            : gt`${where}. ${{ off: reader.off }} of them is off in its own settings.`;
  return (
    <SharedTooltipTrigger
      label={hint}
      className="max-w-72 whitespace-normal"
      render={<span className="inline-flex h-6 items-center" />}
    >
      {state === "ownOff" ? (
        <Badge variant="outline" size="sm">
          <T context="a skill is turned off">Off</T>
        </Badge>
      ) : state === "hidden" ? (
        <EyeOffIcon className="size-3.5 text-muted-foreground" />
      ) : clash ? (
        <TriangleAlertIcon className="size-3.5 text-warning-foreground" />
      ) : (
        <CheckIcon className={cn("size-3.5", switched === "off" && "text-warning-foreground")} />
      )}
      <span className="sr-only">{hint}</span>
    </SharedTooltipTrigger>
  );
}

function SkillRow({
  skill,
  table,
  nested,
}: {
  readonly skill: SkillSummary;
  readonly table: SkillTableContext;
  readonly nested: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, agents, actions, nowMs } = table;
  const link = useAtomCommand(serverEnvironment.skillLibraryLink, { reportFailure: false });
  const unlink = useAtomCommand(serverEnvironment.skillLibraryUnlink, { reportFailure: false });
  const [open, setOpen] = useState(false);
  // The skill a change was made to: the row waits until the rescan replaces it.
  const [changed, setChanged] = useState<SkillSummary | null>(null);
  const busy = changed === skill;
  const versions = skillVersions(skill);
  const use = table.usage?.get(skill.name);
  const update = table.updates?.get(skill.name);
  const versionName = (copy: SkillCopy) => {
    if (copy.version === undefined) return gt`not compared`;
    return versions.size > 1 ? gt`version ${{ letter: versions.get(copy.version) ?? "?" }}` : "";
  };

  const run = async (
    failure: string,
    command: () => ReturnType<typeof link> | ReturnType<typeof unlink>,
  ) => {
    setChanged(skill);
    const result = await command();
    if (result._tag === "Failure") {
      setChanged(null);
      toastManager.add({
        type: "error",
        title: failure,
        description: formatEnvironmentQueryError(result.cause, m),
      });
    }
    table.onChanged();
  };
  const add = (agent: SkillLibraryAgent, source: SkillCopy) =>
    void run(gt`Couldn't add ${{ skill: source.name }} to ${{ agent: agent.label }}`, () =>
      link({
        environmentId,
        input: { name: source.name, driver: agent.driver, from: source.path },
      }),
    );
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

  const switched = skillSwitch([skill], table.disabled);
  const unreached = agents
    .filter(
      (agent) =>
        skill.readBy.some((reader) => reader.driver === agent.driver) &&
        !switchReaches(skill, agent),
    )
    .map((agent) => agent.label)
    .join(", ");
  const sourceTarget = sourceTargetFor([skill]);
  const otherNames = [...new Set(skill.copies.map((copy) => copy.name))]
    .filter((name) => name !== skill.name)
    .join(", ");
  const byAgent = use?.agents
    .map(
      (entry) =>
        `${agents.find((agent) => agent.driver === entry.driver)?.label ?? entry.driver} ${entry.count}`,
    )
    .join(", ");
  const facts = [
    skill.repo === undefined ? "" : gt`From ${{ repo: skill.repo }}`,
    skill.mine ? gt`Yours` : "",
    otherNames ? gt`Also installed as ${{ names: otherNames }}` : "",
    byAgent === undefined ? "" : gt`Used by ${{ agents: byAgent }}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const updateLabel =
    update === undefined
      ? null
      : {
          current: gt`Up to date`,
          behind: gt`Update available`,
          edited: gt`Edited here`,
          differs: gt`Edited, update available`,
          missing: gt`Not in source`,
          unreachable: gt`Source unreachable`,
        }[update];

  return (
    <div className={ROW}>
      <button
        type="button"
        aria-expanded={open}
        className={cn(
          CELL.name,
          "flex items-center gap-1 text-left text-sm font-medium",
          nested && "ps-4",
        )}
        onClick={() => setOpen(!open)}
      >
        {open ? (
          <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="truncate">{skill.name}</span>
      </button>
      <div className={CELL.blurb}>
        {updateLabel === null ? null : canUpdateHere(skill, update) ? (
          <SharedTooltipTrigger
            label={gt`Update…`}
            render={
              <Badge
                variant="warning"
                size="sm"
                render={<button type="button" onClick={() => table.onUpdate([skill])} />}
              />
            }
          >
            {updateLabel}
          </SharedTooltipTrigger>
        ) : (
          <Badge variant={hasUpdate(update) ? "warning" : "outline"} size="sm">
            {updateLabel}
          </Badge>
        )}
        {versions.size > 1 ? (
          <Badge variant="warning" size="sm">
            {gt`${{ count: versions.size }} versions`}
          </Badge>
        ) : skill.copies.some((copy) => copy.version === undefined) ? (
          <Badge variant="outline" size="sm">
            <T>Not compared</T>
          </Badge>
        ) : null}
        <SharedTooltipTrigger
          label={skill.description}
          disabled={skill.description === undefined}
          className="max-w-96 whitespace-normal"
          align="start"
          render={<span className="min-w-0 truncate text-xs text-muted-foreground" />}
        >
          {skill.description}
        </SharedTooltipTrigger>
      </div>
      {agents.map((agent) => (
        <span key={agent.driver} className={CELL.agent}>
          <span className="text-xs text-muted-foreground @min-[42rem]/skills-table:hidden">
            {agent.label}
          </span>
          <AgentControl
            skill={skill}
            agent={agent}
            agents={agents}
            switched={switched}
            busy={busy}
            versionName={versionName}
            onAdd={(source) => add(agent, source)}
          />
        </span>
      ))}
      <SharedTooltipTrigger
        label={byAgent}
        disabled={byAgent === undefined}
        render={<span className={CELL.uses} />}
      >
        {table.usage === null
          ? null
          : use === undefined
            ? "0"
            : `${use.count} · ${formatRelativeTimeLabel(use.lastUsedAt, nowMs, m)}`}
      </SharedTooltipTrigger>
      <SkillSwitchControl
        label={skill.name}
        switched={switched}
        note={unreached === "" ? undefined : gt`Can't hide it from ${{ agents: unreached }}`}
        table={table}
        onChange={(enabled) => void actions.switchNames(skill.invokedAs, enabled, skill.name)}
      />
      <Menu>
        <MenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              className={CELL.menu}
              aria-label={gt`Actions for ${{ skill: skill.name }}`}
            />
          }
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem onClick={() => table.onRead(skill)}>
            <T>Read or edit SKILL.md</T>
          </MenuItem>
          <MenuItem onClick={() => void actions.improve(skill)}>
            <T>Improve in a thread</T>
          </MenuItem>
          {hasUpdate(update) ? (
            <>
              {canUpdateHere(skill, update) ? (
                <MenuItem onClick={() => table.onUpdate([skill])}>
                  <T>Update…</T>
                </MenuItem>
              ) : null}
              <MenuItem onClick={() => void actions.update([skill])}>
                <T>Update in a thread</T>
              </MenuItem>
            </>
          ) : null}
          {table.devices.map((device) => (
            <MenuItem key={device.environmentId} onClick={() => table.onCopy(skill, device)}>
              {gt`Copy to ${{ device: device.label }}…`}
            </MenuItem>
          ))}
          {sourceTarget === null ? null : (
            <MenuItem onClick={() => table.onSetSource(sourceTarget)}>
              <T>Set source…</T>
            </MenuItem>
          )}
          {skill.mine ? (
            <MenuItem onClick={() => table.onSetMine(skill, false)}>
              <T>Not mine</T>
            </MenuItem>
          ) : skill.repo === undefined ? (
            <MenuItem onClick={() => table.onSetMine(skill, true)}>
              <T>I wrote this</T>
            </MenuItem>
          ) : null}
          <MenuSeparator />
          <MenuItem variant="destructive" onClick={() => void actions.uninstall([skill], agents)}>
            <T>Uninstall…</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
      {open ? (
        <div
          className={cn("order-7 space-y-2 ps-4 pt-1 text-xs text-muted-foreground", FULL_WIDTH)}
        >
          {skill.description === undefined ? null : (
            <p className="max-w-prose text-pretty">{skill.description}</p>
          )}
          {facts === "" ? null : <p>{facts}</p>}
          <Button variant="outline" size="xs" onClick={() => table.onRead(skill)}>
            {versions.size > 1 ? gt`Read, edit or compare` : gt`Read or edit SKILL.md`}
          </Button>
          <ul className="space-y-1">
            {skill.copies.map((copy) => (
              <li key={copy.path} className="flex flex-wrap items-center gap-x-2">
                <code className="break-all">{copy.path}</code>
                {copy.linkTarget === undefined ? null : (
                  <code className="break-all">→ {copy.linkTarget}</code>
                )}
                <span>{versionName(copy)}</span>
                {copy.removable ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => void remove(copy)}
                  >
                    <T>Remove link</T>
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
