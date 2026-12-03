import { Check, Folder, Palette } from "lucide-react";
import { useI18n } from "../../i18n";
import { FOLDER_COLORS, folderColorVars, setFolderColor, type FolderColor } from "../../lib/library/folderColors";
import { ContextMenuItem, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from "@/components/ui/context-menu";
import { cn } from "@/lib/utils";

/** The round mark in a folder's colour, wherever the folder is named. */
export function FolderColorDot({ color, className }: Readonly<{ color: FolderColor; className?: string }>) {
  return (
    <span
      aria-hidden
      style={folderColorVars(color)}
      className={cn("inline-block shrink-0 rounded-full bg-[var(--fc-dot)] dark:bg-[var(--fc-dot-dark)]", className ?? "size-2")}
    />
  );
}

/** A folder row's icon: filled in the folder's colour when it has one. */
export function FolderGlyph({ color }: Readonly<{ color?: FolderColor | null }>) {
  if (!color) return <Folder className="size-3.5" />;
  return (
    <Folder
      style={folderColorVars(color)}
      className="size-3.5 fill-[var(--fc-dot)] text-[var(--fc-dot)] dark:fill-[var(--fc-dot-dark)] dark:text-[var(--fc-dot-dark)]"
    />
  );
}

/** 顏色 in a folder's right-click menu: none, then the six, the current ticked. */
export function FolderColorSubmenu({ folderId, current }: Readonly<{ folderId: string; current?: FolderColor | null }>) {
  const { t } = useI18n();
  const item = (color: FolderColor | null) => (
    <ContextMenuItem key={color ?? "none"} onSelect={() => setFolderColor(folderId, color)}>
      {color ? (
        <FolderColorDot color={color} className="size-3" />
      ) : (
        <span aria-hidden className="inline-block size-3 shrink-0 rounded-full border border-muted-foreground/50" />
      )}
      <span className="flex-1">{t(color ? `folder.color.${color}` : "folder.color.none")}</span>
      {(current ?? null) === color && <Check className="size-3.5" />}
    </ContextMenuItem>
  );
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger>
        <Palette className="size-3.5" />
        {t("folder.color")}
      </ContextMenuSubTrigger>
      <ContextMenuSubContent>
        {item(null)}
        {FOLDER_COLORS.map((c) => item(c))}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}
