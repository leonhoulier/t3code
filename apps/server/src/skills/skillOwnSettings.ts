/**
 * What an agent's own settings turn off: Claude by `skillOverrides` in settings.json,
 * Codex by `[[skills.config]]` in config.toml. T3 only reads them. Its own switch is
 * `disabledSkills`, which reaches a session without touching either file.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { parse as parseToml } from "smol-toml";

const decodeObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** The skill folder names Claude's settings turn off. */
export function claudeOff(settings: string | undefined): ReadonlySet<string> {
  const overrides = record(
    Option.getOrUndefined(decodeObject(settings ?? "{}"))?.["skillOverrides"],
  );
  return new Set(Object.keys(overrides ?? {}).filter((name) => overrides![name] === "off"));
}

function codexEntries(config: string) {
  try {
    const entries = record(parseToml(config)["skills"])?.["config"];
    return Array.isArray(entries) ? entries.map((entry) => record(entry) ?? {}) : [];
  } catch {
    return [];
  }
}

/** Which skills Codex's config turns off: by declared name, or by SKILL.md path. */
export function codexOff(config: string | undefined) {
  const names = new Set<string>();
  /** Lower case, as the file systems T3 meets mostly ignore it. */
  const paths = new Set<string>();
  for (const entry of codexEntries(config ?? "")) {
    if (entry["enabled"] !== false) continue;
    if (typeof entry["name"] === "string") names.add(entry["name"]);
    if (typeof entry["path"] === "string") paths.add(entry["path"].toLowerCase());
  }
  return { names, paths };
}
