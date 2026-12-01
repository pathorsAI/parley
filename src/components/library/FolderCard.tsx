import { useRef, useState, type ReactNode } from "react";
import { Archive, Pencil, Pin, PinOff, Plus, Trash2 } from "lucide-react";
import { useI18n } from "../../i18n";
import { folderColorVars, type FolderColor } from "../../lib/library/folderColors";
import { FolderColorDot, FolderColorSubmenu } from "./FolderColorMenu";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";

/** What a folder card's right-click menu offers — the sidebar row's menu. */
export interface FolderCardActions {
  folderId: string;
  onPin?: () => void;
  onUnpin?: () => void;
  onRename?: (name: string) => void;
  onArchive?: () => void;
  onDelete?: () => void;
}
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

/** The card's drawn size in the UX file (3541:9358 / 3541:9359), and the size
 *  it is shown at: the drawing is laid out in its own 151×136 coordinates and
 *  scaled as one, so the papers, the folder's tab and the text keep their
 *  proportions exactly. */
const DRAWN = { w: 151, h: 136 };
const SHOWN_W = 200;
const SCALE = SHOWN_W / DRAWN.w;

/** The folder front's outline (public/library/folder-front.svg), for a
 *  coloured front drawn over the same shape. */
const FRONT_PATH =
  "M151 99C151 103.418 147.418 107 143 107H8C3.58172 107 0 103.418 0 99V8C0 3.58172 3.58172 0 8 0H70.46C73.9891 0 77.1013 2.31248 78.1197 5.69144L81.9223 18.3086C82.9407 21.6875 86.0529 24 89.582 24H143C147.418 24 151 27.5817 151 32V99Z";

/**
 * One folder as a card, for an org's page: a grey back panel, two sheets of
 * paper tucked in (only when it holds a recording — an empty folder is drawn
 * empty), the folder's front with its tab, and the name and how many
 * recordings it holds. Under the pointer the back turns blue, the papers rise,
 * the front takes its blue wash and the name its blue — the design's hover
 * state, eased.
 */
export function FolderCard({
  name,
  count,
  color,
  actions,
  onOpen,
}: Readonly<{
  name: string;
  count: number;
  /** The folder's colour mark (lib/library/folderColors), if it has one. */
  color?: FolderColor | null;
  /** Right-click: the same menu as the folder's sidebar row. */
  actions?: FolderCardActions;
  onOpen: () => void;
}>) {
  const { t } = useI18n();
  const [renaming, setRenaming] = useState(false);
  // Under the pointer a coloured folder deepens in its own colour; an
  // uncoloured one takes the design's blue.
  const nameHover = color
    ? "group-hover:text-[var(--fc-dot)] dark:group-hover:text-[var(--fc-dot-dark)]"
    : "group-hover:text-[#3b82f6] dark:group-hover:text-[#60a5fa]";
  const card = renaming ? (
    <div className="relative shrink-0" style={{ width: SHOWN_W, height: DRAWN.h * SCALE }}>
      <FolderDrawing empty={count === 0} color={color}>
        <NameField
          initial={name}
          onDone={(next) => {
            setRenaming(false);
            if (next && next !== name) actions?.onRename?.(next);
          }}
        />
        <p className="text-[10px] text-[#a3a3a3] dark:text-[#8b95a3]">{t("library.folderCard.count", { count })}</p>
      </FolderDrawing>
    </div>
  ) : (
    <button
      type="button"
      onClick={onOpen}
      title={name}
      className="group relative shrink-0 cursor-pointer rounded-[10px] text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
      style={{ width: SHOWN_W, height: DRAWN.h * SCALE, ...(color ? folderColorVars(color) : {}) }}
    >
      <FolderDrawing hover empty={count === 0} color={color}>
        <p
          className={`flex items-center gap-[5px] truncate text-[12px] text-[#333] transition-colors duration-500 ease-[var(--ob-ease)] dark:text-[#e5e7eb] ${nameHover}`}
        >
          {color && <FolderColorDot color={color} className="size-[7px]" />}
          <span className="truncate">{name}</span>
        </p>
        <p className="text-[10px] text-[#a3a3a3] dark:text-[#8b95a3]">{t("library.folderCard.count", { count })}</p>
      </FolderDrawing>
    </button>
  );
  if (!actions) return card;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{card}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuLabel>{name}</ContextMenuLabel>
        <ContextMenuSeparator />
        {actions.onPin && (
          <ContextMenuItem onSelect={actions.onPin}>
            <Pin className="size-3.5" />
            {t("sidebar.menu.pin")}
          </ContextMenuItem>
        )}
        {actions.onUnpin && (
          <ContextMenuItem onSelect={actions.onUnpin}>
            <PinOff className="size-3.5" />
            {t("sidebar.menu.unpin")}
          </ContextMenuItem>
        )}
        {actions.onRename && (
          // After the menu has closed, or its focus return steals the field's.
          <ContextMenuItem onSelect={() => requestAnimationFrame(() => setRenaming(true))}>
            <Pencil className="size-3.5" />
            {t("sidebar.menu.rename")}
          </ContextMenuItem>
        )}
        <FolderColorSubmenu folderId={actions.folderId} current={color} />
        {actions.onArchive && (
          <ContextMenuItem onSelect={actions.onArchive}>
            <Archive className="size-3.5" />
            {t("sidebar.menu.archive")}
          </ContextMenuItem>
        )}
        {actions.onDelete && (
          <ContextMenuItem variant="destructive" onSelect={() => requestAnimationFrame(() => actions.onDelete?.())}>
            <Trash2 className="size-3.5" />
            {t("sidebar.menu.delete")}
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** A folder's name, typed in its own place on the card (rename). Enter or
 *  clicking away keeps it; Esc puts the old one back. */
function NameField({ initial, onDone }: Readonly<{ initial: string; onDone: (name: string | null) => void }>) {
  const { t } = useI18n();
  const [name, setName] = useState(initial);
  const settled = useRef(false);
  const finish = (commit: boolean) => {
    if (settled.current) return;
    settled.current = true;
    onDone(commit && name.trim() ? name.trim() : null);
  };
  return (
    <input
      // eslint-disable-next-line jsx-a11y/no-autofocus -- the field exists only because the user asked to rename
      autoFocus
      value={name}
      aria-label={t("history.folder.namePlaceholder")}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setName(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") finish(true);
        else if (e.key === "Escape") finish(false);
      }}
      onBlur={() => finish(true)}
      className="w-full min-w-0 border-0 bg-transparent p-0 text-[12px] leading-normal text-[#333] caret-[#3b82f6] outline-none dark:text-[#e5e7eb]"
    />
  );
}

/**
 * The folder being created: the same grey card, its name typed straight into
 * the name's place — no field box, just the text and a caret. Enter (or
 * clicking away) creates it; Esc or an empty name drops the card.
 */
function DraftFolderCard({ onDone }: Readonly<{ onDone: (name: string | null) => void }>) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  // Enter / Esc unmount the field, and its blur then fires on the way out —
  // the first of the two settles it.
  const settled = useRef(false);
  const finish = (commit: boolean) => {
    if (settled.current) return;
    settled.current = true;
    onDone(commit && name.trim() ? name.trim() : null);
  };
  return (
    <div className="relative shrink-0" style={{ width: SHOWN_W, height: DRAWN.h * SCALE }}>
      <FolderDrawing empty>
        <input
          // eslint-disable-next-line jsx-a11y/no-autofocus -- the card exists only because the user just asked to name a folder
          autoFocus
          value={name}
          aria-label={t("history.folder.namePlaceholder")}
          placeholder={t("history.folder.namePlaceholder")}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") finish(true);
            else if (e.key === "Escape") finish(false);
          }}
          onBlur={() => finish(true)}
          className="w-full min-w-0 border-0 bg-transparent p-0 text-[12px] leading-normal text-[#333] caret-[#3b82f6] dark:text-[#e5e7eb] outline-none placeholder:text-[#a3a3a3]"
        />
        <p className="text-[10px] text-[#a3a3a3] dark:text-[#8b95a3]">{t("library.folderCard.count", { count: 0 })}</p>
      </FolderDrawing>
    </div>
  );
}

/** The folder drawing in its own 151×136 coordinates, scaled to the shown
 *  size; `children` fill the name slot. `hover` turns on the design's hover
 *  state under a `group` ancestor; `empty` leaves the papers out. */
function FolderDrawing({
  hover = false,
  empty = false,
  color,
  children,
}: Readonly<{ hover?: boolean; empty?: boolean; color?: FolderColor | null; children: ReactNode }>) {
  const h = (cls: string) => (hover ? cls : "");
  return (
    <div
      className="absolute top-0 left-0 origin-top-left"
      style={{ width: DRAWN.w, height: DRAWN.h, transform: `scale(${SCALE})` }}
    >
      {/* Back panel. */}
      <div
        className={`absolute top-0 left-0 h-[106px] w-[151px] rounded-[8px] bg-[#e1e1e1] transition-colors duration-500 ease-[var(--ob-ease)] dark:bg-[#1c2533] ${
          color
            ? h("group-hover:bg-[var(--fc-top)] dark:group-hover:bg-[var(--fc-top-dark)]")
            : h("group-hover:bg-[#d4e5ef] dark:group-hover:bg-[#1d3350]")
        }`}
      />
      {/* The two papers, rising a little on hover. */}
      {!empty && (
        <>
          <div className={`absolute top-[10.9px] left-[9.89px] flex h-[116.122px] w-[111.626px] items-center justify-center folder-paper ${h("group-hover:translate-x-[3.11px] group-hover:-translate-y-[10.9px]")}`}>
            <div className="h-[104.765px] w-[99.601px] rotate-7 rounded-[4px] bg-white/80 shadow-[0px_4px_7px_0px_rgba(0,0,0,0.1)] dark:bg-[#2b3646]/80" />
          </div>
          <div className={`absolute top-[31.16px] left-[29.14px] flex h-[95.204px] w-[106px] items-center justify-center folder-paper folder-paper-late ${h("group-hover:translate-x-[3.11px] group-hover:-translate-y-[10.89px]")}`}>
            <div className="h-[84.074px] w-[96.473px] rotate-7 rounded-[4px] bg-white shadow-[0px_4px_7px_0px_rgba(0,0,0,0.1)] dark:bg-[#334052]" />
          </div>
        </>
      )}
      {/* The folder's front, its grey and blue washes crossfading. */}
      {/* Light and dark drawings of the front (the dark ones fade to navy). */}
      {(["", "-dark"] as const).map((v) => (
        <span key={v} className={v ? "hidden dark:contents" : "contents dark:hidden"}>
          {color ? null : (
            <img
              alt=""
              src={`/library/folder-front${v}.svg`}
              className={`absolute top-[29px] left-0 block h-[107px] w-[151px] max-w-none transition-opacity duration-500 ease-[var(--ob-ease)] ${h("group-hover:opacity-0")}`}
            />
          )}
          {hover && !color && (
            <img
              alt=""
              src={`/library/folder-front-hover${v}.svg`}
              className="absolute top-[29px] left-0 block h-[107px] w-[151px] max-w-none opacity-0 transition-opacity duration-500 ease-[var(--ob-ease)] group-hover:opacity-100"
            />
          )}
        </span>
      ))}
      {/* A coloured folder's front: the same outline in its colour, the
          pressed front's gradient in another hue (as on the phones). */}
      {color && (
        <svg
          aria-hidden
          viewBox="0 0 151 107"
          preserveAspectRatio="none"
          style={folderColorVars(color)}
          className="absolute top-[29px] left-0 block h-[107px] w-[151px] max-w-none"
        >
          <defs>
            <linearGradient id={`fc-${color}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" className="[stop-color:var(--fc-top)] dark:[stop-color:var(--fc-top-dark)]" />
              <stop offset="1" className="[stop-color:var(--fc-bottom)] dark:[stop-color:var(--fc-bottom-dark)]" />
            </linearGradient>
            <linearGradient id={`fc-${color}-hover`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopOpacity="0.3" className="[stop-color:var(--fc-dot)] dark:[stop-color:var(--fc-dot-dark)]" />
              <stop offset="0.85" stopOpacity="0" className="[stop-color:var(--fc-dot)] dark:[stop-color:var(--fc-dot-dark)]" />
            </linearGradient>
          </defs>
          <path fill={`url(#fc-${color})`} d={FRONT_PATH} />
          {hover && (
            <path
              fill={`url(#fc-${color}-hover)`}
              d={FRONT_PATH}
              className="opacity-0 transition-opacity duration-500 ease-[var(--ob-ease)] group-hover:opacity-100"
            />
          )}
        </svg>
      )}
      <div className="absolute top-[95px] right-[12px] left-[12px] flex flex-col gap-[2px] leading-normal">{children}</div>
    </div>
  );
}

/**
 * The first card on an org's page: 新增資料夾, from the UX file (3541:9360
 * default, 3541:9412 hover) — a pale-blue frame with a folder front and a
 * dashed + in a circle; on hover the frame deepens, the front widens and the +
 * fills. The whole card is the button, named by a 新增資料夾 tooltip. A click
 * adds a grey folder card right after it, its name typed into the card
 * ({@link DraftFolderCard}).
 */
export function NewFolderCard({ onCreate }: Readonly<{ onCreate: (name: string) => void }>) {
  const { t } = useI18n();
  const [drafting, setDrafting] = useState(false);
  const label = t("sidebar.menu.newFolder");

  return (
    <>
      <TooltipProvider delayDuration={300}>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={label}
              onClick={() => setDrafting(true)}
              className="group relative shrink-0 cursor-pointer rounded-[10px] outline-none focus-visible:ring-2 focus-visible:ring-ring"
              style={{ width: SHOWN_W, height: DRAWN.h * SCALE }}
            >
              <div
                className="absolute top-0 left-0 origin-top-left"
                style={{ width: DRAWN.w, height: DRAWN.h, transform: `scale(${SCALE})` }}
              >
                <div className="absolute top-0 left-0 h-[136px] w-[151px] rounded-[8px] bg-[#f6fcff] transition-colors duration-500 ease-[var(--ob-ease)] group-hover:bg-[#eef8ff] dark:bg-[#15223a] dark:group-hover:bg-[#1a2b47]" />
                {/* Hover is #eef8ff, not the file's #e0edf4: that grey-blue read
                    muddy beside the front's clear blue. Same sky hue, and
                    kept well lighter than the front's top, so the opened front
                    still stands out from the frame behind it. */}
                {/* The front tips open. The hover drawing is the default one
                    sheared: same bottom edge, top edge 11px to the left — a
                    skewX of atan(11/107) about the bottom. So both layers shear
                    together while they crossfade: the default leans into the
                    hover shape, and the hover layer starts leaned back into the
                    default one. Nothing jumps; the folder opens. */}
                {/* Light and dark drawings of each front: the dark ones keep
                    the blue at the top and fade to the page's navy, not white. */}
                {(["", "-dark"] as const).map((v) => (
                  <span key={v} className={v ? "hidden dark:contents" : "contents dark:hidden"}>
                    <img
                      alt=""
                      src={`/library/folder-new-front${v}.svg`}
                      className="folder-open absolute top-[29px] left-0 block h-[107px] w-[151px] max-w-none origin-bottom group-hover:opacity-0 group-hover:skew-x-[5.87deg]"
                    />
                    <img
                      alt=""
                      src={`/library/folder-new-front-hover${v}.svg`}
                      className="folder-open absolute top-[29px] left-[-11px] block h-[107px] w-[162px] max-w-none origin-bottom -skew-x-[5.87deg] opacity-0 group-hover:skew-x-0 group-hover:opacity-100"
                    />
                  </span>
                ))}
                <span className="absolute top-[69px] left-[63px] flex items-center rounded-full border border-dashed border-[rgba(59,130,246,0.3)] p-[4px] transition-[background-color,border-color,transform] duration-500 ease-[var(--ob-ease)] group-hover:scale-110 group-hover:border-[#3b82f6] group-hover:bg-[rgba(45,182,243,0.2)]">
                  <Plus className="size-[16px] text-[#3b82f6]" strokeWidth={2} />
                </span>
              </div>
            </button>
          </TooltipTrigger>
          <TooltipContent side="top">{label}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
      {drafting && (
        <DraftFolderCard
          onDone={(name) => {
            setDrafting(false);
            if (name) onCreate(name);
          }}
        />
      )}
    </>
  );
}
