#!/usr/bin/env bun
// Package and sign a Parley desktop extension.
//
//   bun scripts/sign-extension.ts <folder> [--out <file.parleyext>] [--key-file <key.pem>]
//
// 1. Checks <folder>/manifest.json against the rules Parley applies at install
//    (src-tauri/src/extensions/manifest.rs) and that hosts.desktop.command exists.
// 2. Zips the folder into a .parleyext package (dotfiles such as .DS_Store and
//    .git are left out; executables keep mode 0755 so they run after install).
// 3. Signs the package's exact bytes with Ed25519 and writes <out>.sig holding
//    the base64 signature — the file Parley looks for next to the package.
// 4. Prints the signing key's public half (raw 32 bytes, base64) and whether it
//    is one of TRUSTED_KEYS in src-tauri/src/extensions/signing.rs.
//
// The private key is an Ed25519 PKCS#8 PEM, read from the environment variable
// PARLEY_EXTENSION_SIGNING_KEY or from --key-file. It is never printed.
//
// No dependencies: node:crypto for signing, node:zlib for deflate, and a small
// zip writer below.

import {
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { deflateRawSync } from "node:zlib";

const KEY_ENV = "PARLEY_EXTENSION_SIGNING_KEY";
/** Parley refuses packages larger than this (registry.rs MAX_PACKAGE_BYTES). */
const MAX_PACKAGE_BYTES = 512 * 1024 * 1024;
const SIGNING_RS = resolve(dirname(new URL(import.meta.url).pathname), "../src-tauri/src/extensions/signing.rs");

function fail(message: string): never {
  console.error(`sign-extension: ${message}`);
  process.exit(1);
}

// ------------------------------------------------------------------ arguments

function parseArgs(argv: string[]) {
  let folder: string | undefined;
  let out: string | undefined;
  let keyFile: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out") out = argv[++i];
    else if (arg === "--key-file") keyFile = argv[++i];
    else if (arg === "-h" || arg === "--help") {
      console.log("usage: bun scripts/sign-extension.ts <folder> [--out <file.parleyext>] [--key-file <key.pem>]");
      process.exit(0);
    } else if (arg.startsWith("--")) fail(`unknown option ${arg}`);
    else if (folder === undefined) folder = arg;
    else fail(`unexpected argument ${arg}`);
  }
  if (!folder) fail("usage: bun scripts/sign-extension.ts <folder> [--out <file.parleyext>] [--key-file <key.pem>]");
  if (out === "" || keyFile === "") fail("--out and --key-file need a value");
  return { folder: resolve(folder), out, keyFile };
}

// ------------------------------------------------------------------ manifest

type Localized = { "zh-TW"?: unknown; en?: unknown };

const SCOPES = new Set(["recordings:import", "live:source", "drafts:read", "events:subscribe"]);
const EVENTS = new Set([
  "meeting.started",
  "meeting.stopped",
  "recording.saved",
  "recording.analyzed",
  "draft.upcoming",
  "action.invoked",
]);
const ACTION_PLACES = new Set(["draft", "recording", "live"]);
const PLATFORMS = new Set(["macos", "windows", "linux"]);

function checkText(what: string, text: unknown, max: number) {
  if (!text || typeof text !== "object") fail(`manifest: ${what} must be { "zh-TW", "en" }`);
  for (const lang of ["zh-TW", "en"] as const) {
    const value = (text as Localized)[lang];
    if (typeof value !== "string" || value.trim() === "") fail(`manifest: ${what} needs a non-empty "${lang}" entry`);
    if ([...value.trim()].length > max) fail(`manifest: ${what} ("${lang}") is longer than ${max} characters`);
  }
}

function safeRelativePath(path: string) {
  if (!path || path.includes("\0") || path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:/.test(path)) {
    return false;
  }
  return path.split(/[\\/]/).every((part) => part !== "..");
}

function readManifest(folder: string): any {
  const path = join(folder, "manifest.json");
  if (!existsSync(path)) fail(`${folder} has no manifest.json at its root`);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    fail(`manifest.json is not valid JSON: ${(e as Error).message}`);
  }
}

function checkIdentity(m: any) {
  if (typeof m.id !== "string" || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(m.id)) {
    fail(`manifest: id "${m.id}" must be 2–63 lowercase letters, digits or '-'`);
  }
  checkText("name", m.name, 80);
  if (m.description != null) checkText("description", m.description, 400);
}

function checkScopesAndEvents(scopes: unknown[], events: unknown[]) {
  for (const s of scopes) if (!SCOPES.has(s as string)) fail(`manifest: unknown scope "${s}"`);
  for (const e of events) if (!EVENTS.has(e as string)) fail(`manifest: unknown event "${e}"`);
  if (events.length > 0 && !scopes.includes("events:subscribe")) {
    fail('manifest: declaring events requires the "events:subscribe" scope');
  }
  if (events.includes("draft.upcoming") && !scopes.includes("drafts:read")) {
    fail('manifest: the "draft.upcoming" event requires the "drafts:read" scope');
  }
}

function checkActions(actions: any[], events: unknown[]) {
  const seen = new Set<string>();
  for (const a of actions) {
    if (typeof a.id !== "string" || a.id.length === 0 || a.id.length > 64) {
      fail("manifest: every action needs an id of at most 64 characters");
    }
    if (seen.has(a.id)) fail(`manifest: action id "${a.id}" is declared twice`);
    seen.add(a.id);
    if (!ACTION_PLACES.has(a.on)) fail(`manifest: action "${a.id}": "on" must be one of draft, recording, live`);
    checkText(`action "${a.id}" label`, a.label, 40);
  }
  if (actions.length > 0 && !events.includes("action.invoked")) {
    fail('manifest: declaring actions requires the "action.invoked" event');
  }
}

/** Checks hosts.desktop and returns its command path. */
function checkDesktopHost(folder: string, m: any): string {
  const desktop = m.hosts?.desktop;
  if (!desktop) fail("manifest: this extension has no desktop host (hosts.desktop)");
  if (typeof desktop.command !== "string" || !safeRelativePath(desktop.command)) {
    fail("manifest: hosts.desktop.command must be a path inside the extension's folder");
  }
  const platforms: unknown[] = desktop.platforms ?? [];
  if (platforms.length === 0) fail("manifest: hosts.desktop.platforms must list at least one platform");
  for (const p of platforms) if (!PLATFORMS.has(p as string)) fail(`manifest: unknown platform "${p}"`);
  const command = join(folder, desktop.command);
  if (!existsSync(command) || !statSync(command).isFile()) fail(`manifest: the command ${desktop.command} is missing`);
  if ((platforms.includes("macos") || platforms.includes("linux")) && (statSync(command).mode & 0o111) === 0) {
    console.warn(`sign-extension: warning: ${desktop.command} is not executable; packaging it as 0755`);
  }
  return desktop.command;
}

/** The same rules as Manifest::validate, except "runs on this computer". */
function validateManifest(folder: string): { id: string; version?: string; command: string } {
  const m = readManifest(folder);
  checkIdentity(m);
  const scopes: unknown[] = m.scopes ?? [];
  const events: unknown[] = m.events ?? [];
  checkScopesAndEvents(scopes, events);
  checkActions(m.actions ?? [], events);
  const command = checkDesktopHost(folder, m);
  return { id: m.id, version: typeof m.version === "string" ? m.version : undefined, command };
}

// ------------------------------------------------------------------ files

type Entry = { name: string; data: Buffer; mode: number };

/** Every regular file under `folder`, sorted, skipping dotfiles and earlier packages. */
function collect(folder: string, command: string, skip: Set<string>): Entry[] {
  const entries: Entry[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith(".")) continue;
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        console.warn(`sign-extension: skipping symbolic link ${relative(folder, full)} (Parley does not install links)`);
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      if (!st.isFile() || skip.has(full) || name.endsWith(".parleyext") || name.endsWith(".parleyext.sig")) continue;
      const rel = relative(folder, full).split(sep).join("/");
      const executable = (st.mode & 0o111) !== 0 || rel === command.replace(/^\.\//, "").split("\\").join("/");
      entries.push({ name: rel, data: readFileSync(full), mode: executable ? 0o755 : 0o644 });
    }
  };
  walk(folder);
  return entries;
}

// ------------------------------------------------------------------ zip

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * A plain zip (no zip64): each file deflated when that is smaller, stored
 * otherwise. Entries carry "version made by" = Unix and the file mode in the
 * high 16 bits of the external attributes, which is what the zip crate's
 * `unix_mode()` reads when Parley extracts the package. Timestamps are fixed
 * (1980-01-01) so the same folder always produces the same bytes.
 */
function zip(entries: Entry[]): Buffer {
  const VERSION_MADE_BY = (3 << 8) | 20; // Unix, spec 2.0
  const VERSION_NEEDED = 20;
  const FLAG_UTF8 = 0x0800;
  const DOS_TIME = 0;
  const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);
    const deflated = deflateRawSync(entry.data, { level: 9 });
    const useDeflate = deflated.length < entry.data.length;
    const body = useDeflate ? deflated : entry.data;
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(VERSION_NEEDED, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(VERSION_MADE_BY, 4);
    central.writeUInt16LE(VERSION_NEEDED, 6);
    central.writeUInt16LE(FLAG_UTF8, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk number
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(((0o100000 | entry.mode) << 16) >>> 0, 38); // regular file + mode
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + body.length;
    if (offset > 0xffffffff) fail("the package is too large for a plain zip");
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, end]);
}

// ------------------------------------------------------------------ signing

/**
 * The key as PEM. Accepts the PEM itself, or its one-line base64 body (the
 * PKCS#8 DER): secret stores that keep single-line values (and a keychain
 * that returns multi-line values hex-encoded) hold the key that way.
 */
function toPem(value: string): string {
  const text = value.trim();
  if (text.includes("-----BEGIN")) return text;
  if (/^[A-Za-z0-9+/=]+$/.test(text)) return `-----BEGIN PRIVATE KEY-----\n${text}\n-----END PRIVATE KEY-----\n`;
  return text;
}

function loadKey(keyFile: string | undefined): KeyObject {
  let pem: string | undefined;
  if (keyFile) {
    if (!existsSync(keyFile)) fail(`--key-file ${keyFile} does not exist`);
    pem = readFileSync(keyFile, "utf8");
  } else {
    pem = process.env[KEY_ENV];
    if (!pem) fail(`no signing key: set ${KEY_ENV} to the PEM (or its one-line base64 body), or pass --key-file <key.pem>`);
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(toPem(pem));
  } catch {
    // Never echo the key material, even on a parse error.
    fail("the signing key is not a readable PKCS#8 PEM private key");
  }
  if (key.asymmetricKeyType !== "ed25519") fail(`the signing key is ${key.asymmetricKeyType}, not ed25519`);
  return key;
}

/** The raw 32-byte public key, base64: the format of TRUSTED_KEYS. */
function rawPublicKey(privateKey: KeyObject): { b64: string; key: KeyObject } {
  const key = createPublicKey(privateKey);
  const spki = key.export({ type: "spki", format: "der" }) as Buffer;
  return { b64: spki.subarray(-32).toString("base64"), key };
}

function trustedKeys(): string[] | null {
  if (!existsSync(SIGNING_RS)) return null;
  const source = readFileSync(SIGNING_RS, "utf8");
  const block = source.match(/TRUSTED_KEYS[^=]*=\s*&\[([\s\S]*?)\];/);
  if (!block) return null;
  // Line by line rather than one multi-line regex, so a large block cannot
  // make the match backtrack: each line is a quoted key or something else.
  const keys: string[] = [];
  for (const line of block[1].split("\n")) {
    const text = line.trim();
    if (!text.startsWith('"')) continue;
    const close = text.indexOf('"', 1);
    const candidate = close > 1 ? text.slice(1, close) : "";
    if (/^[A-Za-z0-9+/=]+$/.test(candidate)) keys.push(candidate);
  }
  return keys;
}

// ------------------------------------------------------------------ main

const args = parseArgs(process.argv.slice(2));
if (!existsSync(args.folder) || !statSync(args.folder).isDirectory()) fail(`${args.folder} is not a folder`);
const manifest = validateManifest(args.folder);
const versionSuffix = manifest.version ? `-${manifest.version}` : "";
const out = resolve(args.out ?? `${manifest.id}${versionSuffix}.parleyext`);
if (!out.endsWith(".parleyext")) console.warn("sign-extension: warning: packages are conventionally named *.parleyext");
const sigPath = `${out}.sig`;
const key = loadKey(args.keyFile);

const entries = collect(args.folder, manifest.command, new Set([out, sigPath]));
if (!entries.some((e) => e.name === "manifest.json")) fail("manifest.json is not at the package root");
const pkg = zip(entries);
if (pkg.length > MAX_PACKAGE_BYTES) fail(`the package is ${pkg.length} bytes; Parley accepts at most ${MAX_PACKAGE_BYTES}`);

const signature = sign(null, pkg, key);
const pub = rawPublicKey(key);
if (!verify(null, pkg, pub.key, signature)) fail("the signature did not verify against its own key");

writeFileSync(out, pkg);
writeFileSync(sigPath, `${signature.toString("base64")}\n`);

console.log(`package    ${out} (${pkg.length} bytes, ${entries.length} files)`);
for (const e of entries) console.log(`  ${e.mode.toString(8)} ${e.name}`);
console.log(`signature  ${sigPath}`);
console.log(`public key ${pub.b64}`);
const trusted = trustedKeys();
if (trusted === null) {
  console.log(`           (could not read TRUSTED_KEYS from ${basename(SIGNING_RS)}; check it by hand)`);
} else if (trusted.includes(pub.b64)) {
  console.log("           is in TRUSTED_KEYS: released Parley builds will install this package");
} else {
  console.warn(
    "sign-extension: warning: this public key is NOT in TRUSTED_KEYS " +
      "(src-tauri/src/extensions/signing.rs); Parley will refuse this package",
  );
}
