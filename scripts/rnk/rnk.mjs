#!/usr/bin/env node
// rnk — Pathors release notes kit: format rules, validation, bundling, store text.
//
// One file, no dependencies, Node >= 20 (also runs under Bun). Products that cannot depend on the
// private release-notes-kit repo (Parley, LineRelay are public) copy this file in with
// `rnk vendor <dir>`; the header below carries the version so drift is visible.
//
// Format: docs/FORMAT.md. Rules that are not obvious from the code are written next to them.

export const KIT_VERSION = "1.0.0";
export const SCHEMA_VERSION = 2;

import { readFileSync, readdirSync, statSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join, basename, relative, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PRODUCTS = ["linerelay", "main-app", "inbox", "cti", "parley"];
export const LOCALES = ["zh-Hant", "en"];
/** Platforms with a version number (`ships`) and deep-link targets (`cta`). `web` ships continuously and uses `published`. */
export const VERSIONED_PLATFORMS = ["ios", "android", "desktop", "node"];
export const CTA_PLATFORMS = ["web", ...VERSIONED_PLATFORMS];
export const KINDS = ["new", "improved", "fixed"];
export const TYPES = ["note", "feature"];
/** Where screenshots and videos live (R2 bucket pathors-public, /updates/<product>/<id>/). */
export const MEDIA_HOST = "assets.pathors.com";
/** New users: the feature guide is the default tab for this many days after sign-up (Jack, 2026-12-10). */
export const GUIDE_DEFAULT_DAYS = 14;

const ID_RE = /^[a-z0-9][a-z0-9-]{1,79}$/;
const NOTE_ID_RE = /^\d{4}-(0[1-9]|1[0-2])-[a-z0-9][a-z0-9-]*$/;
const VERSION_RE = /^\d+(\.\d+){0,3}$/;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const AUDIENCE_RE = /^[a-z][a-z0-9-]*$/;
// App Store Connect rejects Bopomofo in What's New with a 409 (found by Parley, announcements/README.md).
const BOPOMOFO_RE = /[㄀-ㄯㆠ-ㆿ]/;

const LIMITS = { title: 60, body: 500, badge: 30, also: 200, button: 20, step: 120, area: 20, alt: 200 };
const COPY_FIELDS = {
  note: { required: ["title", "body"], optional: ["badge", "also", "button", "steps"] },
  feature: { required: ["title", "body", "steps"], optional: ["badge", "also", "button", "area"] },
};
const TOP_FIELDS = {
  note: ["id", "type", "product", "ships", "published", "kind", "features", "audience", "hero", "cta", "media", "copy"],
  feature: ["id", "type", "product", "ships", "published", "order", "audience", "hero", "cta", "media", "copy"],
};

// ───────────────────────────── loading ─────────────────────────────

/**
 * Reads every entry under a product's release-notes folder (recursively).
 * `config.json` at the top ({"product": "..."}) names the product; files named `_*.json` are ignored.
 * Returns raw entries with their path; nothing is validated here.
 */
export function loadDir(dir, { product } = {}) {
  const root = resolve(dir);
  let config = {};
  const configPath = join(root, "config.json");
  if (existsSync(configPath)) config = JSON.parse(readFileSync(configPath, "utf8"));
  const files = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".json") && !name.startsWith("_") && p !== configPath) files.push(p);
    }
  };
  walk(root);
  const entries = [];
  const parseErrors = [];
  for (const file of files) {
    try {
      entries.push({ file: relative(root, file), data: JSON.parse(readFileSync(file, "utf8")) });
    } catch (e) {
      parseErrors.push({ file: relative(root, file), message: `not valid JSON: ${e.message}` });
    }
  }
  return { root, product: product ?? config.product ?? null, config, entries, parseErrors };
}

// ───────────────────────────── validation ─────────────────────────────

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const nonEmpty = (v) => typeof v === "string" && v.trim().length > 0;
const len = (s) => [...s].length;

/**
 * Validates one entry. Returns a list of error strings (empty = valid).
 * `product` is the folder's product when the file does not name one.
 */
export function validateEntry(data, { file = "", product = null } = {}) {
  const errs = [];
  const err = (m) => errs.push(m);
  if (!isObj(data)) return ["entry must be a JSON object"];

  const type = data.type ?? "note"; // Parley's v1 files have no type: they are notes
  if (!TYPES.includes(type)) return [`type must be one of ${TYPES.join(", ")}`];
  for (const k of Object.keys(data)) if (!TOP_FIELDS[type].includes(k)) err(`unknown field "${k}" for a ${type}`);

  // id
  if (!nonEmpty(data.id) || !ID_RE.test(data.id)) err(`id must be lowercase letters, digits and hyphens (2–80 chars)`);
  else {
    if (type === "note" && !NOTE_ID_RE.test(data.id)) err(`a note id starts with the month it ships: YYYY-MM-… (got "${data.id}")`);
    if (file && basename(file, ".json") !== data.id) err(`id "${data.id}" must match the file name "${basename(file)}"`);
  }

  // product
  const prod = data.product ?? product;
  if (data.product !== undefined && !PRODUCTS.includes(data.product)) err(`product must be one of ${PRODUCTS.join(", ")}`);
  if (!prod) err(`no product: add "product" or a config.json with {"product": …} next to the entries`);
  if (data.product !== undefined && product && data.product !== product) err(`product "${data.product}" differs from the folder's "${product}"`);

  // ships / published
  let shipsSomewhere = false;
  if (data.ships !== undefined) {
    if (!isObj(data.ships)) err(`ships must be an object of platform → version or null`);
    else for (const [k, v] of Object.entries(data.ships)) {
      if (!VERSIONED_PLATFORMS.includes(k)) err(`ships.${k}: unknown platform (use ${VERSIONED_PLATFORMS.join(", ")}; web products use "published")`);
      else if (v !== null && !(typeof v === "string" && VERSION_RE.test(v))) err(`ships.${k} must be a version like "1.29" or null`);
      else if (v !== null) shipsSomewhere = true;
    }
  }
  if (data.published !== undefined) {
    if (typeof data.published !== "string" || !DATE_RE.test(data.published)) err(`published must be a date YYYY-MM-DD`);
    else shipsSomewhere = true;
  }
  if (type === "note" && !shipsSomewhere) err(`a note needs "published" (web) or at least one version in "ships"`);

  // kind, features, order, audience, hero
  if (data.kind !== undefined && !KINDS.includes(data.kind)) err(`kind must be one of ${KINDS.join(", ")}`);
  if (data.features !== undefined) {
    if (!Array.isArray(data.features) || data.features.some((f) => !nonEmpty(f) || !ID_RE.test(f))) err(`features must be a list of feature ids`);
    else if (new Set(data.features).size !== data.features.length) err(`features lists the same id twice`);
  }
  if (data.order !== undefined && !Number.isInteger(data.order)) err(`order must be an integer`);
  if (data.audience !== undefined && !(typeof data.audience === "string" && AUDIENCE_RE.test(data.audience))) err(`audience must be a lowercase word like "all"`);
  if (data.hero !== undefined && !nonEmpty(data.hero)) err(`hero must be a non-empty string or left out`);

  // cta
  if (data.cta !== undefined) {
    if (!isObj(data.cta)) err(`cta must be an object of platform → link or null`);
    else for (const [k, v] of Object.entries(data.cta)) {
      if (!CTA_PLATFORMS.includes(k)) err(`cta.${k}: unknown platform (use ${CTA_PLATFORMS.join(", ")})`);
      else if (v !== null && !nonEmpty(v)) err(`cta.${k} must be a link or null`);
    }
  }

  // media
  if (data.media !== undefined) {
    if (!Array.isArray(data.media)) err(`media must be a list`);
    else {
      let videos = 0;
      data.media.forEach((m, i) => {
        const at = `media[${i}]`;
        if (!isObj(m)) return err(`${at} must be an object`);
        const allowed = ["image", "video", "poster", "alt", "captions"];
        for (const k of Object.keys(m)) if (!allowed.includes(k)) err(`${at}: unknown field "${k}"`);
        const hasImage = m.image !== undefined, hasVideo = m.video !== undefined;
        if (hasImage === hasVideo) return err(`${at} needs exactly one of "image" or "video"`);
        const url = hasImage ? m.image : m.video;
        mediaUrlErrors(url, `${at}.${hasImage ? "image" : "video"}`).forEach(err);
        if (hasVideo) {
          videos++;
          if (m.poster === undefined) err(`${at}: a video needs a "poster" image`);
          else mediaUrlErrors(m.poster, `${at}.poster`).forEach(err);
          if (m.captions !== undefined) {
            if (!isObj(m.captions)) err(`${at}.captions must be {"zh-Hant": url, "en": url}`);
            else for (const loc of LOCALES) {
              if (m.captions[loc] === undefined) err(`${at}.captions.${loc} is missing`);
              else mediaUrlErrors(m.captions[loc], `${at}.captions.${loc}`).forEach(err);
            }
          }
        } else if (m.poster !== undefined || m.captions !== undefined) err(`${at}: poster and captions are for videos`);
        if (m.alt !== undefined) {
          if (!isObj(m.alt)) err(`${at}.alt must be {"zh-Hant": …, "en": …}`);
          else for (const loc of LOCALES) {
            if (!nonEmpty(m.alt[loc])) err(`${at}.alt.${loc} is missing`);
            else if (len(m.alt[loc]) > LIMITS.alt) err(`${at}.alt.${loc} is longer than ${LIMITS.alt}`);
          }
        } else if (hasImage) err(`${at}: an image needs "alt" in both languages`);
      });
      // One short video per entry at most (Jack, 2026-12-10; provisional).
      if (videos > 1) err(`media has ${videos} videos; one per entry at most`);
    }
  }

  // copy
  if (!isObj(data.copy)) err(`copy must have "zh-Hant" and "en"`);
  else {
    for (const k of Object.keys(data.copy)) if (!LOCALES.includes(k)) err(`copy.${k}: unknown language (use ${LOCALES.join(", ")})`);
    const { required, optional } = COPY_FIELDS[type];
    // Parley's apps show every field and their own tests require all five (announcements/README.md).
    const req = prod === "parley" && type === "note" ? [...required, "badge", "also", "button"] : required;
    for (const loc of LOCALES) {
      const c = data.copy[loc];
      const at = `copy.${loc}`;
      if (!isObj(c)) { err(`${at} is missing (both languages are required)`); continue; }
      for (const k of Object.keys(c)) if (![...required, ...optional].includes(k)) err(`${at}: unknown field "${k}"`);
      for (const k of req) if (c[k] === undefined) err(`${at}.${k} is required`);
      for (const [k, v] of Object.entries(c)) {
        if (k === "steps") {
          if (!Array.isArray(v) || v.length < 1 || v.length > 5) { err(`${at}.steps must list 1–5 steps`); continue; }
          v.forEach((s, i) => {
            if (!nonEmpty(s)) err(`${at}.steps[${i}] is empty`);
            else if (len(s) > LIMITS.step) err(`${at}.steps[${i}] is longer than ${LIMITS.step}`);
          });
          continue;
        }
        if (!nonEmpty(v)) { err(`${at}.${k} is empty`); continue; }
        if (LIMITS[k] && len(v) > LIMITS[k]) err(`${at}.${k} is longer than ${LIMITS[k]} characters`);
      }
      const all = JSON.stringify(c);
      if (BOPOMOFO_RE.test(all)) err(`${at} contains Bopomofo (App Store Connect rejects it)`);
    }
    const zs = data.copy["zh-Hant"]?.steps, es = data.copy.en?.steps;
    if (Array.isArray(zs) && Array.isArray(es) && zs.length !== es.length) err(`copy.zh-Hant.steps and copy.en.steps have different lengths`);
  }
  return errs;
}

function mediaUrlErrors(url, at) {
  if (!nonEmpty(url)) return [`${at} is empty`];
  let u;
  try { u = new URL(url); } catch { return [`${at} is not a URL`]; }
  const errs = [];
  if (u.protocol !== "https:") errs.push(`${at} must be https`);
  if (u.hostname !== MEDIA_HOST) errs.push(`${at} must be on ${MEDIA_HOST} (upload with /asset-upload to updates/<product>/<id>/)`);
  return errs;
}

/** Validates a whole folder: every entry, unique ids, feature references. */
export function validateDir(dir, opts = {}) {
  const loaded = loadDir(dir, opts);
  const problems = [...loaded.parseErrors];
  const seen = new Map();
  for (const { file, data } of loaded.entries) {
    for (const message of validateEntry(data, { file, product: loaded.product })) problems.push({ file, message });
    if (isObj(data) && typeof data.id === "string") {
      if (seen.has(data.id)) problems.push({ file, message: `id "${data.id}" is also used by ${seen.get(data.id)}` });
      else seen.set(data.id, file);
    }
  }
  const features = new Set(loaded.entries.filter((e) => isObj(e.data) && e.data.type === "feature").map((e) => e.data.id));
  for (const { file, data } of loaded.entries) {
    if (!isObj(data) || !Array.isArray(data.features)) continue;
    for (const f of data.features) if (!features.has(f)) problems.push({ file, message: `features: no feature entry "${f}" in this folder` });
  }
  return { ...loaded, problems };
}

// ───────────────────────────── ordering & bundling ─────────────────────────────

/** Compares versions numerically by component: 1.9 < 1.10, 1.22 == 1.22.0. */
export function compareVersions(a, b) {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** Newer version first on the first platform both notes ship on (several versions can go out on one day). */
function sharedVersionOrder(a, b) {
  for (const p of VERSIONED_PLATFORMS) if (a.ships?.[p] && b.ships?.[p]) return compareVersions(b.ships[p], a.ships[p]);
  return 0;
}

/** Sort key for a note: its published date, else the month in its id (YYYY-MM-01). */
export function noteDate(n) {
  return n.published ?? `${n.id.slice(0, 7)}-01`;
}

/**
 * Turns validated raw entries into what a product renders: defaults filled in, notes newest first with the
 * steps of the features they point at attached (`howTo`), features sorted by order then title.
 * `platform` keeps only notes that ship there (a version in ships[platform], or published for "web").
 */
export function bundle(entries, { product, platform } = {}) {
  const items = entries.map((e) => ({ ...(e.data ?? e) }));
  const features = items
    .filter((d) => d.type === "feature")
    .map((d) => ({ audience: "all", order: 100, media: [], cta: {}, ...d, product: d.product ?? product }))
    .sort((a, b) => a.order - b.order || a.copy.en.title.localeCompare(b.copy.en.title));
  const byId = new Map(features.map((f) => [f.id, f]));
  let notes = items
    .filter((d) => (d.type ?? "note") === "note")
    .map((d) => {
      const n = { type: "note", kind: "new", audience: "all", features: [], media: [], cta: {}, ships: {}, ...d, product: d.product ?? product };
      n.date = noteDate(n);
      n.howTo = n.features.map((id) => byId.get(id)).filter(Boolean).map((f) => ({ feature: f.id, copy: Object.fromEntries(LOCALES.map((l) => [l, { title: f.copy[l].title, steps: f.copy[l].steps }])) }));
      return n;
    });
  if (platform) notes = notes.filter((n) => (platform === "web" ? !!n.published : !!n.ships?.[platform]));
  notes.sort((a, b) => {
    const v = platform && platform !== "web" ? compareVersions(b.ships[platform], a.ships[platform]) : 0;
    return v || b.date.localeCompare(a.date) || sharedVersionOrder(a, b) || b.id.localeCompare(a.id);
  });
  return { schema: SCHEMA_VERSION, kit: KIT_VERSION, product, platform: platform ?? null, features, notes };
}

// ───────────────────────────── reader-side rules ─────────────────────────────

/**
 * Web products: which notes count as unread, and what to store.
 * - First visit (nothing stored): nothing is unread and everything is marked seen — a new user is guided by
 *   the getting-started list, not by a backlog of "what's new" (decision 3, same rule as Parley's fresh install).
 * - Afterwards: notes published after `lastSeen` are unread.
 * Returns { unread, store } where `store` is the value to persist (newest date seen) or null to keep the old one.
 */
export function webUnread(notes, lastSeen) {
  const newest = notes.reduce((m, n) => (n.date > m ? n.date : m), "");
  if (!lastSeen) return { unread: [], store: newest || null };
  return { unread: notes.filter((n) => n.date > lastSeen), store: null };
}

/** Which tab the updates panel opens on: "guide" for GUIDE_DEFAULT_DAYS after sign-up, else "updates". */
export function defaultTab(signedUpAt, now = new Date()) {
  if (!signedUpAt) return "updates";
  const days = (new Date(now) - new Date(signedUpAt)) / 86_400_000;
  return days < GUIDE_DEFAULT_DAYS ? "guide" : "updates";
}

/** Picks the reader's language: zh-Hant for any Chinese locale, else en. */
export function pickLocale(locale = "") {
  return /^zh/i.test(locale) ? "zh-Hant" : "en";
}

// ───────────────────────────── store / release text ─────────────────────────────

const STORE_LIMITS = { appstore: 4000, play: 500, github: 125_000, plain: Infinity };

/**
 * Text for a store's "What's New" or a GitHub release, from the notes that ship in exactly `version` on `platform`.
 * appstore/play/plain: one language. github: both languages, Markdown.
 */
export function releaseText(entries, { platform, version, locale = "en", format = "plain", product }) {
  const b = bundle(entries, { product, platform });
  const notes = b.notes.filter((n) => compareVersions(n.ships[platform], version) === 0);
  if (!notes.length) throw new Error(`no note ships ${platform} ${version}`);
  const one = (loc) => notes.map((n) => {
    const c = n.copy[loc];
    const lines = [format === "github" ? `**${c.title}**` : c.title, c.body];
    if (c.also) lines.push(c.also);
    return lines.join(format === "github" ? "\n" : "\n");
  }).join("\n\n");
  const text = format === "github"
    ? LOCALES.map((l) => `## ${l === "en" ? "English" : "中文"}\n\n${one(l)}`).join("\n\n")
    : one(locale);
  const limit = STORE_LIMITS[format];
  if (limit === undefined) throw new Error(`format must be one of ${Object.keys(STORE_LIMITS).join(", ")}`);
  if (len(text) > limit) throw new Error(`${format} text is ${len(text)} characters; the limit is ${limit}`);
  if (BOPOMOFO_RE.test(text)) throw new Error(`text contains Bopomofo`);
  return text;
}

// ───────────────────────────── scaffolding ─────────────────────────────

export function scaffold(type, id, { product, published } = {}) {
  const today = published ?? new Date().toISOString().slice(0, 10);
  const base = { id, type, ...(product ? { product } : {}) };
  if (type === "feature") {
    return { ...base, order: 100, copy: Object.fromEntries(LOCALES.map((l) => [l, { title: "", body: "", steps: ["", "", ""] }])) };
  }
  return { ...base, published: today, kind: "new", features: [], copy: Object.fromEntries(LOCALES.map((l) => [l, { title: "", body: "" }])) };
}

// ───────────────────────────── CLI ─────────────────────────────

const HELP = `rnk ${KIT_VERSION} — Pathors release notes kit

  rnk validate [dir] [--product p]          check every entry under dir (default ./release-notes)
  rnk bundle [dir] [--platform p] [--out f] normalized JSON a product renders (features + notes, newest first)
  rnk text [dir] --platform ios --version 1.46 [--locale en] [--format appstore|play|github|plain]
  rnk new note|feature <id> [--dir d] [--product p]
  rnk vendor <target-dir>                   copy this file (and the schema) into a repo that cannot depend on the kit
  rnk version
`;

function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=");
      flags[k] = v ?? (argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true);
    } else pos.push(a);
  }
  return { pos, flags };
}

export function main(argv, out = process.stdout, errOut = process.stderr) {
  const { pos, flags } = parseArgs(argv);
  const cmd = pos.shift();
  const dir = pos[0] ?? flags.dir ?? "release-notes";
  switch (cmd) {
    case "validate": {
      const r = validateDir(dir, { product: flags.product });
      for (const p of r.problems) errOut.write(`${p.file}: ${p.message}\n`);
      const n = r.entries.length;
      if (r.problems.length) { errOut.write(`✗ ${r.problems.length} problem(s) in ${n} entr${n === 1 ? "y" : "ies"}\n`); return 1; }
      out.write(`✓ ${n} entr${n === 1 ? "y" : "ies"} valid (${r.product ?? "no product"})\n`);
      return 0;
    }
    case "bundle": {
      const r = validateDir(dir, { product: flags.product });
      if (r.problems.length) { for (const p of r.problems) errOut.write(`${p.file}: ${p.message}\n`); return 1; }
      const json = JSON.stringify(bundle(r.entries, { product: r.product, platform: flags.platform }), null, 2) + "\n";
      if (flags.out) { mkdirSync(dirname(resolve(flags.out)), { recursive: true }); writeFileSync(flags.out, json); }
      else out.write(json);
      return 0;
    }
    case "text": {
      const r = validateDir(dir, { product: flags.product });
      if (r.problems.length) { for (const p of r.problems) errOut.write(`${p.file}: ${p.message}\n`); return 1; }
      if (!flags.platform || !flags.version) { errOut.write("text needs --platform and --version\n"); return 2; }
      try {
        out.write(releaseText(r.entries, { platform: flags.platform, version: String(flags.version), locale: flags.locale ?? "en", format: flags.format ?? "plain", product: r.product }) + "\n");
        return 0;
      } catch (e) { errOut.write(`${e.message}\n`); return 1; }
    }
    case "new": {
      const [type, id] = pos;
      const target = flags.dir ?? "release-notes";
      if (!TYPES.includes(type) || !id) { errOut.write("usage: rnk new note|feature <id> [--dir d]\n"); return 2; }
      const file = join(target, type === "feature" ? "features" : "notes", `${id}.json`);
      if (existsSync(file)) { errOut.write(`${file} already exists\n`); return 1; }
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(scaffold(type, id, { product: flags.product }), null, 2) + "\n");
      out.write(`${file}\n`);
      return 0;
    }
    case "vendor": {
      const target = pos[0];
      if (!target) { errOut.write("usage: rnk vendor <target-dir>\n"); return 2; }
      const here = dirname(fileURLToPath(import.meta.url));
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, "rnk.mjs"), readFileSync(fileURLToPath(import.meta.url)));
      const schema = join(here, "..", "schema", "release-note.schema.json");
      if (existsSync(schema)) writeFileSync(join(target, "release-note.schema.json"), readFileSync(schema));
      out.write(`vendored rnk ${KIT_VERSION} into ${target}\n`);
      return 0;
    }
    case "version":
      out.write(`${KIT_VERSION}\n`);
      return 0;
    default:
      out.write(HELP);
      return cmd ? 2 : 0;
  }
}

const invokedDirectly = (() => {
  try { return resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (invokedDirectly) process.exitCode = main(process.argv.slice(2));
