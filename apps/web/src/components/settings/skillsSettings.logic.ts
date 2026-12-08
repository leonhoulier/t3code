import type { SkillCopy, SkillLibraryAgent, SkillSummary } from "@t3tools/contracts";

export type SkillFilter = "all" | "differ" | "missing" | "every" | `only:${string}`;

export interface SkillGroup {
  readonly id: string;
  /** `family` is a guess from the name; the others are what the files say. */
  readonly kind: "repo" | "family" | "author" | "other";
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
 * By repository, then by a shared first word, then by author. `all` decides which words are
 * families, so filtering the list never moves a skill to another group.
 */
export function groupSkills(
  items: ReadonlyArray<SkillSummary>,
  all: ReadonlyArray<SkillSummary> = items,
): ReadonlyArray<SkillGroup> {
  const word = (item: SkillSummary) => item.name.split("-")[0]!;
  const loose = all.filter((item) => item.repo === undefined);
  const families = new Set(
    [...groupBy(loose, word)]
      .filter(([first, members]) => first !== "" && members.length >= FAMILY_SIZE)
      .map(([first]) => first),
  );
  const keyOf = (item: SkillSummary): readonly [SkillGroup["kind"], string] =>
    item.repo !== undefined
      ? ["repo", item.repo]
      : families.has(word(item))
        ? ["family", word(item)]
        : item.author !== undefined
          ? ["author", item.author]
          : ["other", ""];
  return [...groupBy(items, (item) => keyOf(item).join(":"))]
    .map(([id, members]): SkillGroup => {
      const [kind, label] = keyOf(members[0]!);
      const authors = [...new Set(members.flatMap((item) => item.author ?? []))];
      return { id, kind, label, authors, items: members };
    })
    .toSorted(
      (left, right) =>
        Number(left.kind === "other") - Number(right.kind === "other") ||
        right.items.length - left.items.length ||
        left.label.localeCompare(right.label),
    );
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

export function filterSkills(
  skills: ReadonlyArray<SkillSummary>,
  agents: ReadonlyArray<SkillLibraryAgent>,
  filter: SkillFilter,
  search: string,
): ReadonlyArray<SkillSummary> {
  const needle = search.trim().toLowerCase();
  const matches = (skill: SkillSummary) => {
    if (filter === "all") return true;
    if (filter === "differ") return skillVersions(skill).size > 1;
    const having = agents.filter((agent) =>
      skill.readBy.some((reader) => reader.driver === agent.driver),
    );
    if (filter === "missing") return having.length < agents.length;
    if (filter === "every") return agents.length > 0 && having.length === agents.length;
    return having.length === 1 && `only:${having[0]!.driver}` === filter;
  };
  return skills.filter(
    (skill) =>
      matches(skill) &&
      (needle === "" ||
        [
          skill.name,
          skill.description,
          skill.repo,
          skill.author,
          ...skill.copies.map((copy) => copy.name),
        ].some((text) => text?.toLowerCase().includes(needle))),
  );
}
