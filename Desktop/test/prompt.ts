import type { TiptapEditorHTMLElement } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { editorPosition, promptContent, promptText } from "../src/chat/promptDocument";

// Base UI waits for viewport animations. jsdom does not implement Web Animations.
if (typeof Element !== "undefined") Element.prototype.getAnimations ??= () => [];

// jsdom provides Range without geometry. ProseMirror measures the caret after editing.
if (typeof Range !== "undefined" && !Range.prototype.getClientRects) {
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
  });
}

export function editPrompt(element: TiptapEditorHTMLElement, value: string, position = value.length) {
  const editor = element.editor;
  if (!editor) throw new Error("No active prompt editor");
  const { state } = editor;
  const next = state.schema.nodeFromJSON(promptContent(value));
  const edit = state.tr.replaceWith(0, state.doc.content.size, next.content);
  editor.view.dispatch(edit.setSelection(TextSelection.create(edit.doc, editorPosition(edit.doc, position))));
}

export function draftText(element: TiptapEditorHTMLElement) {
  if (!element.editor) throw new Error("No active prompt editor");
  return promptText(element.editor.state.doc);
}
