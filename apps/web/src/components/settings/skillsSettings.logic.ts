import { isSkillDisabled } from "@t3tools/shared/agentTools";
import type {
  SkillCopy,
  SkillLibraryAgent,
  SkillLibraryUpdateCheck,
  SkillLibraryUsage,
  SkillReader,
  SkillSummary,
} from "@t3tools/contracts";

export type SkillFilter =
  | "all"
  | "off"
  | "outdated"
  | "differ"
  | "missing"
  | "every"
  | `only:${string}`;

export type SkillUpdateState = SkillLibraryUpdateCheck["results"][number]["state"];

/** The source has moved past this copy. */
export const hasUpdate = (state: SkillUpdateState | undefined) =>
  state === "behind" || state === "differs";

/** There is an update T3 can write: a git checkout is left to git. */
export const canUpdateHere = (skill: SkillSummary, state: SkillUpdateState | undefined) =>
  hasUpdate(state) && !skill.checkout;

/** One skill's use across agents. */
export interface SkillUseTotal {
  readonly count: number;
  readonly lastUsedAt: string;
  readonly agents: ReadonlyArray<{ readonly driver: string; readonly count: number }>;
}

export function usageBySkill(usage: SkillLibraryUsage | null): ReadonlyMap<string, SkillUseTotal> {
  const totals = new Map<string, SkillUseTotal>();
  for (const { name, driver, count, lastUsedAt } of usage?.uses ?? []) {
    const total = totals.get(name);
    totals.set(name, {
      count: (total?.count ?? 0) + count,
      lastUsedAt:
        total !== undefined && total.lastUsedAt > lastUsedAt ? total.lastUsedAt : lastUsedAt,
      agents: [...(total?.agents ?? []), { driver, count }],
    });
  }
  return totals;
}

/** Most used first, then most recently used, then by name. */
export function sortByUsage(
  skills: ReadonlyArray<SkillSummary>,
  usage: ReadonlyMap<string, SkillUseTotal>,
): ReadonlyArray<SkillSummary> {
  return skills.toSorted((left, right) => {
    const a = usage.get(left.name);
    const b = usage.get(right.name);
    return (
      (b?.count ?? 0) - (a?.count ?? 0) ||
      (b?.lastUsedAt ?? "").localeCompare(a?.lastUsedAt ?? "") ||
      left.name.localeCompare(right.name)
    );
  });
}

export interface SkillGroup {
  readonly id: string;
  /** `family` is a guess from the name; the others are what the files say. */
  readonly kind: "repo" | "family" | "author";
  readonly label: string;
  readonly authors: ReadonlyArray<string>;
  readonly items: ReadonlyArray<SkillSummary>;
}

/** Fewer skills than this sharing a first word are not worth a group. */
const FAMILY_SIZE = 5;

function groupBy<Value>(values: ReadonlyArray<Value>, keyOf: (value: Value) => string) {
  const groups = new Map<string, Array<Value>>();
  for (const value of values) {
    const key = keyOf(value);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [value]);
    else group.push(value);
  }
  return groups;
}

/**
 * By repository, then by a shared first word, then by author. A skill that shares none of
 * these with another is left on its own. `all` decides what is shared, so filtering the list
 * never moves a skill. Skills keep the order they came in; groups go by their total use.
 */
export function groupSkills(
  items: ReadonlyArray<SkillSummary>,
  all: ReadonlyArray<SkillSummary> = items,
  usage: ReadonlyMap<string, SkillUseTotal> = new Map(),
): { readonly groups: ReadonlyArray<SkillGroup>; readonly loose: ReadonlyArray<SkillSummary> } {
  const word = (item: SkillSummary) => item.name.split("-")[0]!;
  const families = new Set(
    [
      ...groupBy(
        all.filter((item) => item.repo === undefined),
        word,
      ),
    ]
      .filter(([first, members]) => first !== "" && members.length >= FAMILY_SIZE)
      .map(([first]) => first),
  );
  const keyOf = (item: SkillSummary): readonly [SkillGroup["kind"], string] | undefined =>
    item.repo !== undefined
      ? ["repo", item.repo]
      : families.has(word(item))
        ? ["family", word(item)]
        : item.author !== undefined
          ? ["author", item.author]
          : undefined;
  const id = (item: SkillSummary) => keyOf(item)?.join(":") ?? "";
  const shared = new Set(
    [...groupBy(all, id)]
      .filter(([key, members]) => key !== "" && members.length > 1)
      .map(([k]) => k),
  );
  const total = (group: SkillGroup) =>
    group.items.reduce((sum, item) => sum + (usage.get(item.name)?.count ?? 0), 0);
  const groups = [
    ...groupBy(
      items.filter((item) => shared.has(id(item))),
      id,
    ),
  ]
    .map(([key, members]): SkillGroup => {
      const [kind, label] = keyOf(members[0]!)!;
      const authors = [...new Set(members.flatMap((item) => item.author ?? []))];
      return { id: key, kind, label, authors, items: members };
    })
    .toSorted(
      (left, right) =>
        total(right) - total(left) ||
        right.items.length - left.items.length ||
        left.label.localeCompare(right.label),
    );
  return { groups, loose: items.filter((item) => !shared.has(id(item))) };
}

/** Each distinct set of files in the skill's copies, named A, B, C in the order first seen. */
export function skillVersions(skill: SkillSummary): ReadonlyMap<string, string> {
  const versions = new Map<string, string>();
  for (const { version } of skill.copies) {
    if (version === undefined || versions.has(version)) continue;
    versions.set(version, String.fromCharCode(65 + versions.size));
  }
  return versions;
}

/**
 * One copy per folder name and version to link from, since a link takes its source's
 * name. An uncompared copy stands for itself.
 */
export function distinctSources(skill: SkillSummary): ReadonlyArray<SkillCopy> {
  const sources = new Map<string, SkillCopy>();
  for (const copy of skill.copies) {
    const key = `${copy.name}/${copy.version ?? copy.linkTarget ?? copy.path}`;
    // The real folder says more about where a skill lives than a link to it.
    if (!sources.has(key) || copy.linkTarget === undefined) sources.set(key, copy);
  }
  return [...sources.values()];
}

/** The copies worth asking about before linking one: one when they all hold the same files. */
export function copiesToChooseFrom(skill: SkillSummary): ReadonlyArray<SkillCopy> {
  const sources = distinctSources(skill);
  const files = new Set(sources.map((copy) => copy.version ?? copy.path));
  // The first is the folder the row is named for.
  return files.size > 1 ? sources : sources.slice(0, 1);
}

/** Agents that would stop seeing the skill if this entry were removed. */
export function agentsLosing(
  skill: SkillSummary,
  removed: SkillCopy,
  agents: ReadonlyArray<SkillLibraryAgent>,
): ReadonlyArray<SkillLibraryAgent> {
  // Two folders that are one on disk lose the entry together.
  const gone = skill.copies.filter((copy) => copy.location === removed.location);
  const kept = skill.copies.filter((copy) => copy.location !== removed.location);
  const reads = (agent: SkillLibraryAgent, among: ReadonlyArray<SkillCopy>) =>
    among.some((copy) => agent.readFolders.includes(copy.folder));
  // A plugin or built-in copy does not depend on any of these folders.
  const hasOwn = (agent: SkillLibraryAgent) =>
    skill.readBy.some((reader) => reader.driver === agent.driver && reader.elsewhere !== undefined);
  return agents.filter((agent) => reads(agent, gone) && !reads(agent, kept) && !hasOwn(agent));
}

/** Which of `agents`, besides this one, read the folder a link for `agent` goes in. */
export function agentsAlsoReading(
  agent: SkillLibraryAgent,
  agents: ReadonlyArray<SkillLibraryAgent>,
): ReadonlyArray<SkillLibraryAgent> {
  return agents.filter(
    (other) => other.driver !== agent.driver && other.readFolders.includes(agent.linkFolder),
  );
}

/** The agent has no listed copy left on. */
export const isOff = (reader: SkillReader) =>
  reader.folders > 0 && (reader.off ?? 0) >= reader.folders;

/** T3 Code's own switch for a skill, across the places the page is editing. */
export type SkillSwitch = "on" | "off" | "mixed";

/** `disabled` holds the names switched off in each of those places. */
export function skillSwitch(
  skills: ReadonlyArray<SkillSummary>,
  disabled: ReadonlyArray<ReadonlyArray<string>>,
): SkillSwitch {
  const names = skills.flatMap((skill) => skill.invokedAs);
  const off = disabled.flatMap((list) => names.filter((name) => isSkillDisabled(list, name)));
  if (off.length === 0) return "on";
  return off.length === names.length * disabled.length ? "off" : "mixed";
}

/** Whether switching the skill off hides it from this agent. Claude plugins ignore it. */
export function switchReaches(skill: SkillSummary, agent: SkillLibraryAgent): boolean {
  const reader = skill.readBy.find((entry) => entry.driver === agent.driver);
  return (
    agent.canTurnOff && !(agent.driver === "claudeAgent" && reader?.elsewhere?.plugin !== undefined)
  );
}

/** What one agent's column shows for a skill. */
export type AgentState =
  /** It doesn't have the skill, so it can be added. */
  | "add"
  /** Its own settings turn every copy off. */
  | "ownOff"
  /** T3 Code's switch hides it. */
  | "hidden"
  | "has";

export function agentState(
  skill: SkillSummary,
  agent: SkillLibraryAgent,
  switched: SkillSwitch,
): AgentState {
  const reader = skill.readBy.find((entry) => entry.driver === agent.driver);
  if (reader === undefined) return "add";
  if (reader.elsewhere === undefined && isOff(reader)) return "ownOff";
  return switched === "off" && switchReaches(skill, agent) ? "hidden" : "has";
}

/** With less history than this, a skill nobody used yet says nothing. */
const MIN_HISTORY_MS = 14 * 24 * 60 * 60 * 1000;

/** The histories long enough to go by. */
export const settledHistory = (usage: SkillLibraryUsage | null, nowMs: number) =>
  (usage?.history ?? []).filter((entry) => nowMs - Date.parse(entry.since) >= MIN_HISTORY_MS);

/**
 * Skills that are on and no session history mentions. Only those whose agents all keep
 * history count, since for the others nothing says they went unused.
 */
export function trimCandidates(
  skills: ReadonlyArray<SkillSummary>,
  agents: ReadonlyArray<SkillLibraryAgent>,
  usage: SkillLibraryUsage | null,
  disabled: ReadonlyArray<ReadonlyArray<string>>,
  nowMs: number,
): ReadonlyArray<SkillSummary> {
  if (usage === null) return [];
  const recorded = new Set<string>(settledHistory(usage, nowMs).map((entry) => entry.driver));
  const used = new Set(usage.uses.map((entry) => entry.name));
  return skills.filter((skill) => {
    const readers = agents.filter((agent) =>
      skill.readBy.some((reader) => reader.driver === agent.driver),
    );
    return (
      !used.has(skill.name) &&
      readers.every((agent) => recorded.has(agent.driver)) &&
      readers.some((agent) => switchReaches(skill, agent)) &&
      skillSwitch([skill], disabled) !== "off"
    );
  });
}

/** The names to switch for `chosen`, leaving any that another skill also goes by. */
export function namesToSwitchOff(
  chosen: ReadonlyArray<SkillSummary>,
  all: ReadonlyArray<SkillSummary>,
): ReadonlyArray<string> {
  const picked = new Set(chosen.map((skill) => skill.name));
  const kept = new Set(
    all
      .filter((skill) => !picked.has(skill.name))
      .flatMap((skill) => skill.invokedAs.map((name) => name.toLowerCase())),
  );
  return [...new Set(chosen.flatMap((skill) => skill.invokedAs))].filter(
    (name) => !kept.has(name.toLowerCase()),
  );
}

/** Whether two words differ by at most one letter added, dropped or changed. */
function oneLetterOff(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  const shorter = Math.min(a.length, b.length);
  let start = 0;
  while (start < shorter && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < shorter - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  return Math.max(a.length, b.length) - start - end <= 1;
}

export function filterSkills(
  skills: ReadonlyArray<SkillSummary>,
  agents: ReadonlyArray<SkillLibraryAgent>,
  filter: SkillFilter,
  search: string,
  updates: ReadonlyMap<string, SkillUpdateState> = new Map(),
  disabled: ReadonlyArray<ReadonlyArray<string>> = [],
): ReadonlyArray<SkillSummary> {
  const needle = search.trim().toLowerCase();
  const matches = (skill: SkillSummary) => {
    if (filter === "all") return true;
    if (filter === "off") return skillSwitch([skill], disabled) !== "on";
    if (filter === "outdated") return hasUpdate(updates.get(skill.name));
    if (filter === "differ") return skillVersions(skill).size > 1;
    const having = agents.filter((agent) =>
      skill.readBy.some((reader) => reader.driver === agent.driver),
    );
    if (filter === "missing") return having.length < agents.length;
    if (filter === "every") return agents.length > 0 && having.length === agents.length;
    return having.length === 1 && `only:${having[0]!.driver}` === filter;
  };
  const found = (skill: SkillSummary) => {
    const names = [skill.name, ...skill.copies.map((copy) => copy.name)];
    return (
      [...names, skill.description, skill.repo, skill.author].some((text) =>
        text?.toLowerCase().includes(needle),
      ) ||
      // A typo in a name or one of its words. Short words are one letter apart too often.
      (needle.length >= 5 &&
        names.some((name) => {
          const lower = name.toLowerCase();
          return [lower, ...lower.split(/[-_:]/)].some((word) => oneLetterOff(needle, word));
        }))
    );
  };
  return skills.filter((skill) => matches(skill) && (needle === "" || found(skill)));
}

/** A SKILL.md without its frontmatter, whose fields the page already shows. */
export const skillBody = (skillMd: string) =>
  skillMd.replace(/^---\r?\n[\s\S]*?\r?\n---(\r?\n|$)/, "").trim();

/** How two versions' files differ, by path. */
export function fileDifferences(
  left: ReadonlyArray<{ readonly path: string; readonly digest: string }>,
  right: ReadonlyArray<{ readonly path: string; readonly digest: string }>,
): ReadonlyArray<{ readonly path: string; readonly in: "both" | "left" | "right" }> {
  const before = new Map(left.map((file) => [file.path, file.digest]));
  const after = new Map(right.map((file) => [file.path, file.digest]));
  return [...new Set([...before.keys(), ...after.keys()])].toSorted().flatMap((path) => {
    const a = before.get(path);
    const b = after.get(path);
    if (a === b) return [];
    return [{ path, in: a === undefined ? "right" : b === undefined ? "left" : "both" }];
  });
}

export interface DeviceSkill {
  readonly name: string;
  readonly description: string | undefined;
  /** For each device in order: the skill, or nothing, or null while its list is unread. */
  readonly on: ReadonlyArray<SkillSummary | undefined | null>;
}

/** Every skill on any device, in the order of the first device's list. */
export function skillsAcrossDevices(
  lists: ReadonlyArray<ReadonlyArray<SkillSummary> | null>,
): ReadonlyArray<DeviceSkill> {
  const byName = lists.map((list) =>
    list === null ? null : new Map(list.map((skill) => [skill.name, skill])),
  );
  const names = new Set(lists.flatMap((list) => list?.map((skill) => skill.name) ?? []));
  return [...names].map((name) => {
    const on = byName.map((list) => (list === null ? null : list.get(name)));
    return { name, description: on.find((skill) => skill)?.description, on };
  });
}
