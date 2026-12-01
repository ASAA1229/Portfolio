#!/usr/bin/env node
/**
 * Scripted real-browser INP measurement (PRT-T06).
 *
 * Usage: node scripts/inp-measure.mjs <baseUrl> [reportFile]
 *   BROWSER_CHANNEL=msedge|chrome (default msedge), BROWSER_PATH to override.
 *   E2E_ADMIN_PASSWORD  password of a LOCAL test server; without it the admin scenarios are skipped (reported).
 *   INP_RUNS            repetitions per scenario (default 3).
 *   INP_ONLY            regular expression; run only the scenarios whose name matches.
 *   INP_CPU_THROTTLE    CDP CPU slowdown factor (default 1 = none; use 4 to approximate a mid-range phone).
 *
 * Each scenario drives REAL input (Playwright mouse/keyboard events, not synthetic dispatch) and reads the
 * Event Timing API (PerformanceObserver type "event", durationThreshold 16). An interaction's latency is the
 * duration of its slowest event (input delay + processing + presentation delay), which is what INP reports.
 * The Chromium flag --disable-gpu matches scripts/browser-audit.mjs. Local numbers are regression guards,
 * not field data. Exit code 1 when any scenario exceeds 200 ms.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const baseUrl = (process.argv[2] ?? "http://127.0.0.1:4180").replace(/\/$/, "");
const reportFile = process.argv[3];
const adminPassword = process.env.E2E_ADMIN_PASSWORD;
const RUNS = Number(process.env.INP_RUNS ?? 3);
const THROTTLE = Number(process.env.INP_CPU_THROTTLE ?? 1);
const LIMIT = 200;

const launch = process.env.BROWSER_PATH
  ? { executablePath: process.env.BROWSER_PATH }
  : { channel: process.env.BROWSER_CHANNEL ?? "msedge" };
const browser = await chromium.launch({ ...launch, headless: true, args: ["--disable-gpu"] });

const INIT = () => {
  window.__events = [];
  new PerformanceObserver((list) => {
    for (const e of list.getEntries())
      window.__events.push({
        name: e.name,
        id: e.interactionId,
        duration: e.duration,
        delay: e.processingStart - e.startTime,
        processing: e.processingEnd - e.processingStart,
        target: e.target
          ? e.target.tagName.toLowerCase() + (e.target.id ? "#" + e.target.id : "")
          : "",
      });
  }).observe({ type: "event", durationThreshold: 16, buffered: true });
};

async function newPage(context, route) {
  const page = await context.newPage();
  await page.addInitScript(INIT);
  if (THROTTLE > 1) {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: THROTTLE });
  }
  await page.goto(baseUrl + route, { waitUntil: "networkidle", timeout: 60000 });
  await page.waitForTimeout(700);
  return page;
}

/** Runs `action`, waits for presentation, returns the slowest interaction (ms) with its breakdown. */
async function measure(page, action) {
  await page.evaluate(() => (window.__events.length = 0));
  await action();
  await page.waitForTimeout(500);
  const events = await page.evaluate(() => window.__events);
  const byInteraction = new Map();
  for (const e of events) {
    if (!e.id) continue;
    const prev = byInteraction.get(e.id);
    if (!prev || e.duration > prev.duration) byInteraction.set(e.id, e);
  }
  const all = [...byInteraction.values()];
  if (all.length === 0) return { ms: 0, interactions: 0 };
  const worst = all.reduce((a, b) => (b.duration > a.duration ? b : a));
  return {
    ms: Math.round(worst.duration),
    interactions: all.length,
    worst: {
      type: worst.name,
      target: worst.target,
      inputDelay: Math.round(worst.delay),
      processing: Math.round(worst.processing),
    },
  };
}

const results = [];
const skipped = [];
const ONLY = process.env.INP_ONLY ? new RegExp(process.env.INP_ONLY, "i") : null;
async function scenario(name, route, context, setup) {
  if (ONLY && !ONLY.test(name)) return;
  const samples = [];
  for (let run = 0; run < RUNS; run += 1) {
    const page = await newPage(context, route);
    try {
      samples.push(await setup(page));
    } catch (error) {
      samples.push({ ms: -1, error: String(error).slice(0, 160) });
    }
    await page.close();
  }
  const valid = samples.filter((s) => s.ms >= 0);
  const worst = valid.reduce((a, b) => (b.ms > a.ms ? b : a), { ms: 0 });
  const sorted = valid.map((s) => s.ms).sort((a, b) => a - b);
  results.push({
    scenario: name,
    route,
    runs: samples.length,
    medianMs: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null,
    worstMs: worst.ms,
    worst,
    errors: samples.filter((s) => s.error).map((s) => s.error),
    overLimit: worst.ms > LIMIT || samples.some((s) => s.ms < 0),
  });
}

const click = (page, locator) => measure(page, () => locator.click());

{
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: "no-preference",
  });
  await scenario("nav: Home -> About (client navigation)", "/", context, (p) =>
    click(p, p.locator("a.site-nav-link", { hasText: /about/i }).first()),
  );
  await scenario("nav: Home -> Projects", "/", context, (p) =>
    click(p, p.locator("a.site-nav-link", { hasText: /projects/i }).first()),
  );
  await scenario("nav: Home -> Experience", "/", context, (p) =>
    click(p, p.locator("a.site-nav-link", { hasText: /experience/i }).first()),
  );
  await scenario("profile switch: Profiles -> Ammu", "/profiles", context, (p) =>
    click(p, p.locator('a[href="/people/ammu"]').first()),
  );
  await scenario("profile switch: Ammu -> Bava", "/people/ammu", context, async (p) => {
    const link = p.locator('a[href="/people/bava"]').first();
    if (!(await link.count())) {
      await p.goto(baseUrl + "/profiles");
      return measure(p, () => p.locator('a[href="/people/bava"]').first().click());
    }
    return click(p, link);
  });
  await scenario("profile tabs: Ammu -> Skills section", "/people/ammu", context, (p) =>
    click(p, p.locator('a[href="/people/ammu/skills"]').first()),
  );
  await scenario("profile tabs: Sai -> Projects section", "/people/sai", context, (p) =>
    click(p, p.locator('a[href="/people/sai/projects"]').first()),
  );
  await scenario("AI chat: open and close", "/", context, async (p) => {
    const ai = p.locator(".site-nav-ai").first();
    const open = await click(p, ai);
    const close = await measure(p, () => p.keyboard.press("Escape"));
    return { ms: Math.max(open.ms, close.ms), open: open.ms, close: close.ms, worst: open.worst };
  });
  await scenario("keyboard: Tab x6 then Enter on skip link", "/about", context, (p) =>
    measure(p, async () => {
      for (let i = 0; i < 6; i += 1) await p.keyboard.press("Tab");
      await p.keyboard.press("Enter");
    }),
  );
  await context.close();
}

if (adminPassword) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const loginPage = await context.newPage();
  await loginPage.goto(baseUrl + "/admin/login");
  await loginPage.getByLabel("Admin password").fill(adminPassword);
  await loginPage.getByRole("button", { name: "Authenticate" }).click();
  await loginPage.waitForURL("**/admin/resumes", { timeout: 30000 });
  await loginPage.close();

  await scenario(
    "admin tabs: Resumes -> Content (client navigation)",
    "/admin/resumes",
    context,
    (p) => click(p, p.getByRole("link", { name: "Content", exact: true })),
  );
  await scenario("admin tabs: Content -> Images", "/admin/content", context, (p) =>
    click(p, p.getByRole("link", { name: "Images", exact: true })),
  );
  await scenario("admin tabs: Content -> Backup & restore", "/admin/content", context, (p) =>
    click(p, p.getByRole("link", { name: "Backup & restore", exact: true })),
  );
  await scenario(
    "admin editor: type 40 characters in Headline",
    "/admin/content",
    context,
    async (p) => {
      const field = p.locator("#basics-headline");
      await field.waitFor();
      await field.click();
      return measure(p, () =>
        p.keyboard.type("Measuring typing latency in the editor", { delay: 0 }),
      );
    },
  );
  await scenario(
    "admin editor: type in the List sections JSON",
    "/admin/content",
    context,
    async (p) => {
      const field = p.getByLabel("List sections as JSON");
      await field.waitFor();
      await field.click();
      return measure(p, () => p.keyboard.type("   ", { delay: 0 }));
    },
  );
  await scenario("admin editor: type with preview open", "/admin/content", context, async (p) => {
    await p.getByRole("button", { name: /Preview current draft/ }).click();
    const field = p.locator("#basics-headline");
    await field.click();
    return measure(p, () => p.keyboard.type("Typing while preview is open", { delay: 0 }));
  });
  await scenario("admin editor: toggle draft preview", "/admin/content", context, (p) =>
    click(p, p.getByRole("button", { name: /Preview current draft/ })),
  );
  await scenario("admin editor: switch profile (select)", "/admin/content", context, async (p) => {
    const select = p.locator("select").first();
    await select.waitFor();
    await select.focus();
    // selectOption() dispatches no real input event, so drive the native control from the keyboard.
    return measure(p, () => p.keyboard.press("ArrowDown"));
  });
  await scenario("admin editor: Save draft", "/admin/content", context, async (p) => {
    await p.locator("#basics-headline").fill("INP measurement draft");
    return click(p, p.getByRole("button", { name: /Save draft/i }));
  });
  await context.close();
} else {
  skipped.push("admin scenarios (E2E_ADMIN_PASSWORD not set)");
}
await browser.close();

const summary = {
  baseUrl,
  browser: launch.channel ?? launch.executablePath,
  cpuThrottle: THROTTLE,
  runsPerScenario: RUNS,
  measuredAt: new Date().toISOString(),
  limitMs: LIMIT,
  worstMs: Math.max(...results.map((r) => r.worstMs)),
  overLimit: results.filter((r) => r.overLimit).map((r) => `${r.scenario}: ${r.worstMs}ms`),
  skipped,
  results: results.map((r) => ({
    scenario: r.scenario,
    medianMs: r.medianMs,
    worstMs: r.worstMs,
    worst: r.worst.worst,
    errors: r.errors,
  })),
};
if (reportFile) {
  mkdirSync(path.dirname(path.resolve(reportFile)), { recursive: true });
  writeFileSync(reportFile, JSON.stringify(summary, null, 2));
}
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.overLimit.length || skipped.length ? 1 : 0);
