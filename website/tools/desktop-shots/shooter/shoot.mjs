// Capture the Parley desktop screenshots from the built harness (../dist).
//
//   node shoot.mjs                 # every shot
//   node shoot.mjs live report     # only shots whose name starts with these
//
// Serves ../dist on an ephemeral localhost port for the duration of the run
// (closed on exit — nothing is left listening), drives headless Chrome with a
// macOS user agent at 1440×900 CSS px @2x (the small windows at their own size), blocks every non-local request, and
// writes PNG (transparent rounded corners) + JPEG (white, ≤2000px wide) into
// ../out. Fails loudly on page errors or IPC commands the harness didn't expect.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(HERE, "../dist");
const OUT = path.resolve(HERE, "../out");
const TEXT = path.resolve(HERE, "../text"); // visible-text + aria/title dumps, for i18n-leak audits
const CHROME =
  process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const MAC_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
const W = 1440;
const H = 900;

/** The floating meeting window's real default frame: FLOATING_SIZE (760×858)
 *  capped to a third of the screen's width (floatingFrame in
 *  lib/meeting/floatingWindow.ts) — 504×858 on a 14" MacBook Pro (1512 pt wide). */
const MEETING = { width: 504, height: 858 };
/** The voice-typing overlay's fixed window (see main.tsx). */
const OVERLAY = { width: 460, height: 180 };

/** Unfold the draft sheet's playbook (its aria-expanded row) and scroll the
 *  sheet to its end. `addResponse` also opens the "+ Add response" form. */
async function unfoldPlaybook(page, { addResponse = false } = {}) {
  await page.evaluate(() => document.querySelector('[role="dialog"] button[aria-controls="draft-playbook"][aria-expanded="false"]')?.click());
  await new Promise((r) => setTimeout(r, 200));
  if (addResponse) {
    await page.evaluate(() => {
      const add = [...document.querySelectorAll('[role="dialog"] button')].find((b) =>
        ["新增應對", "Add response"].includes(b.textContent?.trim() ?? ""),
      );
      add?.click();
    });
    await new Promise((r) => setTimeout(r, 200));
  }
  await page.evaluate(() => {
    // The sheet's scrolling body (SheetContent's `overflow-y-auto`), to its end.
    document.querySelector('[role="dialog"] .overflow-y-auto')?.scrollTo(0, 1e6);
    // A scripted click leaves the focus trap on the dialog itself, ringed;
    // a real click would have left it on the row. The add form keeps its input.
    const active = document.activeElement;
    if (active?.getAttribute("role") === "dialog") active.blur();
  });
  await new Promise((r) => setTimeout(r, 300));
}

/** name → harness query, optional viewport and post-ready action. */
const SHOTS = [];
for (const lang of ["zh", "en"]) {
  SHOTS.push(
    { name: `home-${lang}-light`, q: { scene: "home", lang, theme: "light" } },
    // The draft sheet as it opens: the playbook folded into one row.
    { name: `draft-${lang}-light`, q: { scene: "draft", lang, theme: "light" } },
    // The same sheet with the playbook unfolded, scrolled to its end.
    { name: `draft-playbook-${lang}-light`, q: { scene: "draft", lang, theme: "light" }, after: unfoldPlaybook },
    { name: `meeting-suggest-${lang}-light`, q: { scene: "meeting", tab: "suggest", lang, theme: "light" }, size: MEETING },
    { name: `meeting-coach-${lang}-light`, q: { scene: "meeting", tab: "coach", lang, theme: "light" }, size: MEETING },
    {
      name: `meeting-transcript-${lang}-light`,
      q: { scene: "meeting", tab: "transcript", lang, theme: "light" },
      size: MEETING,
    },
    { name: `voicetyping-${lang}-light`, q: { scene: "voicetyping", lang, theme: "light" } },
    {
      name: `voicetyping-overlay-${lang}-light`,
      q: { scene: "voicetyping-overlay", lang, theme: "light" },
      size: OVERLAY,
    },
    { name: `report-${lang}-light`, q: { scene: "report", lang, theme: "light" } },
    { name: `library-${lang}-light`, q: { scene: "library", lang, theme: "light" } },
    {
      name: `library-cmdk-${lang}-light`,
      q: { scene: "library", lang, theme: "light" },
      after: async (page) => {
        // On macOS the menu bar owns ⌘K (NSMenu key equivalent) and forwards it
        // as a `menu://command` event — the harness exposes that same event.
        await page.evaluate(() => globalThis.__MENU_COMMAND__("nav.jumpTo"));
        await new Promise((r) => setTimeout(r, 250));
        if (process.env.CMDK_QUERY !== "") {
          await page.keyboard.type(process.env.CMDK_QUERY ?? (lang === "zh" ? "續約" : "renew"), { delay: 30 });
        }
        await new Promise((r) => setTimeout(r, 600));
      },
    },
  );
}

// The unfolded playbook in dark, and its "+ Add response" form open.
SHOTS.push(
  { name: "draft-playbook-zh-dark", q: { scene: "draft", lang: "zh", theme: "dark" }, after: unfoldPlaybook },
  {
    name: "draft-adding-zh-light",
    q: { scene: "draft", lang: "zh", theme: "light" },
    after: (page) => unfoldPlaybook(page, { addResponse: true }),
  },
);

const filters = process.argv.slice(2);
const selected = filters.length ? SHOTS.filter((s) => filters.some((f) => s.name.startsWith(f))) : SHOTS;

// ── tiny static server over ../dist ─────────────────────────────────────────
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};
// Plain http is right here: the server binds 127.0.0.1 on an ephemeral port for
// the length of the run only, and the one client is the headless Chrome below.
// ("http://x" is just a base for parsing the request path; nothing is fetched.)
const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const file = path.join(DIST, urlPath === "/" ? "index.html" : urlPath);
  if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;

fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(TEXT, { recursive: true });
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ["--font-render-hinting=none", "--hide-scrollbars", "--force-color-profile=srgb"],
});

let failures = 0;
try {
  for (const shot of selected) {
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    await page.setUserAgent(MAC_UA);
    const size = shot.size ?? { width: W, height: H };
    await page.setViewport({ ...size, deviceScaleFactor: 2 });
    await page.emulateMediaFeatures([
      { name: "prefers-color-scheme", value: shot.q.theme === "dark" ? "dark" : "light" },
    ]);
    const problems = [];
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const u = req.url();
      if (u.startsWith(origin) || u.startsWith("data:") || u.startsWith("blob:")) req.continue();
      else {
        problems.push(`blocked request: ${u}`);
        req.abort();
      }
    });
    page.on("response", (r) => {
      if (r.status() >= 400) problems.push(`http ${r.status()}: ${r.url()}`);
    });
    page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error" || m.type() === "warning") problems.push(`console.${m.type()}: ${m.text()}`);
    });

    const qs = new URLSearchParams(shot.q).toString();
    await page.goto(`${origin}/index.html?${qs}`, { waitUntil: "networkidle0" });
    await page.waitForFunction(() => globalThis.__SHOT_READY__ === true, { timeout: 20000 });
    if (shot.after) await shot.after(page);

    const log = await page.evaluate(() => globalThis.__SHOT_LOG__ ?? []);
    const toasts = await page.$$eval("[data-sonner-toast]", (els) => els.map((e) => e.textContent));
    const text = await page.evaluate(() => {
      const attrs = [...document.querySelectorAll("[aria-label],[title],[placeholder]")].map((el) =>
        ["aria-label", "title", "placeholder"].map((a) => el.getAttribute(a)).filter(Boolean).join(" | "),
      );
      return `${document.body.innerText}\n--- attributes ---\n${attrs.join("\n")}`;
    });
    fs.writeFileSync(path.join(TEXT, `${shot.name}.txt`), text);
    const png = path.join(OUT, `${shot.name}.png`);
    await page.screenshot({ path: png, omitBackground: true });
    const jpgFull = path.join(OUT, `${shot.name}.full.jpg`);
    await page.screenshot({ path: jpgFull, type: "jpeg", quality: 92 });
    const jpg = path.join(OUT, `${shot.name}.jpg`);
    // Absolute path, so the macOS system tool runs regardless of PATH. Only the
    // main window (2880 px) is scaled down; the small windows keep their @2x.
    const resize = size.width * 2 > 2000 ? ["-Z", "2000"] : [];
    execFileSync("/usr/bin/sips", ["-s", "format", "jpeg", "-s", "formatOptions", "80", ...resize, jpgFull, "--out", jpg], {
      stdio: "ignore",
    });
    fs.rmSync(jpgFull);

    const notes = [...log, ...problems, ...toasts.map((t) => `toast: ${t}`)];
    console.log(`${shot.name}: ${notes.length ? "\n  " + notes.join("\n  ") : "ok"}`);
    if (toasts.length || problems.some((p) => p.startsWith("pageerror"))) failures++;
    await ctx.close();
  }
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
}
if (failures) {
  console.error(`${failures} shot(s) had errors or toasts — inspect before using.`);
  process.exitCode = 1;
}
