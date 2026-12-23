import { ChevronDown, Folder, FolderGit2, FolderPlus, GitFork, LoaderCircle } from "lucide-react";
import { useState } from "react";
import type { ThreadEnvironment } from "../domain";
import { t } from "../i18n";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { forkPlaces } from "./forkPlaces";

const icons = { local: Folder, worktree: FolderGit2, cow: FolderPlus };

/** Forks at once into the default place. The arrow next to it offers the others, where there are any. */
export function ForkButton({ place, onFork }: {
  /** Where the fork starts by default. Left out where a fork has no choice of place. */
  place?: ThreadEnvironment;
  onFork: (place?: ThreadEnvironment) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const label = t("Fork from this response", "この回答から分岐");
  const choose = t("Choose where to fork", "分岐先を選ぶ");
  const places = forkPlaces();
  const initial = place && places.find(({ id }) => id === place);
  const fork = (chosen?: ThreadEnvironment) => {
    setBusy(true);
    void onFork(chosen).finally(() => setBusy(false));
  };
  return <span className="hvc-chat-fork" aria-busy={busy}>
    <button className="icon" type="button" disabled={busy} title={initial ? `${label} · ${initial.label}` : label} aria-label={label} onClick={() => fork()}>
      {busy ? <LoaderCircle size={14} className="hvc-chat-spin" /> : <GitFork size={14} />}
    </button>
    {place && <Menu>
      <MenuTrigger render={<button className="icon hvc-chat-fork-places" type="button" disabled={busy} title={choose} aria-label={choose} />}>
        <ChevronDown size={12} />
      </MenuTrigger>
      <MenuPopup align="start" aria-label={choose}>
        {places.map(({ id, label, detail }) => {
          const Icon = icons[id];
          return <MenuItem key={id} className="items-start py-1.5" onClick={() => fork(id)}>
            <Icon className="mt-0.5 size-4" />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2">{label}
                {id === place && <small className="rounded-sm border border-border px-1 text-[10px] leading-4 text-muted-foreground">{t("Default", "既定")}</small>}
              </span>
              <small className="block text-xs text-muted-foreground">{detail}</small>
            </span>
          </MenuItem>;
        })}
      </MenuPopup>
    </Menu>}
  </span>;
}
