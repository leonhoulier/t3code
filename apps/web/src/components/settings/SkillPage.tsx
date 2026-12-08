import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, SkillLibraryDocuments, SkillSummary } from "@t3tools/contracts";
import { normalizeLineBreaks, parseDiffFromFile, type FileContents } from "@pierre/diffs";
import { Editor, type EditorFactory } from "@pierre/diffs/edit";
import { EditProvider, File, FileDiff, Virtualizer } from "@pierre/diffs/react";
import { useBlocker } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useRenderedAppearance } from "../../hooks/useTheme";
import { useDiffThemeName } from "../../lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "../../lib/syntaxHighlighting";
import { isMacPlatform } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import ChatMarkdown from "../ChatMarkdown";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import { useEditableAfterHighlight } from "../files/useEditableAfterHighlight";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { isSaveChord } from "../workflows/WorkflowDefinitionEditor.logic";
import { fileDifferences, skillBody } from "./skillsSettings.logic";

type Version = SkillLibraryDocuments["versions"][number];

const letter = (index: number) => String.fromCharCode(65 + index);

/** An edit in progress: the copies it writes, and the text it started from. */
interface Draft {
  readonly paths: readonly [string, ...Array<string>];
  readonly base: string;
  readonly text: string;
}

// The editor can hand back one line ending for a file that mixed them.
const changed = (draft: Draft) =>
  normalizeLineBreaks(draft.text) !== normalizeLineBreaks(draft.base);

/** What a skill says, how its copies differ, and an editor for its SKILL.md. */
export function SkillPage({
  environmentId,
  skill,
  onClose,
  onImprove,
  onSave,
}: {
  readonly environmentId: EnvironmentId;
  readonly skill: SkillSummary | null;
  readonly onClose: () => void;
  readonly onImprove: (skill: SkillSummary) => void;
  /** Writes the text, and says why when it can't. */
  readonly onSave: (
    name: string,
    paths: Draft["paths"],
    previous: string,
    content: string,
  ) => Promise<string | null>;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<Draft | null>(null);
  const dirty = draft !== null && changed(draft);
  const mayDiscard = async () =>
    !dirty ||
    (await (requestConfirmDialog(gt`Discard your changes to this SKILL.md?`, {
      variant: "destructive",
    }) ?? Promise.resolve(false)));
  const close = async () => {
    if (!(await mayDiscard())) return;
    setDraft(null);
    onClose();
  };
  // Leaving by a link in the app, or closing the tab, asks too.
  useBlocker({
    shouldBlockFn: async () => !(await mayDiscard()),
    enableBeforeUnload: () => dirty,
    disabled: !dirty,
  });
  return (
    <Dialog open={skill !== null} onOpenChange={(open) => (open ? undefined : void close())}>
      <DialogPopup className="max-w-3xl">
        {skill === null ? null : (
          <>
            <DialogHeader>
              <DialogTitle>{skill.name}</DialogTitle>
              <DialogDescription>{skill.description}</DialogDescription>
            </DialogHeader>
            <SkillDocuments
              key={skill.name}
              environmentId={environmentId}
              name={skill.name}
              draft={draft}
              setDraft={setDraft}
              mayDiscard={mayDiscard}
              onSave={onSave}
              onImprove={() => {
                onClose();
                onImprove(skill);
              }}
            />
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}

function SkillDocuments({
  environmentId,
  name,
  draft,
  setDraft,
  mayDiscard,
  onSave,
  onImprove,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly draft: Draft | null;
  readonly setDraft: (draft: Draft | null) => void;
  readonly mayDiscard: () => Promise<boolean>;
  readonly onSave: Parameters<typeof SkillPage>[0]["onSave"];
  readonly onImprove: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(
    serverEnvironment.skillLibraryDocuments({ environmentId, input: { name } }),
    m,
  );
  const canSave = useAtomValue(serverEnvironment.skillLibrarySave.permissionAtom(environmentId));
  // By a path, since saving can merge versions and reorder them.
  const [selected, setSelected] = useState("");
  const [comparing, setComparing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const save = async () => {
    if (draft === null || !changed(draft) || saving) return;
    setSaving(true);
    setFailure(null);
    const refused = await onSave(name, draft.paths, draft.base, draft.text);
    setSaving(false);
    setFailure(refused);
    if (refused === null) setDraft(null);
  };

  if (draft !== null) {
    return (
      <>
        <DialogPanel>
          <div
            className="space-y-2"
            onKeyDown={(event) => {
              if (!isSaveChord(event, isMacPlatform(navigator.platform))) return;
              event.preventDefault();
              if (!event.repeat) void save();
            }}
          >
            <SkillEditor base={draft.base} onChange={(text) => setDraft({ ...draft, text })} />
            <p className="text-xs break-all text-muted-foreground">
              {gt`Saves to ${{ paths: draft.paths.join(" · ") }}`}
            </p>
            {/AUTO-GENERATED|do not edit/i.test(draft.base.slice(0, 1000)) ? (
              <p className="text-xs text-warning-foreground">
                <T>This file says it is generated, so an update can replace your changes.</T>
              </p>
            ) : null}
            {failure === null ? null : (
              <p role="alert" className="text-sm text-destructive-foreground">
                {failure}
              </p>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={saving}
            onClick={() =>
              void mayDiscard().then((discard) => {
                if (!discard) return;
                setFailure(null);
                setDraft(null);
              })
            }
          >
            <T>Cancel</T>
          </Button>
          <Button disabled={!changed(draft) || saving} onClick={() => void save()}>
            <T context="verb, save the file">Save</T>
          </Button>
        </DialogFooter>
      </>
    );
  }

  const versions = query.data?.versions;
  if (versions === undefined) {
    return (
      <DialogPanel>
        {query.error === null ? (
          <Spinner size="sm" tone="muted" />
        ) : (
          <p role="alert" className="text-sm text-destructive-foreground">
            {query.error}
          </p>
        )}
      </DialogPanel>
    );
  }
  const index = Math.max(
    0,
    versions.findIndex((entry) => entry.paths.includes(selected)),
  );
  const version = versions[index];
  if (version === undefined) return null;
  // Comparing is always against the first version.
  const other = versions[index === 0 ? 1 : 0];
  const [editable, ...alsoEditable] = version.editablePaths;
  return (
    <>
      <DialogPanel>
        <div className="space-y-3">
          {versions.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1">
              {versions.map((entry, position) => (
                <Button
                  key={entry.paths[0]}
                  size="xs"
                  variant={position === index ? "secondary" : "ghost"}
                  aria-pressed={position === index}
                  onClick={() => setSelected(entry.paths[0] ?? "")}
                >
                  {gt`Version ${{ letter: letter(position) }}`}
                </Button>
              ))}
              <Button
                size="xs"
                variant="outline"
                className="ms-auto"
                aria-pressed={comparing}
                onClick={() => setComparing(!comparing)}
              >
                {comparing ? gt`Read` : gt`Compare`}
              </Button>
            </div>
          ) : null}
          {comparing ? null : (
            <p className="text-xs break-all text-muted-foreground">{version.paths.join(" · ")}</p>
          )}
          {comparing && other !== undefined ? (
            <Comparison
              left={index === 0 ? version : other}
              right={index === 0 ? other : version}
              leftName={letter(0)}
              rightName={letter(index === 0 ? 1 : index)}
            />
          ) : (
            <>
              {/* Skills come from anywhere, so their HTML is shown as text. */}
              <ChatMarkdown
                text={skillBody(version.skillMd)}
                cwd={undefined}
                parseRawHtml={false}
                className="text-sm"
              />
              {version.files.length > 1 ? (
                <div className="space-y-1 border-t border-border/50 pt-2 text-xs text-muted-foreground">
                  <p>
                    <T>Other files</T>
                  </p>
                  <ul>
                    {version.files
                      .filter((file) => file.path !== "SKILL.md")
                      .map((file) => (
                        <li key={file.path}>
                          <code className="break-all">{file.path}</code>
                        </li>
                      ))}
                  </ul>
                  {version.truncated ? (
                    <p>
                      <T>And more.</T>
                    </p>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" onClick={onImprove}>
          <T>Improve in a thread</T>
        </Button>
        {editable === undefined || !canSave ? null : (
          <Button
            onClick={() => {
              setComparing(false);
              setDraft({
                paths: [editable, ...alsoEditable],
                base: version.skillMd,
                text: version.skillMd,
              });
            }}
          >
            <T context="verb, edit the file">Edit</T>
          </Button>
        )}
      </DialogFooter>
    </>
  );
}

const createEditor: EditorFactory<undefined, undefined> = (editorType, options, editStateKey) =>
  new Editor(editorType, options, editStateKey);

function SkillEditor({
  base,
  onChange,
}: {
  readonly base: string;
  readonly onChange: (text: string) => void;
}) {
  return (
    <DiffWorkerPoolProvider>
      <EditorSurface base={base} onChange={onChange} />
    </DiffWorkerPoolProvider>
  );
}

function EditorSurface({ base, onChange }: Parameters<typeof SkillEditor>[0]) {
  const appearance = useRenderedAppearance();
  const theme = useDiffThemeName(appearance);
  // What the editor opened with; typing must not hand it a new file.
  const [file] = useState<FileContents>(() => ({
    name: "SKILL.md",
    contents: base,
    cacheKey: `skill-md:${base}`,
  }));
  const { ready, onPostRender } = useEditableAfterHighlight(file);
  return (
    <div className="h-[50vh] overflow-hidden rounded-lg border">
      <EditProvider createEditor={createEditor}>
        <Virtualizer className="h-full overflow-auto">
          <File
            file={file}
            edit={ready}
            onEditChange={({ file: next }) => onChange(next.contents)}
            options={{
              disableFileHeader: true,
              overflow: "wrap",
              theme,
              themeType: appearance,
              preferredHighlighter: PREFERRED_HIGHLIGHTER,
              onPostRender: (_container, instance, phase) => onPostRender(instance.file, phase),
            }}
            className="min-h-full"
          />
        </Virtualizer>
      </EditProvider>
    </div>
  );
}

function Comparison({
  left,
  right,
  leftName,
  rightName,
}: {
  readonly left: Version;
  readonly right: Version;
  readonly leftName: string;
  readonly rightName: string;
}) {
  const gt = useGT();
  const theme = useDiffThemeName(useRenderedAppearance());
  const differences = fileDifferences(left.files, right.files);
  return (
    <div className="space-y-3">
      <div className="space-y-1 text-xs break-all text-muted-foreground">
        <p>
          {gt`Removed lines are version ${{ letter: leftName }}: ${{ paths: left.paths.join(" · ") }}`}
        </p>
        <p>
          {gt`Added lines are version ${{ letter: rightName }}: ${{ paths: right.paths.join(" · ") }}`}
        </p>
      </div>
      <ul className="space-y-1 text-xs text-muted-foreground">
        {differences.map((file) => (
          <li key={file.path}>
            <code className="break-all">{file.path}</code>{" "}
            {file.in === "both"
              ? gt`differs`
              : gt`only in version ${{ letter: file.in === "left" ? leftName : rightName }}`}
          </li>
        ))}
      </ul>
      {left.skillMd === right.skillMd ? (
        <p className="text-sm">
          <T>The two SKILL.md files are the same.</T>
        </p>
      ) : (
        <div className="overflow-auto rounded-lg border text-xs">
          <DiffWorkerPoolProvider>
            <FileDiff
              fileDiff={parseDiffFromFile(
                { name: "SKILL.md", contents: left.skillMd },
                { name: "SKILL.md", contents: right.skillMd },
              )}
              options={{
                diffStyle: "unified",
                theme,
                overflow: "wrap",
                preferredHighlighter: PREFERRED_HIGHLIGHTER,
              }}
            />
          </DiffWorkerPoolProvider>
        </div>
      )}
    </div>
  );
}
