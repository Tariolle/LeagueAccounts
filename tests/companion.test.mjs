// The client bar, in the window sizes the backend gives it.
import test from "node:test";
import assert from "node:assert/strict";
import { demoBrowser, demoPage } from "../scripts/demo-browser.mjs";

test("client bar and hiding after a login", { timeout: 120000 }, async t => {
  const demo = await demoBrowser();
  const errors = [];
  const pages = [];
  async function open(query = "", height = 48) {
    const page = await demo.browser.newPage();
    pages.push(page);
    page.on("pageerror", error => errors.push(error.message));
    page.on("response", response => {
      // Only the browser asks for a favicon; the app has none to serve.
      if (response.status() >= 400 && !response.url().endsWith("/favicon.ico")) errors.push(`${response.status()} ${response.url()}`);
    });
    await page.setViewport({ width: 420, height, deviceScaleFactor: 1 });
    await page.evaluateOnNewDocument(() => {
      localStorage.clear();
      localStorage.setItem("leagueaccounts.dev.lang", "en");
    });
    await page.goto(`${demo.base}companion.html${query}`, { waitUntil: "networkidle0" });
    await page.waitForSelector("#bar > *");
    return page;
  }
  const text = (page, selector) => page.$eval(selector, el => el.textContent.trim());
  try {
    await t.test("the sign-in screen suggests the last account and signs in", async () => {
      const page = await open();
      assert.match(await text(page, ".pick"), /Sign in with\s*Hextech Fox#EUW/);
      await page.click('[data-do="login"]');
      await page.waitForSelector('#bar[data-kind="busy"]');
      await page.waitForFunction(() => /Launching|Updating/.test(document.querySelector(".who small")?.textContent), { timeout: 8000 });
      await page.waitForSelector('#bar[data-kind="done"]', { timeout: 15000 });
      assert.match(await text(page, "#bar"), /You're in!/);
    });
    await t.test("picking another account on the sign-in screen only selects it", async () => {
      const page = await open("", 330);
      await page.click('[data-do="list"]');
      assert.equal((await page.$$(".row")).length, 11);
      await page.click('.row[data-key="na:duoqueen"]');
      assert.match(await text(page, ".pick"), /Piltover Queen/);
      assert.equal(await page.$eval("#list", el => el.hidden), true);
      assert.equal(await page.$eval("#bar", el => el.dataset.kind), "idle");
    });
    await t.test("an open client names its account and switches in two clicks", async () => {
      const page = await open("?user=MAINACC01", 330);
      assert.match(await text(page, ".who"), /Signed in\s*Hextech Fox#EUW/);
      await page.click('[data-do="list"]');
      const keys = await page.$$eval(".row", rows => rows.map(row => row.dataset.key));
      assert.equal(keys.length, 10);
      assert.equal(keys[0], "na:duoqueen");
      assert.ok(!keys.includes("euw:mainacc01"));
      await page.click('.row[data-key="na:duoqueen"]');
      await page.waitForSelector('#bar[data-kind="busy"]');
      assert.match(await text(page, ".who strong"), /Piltover Queen/);
    });
    await t.test("a banned account is explained instead of signed in", async () => {
      const page = await open("?user=mainacc01", 330);
      await page.click('[data-do="list"]');
      await page.click('.row[data-key="tr:smurfy_tr"]');
      await page.waitForSelector('#bar[data-kind="failed"]');
      await page.click('[data-do="dismiss"]');
      assert.equal(await page.$eval("html", el => el.dataset.dismissed), "true");
      assert.equal(await page.$eval("#bar", el => el.dataset.kind), "idle");
    });
    await t.test("the list opens above the bar without moving it off the bottom", async () => {
      const page = await open("?user=mainacc01&up", 330);
      await page.click('[data-do="list"]');
      const box = await page.evaluate(() => ({
        bar: document.querySelector("#bar").getBoundingClientRect().bottom,
        list: document.querySelector("#list").getBoundingClientRect().top,
      }));
      assert.deepEqual(box, { bar: 330, list: 0 });
    });
    await t.test("the controls fit the bar in every language", async () => {
      for (const query of ["", "?user=mainacc01"]) {
        const page = await open(query);
        for (const lang of ["en", "tr", "de", "es", "fr", "pt", "zh", "zhTw"]) {
          await page.evaluate(async code => {
            const { useLang } = await import("/src/i18n.ts");
            useLang(code);
          }, lang);
          // Re-render in that language: opening and closing the list does.
          await page.click('[data-do="list"]');
          await page.click('[data-do="list"]');
          const fits = await page.evaluate(() => ({
            bar: document.querySelector("#bar").scrollWidth <= document.querySelector("#bar").clientWidth,
            name: document.querySelector(".who").clientWidth,
          }));
          assert.ok(fits.bar, `${lang}${query} overflows`);
          assert.ok(fits.name >= 90, `${lang}${query} leaves ${fits.name}px for the name`);
        }
      }
    });
    await t.test("the main window hides after a login unless that is turned off", async () => {
      for (const hide of [true, false]) {
        const page = await demoPage(demo.browser, demo.base, "main");
        pages.push(page);
        await page.evaluate(async value => {
          const { api } = await import("/src/api.ts");
          (await api.getSettings()).hideAfterLogin = value;
        }, hide);
        await page.click('#accounts > .card [data-act="login"]');
        await page.waitForSelector(".login-overlay.is-success", { timeout: 15000 });
        await new Promise(resolve => setTimeout(resolve, 2000));
        assert.equal(await page.$eval("html", el => el.dataset.hiddenToTray === "true"), hide);
        assert.equal(await page.$(".login-overlay") === null, hide);
      }
    });
    assert.deepEqual(errors, []);
  } finally {
    await Promise.all(pages.map(page => page.isClosed() || page.close()));
    await demo.close();
  }
});
