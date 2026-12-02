import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { FolderCard, NewFolderCard } from "./FolderCard";
import { Archive, ChevronRight, Folder, Loader2, Plus, RefreshCw, Search, UsersRound, X } from "lucide-react";
import { toast } from "sonner";
import { useI18n } from "../../i18n";
import { useStore } from "../../lib/store";
import { useCommandScope, useCommandShortcut } from "../../lib/commands/bind";
import {
  deleteHistoryEntry,
  loadHistoryEntry,
  loadOrgEntry,
  listenForHistoryUpdated,
  renameHistoryEntry,
  setEntryFolder,
  emitHistoryUpdated,
} from "../../lib/history/history";
import { setOrgRecordingFolder } from "../../lib/cloud/folders";
import { isArchived, listLocalFolders } from "../../lib/history/folders";
import { formatBreadcrumb } from "../../lib/library/destinationPicker";
import {
  deleteCloudRecording,
  deleteOrgRecording,
  downloadCloudEntry,
  isCloudGoneError,
  listMergedHistory,
  listOrgRecordings,
  moveRecordingToOrg,
  pushUnsyncedToCloud,
  shareRecordingToOrg,
  type HistoryCardItem,
} from "../../lib/cloud/sync";
import { buildOwnershipIndex, inFolderNode, inNode } from "../../lib/library/scope";
import { newestFirst } from "../../lib/library/timeline";
import { log } from "../../lib/log";
import { markGettingStarted } from "../../lib/onboarding/gettingStarted";
import { isTauri } from "../../lib/tauriEvents";
import { VoiceTypingHistory } from "../../history/VoiceTypingHistory";
import { DestinationSheet } from "../DestinationSheet";
import { ConfirmDialog } from "../shell/ConfirmDialog";
import { RecordingTimeline, RecordingTimelineSkeleton } from "./RecordingTimeline";
import { EmptyRecords } from "./EmptyRecords";
import { FolderNoteField } from "./FolderNoteField";
import { OrgMeetingDrafts } from "./OrgMeetingDrafts";
import { useArchiveFolder } from "./useArchiveFolder";
import { useRenderWindow } from "./useRenderWindow";
import type { LibraryTree } from "../shell/useLibraryTree";
import {
  cardLocation,
  deleteDialogCopy,
  emptyStateCopy,
  listKey,
  moveTargetFolders,
  openFolderName,
  orgCard,
  routeFiling,
} from "../../lib/library/libraryView";
import type { LibraryDestination, OrgHandoffMode } from "../../lib/library/destination";
import { useFolderColors } from "../../lib/library/folderColors";
import { orgFolderPinnedAt, setOrgFolderPinned, useOrgFolderPins } from "../../lib/library/orgFolderPins";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

type TFn = ReturnType<typeof useI18n>["t"];
type LibrarySelection = ReturnType<typeof useStore.getState>["librarySelection"];
type ScopeFolder = LibraryTree["personalFolders"][number];
type LibraryNode = Extract<LibrarySelection, { kind: "personal" }>["node"];

/** The folders of the scope on screen: the org's, or the personal tree's. */
function foldersInScope(selection: LibrarySelection, tree: LibraryTree): ScopeFolder[] {
  if (selection.kind === "org") return tree.orgFolders[selection.id] ?? [];
  return tree.personalFolders;
}

/** The personal folder the header stands on — what 封存資料夾 / 取消封存 act on. */
function findOpenFolder(node: LibraryNode | null, folders: ScopeFolder[]): ScopeFolder | null {
  if (node?.kind !== "folder") return null;
  return folders.find((f) => f.id === node.folderId) ?? null;
}

/** What the list area shows instead of the list — loading rows or an empty
 *  state — or null when there are recordings to list. */
function listPlaceholder({
  entries,
  visibleCount,
  orgRoot,
  empty,
  t,
}: {
  entries: HistoryCardItem[] | null;
  visibleCount: number;
  orgRoot: boolean;
  empty: { title: string; hint: string };
  t: TFn;
}) {
  // Rows in the list's own shape, from the top, so the list lands in place
  // instead of replacing a spinner centred in the pane.
  if (entries === null) return <RecordingTimelineSkeleton label={t("history.loading")} />;
  if (visibleCount > 0) return null;
  if (orgRoot) {
    return <EmptyRecords title={t("library.org.rootEmptyTitle")} hint={t("library.org.rootEmpty")} compact />;
  }
  return <EmptyRecords title={empty.title} hint={empty.hint} />;
}

/** "+ Import": the shared import flow (R7) — audio → ingest wizard, .txt →
 *  transcript import. Lazy-loaded so the ingest module stays out of the
 *  initial bundle. Importing while a folder is open pre-picks that folder: the
 *  answer is already on screen, so asking again is noise. */
async function importRecording(folderId: string | null): Promise<void> {
  try {
    const { startImportFlow } = await import("../../lib/replay/ingest");
    await startImportFlow({ folderId });
  } catch (e) {
    log.error("library: import failed", { error: String(e) });
    toast.error(e instanceof Error ? e.message : String(e));
  }
}

/**
 * The recordings library — what used to be the standalone History window's
 * right-hand pane (issue #195). The tree that selects into it lives in the app
 * shell, so "這家公司的錄音" and "這個資料夾" are one node instead of two trees
 * in two windows.
 */
export function LibraryScreen({ tree }: Readonly<{ tree: LibraryTree }>) {
  const { t, language } = useI18n();
  const locale = language === "en" ? "en-US" : "zh-TW";
  const selection = useStore((s) => s.librarySelection);

  const [entries, setEntries] = useState<HistoryCardItem[] | null>(null);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  useCommandScope("library");
  // ⌘F: the search box, selected so typing replaces the last query.
  useCommandShortcut(
    "library.find",
    () => {
      searchRef.current?.focus();
      searchRef.current?.select();
    },
    // 語音輸入記錄 has its own search box and binds ⌘F itself.
    { enabled: selection.kind !== "voice" }
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  // The recording being opened: its row spins, and clicks while it loads don't
  // start a second load.
  const [openingId, setOpeningId] = useState<string | null>(null);
  const openingRef = useRef<string | null>(null);
  const [sharingId, setSharingId] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  /** The delete waiting on an answer. Both doors onto the action — the card's
   *  trash button and the timeline row's — go through here, so only one dialog
   *  can ever be on screen. */
  const [pendingDelete, setPendingDelete] = useState<HistoryCardItem | null>(null);
  /** The card whose destination sheet is open. Every door onto filing — the
   *  card's toolbar, its context menu, the timeline row — goes through here. */
  const [fileItem, setFileItem] = useState<HistoryCardItem | null>(null);
  const closeFiling = useCallback((open: boolean) => {
    if (!open) setFileItem(null);
  }, []);

  const openLibrary = useStore((s) => s.openLibrary);
  const isOrg = selection.kind === "org";
  const isVoice = selection.kind === "voice";
  const node = selection.kind === "personal" ? selection.node : null;
  const isAll = node?.kind === "all";
  const archive = useArchiveFolder(tree);

  // ── Entries for the selected scope ────────────────────────────────────────
  const refresh = useCallback(() => {
    if (selection.kind === "voice") return;
    setEntries(null);
    if (selection.kind === "org") {
      const orgId = selection.id;
      listOrgRecordings(orgId)
        .then((recs) => setEntries(recs.map(orgCard)))
        .catch((e) => {
          log.error("library: org list failed", { error: String(e) });
          setEntries([]);
        });
      return;
    }
    listMergedHistory()
      .then(setEntries)
      .catch((e) => {
        log.error("library: list failed", { error: String(e) });
        setEntries([]);
      });
  }, [selection]);

  // Re-list when the SCOPE changes (personal ⇄ a specific org), but NOT when only
  // the folder changes — folder filtering happens client-side over `entries`.
  const scopeKey = selection.kind === "org" ? `org:${selection.id}` : selection.kind;
  useEffect(() => {
    refresh();
    setQuery(""); // a search is scoped; don't carry it into another scope
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey]);

  useEffect(() => {
    const un = listenForHistoryUpdated(() => refresh());
    return () => {
      un.then((fn) => fn()).catch(() => {});
    };
  }, [refresh]);

  // Background: push folders + any unsynced entries, then re-list so badges flip.
  useEffect(() => {
    if (scopeKey !== "personal") return;
    let alive = true;
    setSyncing(true);
    async function syncInBackground() {
      await tree.reloadFolders();
      const n = await pushUnsyncedToCloud().catch((e) => {
        log.warn("library: background sync failed", { error: String(e) });
        return 0;
      });
      if (alive && n) refresh();
    }
    syncInBackground().finally(() => {
      if (alive) setSyncing(false);
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey]);

  // ── Node visibility ───────────────────────────────────────────────────────
  const scopeFolders = foldersInScope(selection, tree);
  const moveFolders = moveTargetFolders(selection, scopeFolders);
  const liveFolderIds = new Set(scopeFolders.map((f) => f.id));
  const index = buildOwnershipIndex(tree.personalFolders);
  const searchQuery = query.trim().toLowerCase();
  const visible = newestFirst(entries ?? []).filter((e) => {
    // A search spans the whole scope regardless of the selected node.
    if (searchQuery) {
      return (
        e.title.toLowerCase().includes(searchQuery) ||
        (e.snippet ?? "").toLowerCase().includes(searchQuery)
      );
    }
    // Same rule the tree counts with (lib/library/scope) — the number on a node
    // and what the node opens can't drift apart.
    if (selection.kind === "org") return inFolderNode(e, selection.folderId, liveFolderIds);
    return !!node && inNode(e, node, index);
  });

  // Mount the list a page at a time — see useRenderWindow. The count in the
  // header still reads off `visible`: it is what's in the node, not what's mounted.
  const { shown, sentinel } = useRenderWindow(visible, listKey(selection, searchQuery));

  // ── Card actions ──────────────────────────────────────────────────────────
  const openItem = useCallback(
    async (item: HistoryCardItem) => {
      if (selection.kind === "org") {
        const folder = tree.orgFolders[selection.id]?.find((f) => f.id === item.folderId);
        await loadOrgEntry(selection.id, item.id, { orgName: selection.name, folderName: folder?.name ?? null });
        return;
      }
      if (item.sync === "cloud" || item.sync === "stale") {
        setDownloadingId(item.id);
        try {
          await downloadCloudEntry(item);
        } catch (e) {
          log.error("library: download failed", { id: item.id, error: String(e) });
          toast.error(t("history.sync.downloadFailed", { error: errText(e) }));
          setDownloadingId(null);
          return;
        }
        setDownloadingId(null);
      }
      await loadHistoryEntry(item.id);
    },
    [selection, t, tree.orgFolders]
  );

  const remove = useCallback(
    async (item: HistoryCardItem) => {
      setBusyId(item.id);
      try {
        if (selection.kind === "org") {
          await deleteOrgRecording(selection.id, item.id);
        } else {
          if (item.sync !== "local") await deleteCloudRecording(item.id);
          if (item.sync !== "cloud") await deleteHistoryEntry(item.id);
        }
        setEntries((prev) => prev?.filter((e) => e.id !== item.id) ?? null);
        tree.reloadSummaries();
      } catch (e) {
        log.error("library: delete failed", { id: item.id, error: String(e) });
        const key =
          selection.kind === "org" ? "history.org.removeFailed" : "history.sync.deleteFailed";
        toast.error(t(key, { error: errText(e) }));
      } finally {
        setBusyId(null);
      }
    },
    [selection, t, tree]
  );

  const rename = useCallback(
    async (id: string, title: string) => {
      const clean = title.trim();
      if (!clean) return;
      // Same guard as `move` below, for the same reason: a cloud-only card has no
      // local meta to rename, and a "stale" one would push its OLDER local meta
      // (title, filing suggestion and all) over the newer cloud copy. Open it
      // first — that pulls the latest — then rename.
      const item = entries?.find((e) => e.id === id);
      if (item && (item.sync === "cloud" || item.sync === "stale")) {
        toast.message(t("history.rename.needsDownload"));
        return;
      }
      try {
        await renameHistoryEntry(id, clean);
        setEntries((prev) => prev?.map((e) => (e.id === id ? { ...e, title: clean } : e)) ?? null);
      } catch (e) {
        log.error("library: rename failed", { id, error: String(e) });
        toast.error(t("history.renameFailed", { error: errText(e) }));
      }
    },
    [entries, t]
  );

  /** File a card into another folder (or take it back to 還沒歸檔). A cloud-only
   *  card has no local meta to retag, and a "stale" one would re-push its OLDER
   *  local meta over a newer cloud re-analysis — in both cases the fix is to
   *  open it first (which pulls the latest). */
  const move = useCallback(
    async (item: HistoryCardItem, folderId: string | null) => {
      if ((item.folderId ?? null) === folderId) return;
      try {
        if (item.sync === "cloud" || item.sync === "stale") {
          toast.message(t("history.move.needsDownload"));
          return;
        }
        await setEntryFolder(item.id, folderId);
        if (folderId) markGettingStarted("filed");
        await emitHistoryUpdated(item.id);
        // Read the registry, not the tree: a folder made in the sheet a moment
        // ago is there before the tree has reloaded.
        const name = folderId ? listLocalFolders().find((f) => f.id === folderId)?.name : null;
        toast.success(name ? t("library.moved", { name }) : t("library.movedOut"));
        // A folder node shows one node's worth, so a re-filed recording leaves
        // it. The all node shows every node's worth, so the same recording
        // stays put and only its folder chip changes — dropping it there would
        // make filing something look like deleting it.
        setEntries((prev) => {
          if (!prev) return null;
          if (isAll) return prev.map((e) => (e.id === item.id ? { ...e, folderId } : e));
          return prev.filter((e) => e.id !== item.id);
        });
        tree.reloadSummaries();
      } catch (e) {
        log.error("library: move failed", { id: item.id, error: String(e) });
        toast.error(t("history.move.failed", { error: errText(e) }));
      }
    },
    [isAll, t, tree]
  );

  /** The org grid files into org folders, which are a different registry. */
  const moveInOrg = useCallback(
    async (item: HistoryCardItem, target: string | null) => {
      if (selection.kind !== "org" || (item.folderId ?? null) === target) return;
      try {
        await setOrgRecordingFolder(selection.id, item.id, target);
        if (target) markGettingStarted("filed");
        setEntries((prev) =>
          prev?.map((e) => (e.id === item.id ? { ...e, folderId: target } : e)) ?? null
        );
      } catch (e) {
        log.error("library: org move failed", { id: item.id, error: String(e) });
        toast.error(t("history.move.failed", { error: errText(e) }));
      }
    },
    [selection, t]
  );

  /** Hand a personal recording to an org: a copy, or a move that drops the
   *  personal original once the org copy is in. */
  const handOffToOrg = useCallback(
    async (item: HistoryCardItem, orgId: string, folderId: string | null, mode: OrgHandoffMode) => {
      const orgName = tree.orgs.find((o) => o.id === orgId)?.name ?? "";
      const folderName = folderId
        ? tree.orgFolders[orgId]?.find((f) => f.id === folderId)?.name
        : undefined;
      setSharingId(item.id);
      try {
        if (mode === "copy") {
          await shareRecordingToOrg(item.id, orgId, folderId);
          toast.success(
            t("library.copiedTo", {
              place: formatBreadcrumb([orgName, folderName].filter((s): s is string => !!s)),
            })
          );
        } else {
          await moveRecordingToOrg(item.id, orgId, folderId);
          setEntries((prev) => prev?.filter((e) => e.id !== item.id) ?? null);
          toast.success(t("history.move.moved", { org: orgName }));
        }
        markGettingStarted("filed");
        tree.reloadSummaries();
      } catch (e) {
        log.error("library: org handoff failed", { id: item.id, error: String(e) });
        toast.error(
          isCloudGoneError(e)
            ? t("history.move.cloudGone")
            : t("history.move.failed", { error: errText(e) })
        );
      } finally {
        setSharingId(null);
      }
    },
    [t, tree]
  );

  /** The destination sheet's answer for a card, routed to the action it means. */
  const fileTo = useCallback(
    (item: HistoryCardItem, destination: LibraryDestination, mode: OrgHandoffMode | null) => {
      routeFiling(selection.kind === "org", item, destination, mode, {
        moveInOrg,
        move,
        handOffToOrg,
      }).catch(() => {});
    },
    [selection, moveInOrg, move, handOffToOrg]
  );

  if (!isTauri()) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
        {t("history.browserOnly")}
      </div>
    );
  }

  if (isVoice) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <VoiceTypingHistory locale={locale} />
      </div>
    );
  }

  // ── Header identity: name the node the way the tree names it ──────────────
  const folderName = openFolderName(selection, scopeFolders);
  const searching = searchQuery.length > 0;
  const empty = emptyStateCopy(t, { searching, hasFolder: !!folderName, isOrg, isAll });

  const openFolder = findOpenFolder(node, tree.personalFolders);

  // An org's own page (no folder picked, no search): 新增資料夾 first, its
  // folders as cards, then any recordings left at its root.
  const orgRoot = isOrg && selection.folderId === null && !searching;

  const body =
    listPlaceholder({ entries, visibleCount: visible.length, orgRoot, empty, t }) ?? (
      // One list shape for every scope — see RecordingTimeline.
      <>
        <RecordingTimeline
          entries={shown}
          locale={locale}
          signedIn={tree.signedIn}
          isOrgContext={isOrg}
          orgs={tree.orgs}
          busyId={busyId}
          downloadingId={downloadingId}
          openingId={openingId}
          sharingId={sharingId}
          folders={moveFolders}
          folderNames={tree.personalFolders}
          onOpen={(entry) => {
            if (openingRef.current) return;
            openingRef.current = entry.id;
            setOpeningId(entry.id);
            openItem(entry)
              .catch((error) => {
                log.error("library: open failed", { id: entry.id, error: String(error) });
                toast.error(t("history.openFailed", { error: errText(error) }));
              })
              .finally(() => {
                openingRef.current = null;
                setOpeningId(null);
              });
          }}
          onDelete={(entry) => setPendingDelete(entry)}
          onRename={(id, title) => {
            rename(id, title).catch(() => {});
          }}
          onFile={setFileItem}
        />
        {sentinel}
      </>
    );

  const orgFooter = isOrg && entries !== null && visible.length > 0 && (
    <p className="px-2 py-3 text-[11px] text-muted-foreground">{t("library.org.footer")}</p>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 items-center gap-2 border-b px-4 py-3">
        <ScopeTitle
          isOrg={isOrg}
          orgName={selection.kind === "org" ? selection.name : null}
          folderName={folderName}
          rootLabel={isAll ? t("library.all") : t("library.unassigned")}
          onOrg={
            selection.kind === "org"
              ? () => openLibrary({ kind: "org", id: selection.id, name: selection.name, folderId: null })
              : undefined
          }
        />
        <span className="text-xs text-muted-foreground">
          {t("history.count", { count: visible.length })}
        </span>
        {openFolder && isArchived(openFolder) && (
          <span className="rounded-full bg-muted px-2 py-px text-[11px] text-muted-foreground">
            {t("history.folder.archived")}
          </span>
        )}
        {!isOrg && syncing && <Loader2 className="size-3.5 animate-spin text-muted-foreground" />}
        <LibrarySearchBox inputRef={searchRef} query={query} onQuery={setQuery} t={t} />
        {openFolder && <ArchiveFolderButton folder={openFolder} archive={archive} t={t} />}
        <button
          type="button"
          onClick={() => void importRecording(node?.kind === "folder" ? node.folderId : null)}
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <Plus className="size-3.5" />
          {t("history.import")}
        </button>
        {/* Not on the board, but the only way to re-read the cloud by hand —
            kept, as an icon, after the board's own controls. */}
        <button
          type="button"
          onClick={refresh}
          aria-label={t("history.refresh")}
          title={t("history.refresh")}
          className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <RefreshCw className="size-3.5" />
        </button>
      </header>
      {openFolder && (
        <FolderNoteField
          folderId={openFolder.id}
          note={openFolder.note ?? ""}
          onSave={(note) => tree.setPersonalFolderNote(openFolder.id, note)}
        />
      )}


      {/* The date headers are sticky, so the list owns its own top padding —
          rows must slide under the header, not through a gap above it. */}
      <div className="relative min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        {/* An org's own page holds three things, kept apart: its folders, the
            meeting drafts headed for it, and the recordings filed to the org
            without a folder (a recording can be saved into an org and left at
            its root). */}
        {orgRoot && selection.kind === "org" ? (
          <OrgRootPage
            orgId={selection.id}
            orgName={selection.name}
            folders={scopeFolders}
            entries={entries}
            tree={tree}
            recordingCount={visible.length}
            t={t}
          >
            <div className="relative">{body}</div>
            {orgFooter}
          </OrgRootPage>
        ) : (
          <>
            <div className="relative">{body}</div>
            {orgFooter}
          </>
        )}
      </div>

      {pendingDelete && (
        <ConfirmDialog
          // The trash button's own label doubles as the title, so the action
          // has one name whether it is read off a tooltip or off this dialog.
          {...deleteDialogCopy(t, isOrg, pendingDelete.title)}
          cancelLabel={t("common.cancel")}
          onConfirm={() => {
            const item = pendingDelete;
            setPendingDelete(null);
            remove(item).catch(() => {});
          }}
          onCancel={() => setPendingDelete(null)}
        />
      )}

      {archive.dialog}

      <FilingSheet selection={selection} item={fileItem} onOpenChange={closeFiling} onFile={fileTo} t={t} />
    </div>
  );
}

/** The destination sheet for the card being filed (closed when there is none).
 *  Inside an org the sheet stays in that org's workspace. */
function FilingSheet({
  selection,
  item,
  onOpenChange,
  onFile,
  t,
}: Readonly<{
  selection: LibrarySelection;
  item: HistoryCardItem | null;
  onOpenChange: (open: boolean) => void;
  onFile: (item: HistoryCardItem, destination: LibraryDestination, mode: OrgHandoffMode | null) => void;
  t: TFn;
}>) {
  return (
    <DestinationSheet
      open={!!item}
      onOpenChange={onOpenChange}
      title={t("library.menu.move")}
      verb="move"
      current={item ? cardLocation(selection, item) : null}
      lockWorkspace={selection.kind === "org" ? selection.id : undefined}
      onConfirm={(destination, mode) => {
        if (item) onFile(item, destination, mode);
      }}
    />
  );
}

/** The header's search box: Escape or the clear button empties it. */
function LibrarySearchBox({
  inputRef,
  query,
  onQuery,
  t,
}: Readonly<{
  inputRef: RefObject<HTMLInputElement | null>;
  query: string;
  onQuery: (query: string) => void;
  t: TFn;
}>) {
  return (
    <div className="relative ml-auto w-48 min-w-0 shrink">
      <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground/70" />
      <input
        ref={inputRef}
        value={query}
        onChange={(ev) => onQuery(ev.target.value)}
        onKeyDown={(ev) => {
          if (ev.key === "Escape") onQuery("");
        }}
        placeholder={t("history.searchPlaceholder")}
        className="h-7 w-full rounded-md border bg-background pl-7 pr-6 text-xs outline-none placeholder:text-muted-foreground/60 focus:border-primary"
      />
      {query.trim().length > 0 && (
        <button
          type="button"
          aria-label={t("history.searchClear")}
          onClick={() => onQuery("")}
          className="absolute right-1 top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded text-muted-foreground hover:text-foreground"
        >
          <X className="size-3" />
        </button>
      )}
    </div>
  );
}

/** 封存資料夾 on a live folder, 取消封存 on an archived one. */
function ArchiveFolderButton({
  folder,
  archive,
  t,
}: Readonly<{ folder: ScopeFolder; archive: ReturnType<typeof useArchiveFolder>; t: TFn }>) {
  if (isArchived(folder)) {
    return (
      <button
        type="button"
        onClick={() => archive.restore(folder)}
        className="shrink-0 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        {t("sidebar.menu.unarchive")}
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={() => archive.requestArchive(folder)}
      className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
    >
      <Archive className="size-3" />
      {t("library.archiveFolder")}
    </button>
  );
}

/** An org's own page: its folder cards, the meeting drafts headed for it, and
 *  the recordings left at its root (`children`). */
function OrgRootPage({
  orgId,
  orgName,
  folders,
  entries,
  tree,
  recordingCount,
  t,
  children,
}: Readonly<{
  orgId: string;
  orgName: string;
  folders: ScopeFolder[];
  entries: HistoryCardItem[] | null;
  tree: LibraryTree;
  recordingCount: number;
  t: TFn;
  children: ReactNode;
}>) {
  return (
    <>
      <h2 className="px-2 pt-5 pb-3 text-xs font-semibold text-muted-foreground">{t("library.org.folders")}</h2>
      {/* One row that scrolls sideways, however many folders there are,
          so the columns below stay in view. */}
      <div className="-mx-4 flex flex-nowrap gap-5 overflow-x-auto px-6 pt-1 pb-6">
        <OrgFolderCards orgId={orgId} orgName={orgName} folders={folders} entries={entries} tree={tree} />
      </div>
      {/* Side by side when the pane has room, stacked when it doesn't —
          measured on the pane, not the window, since the tree and the
          window's own width both eat into it. */}
      <div className="@container">
        <div className="grid grid-cols-1 gap-x-8 @min-[720px]:grid-cols-2">
          <OrgMeetingDrafts orgId={orgId} folders={folders} />
          <section className="min-w-0">
            <h2 className="px-2 pt-6 pb-1 text-xs font-semibold text-muted-foreground">
              {t("library.org.rootRecordings")}
              {recordingCount > 0 && <span className="ml-1.5 font-normal tabular-nums">{recordingCount}</span>}
            </h2>
            {children}
          </section>
        </div>
      </div>
    </>
  );
}

/** An org's own page: 新增資料夾 first, then its folders as cards. */
function OrgFolderCards({
  orgId,
  orgName,
  folders,
  entries,
  tree,
}: Readonly<{
  orgId: string;
  orgName: string;
  folders: ScopeFolder[];
  entries: HistoryCardItem[] | null;
  tree: LibraryTree;
}>) {
  const openLibrary = useStore((s) => s.openLibrary);
  const folderColors = useFolderColors();
  const orgPins = useOrgFolderPins();
  return (
    <>
      <NewFolderCard
        onCreate={(name) => {
          tree.createOrgFolder(orgId, name).catch(() => {});
        }}
      />
      {folders.map((f) => (
        <FolderCard
          key={f.id}
          name={f.name}
          color={folderColors[f.id]}
          actions={{
            folderId: f.id,
            onPin: orgFolderPinnedAt(orgPins, orgId, f.id) === undefined ? () => setOrgFolderPinned(orgId, f.id, true) : undefined,
            onUnpin: orgFolderPinnedAt(orgPins, orgId, f.id) === undefined ? undefined : () => setOrgFolderPinned(orgId, f.id, false),
            onRename: (name) => void tree.renameOrgFolder(orgId, f.id, name).catch(() => {}),
            onDelete: () =>
              void tree
                .deleteOrgFolder(orgId, f)
                .then((deleted) => {
                  if (deleted) setOrgFolderPinned(orgId, f.id, false);
                })
                .catch(() => {}),
          }}
          count={(entries ?? []).filter((e) => e.folderId === f.id).length}
          onOpen={() => openLibrary({ kind: "org", id: orgId, name: orgName, folderId: f.id })}
        />
      ))}
    </>
  );
}

function ScopeTitle({
  isOrg,
  orgName,
  folderName,
  rootLabel,
  onOrg,
}: Readonly<{
  isOrg: boolean;
  orgName: string | null;
  folderName: string | null;
  rootLabel: string;
  /** Back to the org's own page (its folder cards), from one of its folders. */
  onOrg?: () => void;
}>) {
  if (isOrg) {
    const org = (
      <>
        <UsersRound className="size-4 text-muted-foreground" />
        {orgName}
      </>
    );
    return (
      <span className="inline-flex items-center gap-1.5 text-sm font-semibold tracking-tight">
        {/* Inside a folder the org's name is the way up, as in any breadcrumb;
            on the org's own page it is just the title. */}
        {folderName && onOrg ? (
          <button
            type="button"
            onClick={onOrg}
            className="-mx-1 inline-flex cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {org}
          </button>
        ) : (
          org
        )}
        {folderName && (
          <>
            <ChevronRight className="size-3.5 text-muted-foreground" />
            <span className="inline-flex items-center gap-1">
              <Folder className="size-3.5 text-muted-foreground" />
              {folderName}
            </span>
          </>
        )}
      </span>
    );
  }
  return (
    <h1 className="inline-flex items-center gap-1.5 text-sm font-semibold tracking-tight">
      {folderName ? <Folder className="size-4 text-muted-foreground" /> : null}
      {folderName ?? rootLabel}
    </h1>
  );
}
