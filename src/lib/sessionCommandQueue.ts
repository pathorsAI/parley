// Where the frontend stands in the MCP command queue (session_commands.jsonl).
// Pure, so the truncation handling is testable without Tauri.
//
// The queue is append-only while the app runs, so "how many lines have I
// handled" is enough — until the MCP server truncates it at startup (see
// src-tauri/src/mcp/server.rs). A truncated file is noticed two ways: it is
// SHORTER than the cursor, or its first line changed (the server starts the
// emptied file with a unique `{"reset": …}` marker, so even a file that has
// already grown past the old cursor again is recognised). Either way every line
// in it was appended after the truncation and has not been handled yet, so the
// cursor restarts from 0.

export interface QueueCursor {
  /** Lines already handled. */
  count: number;
  /** The file's first line when `count` was taken (null: it was empty). */
  head: string | null;
}

/** Split the file into its non-empty lines. */
export function queueLines(raw: string): string[] {
  return raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

/** The cursor at startup: the backlog left by earlier runs is skipped. */
export function seedQueueCursor(all: readonly string[]): QueueCursor {
  return { count: all.length, head: all[0] ?? null };
}

/** The lines not handled yet, and the cursor once they are. */
export function advanceQueueCursor(
  cursor: QueueCursor,
  all: readonly string[],
): { cursor: QueueCursor; fresh: string[]; truncated: boolean } {
  const truncated = all.length < cursor.count || (cursor.count > 0 && all[0] !== cursor.head);
  const fresh = truncated ? all.slice() : all.slice(cursor.count);
  return { cursor: { count: all.length, head: all[0] ?? null }, fresh, truncated };
}

/**
 * The ids of RPC commands already run, so one can never run twice — not even
 * if a truncation were misjudged and old lines came round again. RPC ids are
 * fresh UUIDs per call (mcp/context.rs `new_id`). Bounded: the oldest ids are
 * forgotten first.
 */
export class RecentIds {
  private readonly ids = new Set<string>();
  constructor(private readonly limit = 1000) {}

  /** Record `id`; false when it was already recorded. */
  add(id: string): boolean {
    if (this.ids.has(id)) return false;
    this.ids.add(id);
    if (this.ids.size > this.limit) {
      const oldest = this.ids.values().next().value;
      if (oldest !== undefined) this.ids.delete(oldest);
    }
    return true;
  }
}
