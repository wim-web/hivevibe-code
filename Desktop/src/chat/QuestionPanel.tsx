// Adapted from T3 Code v0.1.16, apps/web/src/components/chat/ComposerPendingUserInputPanel.tsx (MIT).
import type { AgentQuestion } from "../domain";
import { t } from "../i18n";
import { CheckboxMark } from "../ui/checkbox";
import { cn } from "../ui/cn";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Kbd } from "../ui/kbd";
import { ComposerBanner as Banner } from "./ComposerBanner";
import { MessageMarkdown, type MarkdownActions } from "./Markdown";

interface Props {
  question: AgentQuestion["questions"][number];
  actions: MarkdownActions;
  index: number;
  total: number;
  selected: readonly number[];
  disabled: boolean;
  focused: boolean;
  expanded: boolean;
  toggle: (open: boolean) => void;
  dismiss: () => void;
  choose: (option: number) => void;
}

export function QuestionPanel({ question, actions, index, total, selected, disabled, expanded, focused, toggle, dismiss, choose }: Props) {
  const dismissTitle = t("Dismiss question without answering", "回答せずに質問を閉じる");
  return <Banner.Dock>
    <Banner.Column>
      <Banner.Attachment>
        <Banner.Root data-chat-composer-top-drawer="true" variant="info">
          <Collapsible open={expanded} onOpenChange={toggle}>
            <CollapsibleTrigger render={<Banner.Row render={<button type="button" />} />}
              title={expanded ? t("Hide the question and its options", "質問と選択肢を隠す")
                : t("Show the question and its options", "質問と選択肢を表示")}
              data-pending-user-input-toggle={expanded ? "expanded" : "collapsed"} className="px-4 py-1.5">
              <Banner.Content>
                <span dir="auto" className={cn("min-w-0 text-muted-foreground", expanded ? "wrap-anywhere" : "max-w-1/2 truncate")}>
                  {question.header || t("Question", "質問")}
                </span>
                {!expanded && <>
                  <Banner.Separator />
                  <span dir="auto" className="min-w-0 flex-1 truncate text-start text-secondary-label">{question.prompt}</span>
                </>}
              </Banner.Content>
              <Banner.Actions className="gap-0">
                {total > 1 && <Banner.Count>{index + 1}/{total}</Banner.Count>}
                <Banner.ToggleIcon expanded={expanded} />
                <Banner.Dismiss render={<span role="button" tabIndex={0} />}
                  aria-label={dismissTitle} title={dismissTitle} disabled={disabled} data-pending-user-input-dismiss
                  onClick={event => { event.preventDefault(); event.stopPropagation(); if (!disabled) dismiss(); }}
                  onKeyDown={event => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    event.stopPropagation();
                    if (!disabled) dismiss();
                  }} />
              </Banner.Actions>
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <Banner.Scroll>
                <Banner.Body className="ps-6 pe-4 pb-1 wrap-anywhere sm:ps-5.5">
                  <div className="pt-0.5 text-foreground/85 text-start" dir="auto">
                    <MessageMarkdown text={question.prompt} actions={actions} />
                  </div>
                  <div className="-ms-2 mt-1.5 sm:-ms-1.5">
                    {question.options.map((option, optionIndex) => {
                      const checked = selected.includes(optionIndex);
                      return <div key={optionIndex}>
                        <button type="button" data-slot="question-option" aria-pressed={checked} disabled={disabled}
                          onClick={() => choose(optionIndex)}
                          className={cn(
                            "text-start group flex w-full items-start gap-2.5 rounded-md bg-transparent py-1.5 ps-2 sm:ps-1.5 outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25",
                            checked ? "text-foreground" : "text-foreground/70 hover:bg-muted/30",
                            disabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer",
                          )}>
                          <span className="pointer-events-none flex h-5 shrink-0 items-center">
                            {question.multiSelect ? <CheckboxMark checked={checked} variant="contrast" /> : <OptionRadio checked={checked} />}
                          </span>
                          <span className="min-w-0 flex-1 flex flex-col gap-0.5">
                            <span className="text-sm font-medium" dir="auto">{option.label}</span>
                            {option.description && option.description !== option.label &&
                              <span className="text-secondary-label text-2xs" dir="auto">{option.description}</span>}
                          </span>
                          {optionIndex < 9 && <span aria-hidden className="flex h-5 min-w-7 shrink-0 items-center justify-end sm:min-w-6">
                            <Kbd>{focused && (/Mac/.test(navigator.platform) ? "⌥" : "Alt+")}{optionIndex + 1}</Kbd>
                          </span>}
                        </button>
                      </div>;
                    })}
                  </div>
                </Banner.Body>
              </Banner.Scroll>
            </CollapsiblePanel>
          </Collapsible>
        </Banner.Root>
      </Banner.Attachment>
    </Banner.Column>
  </Banner.Dock>;
}

function OptionRadio({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-full border border-foreground/55 bg-background not-dark:bg-clip-padding sm:size-4 dark:bg-input/32",
        checked ? "shadow-none" : "shadow-xs/5",
      )}
    >
      {checked ? (
        <span className="-inset-px absolute flex items-center justify-center rounded-full bg-primary before:size-2 before:rounded-full before:bg-primary-foreground sm:before:size-1.5 forced-colors:bg-[Highlight]" />
      ) : null}
    </span>
  );
}
