import { ProviderDriverKind, type SkillReader, type SkillSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  agentState,
  agentsLosing,
  copiesToChooseFrom,
  distinctSources,
  fileDifferences,
  filterSkills,
  groupSkills,
  namesToSwitchOff,
  skillBody,
  skillsAcrossDevices,
  skillSwitch,
  sortByUsage,
  trimCandidates,
  usageBySkill,
} from "./skillsSettings.logic";

const claudeDriver = ProviderDriverKind.make("claudeAgent");
const codexDriver = ProviderDriverKind.make("codex");
const claude = {
  driver: claudeDriver,
  label: "Claude",
  readFolders: ["~/.claude/skills"],
  linkFolder: "~/.claude/skills",
  canTurnOff: true,
};
const codex = {
  driver: codexDriver,
  label: "Codex",
  readFolders: ["~/.agents/skills", "~/.codex/skills"],
  linkFolder: "~/.agents/skills",
  canTurnOff: true,
};

const copy = (folder: string, name = "review", location = `${folder}/${name}`) => ({
  name,
  path: `${folder}/${name}`,
  folder,
  location,
  removable: true,
});
const skill = (name: string, over: Partial<SkillSummary> = {}): SkillSummary => ({
  name,
  copies: [],
  readBy: [],
  invokedAs: [name],
  ...over,
});

describe("distinctSources", () => {
  it("offers each folder name once per version, preferring the real folder", () => {
    const link = { ...copy("~/.claude/skills"), version: "a", linkTarget: "~/vault/review" };
    const real = { ...copy("~/.agents/skills"), version: "a" };
    const other = { ...copy("~/.codex/skills", "gstack-review"), version: "a" };
    expect(distinctSources(skill("review", { copies: [link, real, other] }))).toEqual([
      real,
      other,
    ]);
  });
});

describe("copiesToChooseFrom", () => {
  it("only asks when the copies hold different files", () => {
    const own = { ...copy("~/.agents/skills"), version: "a" };
    const renamed = { ...copy("~/.codex/skills", "gstack-review"), version: "a" };
    expect(copiesToChooseFrom(skill("review", { copies: [own, renamed] }))).toEqual([own]);
    const changed = { ...renamed, version: "b" };
    expect(copiesToChooseFrom(skill("review", { copies: [own, changed] }))).toEqual([own, changed]);
  });
});

const uses = (name: string, count: number, lastUsedAt = "2026-12-01T00:00:00.000Z") => ({
  name,
  driver: claudeDriver,
  count,
  lastUsedAt,
});

describe("sortByUsage", () => {
  it("adds up agents, then orders by count, last use and name", () => {
    const usage = usageBySkill({
      history: [],
      uses: [
        uses("often", 2),
        { ...uses("often", 3, "2026-11-01T00:00:00.000Z"), driver: codexDriver },
        uses("lately", 1, "2026-12-05T00:00:00.000Z"),
        uses("once", 1),
      ],
    });
    expect(usage.get("often")).toMatchObject({
      count: 5,
      lastUsedAt: "2026-12-01T00:00:00.000Z",
    });
    const items = ["b-never", "once", "a-never", "lately", "often"].map((name) => skill(name));
    expect(sortByUsage(items, usage).map((item) => item.name)).toEqual([
      "often",
      "lately",
      "once",
      "a-never",
      "b-never",
    ]);
  });
});

describe("groupSkills", () => {
  it("groups by repository, then a shared first word, then author", () => {
    const { groups, loose } = groupSkills([
      ...["a", "b", "c", "d"].map((n) => skill(`blog-${n}`)),
      skill("blog", { author: "Ada" }),
      skill("seo-a", { author: "Ada" }),
      skill("cro", { author: "Ada" }),
      skill("blog-tool", { repo: "owner/repo" }),
      skill("notes"),
    ]);

    expect(groups.map((group) => [group.kind, group.label, group.items.length])).toEqual([
      ["family", "blog", 5],
      ["author", "Ada", 2],
    ]);
    expect(groups[0]?.authors).toEqual(["Ada"]);
    // Nothing shared with another skill: no group of one, and no catch-all.
    expect(loose.map((item) => item.name)).toEqual(["blog-tool", "notes"]);
  });

  it("puts the most used group first and keeps the skills' order", () => {
    const items = [
      skill("a", { repo: "big/one" }),
      skill("b", { repo: "big/one" }),
      skill("c", { repo: "big/one" }),
      skill("d", { repo: "used/two" }),
      skill("e", { repo: "used/two" }),
    ];
    const usage = usageBySkill({ history: [], uses: [uses("e", 4)] });
    const { groups } = groupSkills(sortByUsage(items, usage), items, usage);
    expect(groups.map((group) => [group.label, group.items.map((item) => item.name)])).toEqual([
      ["used/two", ["e", "d"]],
      ["big/one", ["a", "b", "c"]],
    ]);
  });

  it("keeps a skill in its family when a filter hides the others", () => {
    const all = ["a", "b", "c", "d", "e"].map((n) => skill(`blog-${n}`));
    expect(groupSkills(all.slice(0, 1), all).groups.map((group) => group.id)).toEqual([
      "family:blog",
    ]);
  });
});

describe("filterSkills", () => {
  it("separates skills only one agent has from those every agent has", () => {
    const has = (...drivers: Array<SkillReader["driver"]>) =>
      drivers.map((driver) => ({ driver, folders: 1 }));
    const items = [
      skill("both", { readBy: has(claudeDriver, codexDriver) }),
      skill("one", { readBy: has(codexDriver) }),
    ];
    const names = (filter: Parameters<typeof filterSkills>[2]) =>
      filterSkills(items, [claude, codex], filter, "").map((item) => item.name);

    expect(names("every")).toEqual(["both"]);
    expect(names("missing")).toEqual(["one"]);
    expect(names(`only:${codexDriver}`)).toEqual(["one"]);
    expect(names(`only:${claudeDriver}`)).toEqual([]);
  });
});

describe("filterSkills search", () => {
  const items = [skill("council"), skill("marketing-department-brand"), skill("plugin:data-audit")];
  const names = (search: string) =>
    filterSkills(items, [claude], "all", search).map((item) => item.name);

  it("forgives one wrong letter in a name or one of its words", () => {
    expect(names("concil")).toEqual(["council"]);
    expect(names("departmnt")).toEqual(["marketing-department-brand"]);
  });

  it("does not match letters scattered through a long name, or a short typo", () => {
    expect(names("data")).toEqual(["plugin:data-audit"]);
    expect(names("dara")).toEqual([]);
  });
});

describe("agentsLosing", () => {
  const item = (...copies: Array<ReturnType<typeof copy>>) => skill("review", { copies });

  it("keeps an agent that reads another entry", () => {
    const removed = copy("~/.agents/skills");
    expect(agentsLosing(item(removed, copy("~/.codex/skills")), removed, [codex])).toEqual([]);
  });

  it("names an agent whose two folders are one on disk", () => {
    const removed = copy("~/.agents/skills");
    const alias = copy("~/.codex/skills", "review", removed.location);
    expect(agentsLosing(item(removed, alias), removed, [codex])).toEqual([codex]);
  });

  it("leaves out an agent that also has the skill outside these folders", () => {
    const removed = copy("~/.claude/skills");
    const kept = skill("review", {
      copies: [removed],
      readBy: [{ driver: claudeDriver, folders: 1, elsewhere: { plugin: "tools" } }],
    });
    expect(agentsLosing(kept, removed, [claude])).toEqual([]);
  });
});

describe("filterSkills by what happened to a skill", () => {
  it("finds switched off and outdated skills", () => {
    const items = [skill("on"), skill("off"), skill("old", { invokedAs: ["old", "vendor:old"] })];
    const updates = new Map([["old", "differs" as const]]);
    const names = (filter: Parameters<typeof filterSkills>[2]) =>
      filterSkills(items, [claude], filter, "", updates, [["OFF", "vendor:old"]]).map(
        (item) => item.name,
      );
    // One of a skill's names off is neither on nor off, so it shows here too.
    expect(names("off")).toEqual(["off", "old"]);
    expect(names("outdated")).toEqual(["old"]);
  });
});

describe("skillSwitch", () => {
  const two = skill("review", { invokedAs: ["review", "tools:review"] });

  it("is off only when every name is off everywhere being edited", () => {
    expect(skillSwitch([two], [[]])).toBe("on");
    expect(skillSwitch([two], [["review", "tools:review"]])).toBe("off");
    expect(skillSwitch([two], [["review"]])).toBe("mixed");
    expect(skillSwitch([two], [["review", "tools:review"], []])).toBe("mixed");
  });
});

describe("agentState", () => {
  const read = (over: Partial<SkillReader>) =>
    skill("review", { readBy: [{ driver: claudeDriver, folders: 1, ...over }] });

  it("says what each agent gets", () => {
    expect(agentState(skill("review"), claude, "on")).toBe("add");
    expect(agentState(read({}), claude, "on")).toBe("has");
    expect(agentState(read({}), claude, "off")).toBe("hidden");
    expect(agentState(read({ off: 1 }), claude, "on")).toBe("ownOff");
  });

  it("does not claim to hide what the switch cannot", () => {
    expect(agentState(read({ elsewhere: { plugin: "tools" } }), claude, "off")).toBe("has");
    expect(agentState(read({}), { ...claude, canTurnOff: false }, "off")).toBe("has");
  });
});

describe("trimCandidates", () => {
  const read = (name: string, ...drivers: Array<SkillReader["driver"]>) =>
    skill(name, { readBy: drivers.map((driver) => ({ driver, folders: 1 })) });
  const usage = {
    history: [{ driver: claudeDriver, since: "2026-09-01T00:00:00.000Z", estimated: false }],
    uses: [uses("used", 1)],
  };

  it("takes unused skills only where history could have shown a use", () => {
    const items = [
      read("used", claudeDriver),
      read("idle", claudeDriver),
      read("already-off", claudeDriver),
      // Codex keeps no history here, so nothing says this went unused.
      read("shared", claudeDriver, codexDriver),
      read("nobody"),
    ];
    const now = Date.parse("2026-12-01T00:00:00.000Z");
    expect(
      trimCandidates(items, [claude, codex], usage, [["already-off"]], now).map(
        (item) => item.name,
      ),
    ).toEqual(["idle"]);
    expect(trimCandidates(items, [claude, codex], null, [[]], now)).toEqual([]);
    // A few days of history is not enough to call anything unused.
    const soon = Date.parse("2026-09-05T00:00:00.000Z");
    expect(trimCandidates(items, [claude, codex], usage, [[]], soon)).toEqual([]);
  });

  it("leaves a name that a skill being kept also goes by", () => {
    const kept = skill("review", { invokedAs: ["review"] });
    const trimmed = skill("old-review", { invokedAs: ["old-review", "Review"] });
    expect(namesToSwitchOff([trimmed], [kept, trimmed])).toEqual(["old-review"]);
  });
});

describe("skill page", () => {
  it("shows a SKILL.md without its frontmatter", () => {
    expect(skillBody("---\nname: a\n---\n# Title\n")).toBe("# Title");
    expect(skillBody("# Title\n\n---\nrule")).toBe("# Title\n\n---\nrule");
  });

  it("names the files two versions do not share", () => {
    const file = (path: string, digest = "1") => ({ path, digest });
    expect(
      fileDifferences(
        [file("SKILL.md"), file("a.sh"), file("only-left")],
        [file("SKILL.md"), file("a.sh", "2"), file("only-right")],
      ),
    ).toEqual([
      { path: "a.sh", in: "both" },
      { path: "only-left", in: "left" },
      { path: "only-right", in: "right" },
    ]);
  });
});

describe("skillsAcrossDevices", () => {
  it("tells a device without the skill from one that has not answered", () => {
    const here = skill("here");
    const both = skill("both");
    const there = skill("there");
    expect(
      skillsAcrossDevices([[here, both], [both, there], null]).map((row) => [row.name, row.on]),
    ).toEqual([
      ["here", [here, undefined, null]],
      ["both", [both, both, null]],
      ["there", [undefined, there, null]],
    ]);
  });
});
