import { describe, expect, it } from "vite-plus/test";

import { claudeOff, codexOff } from "./skillOwnSettings.ts";

describe("an agent's own settings", () => {
  it("lists what Claude turns off, and ignores other overrides", () => {
    const settings = JSON.stringify({ skillOverrides: { notes: "name-only", old: "off" } });
    expect([...claudeOff(settings)]).toEqual(["old"]);
    expect(claudeOff("{ not json").size).toBe(0);
  });

  it("lists what Codex turns off, by name and by path", () => {
    const off = codexOff(`
[[skills.config]]
name = "alpha"
enabled = false

[[skills.config]]
path = "/s/Beta/SKILL.md"
enabled = false

[[skills.config]]
name = "gamma"
enabled = true
`);
    expect([...off.names]).toEqual(["alpha"]);
    expect([...off.paths]).toEqual(["/s/beta/skill.md"]);
    expect(codexOff("model =").names.size).toBe(0);
  });
});
