// Adapted from T3 Code v0.1.16, apps/web/src/components/ComposerPromptEditorTiptap.tsx (MIT).
// The renderer edits a plain hvc draft. Only existing references become atomic inline nodes.
import { Extension, Node, type TiptapEditorHTMLElement } from "@tiptap/core";
import { Document } from "@tiptap/extension-document";
import { Paragraph } from "@tiptap/extension-paragraph";
import { Text } from "@tiptap/extension-text";
import { UndoRedo } from "@tiptap/extensions";
import { closeHistory } from "@tiptap/pm/history";
import { Slice } from "@tiptap/pm/model";
import { EditorState, Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { COMPOSER_UNDO_GROUP_DELAY, groupUndoByChangeKind, markAsClipboardEdit, markAsCompositionReplace, type ComposerChangeKind } from "./composerUndoGrouping";
import { EditorContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor, type NodeViewProps, type UseEditorOptions } from "@tiptap/react";
import { CircleDot, GitPullRequest, MessagesSquare, Paperclip } from "lucide-react";
import { createContext, useContext, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type ClipboardEvent, type KeyboardEvent, type RefObject } from "react";

import type { ComposerAttachment, Project, ThreadState } from "../domain";
import { t } from "../i18n";
import { ProjectIcon } from "../sidebar/controls";
import { ContextChip, ContextChipLabel } from "../ui/ContextChip";
import { PierreEntryIcon } from "../ui/PierreEntryIcon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { attachmentSize, fileSizeLabel } from "./attachments";
import { SkillChipIcon, middleTruncateAttachmentName } from "./composerInlineChip";
import { maxDraftLength } from "./contract";
import { editorPosition, promptContent, promptSkills, promptText, referenceIDs, type PromptToken } from "./promptDocument";
import "./prompt.css";

export type PromptElement = TiptapEditorHTMLElement;

interface TokenActions {
  /** Whose icon a side chat's chip shows. */
  project?: Project;
  references: ComposerAttachment[];
  open?(token: PromptToken, external: boolean): void;
}

interface Props extends TokenActions {
  field: RefObject<PromptElement | null>;
  caret: RefObject<number | undefined>;
  value: string;
  commands?: ThreadState["commands"];
  plainText?: boolean;
  readOnly: boolean;
  controls?: string;
  activeOption?: string;
  label: string;
  placeholder: string;
  onChange(text: string, position: number, references: ComposerAttachment[]): void;
  onSelect?(text: string, position: number): void;
  onFocus(): void;
  onBlur(): void;
  onCompositionChange?(composing: boolean): void;
  onKeyDown(event: KeyboardEvent<HTMLDivElement>): void;
  onKeyUp?(event: KeyboardEvent<HTMLDivElement>): void;
  onPaste?(event: ClipboardEvent<HTMLDivElement>): void;
}

const actions = createContext<TokenActions | null>(null);
function TokenView({ node }: NodeViewProps) {
  const { kind, target, label } = node.attrs as PromptToken;
  const context = useContext(actions);
  const side = kind === "side";
  const attachment = kind === "file" && context?.references.find(item => item.id === target);
  const size = attachment && attachment.storedFile ? fileSizeLabel(attachment.storedFile.sizeBytes)
    : attachment && attachment.payload ? attachmentSize(attachment.payload) : "";
  const title = kind === "file" ? t("Attached file, " + label + ", " + size, "添付ファイル、" + label + "、" + size)
    : kind === "mention" ? t("Preview " + target, target + " をプレビュー")
    : side || kind === "thread" ? t("Thread, " + label, "スレッド、" + label) : label;
  const chip = <ContextChip kind={side ? "thread" : kind === "file" ? "neutral" : kind === "issue" ? "pull-request" : kind} dir="ltr" contentEditable={false} spellCheck={false}
    render={kind === "skill" ? undefined : <button type="button" tabIndex={-1} />}
    aria-label={title} data-composer-mention-chip={kind === "mention" || undefined}
    onClick={event => context?.open?.(node.attrs as PromptToken, event.metaKey || event.ctrlKey)}>
    {kind === "mention" ? <PierreEntryIcon pathValue={target} kind="file" />
      : side && context?.project ? <ProjectIcon project={context.project} size={14} />
      : kind === "thread" ? <MessagesSquare /> : kind === "skill" ? <SkillChipIcon />
      : kind === "file" ? <Paperclip /> : kind === "issue" ? <CircleDot />
      : <GitPullRequest />}
    <ContextChipLabel>{kind === "file" ? middleTruncateAttachmentName(label) : label}</ContextChipLabel>
  </ContextChip>;
  return <NodeViewWrapper as="span" className="relative inline-flex min-w-0 max-w-full select-none items-baseline">
    <Tooltip><TooltipTrigger data-slot="context-chip" render={chip} /><TooltipPopup>{side || kind === "file" ? label : target}</TooltipPopup></Tooltip>
    {(side || kind === "file") && <span className="whitespace-pre" aria-hidden>{" "}</span>}
  </NodeViewWrapper>;
}

const Token = Node.create({
  name: "promptToken", group: "inline", inline: true, atom: true, selectable: true,
  addAttributes: () => ({ kind: { default: "" }, target: { default: "" }, label: { default: "" }, source: { default: "" } }),
  renderText: ({ node }) => node.attrs.source,
  renderHTML: ({ node }) => ["span", { "data-prompt-token": node.attrs.kind }, node.attrs.source],
  addNodeView: () => ReactNodeViewRenderer(TokenView),
});

const ChipSelectionPluginKey = new PluginKey<DecorationSet>("composer-chip-range-selection");

/** Highlights chips inside a text selection; their node views draw no native highlight. */
const ComposerChipSelectionExtension = Extension.create({
  name: "composer-chip-range-selection",
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: ChipSelectionPluginKey,
        state: {
          init: (_, state) => chipSelectionDecorations(state),
          apply: (tr, old, _, state) =>
            tr.docChanged || tr.selectionSet ? chipSelectionDecorations(state) : old,
        },
        props: {
          decorations: (state) => ChipSelectionPluginKey.getState(state),
          handleDOMEvents: {
            // Chrome's IME skips deleting a range bounded by a user-select: none chip.
            compositionstart: (view) => {
              if (view.editable && ChipSelectionPluginKey.getState(view.state)?.find().length) {
                view.dispatch(markAsCompositionReplace(view.state.tr.deleteSelection()));
              }
              return false;
            },
          },
        },
      }),
    ];
  },
});

function chipSelectionDecorations({ doc, selection }: EditorState): DecorationSet {
  if (selection.empty) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  doc.nodesBetween(selection.from, selection.to, (node, pos) => {
    if (node.type.name !== "promptToken") return true;
    decorations.push(
      Decoration.node(pos, pos + node.nodeSize, { class: "composer-chip-range-selected" }),
    );
    return false;
  });
  return DecorationSet.create(doc, decorations);
}

/** Decide grouping in dispatch middleware before the history plugin applies the transaction. */
const ComposerUndoGroupingExtension = Extension.create<
  Record<string, never>,
  { previous: ComposerChangeKind | null }
>({
  name: "composer-undo-grouping",
  addStorage() {
    return { previous: null };
  },
  dispatchTransaction({ transaction, next }) {
    this.storage.previous = groupUndoByChangeKind(transaction, this.storage.previous);
    next(transaction);
  },
});

const Limit = Extension.create({
  name: "promptLimit",
  addProseMirrorPlugins: () => [new Plugin({
    filterTransaction: transaction => !transaction.docChanged || promptText(transaction.doc).length <= maxDraftLength,
  })],
});

export function promptSelection(element?: PromptElement | null) {
  const state = element?.editor?.state;
  if (!state) return;
  const { from, to } = state.selection;
  return { start: promptText(state.doc, from).length, end: promptText(state.doc, to).length };
}

export function PromptEditor(props: Props) {
  const latest = useRef(props);
  latest.current = props;
  const skills = useMemo(() => promptSkills(props.commands), [props.commands]);
  const skillKey = useMemo(() => JSON.stringify([...skills]), [skills]);
  const appliedSkills = useRef(skillKey);
  const skillRef = useRef(skills);
  skillRef.current = skills;
  const attachments = useRef(new Map<string, ComposerAttachment>());
  for (const reference of props.references) attachments.current.set(reference.id, reference);
  const composing = useRef(false);
  const lastDraft = useRef<{ text: string; ids: string[] } | undefined>(undefined);
  // Tiptap reapplies changed options to the live view. Keep the configuration
  // stable across keystrokes and workspace updates, and read live values via refs.
  const [options] = useState<UseEditorOptions>(() => ({
    extensions: [
      Document, Paragraph, Text, Token, Limit, ComposerChipSelectionExtension, ComposerUndoGroupingExtension,
      UndoRedo.configure({newGroupDelay: COMPOSER_UNDO_GROUP_DELAY}),
    ],
    injectCSS: false,
    shouldRerenderOnTransaction: false,
    content: promptContent(props.value, props.references, skills, props.plainText),
    enableInputRules: false,
    enablePasteRules: false,
    editorProps: {
      attributes: {
        class: "hvc-chat-prompt composer-tiptap", role: "textbox", "aria-multiline": "true",
        "aria-autocomplete": "list", "data-keybinding-scope": "composer", spellcheck: "true",
      },
      // Modified Enter belongs to the application's remappable send binding.
      // Let it bubble without running ProseMirror's paragraph command first.
      handleDOMEvents: { keydown: (_view, event) => event.key === "Enter" && (event.metaKey || event.ctrlKey) },
      clipboardTextSerializer: slice => slice.content.textBetween(0, slice.content.size, "\n", node => node.attrs.source ?? ""),
      handlePaste(view, event) {
        // The parent handles files and large pasted text. Pasted HTML cannot create references.
        if (latest.current.readOnly || composing.current) return true;
        const value = event.clipboardData?.getData("text/plain")?.replace(/\r\n?/g, "\n");
        if (value) {
          const parsed = view.state.schema.nodeFromJSON(promptContent(value, [], skillRef.current, latest.current.plainText));
          view.dispatch(markAsClipboardEdit(view.state.tr.replaceSelection(new Slice(parsed.content, 1, 1)).scrollIntoView(), "paste"));
        }
        return true;
      },
      // Only the outer composer imports a file or a workspace reference. An HTML
      // fallback on the same drag must not also insert text into ProseMirror.
      handleDrop: () => true,
    },
    onUpdate({ editor, transaction }) {
      if (transaction.getMeta("hvcDraft")) return;
      const { doc, selection } = editor.state;
      const text = promptText(doc);
      const ids = referenceIDs(doc);
      const refs = ids.flatMap(id => attachments.current.get(id) ?? []);
      lastDraft.current = { text, ids };
      latest.current.onChange(text, promptText(doc, selection.from).length, refs);
    },
    onSelectionUpdate({ editor, transaction }) {
      if (transaction.docChanged || transaction.getMeta("hvcDraft")) return;
      const { doc, selection } = editor.state;
      latest.current.onSelect?.(promptText(doc), promptText(doc, selection.from).length);
    },
  }));
  const editor = useEditor({ ...options, editable: !props.readOnly });
  useImperativeHandle(props.field, () => editor.view.dom, [editor]);

  useLayoutEffect(() => {
    const element = editor.view.dom;
    if (editor.isEditable === props.readOnly) editor.setEditable(!props.readOnly, false);
    const attributes = {
      "aria-label": props.label, "aria-activedescendant": props.activeOption, "aria-controls": props.controls,
      "aria-readonly": props.readOnly ? "true" : undefined, "aria-placeholder": props.placeholder,
      "data-placeholder": !props.value && !props.references.length ? props.placeholder : undefined,
    };
    for (const [name, value] of Object.entries(attributes)) {
      if (value === undefined) element.removeAttribute(name);
      else if (element.getAttribute(name) !== value) element.setAttribute(name, value);
    }
  }, [editor, props.label, props.placeholder, props.activeOption, props.controls, props.readOnly, props.value, props.references.length]);

  const referenceKey = JSON.stringify(props.references.map(({ id, name }) => [id, name]));
  useLayoutEffect(() => {
    if (composing.current || editor.isDestroyed) return;
    const { state, view } = editor;
    const caret = props.caret.current;
    props.caret.current = undefined;
    const emitted = lastDraft.current;
    lastDraft.current = undefined;
    const skillsChanged = appliedSkills.current !== skillKey;
    appliedSkills.current = skillKey;
    if (!skillsChanged && emitted && caret === undefined && emitted.text === props.value && emitted.ids.length === props.references.length &&
        props.references.every((a, i) => a.id === emitted.ids[i])) return;
    const ids = referenceIDs(state.doc);
    const sameReferences = ids.length === props.references.length && props.references.every((a, i) => ids[i] === a.id);
    const sameText = props.value === promptText(state.doc);
    if (sameReferences && sameText && caret === undefined) {
      if (!skillsChanged || !props.value.includes("$")) return;
      // The command list may arrive after a saved draft. Only replace the
      // changed range so the editor keeps the user's selection and history.
      const next = state.schema.nodeFromJSON(promptContent(props.value, props.references, skills, props.plainText));
      const start = state.doc.content.findDiffStart(next.content);
      const end = state.doc.content.findDiffEnd(next.content);
      if (start == null || !end) return;
      const overlap = Math.max(0, start - Math.min(end.a, end.b));
      const tr = state.tr.replace(start, end.a + overlap, next.slice(start, end.b + overlap));
      const map = (pos: number) => editorPosition(tr.doc, promptText(state.doc, pos).length);
      tr.setSelection(TextSelection.create(tr.doc, map(state.selection.anchor), map(state.selection.head)));
      view.dispatch(tr.setMeta("hvcDraft", true).setMeta("addToHistory", false));
      return;
    }
    const doc = state.schema.nodeFromJSON(promptContent(props.value, props.references, skills, props.plainText));
    const position = editorPosition(doc, caret ?? props.value.length);
    if (caret !== undefined) {
      const transaction = closeHistory(state.tr).replaceWith(0, state.doc.content.size, doc.content);
      transaction.setSelection(TextSelection.create(transaction.doc, position));
      view.dispatch(transaction.setMeta("hvcDraft", true));
    } else {
      // A new draft (send, queue edit, restore or thread switch) owns its own undo history.
      attachments.current = new Map(props.references.map(item => [item.id, item]));
      view.updateState(EditorState.create({ doc, plugins: state.plugins, selection: TextSelection.create(doc, position) }));
    }
  }, [editor, props.value, referenceKey, props.caret, skills, skillKey]);

  return <actions.Provider value={props}>
    <EditorContent editor={editor} className="hvc-chat-editor"
      onFocus={props.onFocus} onBlur={props.onBlur}
      onCompositionStartCapture={() => { composing.current = true; props.onCompositionChange?.(true); }}
      onCompositionEndCapture={() => { composing.current = false; props.onCompositionChange?.(false); }}
      onKeyDownCapture={event => {
        if (event.target !== editor.view.dom) return;
        props.onKeyDown(event);
        if (!event.defaultPrevented && !composing.current && !event.nativeEvent.isComposing && event.keyCode !== 229 &&
            event.key === "Enter" && !event.metaKey && !event.ctrlKey && !props.readOnly) {
          event.preventDefault();
          editor.commands.splitBlock();
        }
      }} onKeyUp={props.onKeyUp} onPasteCapture={props.onPaste} />
  </actions.Provider>;
}
