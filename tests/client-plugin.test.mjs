// The League client plugin, in a page shaped like the client's quit dialog.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import puppeteer from "puppeteer-core";

const wheel = await readFile(new URL("../app/assets/wheel.js", import.meta.url), "utf8");
const script = (await readFile(new URL("../app/assets/client_plugin.js", import.meta.url), "utf8"))
  .replace("@@WHEEL@@", () => wheel.replaceAll("export ", "")).replace("@@TOKEN@@", "secret").replace("@@PORTS@@", "47653, 47654").replace("@@OWN@@", "true");
// What the library that loads the plugin puts on the client's starting screen, read from the library.
const roseScreen = (await readFile(new URL("../app/assets/pengu/core.dll", import.meta.url), "latin1")).match(/body\{position:relative\}#pengu-root\{.*?text-transform:uppercase\}/)[0];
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
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe",
    args: ["--lang=en-US"],
  });
  async function open(reply) {
    const page = await browser.newPage();
    const sent = [];
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.setRequestInterception(true);
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname === "/lol-login/v1/session") return request.respond({ contentType: "application/json", body: '{"username":"main01"}' });
      if (url.pathname === "/client") return request.respond({ contentType: "text/html", body: "<body></body>" });
      if (url.hostname !== "127.0.0.1" || !url.port.startsWith("4765")) return request.abort();
      if (request.method() === "OPTIONS") return request.respond({ status: 204, headers: CORS });
      const answer = reply(url);
      if (!answer) return request.abort();
      sent.push({ port: url.port, path: url.pathname, body: request.postData() ?? "", token: request.headers().authorization });
      return request.respond({ status: answer[0], headers: CORS, contentType: "application/json", body: JSON.stringify(answer[1]) });
    });
    await page.goto("http://localhost/client");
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
    await t.test("unlocks the list when switching requires confirmation", async () => {
      const { page, sent, errors } = await open(url => url.port === "47654"
        && (url.pathname === "/accounts" ? [200, ACCOUNTS] : url.pathname === "/switch" ? [200, { confirm: true }] : [200, {}]));
      await page.waitForFunction(() => performance.getEntriesByType("resource").some(entry => entry.name.endsWith("/accounts")));
      await new Promise(resolve => setTimeout(resolve, 100));
      await page.evaluate(openDialog);
      const button = await page.waitForSelector(".la-switch lol-uikit-flat-button");
      await button.click();
      await page.waitForFunction(() => document.querySelector(".la-list").offsetHeight >= 184);
      await page.click(".la-row:nth-child(2)");
      await page.waitForFunction(() => !document.querySelector(".la-row").disabled);
      assert.equal(await page.$eval(".la-message", el => el.hidden), true);
      assert.ok(sent.some(({ path, body }) => path === "/switch" && body === "id1"));
      assert.deepEqual(errors, []);
    });
    await t.test("leaves the dialog alone when the app is closed", async () => {
      const { page, errors } = await open(() => null);
      await page.evaluate(openDialog);
      await new Promise(resolve => setTimeout(resolve, 400));
      assert.equal(await page.$(".la-switch"), null);
      assert.deepEqual(errors, []);
    });
    await t.test("puts the client's own starting screen back in place of the library's", async () => {
      const look = async (text, late) => {
        const page = await browser.newPage();
        const errors = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.setContent("<style>body { margin: 0; } #index_loading_div_1 { position: fixed; inset: 0; }</style>");
        const screen = () => page.evaluate(() => { document.body.insertAdjacentHTML("beforeend", '<div id="index_loading_div_1"><img></div>'); });
        if (!late) await screen();
        // The library's style comes later than the plugin's, and must still lose.
        await page.evaluate(async text => { await import(URL.createObjectURL(new Blob([text], { type: "text/javascript" }))); }, text);
        await page.addStyleTag({ content: roseScreen });
        if (late) await screen();
        const result = await page.evaluate(() => {
          const shown = part => { const style = getComputedStyle(document.querySelector("#index_loading_div_1"), part); return style.display === "none" ? "" : style.content; };
          return {
            before: shown("::before"), after: shown("::after"),
            picture: getComputedStyle(document.querySelector("#index_loading_div_1 > img")).display !== "none",
          };
        });
        assert.deepEqual(errors, []);
        await page.close();
        return result;
      };
      const ours = { before: "", after: "", picture: true };
      assert.deepEqual(await look(script, false), ours);
      assert.deepEqual(await look(script, true), ours);
      // Someone's own Rose or Pengu Loader keeps its screen.
      const theirs = await look(script.replace("const OWN = true", "const OWN = false"), false);
      assert.deepEqual([theirs.after, theirs.picture], ['"Rose"', false]);
    });
  } finally {
    await browser.close();
  }
});
