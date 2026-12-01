#!/usr/bin/env node
/**
 * Real-browser accessibility review beyond axe (PRT-D08 / PRT-T05).
 *
 * Usage: node scripts/a11y-review.mjs <baseUrl> [reportFile]
 *   BROWSER_CHANNEL=msedge|chrome (default msedge), BROWSER_PATH to override.
 *   E2E_ADMIN_PASSWORD  admin password of a LOCAL test server (never a production one). When unset the admin
 *                       screens are skipped and reported as skipped, not passed.
 * Per page: keyboard-only tab walk (focus order, focus visibility, focus not obscured, no keyboard trap),
 * accessible names of every interactive element (from the browser's accessibility tree via ariaSnapshot),
 * heading hierarchy, landmarks, axe incl. colour contrast, and the full ARIA snapshot (kept in the report).
 */
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const baseUrl = (process.argv[2] ?? "http://127.0.0.1:4180").replace(/\/$/, "");
const reportFile = process.argv[3];
const adminPassword = process.env.E2E_ADMIN_PASSWORD;
const axeSource = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

const PUBLIC = [
  "/",
  "/about",
  "/projects",
  "/skills",
  "/experience",
  "/contact",
  "/profiles",
  "/people/ammu",
  "/people/ammu/projects",
  "/people/bava",
  "/people/bava/contact",
  "/people/sai",
  "/people/sai/skills",
];
const ADMIN = [
  "/admin/login",
  "/admin/content",
  "/admin/personas",
  "/admin/resumes",
  "/admin/images",
  "/admin/backup",
  "/admin/audit",
];

const launch = process.env.BROWSER_PATH
  ? { executablePath: process.env.BROWSER_PATH }
  : { channel: process.env.BROWSER_CHANNEL ?? "msedge" };
const browser = await chromium.launch({ ...launch, headless: true, args: ["--disable-gpu"] });

/** Runs inside the page: describes the focused element and whether it is visibly focused. */
function describeFocus() {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  const cs = getComputedStyle(el);
  let fixed = false;
  for (let n = el; n && n !== document.body; n = n.parentElement)
    if (getComputedStyle(n).position === "fixed") fixed = true;
  const rect = el.getBoundingClientRect();
  const outline = cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0;
  const ring = cs.boxShadow !== "none";
  const cx = Math.min(Math.max(rect.left + rect.width / 2, 0), innerWidth - 1);
  const cy = Math.min(Math.max(rect.top + rect.height / 2, 0), innerHeight - 1);
  const top = document.elementFromPoint(cx, cy);
  const inViewport =
    rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
  const obscured = inViewport && !!top && top !== el && !el.contains(top) && !top.contains(el);
  const label =
    el.getAttribute("aria-label") ||
    (el.labels && el.labels[0] && el.labels[0].textContent) ||
    el.textContent ||
    el.getAttribute("title") ||
    el.getAttribute("placeholder") ||
    "";
  return {
    tag: el.tagName.toLowerCase(),
    id: el.id || undefined,
    name: label.trim().replace(/\s+/g, " ").slice(0, 50),
    top: Math.round(rect.top + scrollY),
    left: Math.round(rect.left),
    fixed,
    visibleFocus: outline || ring,
    obscured,
    hidden: rect.width === 0 || rect.height === 0,
  };
}

async function reviewPage(context, route, kind) {
  const page = await context.newPage();
  const response = await page.goto(baseUrl + route, { waitUntil: "networkidle", timeout: 60000 });
  await page.waitForTimeout(600);
  const result = { route, kind, status: response?.status() ?? 0, findings: [] };
  const add = (rule, detail) => result.findings.push({ rule, detail });

  // 1. keyboard-only walk: Tab until focus leaves the document, repeats, or the budget is exhausted.
  const stops = [];
  const seen = new Set();
  let trapped = false;
  for (let i = 0; i < 120; i += 1) {
    await page.keyboard.press("Tab");
    const info = await page.evaluate(describeFocus);
    if (!info) break;
    const key = `${info.tag}|${info.id ?? ""}|${info.name}|${info.top}|${info.left}`;
    if (seen.has(key)) {
      trapped = stops.length < 3;
      break;
    }
    seen.add(key);
    stops.push(info);
  }
  result.tabStops = stops.length;
  if (stops.length === 0) add("keyboard", "no focusable element reachable by Tab");
  if (trapped) add("keyboard-trap", "focus did not advance after fewer than 3 stops");
  const first = stops[0];
  if (first && stops.length > 10 && !/skip/i.test(first.name))
    add("skip-link", `first Tab stop is "${first.name}", not a skip link`);
  for (const s of stops) {
    if (!s.visibleFocus)
      add("focus-visible", `${s.tag} "${s.name}" has no outline or ring when focused`);
    if (s.obscured) add("focus-obscured", `${s.tag} "${s.name}" is covered when focused`);
    if (s.hidden) add("focus-hidden", `${s.tag} "${s.name}" has zero size but receives focus`);
    if (!s.name && !["input", "select", "textarea"].includes(s.tag))
      add("focus-name", `${s.tag}#${s.id ?? ""} receives focus with no text`);
  }
  // Focus order vs reading order: a stop more than 600px above its predecessor is a real jump back.
  for (let i = 1; i < stops.length; i += 1) {
    const jump = stops[i - 1].top - stops[i].top;
    if (jump > 600 && !stops[i].fixed && !/skip/i.test(stops[i - 1].name))
      add(
        "focus-order",
        `"${stops[i].name}" (y=${stops[i].top}) follows "${stops[i - 1].name}" (y=${stops[i - 1].top})`,
      );
  }

  // 2. structure
  const structure = await page.evaluate(() => {
    const headings = [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")]
      .filter((h) => h.getClientRects().length)
      .map((h) => ({ level: Number(h.tagName[1]), text: h.textContent.trim().slice(0, 50) }));
    const count = (sel) => document.querySelectorAll(sel).length;
    const navs = [...document.querySelectorAll("nav,[role=navigation]")].map(
      (n) => n.getAttribute("aria-label") || n.getAttribute("aria-labelledby") || "",
    );
    return {
      headings,
      main: count("main,[role=main]"),
      contentinfo: count("footer,[role=contentinfo]"),
      navs,
      lang: document.documentElement.lang,
      title: document.title,
      imgNoAlt: [...document.images].filter((i) => !i.hasAttribute("alt")).length,
    };
  });
  const h1 = structure.headings.filter((h) => h.level === 1).length;
  if (h1 !== 1) add("heading-h1", `${h1} visible h1 elements (expected exactly 1)`);
  for (let i = 1; i < structure.headings.length; i += 1) {
    const step = structure.headings[i].level - structure.headings[i - 1].level;
    if (step > 1)
      add(
        "heading-skip",
        `h${structure.headings[i - 1].level} "${structure.headings[i - 1].text}" -> h${structure.headings[i].level} "${structure.headings[i].text}"`,
      );
  }
  if (structure.main !== 1) add("landmark-main", `${structure.main} main landmarks`);
  if (structure.navs.length > 1 && structure.navs.some((n) => !n))
    add(
      "landmark-nav-label",
      `${structure.navs.length} nav landmarks, ${structure.navs.filter((n) => !n).length} unlabeled`,
    );
  if (!structure.lang) add("lang", "html lang missing");
  if (!structure.title) add("title", "document title empty");
  if (structure.imgNoAlt) add("img-alt", `${structure.imgNoAlt} images without an alt attribute`);
  result.structure = {
    headings: structure.headings.map((h) => `h${h.level} ${h.text}`),
    landmarks: {
      main: structure.main,
      nav: structure.navs,
      contentinfo: structure.contentinfo,
    },
  };

  // 3. accessibility tree: every interactive node must have an accessible name.
  const aria = await page.locator("body").ariaSnapshot();
  result.ariaSnapshot = aria;
  for (const line of aria.split("\n")) {
    const m = line.match(
      /^\s*- (button|link|textbox|combobox|checkbox|radio|switch|tab|menuitem|slider|searchbox|spinbutton)(?=[ :]|$)(?: (".*?"))?/,
    );
    if (m && !m[2]) add("accessible-name", `unnamed ${m[1]}: ${line.trim().slice(0, 80)}`);
  }

  // 4. axe with colour contrast.
  await page.addScriptTag({ content: axeSource });
  const axeResult = await page.evaluate(async () =>
    axe.run(document, {
      runOnly: {
        type: "tag",
        values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"],
      },
      rules: { region: { enabled: false } },
    }),
  );
  for (const v of axeResult.violations)
    add(`axe:${v.id}`, `${v.impact} x${v.nodes.length} ${v.nodes[0]?.target?.join(" ") ?? ""}`);
  await page.close();
  return result;
}

const reports = [];
const skipped = [];
{
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: "reduce",
  });
  for (const route of PUBLIC) reports.push(await reviewPage(context, route, "public"));
  await context.close();
}
{
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  if (adminPassword) {
    reports.push(await reviewPage(context, "/admin/login", "admin"));
    const loginPage = await context.newPage();
    await loginPage.goto(baseUrl + "/admin/login");
    await loginPage.getByLabel("Admin password").fill(adminPassword);
    await loginPage.getByRole("button", { name: "Authenticate" }).click();
    await loginPage.waitForURL("**/admin/resumes", { timeout: 30000 });
    await loginPage.close();
    for (const route of ADMIN.slice(1)) reports.push(await reviewPage(context, route, "admin"));
  } else {
    for (const route of ADMIN) skipped.push(route);
  }
  await context.close();
}
await browser.close();

const findings = reports.flatMap((r) => r.findings.map((f) => `${r.route} ${f.rule}: ${f.detail}`));
const summary = {
  baseUrl,
  browser: launch.channel ?? launch.executablePath,
  measuredAt: new Date().toISOString(),
  pages: reports.length,
  skippedAdminRoutes: skipped,
  tabStops: Object.fromEntries(reports.map((r) => [r.route, r.tabStops])),
  findingCount: findings.length,
  findings,
};
if (reportFile) {
  mkdirSync(path.dirname(path.resolve(reportFile)), { recursive: true });
  writeFileSync(reportFile, JSON.stringify({ summary, reports }, null, 2));
}
console.log(JSON.stringify(summary, null, 2));
void root;
process.exit(findings.length || skipped.length ? 1 : 0);
