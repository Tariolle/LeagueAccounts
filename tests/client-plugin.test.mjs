// The League client plugin, in a page shaped like the client's quit dialog.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { demoBrowser, demoPage } from "../scripts/demo-browser.mjs";

const wheel = await readFile(new URL("../ui/src/wheel.js", import.meta.url), "utf8");
const script = (await readFile(new URL("../src/client_plugin.js", import.meta.url), "utf8"))
  .replace("@@WHEEL@@", () => wheel.replaceAll("export ", "")).replace("@@TOKEN@@", "secret").replace("@@PORTS@@", "47653, 47654").replace("@@OWN@@", "true");
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type" };
const ACCOUNTS = {
  labels: { switch: "Changer de compte", inMatch: "Une partie est en cours", failed: "Une erreur est survenue" },
  accounts: Array.from({ length: 24 }, (_, index) => ({ id: `id${index}`, name: index ? `Compte ${index}` : "<b>Nom</b>", rank: "Or II", tier: index ? "gold" : "" })),
};
const openDialog = () => {
  const modal = document.createElement("div");
  modal.className = "dialog-confirm";
  modal.innerHTML = `<div class="dialog-frame"><div class="dialog-content">
    <lol-uikit-content-block class="app-controls-exit-dialog" type="dialog-small"><h4>Quitter ?</h4><p>Texte</p></lol-uikit-content-block>
  </div></div>`;
  window.dialogClicks = 0;
  modal.addEventListener("click", () => window.dialogClicks++);
  document.body.append(modal);
};

test("League client plugin", { timeout: 60000 }, async t => {
  const demo = await demoBrowser();
  async function open(reply) {
    const page = await demo.browser.newPage();
    const sent = [];
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.setRequestInterception(true);
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname === "/lol-login/v1/session") return request.respond({ contentType: "application/json", body: '{"username":"main01"}' });
      if (url.pathname === "/client") return request.respond({ contentType: "text/html", body: "<body></body>" });
      if (url.hostname !== "127.0.0.1" || !url.port.startsWith("4765")) return request.continue();
      if (request.method() === "OPTIONS") return request.respond({ status: 204, headers: CORS });
      const answer = reply(url);
      if (!answer) return request.abort();
      sent.push({ port: url.port, path: url.pathname, body: request.postData() ?? "", token: request.headers().authorization });
      return request.respond({ status: answer[0], headers: CORS, contentType: "application/json", body: JSON.stringify(answer[1]) });
    });
    await page.goto(`${demo.base}client`);
    await page.evaluate(async text => {
      const url = URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
      (await import(url)).load();
    }, script);
    return { page, sent, errors };
  }
  try {
    await t.test("adds the accounts to the quit dialog and asks for the one picked", async () => {
      const { page, sent, errors } = await open(url => url.port === "47654"
        && (url.pathname === "/accounts" ? [200, ACCOUNTS] : url.pathname === "/switch" ? [409, { error: "inMatch" }] : [200, {}]));
      await page.waitForFunction(() => performance.getEntriesByType("resource").some(entry => entry.name.endsWith("/accounts")));
      await new Promise(resolve => setTimeout(resolve, 100));
      // The list is ready, so the button comes with the dialog.
      await page.evaluate(openDialog);
      assert.ok(await page.evaluate(() => new Promise(resolve => setTimeout(() => resolve(Boolean(document.querySelector(".la-switch"))), 0))));
      const button = await page.waitForSelector(".la-switch lol-uikit-flat-button");
      assert.equal(await button.evaluate(el => el.textContent), "Changer de compte");
      assert.equal(await page.$eval(".la-list", el => el.offsetHeight), 0);
      await button.click();
      await page.waitForFunction(() => document.querySelector(".la-list").offsetHeight >= 184);
      assert.equal(await page.$$eval(".la-row", rows => rows.length), 24);
      // Seven of them show, and the last ones are above the first.
      const shown = () => page.$$eval(".la-row", rows => rows.filter(row => row.style.visibility !== "hidden")
        .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map(row => rows.indexOf(row)));
      assert.deepEqual(await shown(), [21, 22, 23, 0, 1, 2, 3]);
      const middle = index => page.waitForFunction(at => [...document.querySelectorAll(".la-row")].findIndex(row => /translateY\(0px\)/.test(row.style.transform)) === at, {}, index);
      const box = await page.$eval(".la-list", el => { const { left, top } = el.getBoundingClientRect(); return { x: left + 40, y: top + 92 }; });
      await page.mouse.move(box.x, box.y);
      for (const _ of [1, 2, 3]) await page.mouse.wheel({ deltaY: -100 });
      await middle(21);
      // Dragging turns it without picking what is under the pointer.
      await page.mouse.down();
      await page.mouse.move(box.x, box.y - 60, { steps: 4 });
      await page.mouse.move(box.x, box.y - 114, { steps: 4 });
      await new Promise(resolve => setTimeout(resolve, 120));
      await page.mouse.up();
      await middle(0);
      assert.ok(!sent.some(({ path }) => path === "/switch"));
      await page.focus(".la-row");
      await page.keyboard.press("ArrowUp");
      await middle(23);
      await page.keyboard.press("ArrowDown");
      await middle(0);
      assert.match(await page.$eval(".la-row:nth-child(2) .la-crest", el => el.src), /ranked-mini-crests\/gold\.svg$/);
      // Names are text, whatever they contain.
      assert.equal(await page.$eval(".la-name", el => el.textContent), "<b>Nom</b>");
      await page.click(".la-row:nth-child(2)");
      await page.waitForSelector(".la-message:not([hidden])");
      assert.equal(await page.$eval(".la-message", el => el.textContent), "Une partie est en cours");
      assert.equal(await page.$eval(".la-row", el => el.disabled), false);
      assert.deepEqual(sent.map(({ path, body }) => [path, body]), [["/accounts", "main01"], ["/accounts", "main01"], ["/switch", "id1"]]);
      assert.ok(sent.every(({ token }) => token === "Bearer secret"));
      // The dialog's own handlers never see these clicks.
      assert.equal(await page.evaluate(() => window.dialogClicks), 0);
      // Opening it again adds one button, to the new dialog only.
      await page.evaluate(openDialog);
      await page.waitForFunction(() => document.querySelectorAll(".la-switch").length === 2);
      assert.deepEqual(errors, []);
    });
    await t.test("leaves the dialog alone when the app is closed", async () => {
      const { page, errors } = await open(() => null);
      await page.evaluate(openDialog);
      await new Promise(resolve => setTimeout(resolve, 400));
      assert.equal(await page.$(".la-switch"), null);
      assert.deepEqual(errors, []);
    });
    await t.test("the app signs in with the account picked in the client, without asking again", async () => {
      const page = await demoPage(demo.browser, demo.base);
      const labels = JSON.parse(await page.$eval("html", el => el.dataset.pluginLabels));
      assert.ok(labels.switch && labels.inMatch && labels.busy && labels.failed && labels.Diamond);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("mock-client-switch", { detail: { accountId: "duoqueen", region: "na" } })));
      await page.waitForSelector(".login-overlay");
      assert.match(await page.$eval(".login-account", el => el.textContent), /Piltover Queen/);
      assert.ok(await page.$('.login-overlay [data-step="closeLeague"]'));
    });
    await t.test("proposes it once, says what it involves, and removes it from the settings", async () => {
      const page = await demoPage(demo.browser, demo.base, "main&plugin=offer");
      await page.waitForSelector('[data-value="enable"]');
      assert.ok(await page.$(".modal .warning"));
      await page.evaluate(() => document.querySelector('[data-value="enable"]').click());
      await page.waitForFunction(() => !document.querySelector('[data-value="enable"]'));
      await page.click('[data-action="settings"]');
      await page.waitForSelector("[data-plugin]");
      const label = () => page.$eval("[data-plugin]", el => el.textContent);
      const remove = await label();
      await page.evaluate(() => document.querySelector("[data-plugin]").click());
      await page.waitForFunction(text => document.querySelector("[data-plugin]")?.textContent !== text, {}, remove);
    });
    await t.test("offers to remove a button that stopped working, and stays quiet otherwise", async () => {
      const broken = await demoPage(demo.browser, demo.base, "main&plugin=broken");
      await broken.waitForSelector('[data-value="remove"]');
      const quiet = await demoPage(demo.browser, demo.base);
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(await quiet.$('[data-value="enable"], [data-value="remove"]'), null);
    });
  } finally {
    await demo.close();
  }
});
