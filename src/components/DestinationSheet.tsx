import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight, Folder, FolderClosed, Loader2, Plus, Search, User, UsersRound } from "lucide-react";
import { toast } from "sonner";
import {
  createLocalFolder,
  emitFoldersUpdated,
  listLocalFolders,
  listenForFoldersUpdated,
  type Folder as LocalFolder,
} from "../lib/history/folders";
import { syncEnabled } from "../lib/cloud/client";
import { CLOUD_ENABLED } from "../lib/flags";
import { useStore } from "../lib/store";
import { useI18n } from "../i18n";
import { log } from "../lib/log";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import type { LibraryDestination, OrgHandoffMode } from "../lib/library/destination";
import {
  PERSONAL_WORKSPACE,
  breadcrumb,
  canCreateFolder,
  filterFolders,
  formatBreadcrumb,
  handoffMode,
  inWorkspace,
  loadLastDestination,
  needsFolderSearch,
  offersKeepCopy,
  openingDestination,
  orgNameOf,
  placeName,
  primaryAction,
  revealsToOrg,
  saveLastDestination,
  workspaceFolders,
  workspaceOf,
  workspaceRoot,
  type DestinationVerb,
  type NamedFolder,
  type PrimaryAction,
  type WorkspaceRef,
} from "../lib/library/destinationPicker";

/**
 * THE answer to "where does this recording live" — Personal or an org, and
 * which folder — for every door that asks: the report page's 放進資料夾, the
 * library's move action, the import dialogs and the auto-share setting.
 *
 * One sheet, one flow: pick the workspace on top, the folder under it, and
 * press the one button that says what is about to happen
 * (「移到 Pathors › 客戶會議」). Nothing is applied until then — Esc or Cancel
 * leaves everything as it was, including a folder typed into 新增資料夾,
 * which is only created on confirm.
 *
 * Moving into an org is the same act as moving between folders. The org model
 * underneath is still copy-or-move (lib/library/destination OrgHandoffMode);
 * the copy survives as one checkbox instead of a separate share ritual.
 *
 * The folder list is part of the sheet's own scroll area. It used to live in a
 * combobox popover, which Radix portals to <body> — outside the sheet's modal
 * scroll lock, so the wheel was swallowed and the list would not scroll.
 */

// ── Sources ─────────────────────────────────────────────────────────────────

export interface DestinationSources {
  /** The personal folder registry, archived folders included. */
  personalFolders: LocalFolder[];
  /** The orgs the user can file into; null while they load. */
  orgs: WorkspaceRef[] | null;
  /** Each org's folders; a missing entry is still loading. */
  orgFolders: Record<string, NamedFolder[]>;
  /** Re-fetch after creating an org folder. */
  reload: () => void;
}

/**
 * Fetch one org's folders as an `[orgId, folders]` pair. Module scope keeps
 * the loader's callbacks shallow; the lister is passed in because the cloud
 * module is only ever reached through a lazy import.
 */
async function loadOrgFolderPair(
  orgId: string,
  listOrgFolders: (id: string) => Promise<NamedFolder[]>
): Promise<readonly [string, NamedFolder[]]> {
  const fs = await listOrgFolders(orgId).catch((): NamedFolder[] => []);
  return [orgId, fs.map((f) => ({ id: f.id, name: f.name }))] as const;
}

/**
 * The personal folders (live across windows) and, when the cloud edition is
 * signed in, the user's orgs and their folders. `gateOnSync` hides orgs while
 * sync is off — for the save paths that resolveMeetingSave would refuse.
 */
export function useDestinationSources(enabled: boolean, gateOnSync = false): DestinationSources {
  const [personalFolders, setPersonalFolders] = useState<LocalFolder[]>(() => listLocalFolders());
  useEffect(() => {
    const un = listenForFoldersUpdated(() => setPersonalFolders(listLocalFolders()));
    return () => {
      un.then((fn) => fn()).catch(() => {});
    };
  }, []);

  const signedIn = useStore((s) => !!s.cloudAuth);
  const orgsAvailable = CLOUD_ENABLED && signedIn && (!gateOnSync || syncEnabled());
  const [orgs, setOrgs] = useState<WorkspaceRef[] | null>(null);
  const [orgFolders, setOrgFolders] = useState<Record<string, NamedFolder[]>>({});
  const [epoch, setEpoch] = useState(0);

  // Dynamic import: the cloud modules must stay out of the OSS (local-only)
  // bundle, so they are only reached from inside a CLOUD_ENABLED branch.
  useEffect(() => {
    if (!orgsAvailable) {
      setOrgs([]);
      setOrgFolders({});
      return;
    }
    if (!enabled) return;
    let alive = true;
    async function load() {
      const { listMyOrgs } = await import("../lib/cloud/orgs");
      const { listOrgFolders } = await import("../lib/cloud/folders");
      const mine = await listMyOrgs();
      if (!alive) return;
      setOrgs(mine.map((o) => ({ id: o.id, name: o.name })));
      const pairs = await Promise.all(mine.map((o) => loadOrgFolderPair(o.id, listOrgFolders)));
      if (alive) setOrgFolders(Object.fromEntries(pairs));
    }
    load().catch((error) => {
      log.warn("destination: org load failed", { error: String(error) });
      if (alive) setOrgs((prev) => prev ?? []);
    });
    return () => {
      alive = false;
    };
  }, [orgsAvailable, enabled, epoch]);

  return { personalFolders, orgs, orgFolders, reload: () => setEpoch((n) => n + 1) };
}

/** A destination's crumbs, named from whatever the sources know so far. */
function useCrumb(sources: DestinationSources) {
  const { t } = useI18n();
  return (d: LibraryDestination, newFolder?: string | null): string => {
    const folders = d.scope === "personal" ? sources.personalFolders : (sources.orgFolders[d.orgId] ?? []);
    const crumbs = breadcrumb(d, { personal: t("destination.personal"), orgs: sources.orgs ?? [], folders });
    if (newFolder) crumbs.splice(1, crumbs.length - 1, newFolder);
    return formatBreadcrumb(crumbs);
  };
}

/** A destination by its own name (see placeName) — the move sheet's wording. */
function usePlaceName(sources: DestinationSources) {
  const { t } = useI18n();
  return (d: LibraryDestination, newFolder?: string | null): string => {
    if (newFolder) return newFolder;
    const folders = d.scope === "personal" ? sources.personalFolders : (sources.orgFolders[d.orgId] ?? []);
    return placeName(
      d,
      { personal: t("destination.personal"), orgs: sources.orgs ?? [], folders },
      t("dest.noFolder")
    );
  };
}

/** Create the staged new folder (if any) in the picked workspace. */
async function createStagedFolder(
  selected: LibraryDestination,
  name: string | null,
  reload: () => void
): Promise<LibraryDestination> {
  if (!name) return selected;
  if (selected.scope === "personal") {
    const created = createLocalFolder(name);
    emitFoldersUpdated().catch(() => {});
    return { scope: "personal", folderId: created.id };
  }
  const { createOrgFolder } = await import("../lib/cloud/folders");
  const created = await createOrgFolder(selected.orgId, name);
  reload();
  return { scope: "org", orgId: selected.orgId, folderId: created.id };
}

// ── The sheet ───────────────────────────────────────────────────────────────

function actionLabel(t: ReturnType<typeof useI18n>["t"], action: PrimaryAction): string {
  switch (action.kind) {
    case "move":
      return t("dest.action.move", { target: action.target });
    case "save":
      return t("dest.action.save", { target: action.target });
    case "share":
      return t("dest.action.share", { target: action.target });
    case "stay":
      return t("dest.action.stay", { target: action.target });
    case "shareOff":
      return t("dest.action.shareOff");
  }
}

export function DestinationSheet({
  open,
  onOpenChange,
  title,
  verb,
  current,
  initial = null,
  initialMode = null,
  onConfirm,
  gateOnSync = false,
  lockWorkspace,
  personalFolders = true,
  allowKeepCopy = true,
  sources: sourcesProp,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  verb: DestinationVerb;
  /** Where the recording is now — null for one that does not exist yet. */
  current: LibraryDestination | null;
  /** For a new recording: the pick so far. Null falls back to the last-used place. */
  initial?: LibraryDestination | null;
  /** For a new recording heading into an org: whether the personal copy was kept. */
  initialMode?: OrgHandoffMode | null;
  /** The pick. `mode` is null for Personal; for an org it is "copy" when the
   *  personal original is kept, else "move". */
  onConfirm: (destination: LibraryDestination, mode: OrgHandoffMode | null) => void;
  gateOnSync?: boolean;
  /** Pin the sheet to one workspace (an org recording files within its org). */
  lockWorkspace?: string;
  /** Offer Personal's folders. Off for the auto-share default, where Personal
   *  only means "don't share". */
  personalFolders?: boolean;
  allowKeepCopy?: boolean;
  /** Supply sources already loaded by the caller instead of fetching again. */
  sources?: DestinationSources;
}>) {
  const { t } = useI18n();
  const ownSources = useDestinationSources(open && !sourcesProp, gateOnSync);
  const sources = sourcesProp ?? ownSources;
  const crumb = useCrumb(sources);
  const place = usePlaceName(sources);
  // Moving a recording that exists names places the way the library does — by
  // the folder alone, beside the workspace list that already says where. The doors
  // that choose for a recording still to come (save, auto-share) keep the
  // crumb, which carries the workspace in the one line they show.
  const named = verb === "move" ? place : crumb;

  // What the sheet opens on. Re-derived on every open; the user's own pick in
  // this session overrides it until the sheet closes.
  const [picked, setPicked] = useState<LibraryDestination | null>(null);
  const [newFolder, setNewFolder] = useState<string | null>(null);
  const [keepCopy, setKeepCopy] = useState(false);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  /** The staged new folder's name is being edited (double-click on it). */
  const [renaming, setRenaming] = useState(false);
  const [busy, setBusy] = useState(false);
  /** Switched to a workspace the recording is not in and not yet picked a
   *  folder there — the button asks for one instead of guessing the root. */
  const [unpicked, setUnpicked] = useState(false);
  const lastUsed = useMemo(() => (open ? loadLastDestination() : null), [open]);

  useEffect(() => {
    if (!open) return;
    setPicked(null);
    setNewFolder(null);
    setKeepCopy(initialMode === "copy");
    setQuery("");
    setCreating(false);
    setRenaming(false);
    setBusy(false);
    setUnpicked(false);
  }, [open, initialMode]);

  const workspaces: WorkspaceRef[] = useMemo(
    () => [{ id: PERSONAL_WORKSPACE, name: t("destination.personal") }, ...(sources.orgs ?? [])],
    [sources.orgs, t]
  );

  const foldersOf = (ws: string) => workspaceFolders(ws, sources, personalFolders, current);
  const selected =
    picked ?? openingDestination({ current, initial, lastUsed, orgs: sources.orgs, lockWorkspace, foldersOf });
  const workspace = workspaceOf(selected);
  const folders = foldersOf(workspace);
  const showFolderList = workspace !== PERSONAL_WORKSPACE || personalFolders;

  function pickWorkspace(ws: string) {
    setNewFolder(null);
    setRenaming(false);
    setQuery("");
    setCreating(false);
    // Coming back to the workspace the recording is in lands on its folder.
    // Anywhere else nothing is picked yet, as long as there is a list to pick
    // from (Personal has none in the auto-share setting: there it means "off").
    const home = !!current && workspaceOf(current) === ws;
    setPicked(home ? current : workspaceRoot(ws));
    setUnpicked(!home && (ws !== PERSONAL_WORKSPACE || personalFolders));
  }

  function pickFolder(folderId: string | null) {
    setNewFolder(null);
    setRenaming(false);
    setUnpicked(false);
    setPicked(inWorkspace(workspace, folderId));
  }

  function stageNewFolder(name: string) {
    const clean = name.trim();
    if (!clean) return;
    // A name that already exists is that folder, not a second one.
    const existing = folders?.find((f) => f.name.trim() === clean);
    if (existing) {
      pickFolder(existing.id);
    } else {
      setPicked(workspaceRoot(workspace));
      setNewFolder(clean);
      setUnpicked(false);
    }
    setCreating(false);
    setRenaming(false);
    setQuery("");
  }

  // A folder still to be created is never "where it already is".
  const action = primaryAction(verb, newFolder ? null : current, selected, named(selected, newFolder));
  const showKeepCopy = allowKeepCopy && offersKeepCopy(current, selected);
  const disabled =
    busy || unpicked || action.kind === "stay" || (showFolderList && folders === null);
  // Into an org with the personal original kept is a copy: it SAVES there
  // rather than moving, and the button says so.
  const copies = action.kind === "move" && showKeepCopy && keepCopy;
  let label = actionLabel(t, action);
  if (unpicked) label = t("dest.pickFolder");
  else if (copies) label = t("dest.action.save", { target: action.target });

  async function confirm() {
    if (disabled) return;
    setBusy(true);
    try {
      const dest = await createStagedFolder(selected, newFolder, sources.reload);
      if (verb !== "share") saveLastDestination(dest);
      onOpenChange(false);
      onConfirm(dest, handoffMode(dest, current, showKeepCopy && keepCopy));
    } catch (error) {
      log.error("destination: folder create failed", { error: String(error) });
      toast.error(t("dest.createFailed", { error: String(error instanceof Error ? error.message : error) }));
      setBusy(false);
    }
  }

  const showSwitch = !lockWorkspace && workspaces.length > 1;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        title={title}
        description={current ? t("dest.currentlyIn", { place: named(current) }) : undefined}
        closeLabel={t("common.close")}
        // Esc while naming a new folder closes the field, not the sheet.
        onEscapeKeyDown={(e) => {
          if (!creating && !renaming) return;
          e.preventDefault();
          setCreating(false);
          setRenaming(false);
        }}
        footer={
          <SheetActions
            orgNote={revealsToOrg(current, selected) ? t("dest.orgNote", { org: orgNameOf(sources.orgs, selected) }) : null}
            keepCopy={showKeepCopy ? keepCopy : null}
            onKeepCopyChange={setKeepCopy}
            label={label}
            busy={busy}
            disabled={disabled}
            onCancel={() => onOpenChange(false)}
            onConfirm={() => void confirm()}
          />
        }
      >
        {/* Two columns once there is more than Personal: the workspaces down
            the left, the picked one's folders on the right. The workspace list
            and the search stay put while the folders scroll — the sheet's own
            scroll area. */}
        <div className={cn(showSwitch && "flex min-h-full")}>
          {showSwitch && <WorkspaceList workspaces={workspaces} value={workspace} onChange={pickWorkspace} />}
          <div className={cn(showSwitch && "min-w-0 flex-1")}>
            <FolderPane
              folders={showFolderList ? folders : []}
              hidden={!showFolderList}
              query={query}
              onQueryChange={setQuery}
              selectedFolderId={newFolder || unpicked ? undefined : selected.folderId}
              currentFolderId={current && workspaceOf(current) === workspace ? current.folderId : undefined}
              newFolder={newFolder}
              creating={creating}
              onStartCreate={() => setCreating(true)}
              renaming={renaming}
              onRenamingChange={setRenaming}
              onPick={pickFolder}
              onStage={stageNewFolder}
            />
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** The search (sticky), then the folder list — the sheet's own scroll area,
 *  so the list scrolls with the sheet. */
function FolderPane({
  folders,
  hidden,
  query,
  onQueryChange,
  selectedFolderId,
  currentFolderId,
  newFolder,
  creating,
  onStartCreate,
  renaming,
  onRenamingChange,
  onPick,
  onStage,
}: Readonly<{
  /** null while loading. */
  folders: NamedFolder[] | null;
  /** No folder list at all (Personal in the auto-share setting). */
  hidden: boolean;
  query: string;
  onQueryChange: (q: string) => void;
  /** The picked folder (null = root); undefined when a new folder is staged. */
  selectedFolderId: string | null | undefined;
  /** The recording's folder in this workspace; undefined when it is elsewhere. */
  currentFolderId: string | null | undefined;
  newFolder: string | null;
  creating: boolean;
  onStartCreate: () => void;
  renaming: boolean;
  onRenamingChange: (renaming: boolean) => void;
  onPick: (folderId: string | null) => void;
  onStage: (name: string) => void;
}>) {
  const { t } = useI18n();
  const shown = folders ? filterFolders(folders, query) : [];
  const offerCreate = !!folders && canCreateFolder(folders, query);
  const showSearch = !hidden && !!folders && needsFolderSearch(folders.length);
  const header = showSearch;

  return (
    <>
      {header && (
        <div className="sticky top-0 z-10 bg-background px-4 pb-2 pt-3">
          <FolderSearchField
            value={query}
            onChange={onQueryChange}
            onSubmit={() => {
              if (offerCreate && shown.length === 0) onStage(query);
            }}
          />
        </div>
      )}
      {!hidden && (
        <div className={cn("px-4 pb-3", !header && "pt-3")}>
          {folders ? (
            <div className="flex flex-col gap-px">
              {!query && (
                <FolderRow
                  icon={<FolderClosed className="size-3.5" />}
                  label={t("dest.noFolder")}
                  selected={selectedFolderId === null}
                  isCurrent={currentFolderId === null}
                  onSelect={() => onPick(null)}
                />
              )}
              {shown.map((f) => (
                <FolderRow
                  key={f.id}
                  icon={<Folder className="size-3.5" />}
                  label={f.name}
                  selected={selectedFolderId === f.id}
                  isCurrent={currentFolderId === f.id}
                  onSelect={() => onPick(f.id)}
                />
              ))}
              {newFolder && (
                <StagedFolderRow
                  name={newFolder}
                  renaming={renaming}
                  onRenamingChange={onRenamingChange}
                  onRename={onStage}
                />
              )}
              {query && shown.length === 0 && !offerCreate && (
                <p className="px-2 py-3 text-center text-xs text-muted-foreground">{t("dest.noMatch")}</p>
              )}
              {/* One new folder at a time: once one is staged it is renamed
                  in place, so a second 新增資料夾 would only replace it. */}
              {!newFolder && (
                <NewFolderRow
                  creating={creating}
                  query={offerCreate ? query.trim() : ""}
                  onStart={onStartCreate}
                  onSubmit={onStage}
                />
              )}
            </div>
          ) : (
            <div className="flex items-center justify-center py-6 text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
            </div>
          )}
        </div>
      )}
    </>
  );
}

/** The org note, the keep-a-copy box, and the two buttons. */
function SheetActions({
  orgNote,
  keepCopy,
  onKeepCopyChange,
  label,
  busy,
  disabled,
  onCancel,
  onConfirm,
}: Readonly<{
  /** Who will see the recording; null when nobody new will. */
  orgNote: string | null;
  /** The box's state; null hides it. */
  keepCopy: boolean | null;
  onKeepCopyChange: (keep: boolean) => void;
  label: string;
  busy: boolean;
  disabled: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}>) {
  const { t } = useI18n();
  return (
    <div className="flex w-full flex-col gap-2.5">
      {orgNote && (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <UsersRound className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">{orgNote}</span>
        </p>
      )}
      {keepCopy !== null && (
        <label className="flex w-fit cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
          <input
            type="checkbox"
            className="size-3.5 accent-primary"
            checked={keepCopy}
            onChange={(e) => onKeepCopyChange(e.target.checked)}
          />
          {t("dest.keepCopy")}
        </label>
      )}
      <div className="flex items-center justify-end gap-2">
        <Button variant="ghost" size="sm" className="h-8" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button size="sm" className="h-8 min-w-0 max-w-[75%]" disabled={disabled} onClick={onConfirm}>
          {busy && <Loader2 className="size-3.5 animate-spin" />}
          <span className="truncate">{label}</span>
        </Button>
      </div>
    </div>
  );
}

function FolderSearchField({
  value,
  onChange,
  onSubmit,
}: Readonly<{ value: string; onChange: (q: string) => void; onSubmit: () => void }>) {
  const { t } = useI18n();
  return (
    <div className="flex h-8 items-center gap-1.5 rounded-md border border-input bg-background px-2.5">
      <Search className="size-3.5 shrink-0 text-muted-foreground" />
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onSubmit();
          }
        }}
        placeholder={t("dest.search")}
        aria-label={t("dest.search")}
        className="h-full w-full bg-transparent text-xs outline-none placeholder:text-muted-foreground"
      />
    </div>
  );
}

/** Personal + each org, down the sheet's left column: the picked one is
 *  marked, and a long list of orgs scrolls rather than squeezing. */
function WorkspaceList({
  workspaces,
  value,
  onChange,
}: Readonly<{ workspaces: WorkspaceRef[]; value: string; onChange: (id: string) => void }>) {
  const { t } = useI18n();
  return (
    // The column (and its divider) runs the sheet's full height; the list in
    // it stays put while the folders scroll.
    <nav aria-label={t("dest.workspace")} className="w-36 shrink-0 border-r">
      <div className="sticky top-0 flex flex-col gap-px px-2 py-3">
        {workspaces.map((w) => {
          const active = w.id === value;
          return (
            <button
              key={w.id}
              type="button"
              aria-pressed={active}
              title={w.name}
              onClick={() => onChange(w.id)}
              className={cn(
                "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm transition-colors hover:bg-muted",
                active ? "bg-primary/10 font-medium text-primary hover:bg-primary/10" : "text-foreground"
              )}
            >
              {w.id === PERSONAL_WORKSPACE ? (
                <User className="size-3.5 shrink-0" />
              ) : (
                <UsersRound className="size-3.5 shrink-0" />
              )}
              <span className="min-w-0 flex-1 truncate">{w.name}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}

function FolderRow({
  icon,
  label,
  selected,
  isCurrent,
  onSelect,
}: Readonly<{
  icon: ReactNode;
  label: string;
  selected: boolean;
  isCurrent: boolean;
  /** Omit for a row that only shows the pick (a folder still to be created). */
  onSelect?: () => void;
}>) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className={cn(
        "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm transition-colors hover:bg-muted",
        selected && "bg-muted font-medium"
      )}
    >
      <span className="shrink-0 text-muted-foreground">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {isCurrent && <span className="shrink-0 text-[10px] text-muted-foreground">{t("dest.here")}</span>}
      {selected && <Check className="size-3.5 shrink-0 text-primary" />}
    </button>
  );
}

/**
 * The new folder the user staged, picked. Double-click its name to rename it
 * (Enter or clicking away keeps the new name, Esc the old one); the folder is
 * only created when the sheet's button is pressed.
 */
function StagedFolderRow({
  name,
  renaming,
  onRenamingChange,
  onRename,
}: Readonly<{
  name: string;
  renaming: boolean;
  onRenamingChange: (renaming: boolean) => void;
  onRename: (name: string) => void;
}>) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(name);
  const inputRef = useRef<HTMLInputElement>(null);
  // Enter closes the field, and its blur then fires on the way out: answer once.
  const doneRef = useRef(false);
  useEffect(() => {
    if (!renaming) return;
    doneRef.current = false;
    setDraft(name);
    requestAnimationFrame(() => inputRef.current?.select());
  }, [renaming, name]);

  const finish = (keep: boolean) => {
    if (doneRef.current) return;
    doneRef.current = true;
    const clean = draft.trim();
    if (keep && clean && clean !== name) onRename(clean);
    else onRenamingChange(false);
  };

  if (renaming) {
    return (
      <div className="flex h-8 items-center gap-2 rounded-md border border-input bg-muted px-2">
        <Plus className="size-3.5 shrink-0 text-muted-foreground" />
        <input
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              finish(true);
            }
          }}
          onBlur={() => finish(true)}
          placeholder={t("dest.folderName")}
          aria-label={t("dest.folderName")}
          className="h-full min-w-0 flex-1 bg-transparent text-sm font-medium outline-none placeholder:text-muted-foreground"
        />
      </div>
    );
  }
  return (
    <button
      type="button"
      aria-pressed
      title={t("dest.renameHint")}
      onDoubleClick={() => onRenamingChange(true)}
      className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md bg-muted px-2 text-left text-sm font-medium transition-colors"
    >
      <Plus className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{name}</span>
      <Check className="size-3.5 shrink-0 text-primary" />
    </button>
  );
}

/** 「新增資料夾」: a row that opens into a name field. When the search found
 *  nothing it offers the search itself — 建立「…」. */
function NewFolderRow({
  creating,
  query,
  onStart,
  onSubmit,
}: Readonly<{
  creating: boolean;
  query: string;
  onStart: () => void;
  onSubmit: (name: string) => void;
}>) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!creating) return;
    setName(query);
    inputRef.current?.focus();
  }, [creating, query]);

  if (query && !creating) {
    return (
      <button
        type="button"
        onClick={() => onSubmit(query)}
        className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm font-medium text-primary transition-colors hover:bg-muted"
      >
        <Plus className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{t("owner.create", { name: query })}</span>
      </button>
    );
  }
  if (!creating) {
    return (
      <button
        type="button"
        onClick={onStart}
        className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm text-primary transition-colors hover:bg-muted"
      >
        <Plus className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{t("dest.newFolder")}</span>
      </button>
    );
  }
  return (
    <div className="flex h-8 items-center gap-2 rounded-md border border-input px-2">
      <Plus className="size-3.5 shrink-0 text-muted-foreground" />
      <input
        ref={inputRef}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onSubmit(name);
          }
        }}
        placeholder={t("dest.folderName")}
        aria-label={t("dest.folderName")}
        className="h-full min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
      />
    </div>
  );
}

/** The compact chip trigger of {@link DestinationField}: dashed while nothing
 *  is picked; `form` sizes it to the meeting draft's meta row. */
function DestinationChip({
  title,
  text,
  isOrg,
  unpicked,
  form,
  onOpen,
}: Readonly<{ title: string; text: string; isOrg: boolean; unpicked: boolean; form: boolean; onOpen: () => void }>) {
  const size = form ? "h-8 gap-1.5 rounded-[8px] border-[#dadee5] px-2.5 text-sm dark:border-input" : "h-6 rounded-md px-2 text-xs";
  const tone = unpicked ? "border-dashed bg-background text-foreground/80" : "bg-muted/40 text-foreground";
  const Icon = isOrg ? UsersRound : Folder;
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={title}
      title={title}
      className={`flex max-w-56 min-w-0 cursor-pointer items-center gap-2 border transition-colors hover:bg-muted/60 ${size} ${tone}`}
    >
      <Icon className={`${form ? "size-3.5" : "size-3"} shrink-0`} />
      <span className="min-w-0 truncate">{text}</span>
    </button>
  );
}

// ── The field ───────────────────────────────────────────────────────────────

/**
 * The destination as a form field — for the doors that ask before a recording
 * exists (the import dialogs) and for the auto-share setting. Shows the pick
 * as a breadcrumb; clicking opens {@link DestinationSheet}.
 */
export function DestinationField({
  value,
  mode = null,
  fresh = false,
  onChange,
  verb,
  title,
  gateOnSync = false,
  personalFolders = true,
  allowKeepCopy = true,
  chip,
  form = false,
}: Readonly<{
  value: LibraryDestination;
  mode?: OrgHandoffMode | null;
  /** Nothing has been picked yet — the sheet may open on the last-used place. */
  fresh?: boolean;
  onChange: (destination: LibraryDestination, mode: OrgHandoffMode | null) => void;
  verb: Exclude<DestinationVerb, "move">;
  title: string;
  gateOnSync?: boolean;
  personalFolders?: boolean;
  allowKeepCopy?: boolean;
  /** Render as a small chip instead of a full-width field: dashed with
   *  `chip.empty` while nothing is picked, solid with the place once it is. */
  chip?: { empty: string };
  /** Sized like the other inputs of a {@link FormSection} form; with `chip`,
   *  a chip that height (the meeting draft's meta row). */
  form?: boolean;
}>) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const sources = useDestinationSources(true, gateOnSync);
  const crumb = useCrumb(sources);
  // A stored org the user can no longer reach reads as Personal.
  const shownValue =
    value.scope === "org" && sources.orgs && !sources.orgs.some((o) => o.id === value.orgId)
      ? workspaceRoot(PERSONAL_WORKSPACE)
      : value;
  const label =
    verb === "share" && shownValue.scope === "personal" ? t("dest.action.shareOff") : crumb(shownValue);
  const isOrg = shownValue.scope === "org";
  const unpicked = shownValue.scope === "personal" && !shownValue.folderId;
  // In an org the field names it as a tag before the folder, so two orgs'
  // folders of the same name never read alike.
  const orgFolder =
    shownValue.scope === "org" && shownValue.folderId
      ? (sources.orgFolders[shownValue.orgId] ?? []).find((f) => f.id === shownValue.folderId)?.name
      : undefined;

  const trigger = chip ? (
    <DestinationChip
      title={title}
      text={unpicked ? chip.empty : label}
      isOrg={isOrg}
      unpicked={unpicked}
      form={form}
      onOpen={() => setOpen(true)}
    />
  ) : null;

  return (
    <>
      {trigger ?? (<button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={title}
        title={title}
        className={`flex w-full min-w-0 cursor-pointer items-center gap-1.5 border bg-background outline-none ${
          form ? "h-8 rounded-[8px] border-[#dadee5] px-2.5 text-sm dark:border-input" : "h-7 rounded-md border-input px-2 text-xs"
        } transition-colors hover:bg-muted/50 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50`}
      >
        {isOrg ? (
          <span className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
            <span className="inline-flex max-w-[60%] shrink-0 items-center gap-1 rounded-[4px] bg-primary/10 px-1.5 py-px text-xs font-medium text-primary">
              <UsersRound className="size-3 shrink-0" />
              <span className="truncate">{orgNameOf(sources.orgs, shownValue)}</span>
            </span>
            {orgFolder && (
              <>
                <ChevronRight aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate">{orgFolder}</span>
              </>
            )}
          </span>
        ) : (
          <>
            {isOrg ? (
              <UsersRound className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <Folder className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="min-w-0 flex-1 truncate text-left">{label}</span>
          </>
        )}
        {isOrg && mode === "copy" && (
          <span className="shrink-0 text-[10px] text-muted-foreground">{t("dest.keepCopyHint")}</span>
        )}
        <ChevronDown className="size-3 shrink-0 opacity-60" />
      </button>)}
      <DestinationSheet
        open={open}
        onOpenChange={setOpen}
        title={title}
        verb={verb}
        current={null}
        initial={fresh ? null : shownValue}
        initialMode={mode}
        onConfirm={onChange}
        gateOnSync={gateOnSync}
        personalFolders={personalFolders}
        allowKeepCopy={allowKeepCopy}
        sources={sources}
      />
    </>
  );
}
