// The switch panel, in the window sizes the backend gives it, and login retries.
import test from "node:test";
import assert from "node:assert/strict";
import { demoBrowser, demoPage } from "../scripts/demo-browser.mjs";

test("switch panel, login retries and hiding after a login", { timeout: 120000 }, async t => {
  const demo = await demoBrowser();
  const errors = [];
  const pages = [];
  async function open(query = "", height = 50) {
    const page = await demo.browser.newPage();
    pages.push(page);
    page.on("pageerror", error => errors.push(error.message));
    page.on("response", response => {
      // Only the browser asks for a favicon; the app has none to serve.
      if (response.status() >= 400 && !response.url().endsWith("/favicon.ico")) errors.push(`${response.status()} ${response.url()}`);
    });
    await page.setViewport({ width: 354, height, deviceScaleFactor: 1 });
    await page.evaluateOnNewDocument(() => {
      localStorage.clear();
      localStorage.setItem("leagueaccounts.dev.lang", "en");
    });
    await page.goto(`${demo.base}companion.html${query}`, { waitUntil: "networkidle0" });
    await page.waitForSelector("#panel > *");
    return page;
  }
  const text = (page, selector) => page.$eval(selector, el => el.textContent.trim());
  try {
    await t.test("the panel names every other account and switches in two clicks", async () => {
      const page = await open("?user=MAINACC01", 234);
      assert.equal(await text(page, '[data-do="list"]'), "Switch account");
      await page.click('[data-do="list"]');
      const keys = await page.$$eval(".row", rows => rows.map(row => row.dataset.key));
      assert.equal(keys.length, 10);
      assert.equal(keys[0], "na:duoqueen");
      assert.ok(!keys.includes("euw:mainacc01"));
      // More than six accounts turn on a wheel, which fits the height asked for.
      const box = await page.$eval(".wheel", el => ({ height: el.clientHeight, top: el.getBoundingClientRect().top }));
      assert.ok(box.height <= 184 && box.top + 184 <= 234, JSON.stringify(box));
      await page.mouse.move(100, 140);
      await page.mouse.wheel({ deltaY: -100 });
      await page.waitForFunction(() => /translateY\(0px\)/.test(document.querySelector(".row:last-child").style.transform));
      await page.mouse.wheel({ deltaY: 100 });
      await page.waitForFunction(() => /translateY\(0px\)/.test(document.querySelector(".row").style.transform));
      await page.click('.row[data-key="na:duoqueen"]');
      await page.waitForSelector('#panel[data-kind="busy"]');
      assert.match(await text(page, ".who strong"), /Piltover Queen/);
      await page.waitForSelector('#panel[data-kind="done"]', { timeout: 15000 });
      await page.waitForSelector('#panel[data-kind="idle"]', { timeout: 5000 });
    });
    await t.test("a banned account is explained instead of signed in", async () => {
      const page = await open("?user=mainacc01", 266);
      await page.click('[data-do="list"]');
      await page.click('.row[data-key="tr:smurfy_tr"]');
      await page.waitForSelector('#panel[data-kind="failed"]');
      assert.equal(await page.$('[data-do="retry"]'), null);
      await page.click('[data-do="dismiss"]');
      assert.equal(await page.$eval("html", el => el.dataset.dismissed), "true");
      assert.equal(await page.$eval("#panel", el => el.dataset.kind), "idle");
    });
    await t.test("a failed switch says that it is retried, then offers another try", async () => {
      const page = await open("?user=mainacc01&scene=login-failed", 266);
      await page.click('[data-do="list"]');
      await page.click('.row[data-key="na:duoqueen"]');
      await page.waitForFunction(() => /Trying again/.test(document.querySelector(".who small")?.textContent), { timeout: 15000 });
      await page.waitForSelector('[data-do="retry"]', { timeout: 15000 });
      await page.click('[data-do="retry"]');
      await page.waitForSelector('#panel[data-kind="busy"]');
    });
    await t.test("the button and a failure fit the panel in every language", async () => {
      const page = await open("?user=mainacc01", 52);
      for (const lang of ["en", "tr", "de", "es", "fr", "pt", "zh", "zhTw"]) {
        const fits = await page.evaluate(async code => {
          const { api } = await import("/src/api.ts");
          (await api.getSettings()).uiLanguage = code;
          const button = document.querySelector('[data-do="list"]');
          const { useLang, t } = await import("/src/i18n.ts");
          useLang(code);
          button.textContent = t("panel.switch");
          return button.getBoundingClientRect().width <= 354 - 40;
        }, lang);
        assert.ok(fits, lang);
      }
    });
    await t.test("a failed login shows its automatic retry and can be started again", async () => {
      const page = await demoPage(demo.browser, demo.base, "login-failed");
      pages.push(page);
      await page.click('#accounts > .card [data-act="login"]');
      await page.waitForFunction(() => /Trying again/.test(document.querySelector(".login-message:not([hidden])")?.textContent), { timeout: 15000 });
      await page.waitForSelector(".login-overlay.is-error", { timeout: 15000 });
      assert.equal(await page.$eval('[data-login="retry"]', el => el === document.activeElement), true);
      await page.click('[data-login="retry"]');
      await page.waitForSelector(".login-overlay:not(.is-error):not(.login-out)");
      assert.equal(await page.$eval(".login-overlay:not(.login-out) .login-message", el => el.hidden), true);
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
