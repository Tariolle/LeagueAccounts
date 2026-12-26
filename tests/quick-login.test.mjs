// The accounts on the Riot Client's sign-in screen, in a page shaped like it.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import puppeteer from "puppeteer-core";

const asset = (name) => readFile(new URL(`../app/assets/${name}`, import.meta.url), "utf8");
const wheel = await asset("wheel.js");
const script = (await asset("quick_login.js")).replace("@@WHEEL@@", () => wheel.replaceAll("export ", ""));
const PICTURE = "data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA=";
const list = (count) => ({
  accounts: Array.from({ length: count }, (_, index) => ({ id: `id${index}`, name: index ? `Account ${index}` : "<b>Name</b>", rank: "Gold II", tier: index ? "gold" : "constructor" })),
  labels: { title: "Your accounts", other: "Use another account" },
  crests: { unranked: PICTURE, gold: PICTURE },
});
const FORM = `<div class="login-form" data-testid="login-form" data-logging-in="false"><div class="interstitial">
  <form><input name="username"><input name="password" type="password"></form></div></div>`;

test("accounts on the sign-in screen", { timeout: 60000 }, async (t) => {
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe",
    args: process.platform === "linux" ? ["--no-sandbox"] : [],
  });
  async function open(count) {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setContent(`<div class="login-sidebar"><div id="place">${FORM}</div></div>`);
    assert.equal(await page.evaluate(script), true);
    assert.equal(await page.evaluate((data) => __leagueAccountsQuick.show(data), list(count)), true);
    return { page, errors, picked: () => page.evaluate(() => __leagueAccountsQuick.picked()) };
  }
  const visible = (page, selector) => page.$eval(selector, (node) => node.checkVisibility());
  try {
    await t.test("takes the form's place, and answers one pick", async () => {
      const { page, errors, picked } = await open(3);
      assert.equal(await visible(page, "form"), false);
      assert.deepEqual(await page.$$eval(".la-name", (names) => names.map((name) => name.textContent)), ["<b>Name</b>", "Account 1", "Account 2"]);
      assert.equal(await picked(), "");
      await page.click(".la-row:nth-child(2)");
      assert.equal(await picked(), "id1");
      // Locked until the sign-in ends.
      assert.equal(await page.$$eval(".la-row:not([disabled])", (rows) => rows.length), 0);
      await page.evaluate(() => __leagueAccountsQuick.begin());
      assert.equal(await visible(page, "form"), true);
      assert.equal(await visible(page, ".la-list"), false);
      await page.evaluate(() => __leagueAccountsQuick.fail("Refused <i>now</i>"));
      assert.equal(await picked(), "");
      assert.equal(await page.$eval(".la-note", (note) => note.textContent), "Refused <i>now</i>");
      await page.click(".la-row:nth-child(3)");
      assert.equal(await picked(), "id2");
      assert.deepEqual(errors, []);
    });

    await t.test("another account can be typed in, and Riot can draw its form again", async () => {
      const { page, errors, picked } = await open(3);
      await page.click(".la-other");
      assert.equal(await visible(page, "form"), true);
      assert.equal(await page.evaluate(() => document.activeElement.name), "username");
      await page.click(".la-other");
      assert.equal(await visible(page, "form"), false);
      await page.evaluate((form) => { document.querySelector("#place").innerHTML = form; }, FORM);
      await page.waitForSelector(".login-form > .la-quick");
      assert.equal(await visible(page, "form"), false);
      // While Riot signs in, its own screen shows it.
      await page.evaluate(() => { document.querySelector(".login-form").dataset.loggingIn = "true"; });
      assert.equal(await visible(page, "form"), true);
      assert.equal(await visible(page, ".la-list"), false);
      assert.equal(await picked(), "");
      assert.deepEqual(errors, []);
    });

    await t.test("many accounts are a wheel", async () => {
      const { page, errors, picked } = await open(24);
      const box = await (await page.$(".la-wheel")).boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      for (let notch = 0; notch < 3; notch++) await page.mouse.wheel({ deltaY: 100 });
      await new Promise((resolve) => setTimeout(resolve, 900));
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      assert.equal(await picked(), "id3");
      assert.deepEqual(errors, []);
    });

    await t.test("newer ranks leave every row where it is", async () => {
      const { page, errors, picked } = await open(24);
      const box = await (await page.$(".la-wheel")).boundingBox();
      const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
      const turned = () => new Promise((resolve) => setTimeout(resolve, 900));
      await page.mouse.move(x, y);
      for (let notch = 0; notch < 3; notch++) await page.mouse.wheel({ deltaY: 100 });
      await turned();
      await page.focus(".la-row:nth-child(4)");
      // Ranks also change the order.
      const newer = list(24);
      newer.accounts.reverse();
      for (const account of newer.accounts) account.rank = "Gold I";
      await page.evaluate((data) => __leagueAccountsQuick.show(data), newer);
      assert.equal(await page.evaluate(() => document.activeElement.textContent), "Account 3Gold I");
      // One account less: the wheel is new, and at the same account.
      newer.accounts.pop();
      await page.evaluate((data) => __leagueAccountsQuick.show(data), newer);
      assert.equal(await page.evaluate(() => document.activeElement.textContent), "Account 3Gold I");
      await page.mouse.click(x, y);
      assert.equal(await picked(), "id3");
      assert.deepEqual(errors, []);
    });

    await t.test("a row that is dragged stays under the pointer", async () => {
      const { page, errors } = await open(24);
      const box = await (await page.$(".la-wheel")).boundingBox();
      const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
      const middle = () => page.$eval(".la-row:nth-child(2)", (row) => { const at = row.getBoundingClientRect(); return at.y + at.height / 2; });
      const before = await middle();
      await page.mouse.move(x, before);
      await page.mouse.down();
      await page.mouse.move(x, y, { steps: 8 });
      await new Promise((resolve) => setTimeout(resolve, 900));
      assert.ok(Math.abs(await middle() - y) < 3);
      await page.mouse.up();
      assert.deepEqual(errors, []);
    });
  } finally {
    await browser.close();
  }
});
