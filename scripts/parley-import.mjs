#!/usr/bin/env node
//
// Import an audio or video file into the running Parley app from a shell,
// through the local MCP server's `import_recording` tool — the same import as
// dropping the file on the window, without the wizard.
//
//   node scripts/parley-import.mjs <file> [--title T] [--folder NAME | --folder-id ID]
//                                  [--created-at ISO] [--speakers N] [--no-wait]
//
// It starts the import with wait:false and polls `get_import_status`, printing
// each stage, rather than holding one HTTP request open for the whole import:
// a long recording outlasts Node's default response timeout. Nothing here sees
// a credential — the app transcribes with its own settings.
//
// PARLEY_MCP_URL overrides the endpoint (default http://127.0.0.1:3011/mcp; the
// app moves up to :3020 when the port is taken — Settings › MCP Server shows it).

import path from "node:path";
import { parseArgs } from "node:util";

const ENDPOINT = process.env.PARLEY_MCP_URL || "http://127.0.0.1:3011/mcp";
const POLL_MS = 3000;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    title: { type: "string" },
    folder: { type: "string" },
    "folder-id": { type: "string" },
    "created-at": { type: "string" },
    speakers: { type: "string" },
    "no-wait": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help || positionals.length !== 1) {
  console.error(
    "usage: node scripts/parley-import.mjs <file> [--title T] [--folder NAME | --folder-id ID] " +
      "[--created-at ISO] [--speakers N] [--no-wait]",
  );
  process.exit(values.help ? 0 : 2);
}

let rpcId = 0;
/** One tools/call; resolves to the tool's JSON result, rejects with its error. */
async function callTool(name, args) {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  if (!res.ok) throw new Error(`${ENDPOINT} answered HTTP ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(body.error.message);
  return JSON.parse(body.result.content[0].text);
}

const args = { path: path.resolve(positionals[0]), wait: false };
if (values.title) args.title = values.title;
if (values.folder) args.folder = values.folder;
if (values["folder-id"]) args.folderId = values["folder-id"];
if (values["created-at"]) args.createdAt = values["created-at"];
if (values.speakers) args.speakerCount = Number(values.speakers);

try {
  let status = await callTool("import_recording", args);
  console.error(`job ${status.jobId}: ${status.stage}`);
  if (values["no-wait"]) {
    console.log(JSON.stringify(status, null, 2));
    process.exit(0);
  }
  let last = status.stage;
  while (status.stage !== "saved" && status.stage !== "failed") {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    status = await callTool("get_import_status", { jobId: status.jobId });
    if (status.stage !== last) console.error(`job ${status.jobId}: ${status.stage}`);
    last = status.stage;
  }
  console.log(JSON.stringify(status, null, 2));
  process.exit(status.stage === "saved" ? 0 : 1);
} catch (e) {
  const reason = e?.cause?.code === "ECONNREFUSED" ? "is the Parley app running?" : e.message;
  console.error(`parley-import: ${reason}`);
  process.exit(1);
}
