import { ProviderDriverKind, type SkillReader, type SkillSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { agentsLosing, distinctSources, filterSkills, groupSkills } from "./skillsSettings.logic";

const claudeDriver = ProviderDriverKind.make("claudeAgent");
const codexDriver = ProviderDriverKind.make("codex");
const claude = {
  driver: claudeDriver,
  label: "Claude",
  readFolders: ["~/.claude/skills"],
  linkFolder: "~/.claude/skills",
};
const codex = {
  driver: codexDriver,
  label: "Codex",
  readFolders: ["~/.agents/skills", "~/.codex/skills"],
  linkFolder: "~/.agents/skills",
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

describe("groupSkills", () => {
  it("groups by repository, then a shared first word, then author", () => {
    const groups = groupSkills([
      ...["a", "b", "c", "d"].map((n) => skill(`blog-${n}`)),
      skill("blog", { author: "Ada" }),
      skill("seo-a", { author: "Ada" }),
      skill("blog-tool", { repo: "owner/repo" }),
      skill("notes"),
    ]);

    expect(groups.map((group) => [group.kind, group.label, group.items.length])).toEqual([
      ["family", "blog", 5],
      ["author", "Ada", 1],
      ["repo", "owner/repo", 1],
      ["other", "", 1],
    ]);
    expect(groups[0]?.authors).toEqual(["Ada"]);
  });

  it("keeps a skill in its family when a filter hides the others", () => {
    const all = ["a", "b", "c", "d", "e"].map((n) => skill(`blog-${n}`));
    expect(groupSkills(all.slice(0, 1), all).map((group) => group.id)).toEqual(["family:blog"]);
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
