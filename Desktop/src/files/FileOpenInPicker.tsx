// T3 Code v0.1.16 OpenInPicker.tsx, using the choices from HiveVibe Code's FileOpenInButton.
import { ChevronDown, SquareArrowOutUpRight } from "lucide-react";
import { EditorIcon } from "../details/EditorIcon";
import { fileManagerID } from "../details/editors";
import { t } from "../i18n";
import { Button } from "../ui/button";
import { Group, GroupSeparator } from "../ui/group";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useFileSetting } from "./fileUi";

export function FileOpenInPicker({folder, onOpen}: {folder: boolean; onOpen: (action: "open" | "reveal") => void}) {
  const [finder, chooseFinder] = useFileSetting("open-in-finder", false);
  const primary = t("Open file in preferred editor", "優先エディターでファイルを開く");
  const choose = t("Choose editor", "エディターを選択");
  return <Group aria-label={t("Open in editor", "エディターで開く")} role="group">
    <Tooltip>
      <TooltipTrigger render={<Button variant="outline" size="xs" data-toolbar-control="" aria-label={primary}
        onClick={() => onOpen(finder && !folder ? "reveal" : "open")} />}>
        {finder || folder ? <EditorIcon id={fileManagerID} /> : <SquareArrowOutUpRight className="size-3.5" />}
      </TooltipTrigger>
      <TooltipPopup side="bottom">{primary}</TooltipPopup>
    </Tooltip>
    <GroupSeparator />
    <Menu>
      <Tooltip>
        <TooltipTrigger render={<MenuTrigger render={<Button aria-label={choose} data-toolbar-control="" size="icon-xs" variant="outline" />} />}>
          <ChevronDown className="size-4" />
        </TooltipTrigger>
        <TooltipPopup side="bottom">{choose}</TooltipPopup>
      </Tooltip>
      <MenuPopup align="end" aria-label={choose}>
        {!folder && <MenuItem onClick={() => chooseFinder(false)} aria-current={!finder || undefined}>
          <SquareArrowOutUpRight className="size-4" /><MenuItemLabel>{t("Default app", "既定のアプリ")}</MenuItemLabel>
        </MenuItem>}
        <MenuItem onClick={() => chooseFinder(true)} aria-current={finder || folder || undefined}>
          <EditorIcon id={fileManagerID} /><MenuItemLabel>Finder</MenuItemLabel>
        </MenuItem>
      </MenuPopup>
    </Menu>
  </Group>;
}
