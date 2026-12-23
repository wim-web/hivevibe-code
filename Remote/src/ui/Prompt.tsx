// The Mac composer's own prompt editor and menu, on this page: what is typed after @, #, / or $ is completed by the
// Mac, and what is picked becomes the chip the Mac shows for it. The browser loads this apart from the page itself.
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { continuingMention, detectTrigger, replaceTrigger, sameTrigger, type ComposerTrigger } from "../../../Desktop/src/chat/logic";
import { PromptEditor, type PromptElement } from "../../../Desktop/src/chat/PromptEditor";
import { Suggestions } from "../../../Desktop/src/chat/Suggestions";
import type { ThreadState } from "../../../Desktop/src/domain";
import { contextAccents } from "../../../Desktop/src/ui/contextAccents";
import { PortalContainerContext } from "../../../Desktop/src/ui/portal-container";
import type { Outcome, Suggestion, SuggestionTrigger } from "../shared/protocol";
import { problem } from "./Composer";
import type { Text } from "./text";
import "./prompt.css";

export interface PromptProps {
  value: string;
  change: (text: string) => void;
  /** Asks the Mac what its composer's menu lists for what is being typed. Without it nothing is completed. */
  suggest?: (trigger: SuggestionTrigger) => Promise<Outcome>;
  /** Opens the model sheet, which `/model` leads to. */
  chooseModel?: () => void;
  readOnly: boolean;
  label: string;
  placeholder: string;
  t: Text;
}

type Commands = NonNullable<ThreadState["commands"]>;

/** The skills the Mac has offered while the page is open: a `$name` among them is shown as its chip. */
let offeredSkills: Commands = [];

function rememberSkills(items: readonly Suggestion[]): Commands {
  const added = items.flatMap(({ skill }): Commands => skill && !offeredSkills.some(({ name }) => name === "skill:" + skill.name)
    ? [{ name: "skill:" + skill.name, source: "skill", displayName: skill.displayName }] : []);
  if (added.length) offeredSkills = [...offeredSkills, ...added];
  return offeredSkills;
}

/** The chips' colours in the Mac's default theme, light and dark. */
const accents = Object.fromEntries(Object.entries(contextAccents.light["t3-code"]).map(([name, light]) =>
  ["--context-chip-" + name, `light-dark(${light}, ${contextAccents.dark["t3-code"][name as keyof typeof contextAccents.dark["t3-code"]]})`]));

/** The rows for what is being typed, asked of the Mac a moment after the typing stops. */
function useSuggestions(trigger: ComposerTrigger | undefined, text: string, suggest: PromptProps["suggest"], t: Text) {
  const [found, setFound] = useState<{ key: string; items: Suggestion[]; error?: string }>();
  const [skills, setSkills] = useState(offeredSkills);
  const wanted: SuggestionTrigger | undefined = trigger
    && { kind: trigger.kind, query: trigger.query, atStart: !text.slice(0, trigger.rangeStart).trim() };
  const key = wanted ? JSON.stringify(wanted) : "";
  const latest = useRef({ suggest, wanted, t });
  latest.current = { suggest, wanted, t };
  useEffect(() => {
    const { suggest, wanted } = latest.current;
    if (!suggest || !wanted) return;
    let active = true;
    const timer = setTimeout(() => {
      void suggest(wanted).catch((): Outcome => ({ ok: false, error: "network" })).then((outcome) => {
        if (!active) return;
        if (!outcome.ok) return setFound({ key, items: [], error: problem(outcome.error, latest.current.t) });
        const items = outcome.suggestions ?? [];
        setSkills(rememberSkills(items));
        setFound({ key, items });
      });
    }, 100);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [key]);
  const current = found?.key === key ? found : undefined;
  return { items: current?.items ?? [], loading: !!key && !current, error: current?.error, skills };
}

export default function Prompt({ value, change, suggest, chooseModel, readOnly, label, placeholder, t }: PromptProps) {
  const field = useRef<PromptElement>(null);
  const caret = useRef<number>(undefined);
  const menu = useRef<HTMLDivElement>(null);
  const listbox = useId();
  const [layer, setLayer] = useState<HTMLElement | null>(null);
  const [cursor, setCursor] = useState(value.length);
  const [focused, setFocused] = useState(false);
  const [composing, setComposing] = useState(false);
  const [dismissed, setDismissed] = useState<ComposerTrigger>();
  const [selected, setSelected] = useState(0);
  const previousMention = useRef<ComposerTrigger>(undefined);

  const currentTrigger = detectTrigger(value, cursor) ?? continuingMention(value, cursor, previousMention.current);
  const trigger = suggest && focused && !composing && currentTrigger && !sameTrigger(currentTrigger, dismissed) ? currentTrigger : undefined;
  const { items, loading, error, skills } = useSuggestions(trigger, value, suggest, t);
  const index = Math.min(selected, Math.max(0, items.length - 1));

  useEffect(() => {
    if (!trigger) return;
    const close = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !field.current?.contains(target)) setDismissed(trigger);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [trigger]);

  const track = (text: string, position: number) => {
    const next = detectTrigger(text, position) ?? continuingMention(text, position, previousMention.current);
    previousMention.current = next?.kind === "path" ? next : undefined;
    if (!sameTrigger(next, dismissed)) setDismissed(undefined);
    setCursor(position);
    if (!sameTrigger(next, currentTrigger) || next?.query !== currentTrigger?.query) setSelected(0);
  };
  const pick = (item: Suggestion) => {
    if (!trigger) return;
    const next = replaceTrigger(value, trigger, item.replacement);
    const text = item.operation && !next.text.trim() ? "" : next.text;
    caret.current = Math.min(text.length, next.cursor);
    change(text);
    track(text, caret.current);
    setDismissed(trigger);
    field.current?.focus();
    if (item.operation === "model") chooseModel?.();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!trigger || composing || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setDismissed(trigger);
    } else if (items.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      setSelected((index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
    } else if ((event.key === "Tab" || event.key === "Enter") && !event.shiftKey && !event.metaKey && !event.ctrlKey && items[index]) {
      event.preventDefault();
      pick(items[index]);
    }
  };

  return (
    <PortalContainerContext value={layer ?? undefined}>
      <div className="prompt hvc-parts" style={accents}>
        <PromptEditor field={field} caret={caret} value={value} references={noReferences} commands={skills} readOnly={readOnly}
          label={label} placeholder={placeholder} controls={trigger ? listbox : undefined}
          activeOption={trigger && items.length ? `${listbox}-${index}` : undefined}
          onChange={(text, position) => {
            change(text);
            track(text, position);
          }}
          onSelect={track} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
          onCompositionChange={setComposing} onKeyDown={onKeyDown} />
        {trigger && layer ? (
          <Suggestions anchor={field.current} id={listbox} menu={menu} items={items} index={index} select={pick}
            setIndex={setSelected} loading={loading} error={error} />
        ) : null}
      </div>
      {createPortal(<div ref={setLayer} className="hvc-parts" style={accents} />, document.body)}
    </PortalContainerContext>
  );
}

const noReferences: never[] = [];
