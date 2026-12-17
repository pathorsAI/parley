/**
 * The Parley Cloud base URL. Override with VITE_PARLEY_CLOUD_URL to point at a
 * local `wrangler dev` backend. The Rust side reads the same variable at build
 * time (src-tauri/src/app_signature.rs) to know the one origin it may sign
 * requests for, so keep the default in step with `DEFAULT_CLOUD_URL` there.
 *
 * Its own module (re-exported by ./client) so ./signature can read it without
 * an import cycle.
 */
export const CLOUD_URL =
  (import.meta.env.VITE_PARLEY_CLOUD_URL as string | undefined)?.replace(/\/$/, "") ||
  "https://api.parley.tw";
