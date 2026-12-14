// Adapted from T3 Code v0.1.16, components/files/FilePreviewPanel.tsx (MIT).
import { useLayoutEffect, useRef, useState } from "react";
import { VirtualizedFile, type FileContents } from "@pierre/diffs";
import { Editor, type EditorFactory } from "@pierre/diffs/edit";
import { EditProvider, File, Virtualizer } from "@pierre/diffs/react";
import { t } from "../i18n";
import { DIFF_THEME_NAMES, PREFERRED_HIGHLIGHTER } from "../ui/syntaxHighlighting";
import { useColorScheme } from "../ui/useColorScheme";
import surfaceStyles from "../git/diffSurface.css?raw";
import revealStyles from "./fileReveal.css?raw";
import type { FileLocation } from "./contract";
import { restoreFileLineEndings } from "./drafts";

export interface SourceProps {
  text: string;
  editable: boolean;
  location: FileLocation;
  wrap: boolean;
  onChange: (value: string) => void;
  save: () => void;
}

const createFileEditor: EditorFactory<undefined, undefined> = (type, options, key) => new Editor(type, options, key);
type FileEditor = Editor<"file">;
const normalized = (text: string) => text.replace(/\r\n?/g, "\n");

export function sourceSelection(text: string, location: FileLocation) {
  if (location.line === undefined) return;
  const lines = normalized(text).split("\n");
  const start = location.line - 1;
  if (start < 0 || start >= lines.length) return;
  const end = Math.max(start, Math.min((location.endLine ?? start + 1) - 1, lines.length - 1));
  return {
    start: {line: start, character: Math.max(0, Math.min((location.column ?? 1) - 1, lines[start]!.length))},
    end: {line: end, character: lines[end]!.length},
    direction: "forward" as const,
  };
}

export function FileSourceEditor({text, editable, location, wrap, onChange, save}: SourceProps) {
  const theme = useColorScheme();
  const [editor, setEditor] = useState<FileEditor | null>(null);
  const [file, setFile] = useState<FileContents>(() => ({name: location.path, contents: normalized(text)}));
  const [draft, setDraft] = useState<string>();
  const surface = useRef<HTMLDivElement>(null);
  const revealed = useRef<FileLocation>(undefined);
  const applied = useRef<FileLocation>(undefined);
  // An autosave publishes the editor's own text back to the pane. Keeping the
  // source object stable preserves undo history, the caret and IME composition.
  if (normalized(text) !== (draft ?? file.contents)) {
    setFile({name: location.path, contents: normalized(text)});
    setDraft(undefined);
  }
  useLayoutEffect(() => {
    if (document.activeElement?.localName === "file-tree-container") surface.current?.focus({preventScroll: true});
  }, []);
  useLayoutEffect(() => {
    if (!editor || !editable || applied.current === location) return;
    const selection = location.line ? sourceSelection(editor.getText(), location) : undefined;
    applied.current = location;
    if (selection) {
      editor.focus({lineNumber: selection.start.line + 1, character: selection.start.character});
      editor.setSelections([selection]);
    } else if (document.activeElement === surface.current) {
      editor.focus({lineNumber: "first-visible", preventScroll: true});
    }
  }, [editor, editable, location]);
  return <EditProvider createEditor={createFileEditor}>
    <div ref={surface} role="textbox" aria-multiline="true" aria-readonly={!editable} tabIndex={-1}
      aria-label={t("File Contents", "ファイルの内容")} className="flex min-h-0 flex-1 outline-none" data-file-content-focus=""
      onFocus={event => {
        if (event.target === event.currentTarget && editor) {
          editor.focus(editor.getViewState().selections?.length ? {preventScroll: true} : {preventScroll: true, lineNumber: "first-visible"});
        }
      }}
      onKeyDown={event => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          save();
        }
      }}>
      <Virtualizer className="file-preview-virtualizer min-h-0 flex-1 overflow-auto"
        config={{overscrollSize: 600, intersectionObserverMargin: 1200}}>
        <File file={file} edit={editable}
          editorOptions={{onAttach: next => setEditor(next), onComplete: () => setEditor(null)}}
          onEditChange={({file: next, editor}) => {
            const value = normalized(next.contents);
            if (draft === undefined && value === file.contents) {
              editor.getEditState()?.document?.clearHistory();
              return;
            }
            if (value === normalized(text)) return;
            setDraft(value);
            onChange(restoreFileLineEndings(text, value));
          }}
          options={{
            disableFileHeader: true, overflow: wrap ? "wrap" : "scroll",
            theme: DIFF_THEME_NAMES[theme], themeType: theme, preferredHighlighter: PREFERRED_HIGHLIGHTER,
            unsafeCSS: surfaceStyles + revealStyles,
            onPostRender: (container, instance) => {
              const root = container.shadowRoot ?? container;
              const line = location.line;
              for (const row of root.querySelectorAll("[data-file-link-reveal]")) row.removeAttribute("data-file-link-reveal");
              if (!line) {
                revealed.current = undefined;
                return;
              }
              for (const row of root.querySelectorAll(`[data-line="${line}"], [data-column-number="${line}"]`)) {
                row.setAttribute("data-file-link-reveal", "");
              }
              if (revealed.current !== location && instance instanceof VirtualizedFile) {
                revealed.current = location;
                instance.scrollToLine(line, "center", () => {});
              }
            },
          }} />
      </Virtualizer>
    </div>
  </EditProvider>;
}
