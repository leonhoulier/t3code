// @effect-diagnostics nodeBuiltinImport:off
/**
 * Which skill folders an agent's session files show it using. Claude writes a line naming
 * the folder each time it loads a skill. Codex records no such thing, so a tool call that
 * opens a SKILL.md counts, once a turn.
 *
 * Session files run to gigabytes, so only lines holding a marker are ever decoded.
 */
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export type SkillHistoryFormat = "claude" | "codex";

export interface SkillFileUses {
  /** When the file's first line was written. */
  readonly first?: number | undefined;
  /** The folder holding each used skill, as the file spells it, and when. */
  readonly uses: ReadonlyArray<readonly [folder: string, at: number]>;
}

const CLAUDE_PREFIX = "Base directory for this skill: ";
const NEWLINE = 10;

const decodeLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.optionalKey(Schema.String),
      timestamp: Schema.optionalKey(Schema.String),
      isMeta: Schema.optionalKey(Schema.Unknown),
      message: Schema.optionalKey(Schema.Struct({ content: Schema.optionalKey(Schema.Unknown) })),
      payload: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);

const textsOf = (content: unknown): ReadonlyArray<string> =>
  typeof content === "string"
    ? [content]
    : Array.isArray(content)
      ? content.flatMap((part: { readonly text?: unknown } | null) =>
          typeof part?.text === "string" ? [part.text] : [],
        )
      : [];

// A folder written out in full: globs and variables other than the home folder name nothing.
const SKILL_FILE =
  /((?:~|\$HOME|\$\{HOME\}|\$CODEX_HOME|\$\{CODEX_HOME\})?\/[^\s"'`;|&<>()*?{}$\\]+)\/SKILL\.md/g;

/** The folders of the skills a Codex line shows being opened. */
function codexFolders(payload: {
  readonly type?: unknown;
  readonly role?: unknown;
  readonly name?: unknown;
  readonly arguments?: unknown;
  readonly input?: unknown;
  readonly action?: unknown;
  readonly content?: unknown;
}): ReadonlyArray<string> {
  let text: string;
  if (payload.type === "message") {
    // A skill the user named is put into the conversation with its path.
    if (payload.role !== "user") return [];
    text = textsOf(payload.content)
      .filter((part) => part.startsWith("<skill>"))
      .map((part) => /<path>([^<]*)<\/path>/.exec(part)?.[1] ?? "")
      .join("\n");
  } else if (payload.type === "function_call") {
    text = typeof payload.arguments === "string" ? payload.arguments : "";
  } else if (payload.type === "custom_tool_call" && payload.name !== "apply_patch") {
    text = typeof payload.input === "string" ? payload.input : "";
  } else if (payload.type === "local_shell_call") {
    text = JSON.stringify(payload.action ?? "");
  } else {
    return [];
  }
  return [...text.matchAll(SKILL_FILE)].flatMap((match) =>
    // A patch naming the file is editing it.
    text.slice(Math.max(0, match.index - 6), match.index) === "File: " ? [] : [match[1]!],
  );
}

/** Calls `onLine` once for each line of `block` holding any needle, in order. */
function markedLines(
  block: Buffer,
  needles: ReadonlyArray<Buffer>,
  onLine: (line: Buffer) => void,
) {
  const found = needles.map((needle) => block.indexOf(needle));
  for (;;) {
    let hit = -1;
    for (const index of found) if (index !== -1 && (hit === -1 || index < hit)) hit = index;
    if (hit === -1) return;
    const start = block.lastIndexOf(NEWLINE, hit) + 1;
    let end = block.indexOf(NEWLINE, hit);
    if (end === -1) end = block.length;
    onLine(block.subarray(start, end));
    needles.forEach((needle, i) => {
      if (found[i] !== -1 && found[i]! < end) found[i] = block.indexOf(needle, end);
    });
  }
}

/** Fails when the file can't be read, so the caller doesn't remember it as empty. */
export async function readSkillUses(
  file: string,
  format: SkillHistoryFormat,
  signal?: AbortSignal,
): Promise<SkillFileUses> {
  const source = NodeFS.createReadStream(file, { highWaterMark: 1024 * 1024, signal });
  const chunks: AsyncIterable<Buffer> = file.endsWith(".zst")
    ? source.compose(NodeZlib.createZstdDecompress())
    : source;
  const needles = (
    format === "claude" ? [CLAUDE_PREFIX] : ["SKILL.md", '"type":"turn_context"']
  ).map((needle) => Buffer.from(needle));

  let first: number | undefined;
  const uses: Array<readonly [string, number]> = [];
  const thisTurn = new Set<string>();

  const onLine = (line: Buffer) => {
    if (format === "codex") {
      // Tool output and context snapshots quote paths too, and can be huge.
      const head = line.toString("latin1", 0, 200);
      if (head.includes('"type":"turn_context"')) return thisTurn.clear();
      if (!head.includes('"type":"response_item"')) return;
    }
    const decoded = Option.getOrUndefined(decodeLine(line.toString("utf8")));
    const at = Date.parse(decoded?.timestamp ?? "");
    if (decoded === undefined || Number.isNaN(at)) return;
    if (format === "claude") {
      if (decoded.type !== "user" || decoded.isMeta !== true) return;
      for (const text of textsOf(decoded.message?.content)) {
        if (!text.startsWith(CLAUDE_PREFIX)) continue;
        const folder = text.slice(CLAUDE_PREFIX.length).split("\n", 1)[0]!.trim();
        if (folder) uses.push([folder, at]);
      }
    } else if (typeof decoded.payload === "object" && decoded.payload !== null) {
      for (const folder of codexFolders(decoded.payload)) {
        if (thisTurn.has(folder)) continue;
        thisTurn.add(folder);
        uses.push([folder, at]);
      }
    }
  };

  let pending: Array<Buffer> = [];
  let started = false;
  for await (const chunk of chunks) {
    if (!started) {
      const stamp = /"timestamp":"([^"]+)"/.exec(chunk.toString("latin1", 0, 64 * 1024))?.[1];
      const parsed = Date.parse(stamp ?? "");
      if (!Number.isNaN(parsed)) first = parsed;
      started = true;
    }
    const last = chunk.lastIndexOf(NEWLINE);
    if (last === -1) {
      pending.push(chunk);
      continue;
    }
    const whole = chunk.subarray(0, last + 1);
    markedLines(pending.length === 0 ? whole : Buffer.concat([...pending, whole]), needles, onLine);
    pending = last + 1 < chunk.length ? [chunk.subarray(last + 1)] : [];
  }
  if (pending.length > 0) markedLines(Buffer.concat(pending), needles, onLine);
  return { first, uses };
}
