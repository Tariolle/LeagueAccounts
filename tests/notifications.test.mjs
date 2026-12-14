import test from "node:test";
import assert from "node:assert/strict";
import { demoBrowser, demoPage } from "../scripts/demo-browser.mjs";

test("notification rail and recovery", { timeout: 60000 }, async t => {
  const demo = await demoBrowser();
  const viewport = { width: 980, height: 640 };
  const errors = [];
  let page;
  async function open(scene = "main") {
    await page?.close();
    page = await demoPage(demo.browser, demo.base, scene, viewport);
    page.on("pageerror", error => errors.push(error.message));
  }
  const texts = () => page.$$eval(".toast", items => items.map(el => el.innerText.trim()));
  try {
    await t.test("compact update and repeated errors remain separate, private and clickable", async () => {
      await open("update");
      await page.waitForSelector('[data-update="install"]');
      await page.evaluate(async () => {
        const { api, ApiError } = await import("/src/api.ts");
        api.openLogsFolder = async () => { throw new ApiError("logs_folder", "private-path"); };
      });
      await page.click('[data-action="settings"]');
      await page.waitForSelector('[data-tool="logs"]');
      for (let i = 0; i < 3; i++) await page.click('[data-tool="logs"]');
      await page.keyboard.press("Escape");
      await page.waitForSelector(".overlay", { hidden: true });
      assert.deepEqual(await texts(), ["Couldn't open the log folder ×3"]);
      assert.equal(await page.$(".toast-life"), null);
      await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.animationName === "notice-in").map(a => a.finished)));
      const geometry = await page.evaluate(() => {
        const toast = document.querySelector(".toast").getBoundingClientRect();
        const banner = document.querySelector(".update-banner").getBoundingClientRect();
        const hits = [".toast-close", '[data-update="install"]', '[data-update="close"]'].map(selector => {
          const el = document.querySelector(selector);
          const box = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        });
        return { separate: toast.bottom < banner.top, hits };
      });
      assert.deepEqual(geometry, { separate: true, hits: [true, true, true] });
      // Even a longer localized Save label must stay clickable across its
      // full width while an update is offered underneath the dialog.
      await page.evaluate(async () => (await import("/src/i18n.ts")).useLang("fr"));
      await page.click('[data-action="settings"]');
      const save = '.modal [data-value="save"]';
      await page.waitForSelector(save);
      await page.evaluate(() => Promise.all(document.querySelector(".modal").getAnimations().map(a => a.finished)));
      assert.equal(await page.$eval(save, el => {
        const box = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(box.right - 6, box.y + box.height / 2));
      }), true);
      await page.keyboard.press("Escape");
      await page.waitForSelector(".overlay", { hidden: true });
      await page.click('[data-update="close"]');
      await page.waitForSelector(".update-banner", { hidden: true });
    });

    await t.test("a failed load is not an empty collection; Retry is single-flight and recoverable", async () => {
      await open();
      await page.goto(`${demo.base}?scene=load-failed`, { waitUntil: "networkidle0" });
      await page.waitForSelector("body.ready #retry-load", { visible: true });
      assert.equal(await page.$eval("#empty", el => el.hidden), true);
      assert.equal(await page.$eval("#open-add", el => el.disabled), true);
      await page.click('[data-action="settings"]');
      await page.waitForSelector('[data-tool="logs"]');
      assert.equal(await page.$('[data-tool="import"]'), null);
      await page.keyboard.press("Escape");
      await page.waitForSelector(".overlay", { hidden: true });
      await page.evaluate(async () => {
        const { api } = await import("/src/api.ts");
        const retry = api.retryLoadAccounts;
        window.attempts = 0;
        api.retryLoadAccounts = async () => {
          if (++window.attempts === 1) {
            await new Promise(resolve => { window.finishRead = resolve; });
            throw new Error("private-path");
          }
          return retry();
        };
      });
      await page.click("#retry-load");
      await page.$eval("#retry-load", el => el.click());
      assert.equal(await page.evaluate(() => window.attempts), 1);
      await page.evaluate(() => window.finishRead());
      await page.waitForSelector("#retry-load:enabled");
      assert.match(await page.$eval("#load-error", el => el.innerText), /Still unable/);
      assert.equal(await page.$(".toast"), null);
      await page.click("#retry-load");
      await page.waitForSelector("#accounts > .card");
      assert.equal(await page.$eval("#load-error", el => el.hidden), true);
      assert.equal(await page.$eval("#open-add", el => el.disabled), false);
      assert.equal(await page.evaluate(() => document.activeElement.id), "search");
    });

    await t.test("errors survive routine events; queued errors are next and close returns focus", async () => {
      await open();
      await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
      await page.focus("#search");
      await page.evaluate(async () => {
        const { toast } = await import("/src/dom.ts");
        toast("error", "First");
        toast("error", "Second");
        for (let i = 0; i < 6; i++) toast("success", "Done " + i);
        toast("error", "Third");
      });
      assert.deepEqual(await texts(), ["First", "Second"]);
      assert.equal(await page.$eval(".toast", el => getComputedStyle(el).animationName), "none");
      await page.focus(".toast-close");
      await page.keyboard.press("Escape");
      assert.deepEqual(await texts(), ["Second", "Third"]);
      assert.equal(await page.evaluate(() => document.activeElement.id), "search");
    });

    await t.test("hover and keyboard focus independently pause the remaining lifetime", async () => {
      await open();
      await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
      // Control only the timer under test. Drive hover and focus with real input.
      await page.evaluate(async () => {
        const { toast } = await import("/src/dom.ts");
        let now = 0;
        const schedule = window.setTimeout;
        const cancel = window.clearTimeout;
        performance.now = () => now;
        window.setTimeout = (fn, delay, ...args) => {
          if (delay < 8000 || delay > 10000) return schedule(fn, delay, ...args);
          window.timer = { fn, delay };
          return -1;
        };
        window.clearTimeout = id => { if (id === -1) window.timer = null; else cancel(id); };
        toast("success", "Settings saved", "", 10000);
        now = 1500;
      });
      await page.hover(".toast");
      assert.equal(await page.evaluate(() => window.timer), null);
      await page.focus(".toast-close");
      await page.mouse.move(0, 0);
      assert.equal(await page.evaluate(() => window.timer), null);
      await page.focus("#search");
      assert.equal(await page.evaluate(() => window.timer.delay), 8500);
      await page.evaluate(() => window.timer.fn());
      await page.waitForSelector(".toast", { hidden: true });
    });

    await t.test("a rank save failure stays inline until a successful full refresh", async () => {
      await open("rank-save-failed");
      await page.click("#schedule");
      await page.waitForSelector("#rank-save-error", { visible: true });
      assert.equal(await page.$(".toast"), null);
      await page.click("#rank-save-error button");
      await page.waitForSelector("#rank-save-error", { hidden: true });
    });
    assert.deepEqual(errors, []);
  } finally {
    await demo.close();
  }
});
