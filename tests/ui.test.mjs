import test from "node:test";
import assert from "node:assert/strict";
import { demoBrowser, demoPage } from "../scripts/demo-browser.mjs";

test("account collection, client frames and silent motion", { timeout: 180000 }, async t => {
  const demo = await demoBrowser();
  const errors = [];
  let page;
  async function open(scene = "main", size) {
    await page?.close();
    page = await demoPage(demo.browser, demo.base, scene, size);
    page.on("pageerror", error => errors.push(error.message));
    page.on("response", response => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`); });
    return page;
  }
  const text = selector => page.$eval(selector, el => el.textContent);
  const count = () => page.$$eval("#accounts > .card", elements => elements.length);
  async function menuAction(label) {
    for (const item of await page.$$(".menu-item")) {
      if (await item.evaluate(el => el.textContent.trim()) === label) {
        await item.click();
        return;
      }
    }
    assert.fail(`Missing menu action: ${label}`);
  }
  async function noHorizontalOverflow(selector) {
    assert.equal(await page.$eval(selector, el => el.scrollWidth <= el.clientWidth + 1), true, `${selector} overflows horizontally`);
  }
  try {
    await t.test("browser dev data covers every rank in both games and resets edits", async () => {
      await open();
      assert.equal(await page.$eval("#dev-tools", el => el.hidden), false);
      const expected = ["Challenger", "Grandmaster", "Master", "Diamond", "Emerald", "Platinum", "Gold", "Silver", "Bronze", "Iron", "Unranked"];
      for (const mode of ["lol", "tft"]) {
        await page.click(`.mode-btn[data-mode="${mode}"]`);
        assert.equal(await count(), 11);
        assert.deepEqual(await page.$$eval(".dist-row", rows => rows.map(row => row.dataset.tier)), expected);
      }
      await page.click('#accounts > .card:first-child [data-act="menu"]');
      await menuAction("Edit");
      await page.waitForSelector('.modal [name="name"]');
      await page.$eval('.modal [name="name"]', el => { el.value = "Edited#DEV"; });
      await page.click('.modal [data-value="save"]');
      await page.waitForSelector('.modal', { hidden: true });
      assert.match(await text("#accounts"), /Edited/);
      await Promise.all([
        page.waitForNavigation({ waitUntil: "networkidle0" }),
        page.click("#reset-demo"),
      ]);
      await page.waitForSelector("body.ready #accounts > .card");
      assert.equal(await count(), 11);
      assert.doesNotMatch(await text("#accounts"), /Edited/);
      assert.equal(await page.$eval("html", el => el.dataset.mode), "lol");
    });
    await t.test("dismissing the Chinese language warning keeps the account editor and its draft", async () => {
      await open();
      await page.click('#accounts > .card:first-child [data-act="menu"]');
      await menuAction("Edit");
      await page.waitForSelector('.modal [name="description"]');
      await page.$eval('.modal [name="description"]', el => { el.value = "unsaved description"; });
      const previous = await page.$eval('.modal [name="locale"]', el => el.value);
      for (const motion of ["no-preference", "reduce"]) {
        await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: motion }]);
        await page.select('.modal [name="locale"]', "zh_CN");
        await page.waitForSelector('.modal[aria-label="Choose a game language"]');
        assert.equal(await page.$$eval(".modal", elements => elements.length), 2);
        await page.keyboard.press("Escape");
        await page.waitForSelector('.modal[aria-label="Choose a game language"]', { hidden: true });
        assert.equal(await page.$$eval(".modal", elements => elements.length), 1);
        assert.equal(await page.$eval('.modal [name="description"]', el => el.value), "unsaved description");
        assert.equal(await page.$eval('.modal [name="locale"]', el => el.value), previous);
      }
      await page.click('.modal [data-value="save"]');
      await page.waitForSelector(".modal", { hidden: true });
      assert.equal(await page.$eval("#accounts > .card:first-child .chip-note", el => el.dataset.tooltip), "unsaved description");
    });
    await t.test("rank, region and search filters keep counts and reset in sync", async () => {
      await open();
      assert.equal(await count(), 11);
      assert.equal(await text("#account-count"), "11 of 11 accounts");
      await page.select("#region-filter", "EUW");
      assert.equal(await count(), 3);
      await page.type("#search", "Hextech");
      assert.equal(await count(), 1);
      assert.equal(await text("#account-count"), "1 of 11 accounts");
      await page.select("#region-filter", "all");
      await page.$eval("#search", el => { el.value = ""; el.dispatchEvent(new Event("input", { bubbles: true })); });
      assert.equal(await count(), 11);
      await page.click('.dist-row[data-tier="Diamond"]');
      assert.equal(await count(), 1);
      await page.click('.dist-row[data-tier="Diamond"]');
      assert.equal(await count(), 11);
      await page.select("#sort", "level");
      assert.match(await text("#accounts > .card:first-child"), /Lux Main/);
      await page.click("#accounts > .card:first-child .identity");
      await page.keyboard.press("ArrowRight");
      assert.match(await text("#accounts > .selected"), /Hextech Fox/);
    });
    await t.test("Duo Finder includes Iron and Silver in either direction and keeps unranked", async () => {
      await open();
      const ranks = () => page.$$eval("#accounts > .card .rank-name", els => els.map(el => el.textContent));
      await page.select("#friend-tier", "Silver");
      assert.deepEqual(await ranks(), ["Gold III", "Silver I", "Bronze I", "Iron IV", "Unranked"]);
      await page.select("#friend-tier", "Iron");
      assert.deepEqual(await ranks(), ["Silver I", "Bronze I", "Iron IV", "Unranked"]);
      assert.equal(await page.$(".duo-check"), null);
      await page.select("#friend-tier", "all");
      assert.equal(await count(), 11);
    });
    await t.test("Duo Finder filters on the shown rank even when it is stale", async () => {
      await open();
      await page.evaluate(async () => {
        const { api } = await import("/src/api.ts");
        for (const account of await api.listAccounts()) if (account.rankProvenance) account.rankProvenance.freshness = "stale";
      });
      await page.select("#friend-tier", "Diamond");
      const ranks = await page.$$eval("#accounts > .card .rank-name", els => els.map(el => el.textContent));
      assert.equal(ranks.some(rank => /Platinum|Gold|Silver|Bronze|Iron/.test(rank)), false, ranks.join());
    });
    await t.test("Solo/Duo boundaries give the same estimate in both orders", async () => {
      await open();
      const rank = (tier, division = "I", lp = "") => ({ tier, division, lp });
      const master = lp => rank("Master", "", lp);
      const diamond = div => rank("Diamond", div);
      const emerald = div => rank("Emerald", div);
      const cases = [
        [rank("Iron"), rank("Silver"), "candidate"],
        [rank("Bronze"), rank("Gold"), "outside"],
        [rank("Gold"), rank("Platinum"), "candidate"],
        [rank("Platinum"), emerald("IV"), "check"],
        [emerald("II"), diamond("IV"), "check"],
        [emerald("III"), diamond("IV"), "outside"],
        [emerald("I"), diamond("3"), "check"],
        [emerald("II"), diamond("III"), "outside"],
        [diamond("I"), diamond("III"), "check"],
        [diamond("I"), diamond("IV"), "outside"],
        [diamond("?"), diamond("IV"), "check"],
        [diamond("I"), master("199"), "check"],
        [diamond("I"), master("200"), "outside"],
        [diamond("I"), master("201"), "outside"],
        [diamond("II"), master("0"), "outside"],
        [diamond("I"), master(""), "check"],
        [diamond("I"), master("201 LP"), "check"],
        [master("100"), master("500"), "check"],
        [master("100"), master("501"), "outside"],
        [master(""), master("501"), "check"],
        [master("0"), master("1"), "outside", "KR"],
        [master("1"), diamond("I"), "outside", "kr"],
        [master("100"), master("501"), "check", null],
        [rank("Grandmaster"), master("400"), "outside"],
        [rank("Challenger"), rank("Challenger"), "outside"],
        [rank("Unranked"), rank("Iron"), "check"],
        [rank("Error"), rank("Gold"), "check"],
        [rank("Unknown"), rank("Gold"), "check"],
      ];
      const results = await page.evaluate(async rows => {
        const { duoEligibility } = await import("/src/ranks.ts");
        return rows.map(([a, b, , region = "EUW"]) => [duoEligibility(a, b, region), duoEligibility(b, a, region)]);
      }, cases);
      cases.forEach((row, i) => assert.deepEqual(results[i], [row[2], row[2]], JSON.stringify(row)));
    });
    await t.test("a Master friend keeps Masters without asking for LP; Diamond I applies the 200 LP cap", async () => {
      await open("main", { width: 980, height: 640 });
      assert.equal(await page.$("#friend-lp"), null);
      await page.select("#friend-tier", "Master");
      assert.match(await text("#accounts"), /Arcane Scholar/);
      await noHorizontalOverflow(".main");
      await page.select("#friend-tier", "Diamond");
      await page.select("#friend-division", "I");
      assert.doesNotMatch(await text("#accounts"), /Arcane Scholar/); // 210 LP in the demo
    });
    await t.test("cards retain last observations and age LoL and TFT independently", async () => {
      await open();
      const results = await page.evaluate(async () => {
        const { api } = await import("/src/api.ts");
        const { rankObservation } = await import("/src/ranks.ts");
        const [fox, kebab, queen, snow] = await api.listAccounts();
        const cutoff = fox.rankProvenance.freshUntil;
        const at = now => rankObservation(fox, "lol", now).status;
        const statuses = [at(cutoff), at(cutoff + 1)];
        fox.rankProvenance.freshUntil = Date.now() - 1;
        kebab.rankProvenance.error = "rate_limited";
        queen.rankProvenance.error = "provider_unavailable";
        snow.rankProvenance = null;
        fox.tftProvenance.error = "rate_limited";
        return statuses;
      });
      assert.deepEqual(results, ["fresh", "stale"]);
      await page.select("#sort", "level"); // re-render with the edited observations
      // Freshness lives in the rank tooltip, not as extra lines on the card.
      assert.doesNotMatch(await text("#accounts"), /Check in client|As of|Checked|Stale|Rate limited/);
      const tips = () => page.$$eval(".rank-name", els => els.map(el => el.dataset.tooltip.split("\n")[0]));
      const statuses = async () => (await tips()).filter(tip => ["Rate limited", "Stale", "Unavailable"].includes(tip)).sort();
      assert.deepEqual(await statuses(), ["Rate limited", "Stale", "Unavailable"]);
      assert.equal((await page.$$eval(".rank-name", els => els.map(el => el.dataset.tooltip))).some(tip => /As of/.test(tip)), true);
      await page.click('.mode-btn[data-mode="tft"]');
      assert.deepEqual(await statuses(), ["Rate limited"]);
    });
    await t.test("the empty collection reports startup client detection, not a running client", async () => {
      await open();
      for (const [scene, status] of [["empty", /Riot Client detected/], ["client-missing", /not found.*Install it/]]) {
        await page.goto(`${demo.base}?scene=${scene}`, { waitUntil: "networkidle0" });
        await page.waitForSelector("#empty .client-detection", { visible: true });
        assert.match(await text("#empty .client-detection"), status);
        assert.equal(await count(), 0);
      }
    });
    await t.test("game modes use their respective client crests; compact view fits minimum size", async () => {
      await open();
      await page.click('.mode-btn[data-mode="tft"]');
      assert.match(await text("#queue-label"), /Teamfight Tactics/i);
      await page.waitForFunction(() => [...document.querySelectorAll("#accounts .emblem img")].every(img => img.complete && img.naturalWidth > 0));
      // The client renders RANKED_TFT with the same full emblems; mini crests stay in the tier filter.
      assert.equal(await page.$$eval("#accounts .emblem img", imgs => imgs.every(img => /\/ranks\/\w+\.png$/.test(img.src) && img.naturalWidth > 0)), true);
      assert.equal(await page.$$eval(".dist-emblem img", imgs => imgs.length > 0 && imgs.every(img => img.src.endsWith("-tft.svg") || img.src.endsWith("unranked-tft.svg") || img.src.endsWith("/crests/unranked.svg"))), true);
      await page.click('[data-view="list"]');
      await page.setViewport({ width: 980, height: 640 });
      await noHorizontalOverflow(".main");
      await noHorizontalOverflow("#accounts");
      await page.click('.mode-btn[data-mode="lol"]');
      assert.match(await text("#queue-label"), /Solo/);
      assert.equal(await count(), 11);
    });
    await t.test("selected game tabs visibly respond to keyboard focus with either motion preference", async () => {
      await open();
      const appearance = selector => page.$eval(selector, el => ({
        focused: el.matches(":focus-visible"),
        selected: el.getAttribute("aria-selected"),
        outline: getComputedStyle(el).outlineStyle,
        paint: {
          background: getComputedStyle(el).backgroundImage,
          navigationLight: getComputedStyle(el, "::after").opacity,
        },
      }));
      for (const motion of ["no-preference", "reduce"]) {
        await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: motion }]);
        for (const mode of ["lol", "tft"]) {
          const selector = `.mode-btn[data-mode="${mode}"]`;
          await page.click(selector);
          await page.mouse.move(0, 90);
          await page.keyboard.press("Tab");
          const resting = await appearance(selector);
          assert.equal(resting.focused, false);
          await page.keyboard.down("Shift");
          await page.keyboard.press("Tab");
          await page.keyboard.up("Shift");
          const focused = await appearance(selector);
          assert.equal(focused.focused, true);
          assert.equal(focused.selected, "true", "focusing a tab must preserve selection");
          assert.equal(focused.outline, "none", "use the client's gold navigation light, not a generic outline");
          assert.notDeepEqual(focused.paint, resting.paint, `${mode} focus must stay visible with ${motion}`);
        }
      }
    });
    await t.test("Settings frame contains scrolling content while its actions and close stay reachable", async () => {
      // Short enough that the two-column body still has to scroll.
      await open("settings", { width: 980, height: 480 });
      await page.waitForSelector(".modal");
      assert.equal(await page.$eval(".modal-body", el => el.scrollHeight > el.clientHeight), true);
      const bounds = await page.$eval(".modal", el => {
        const r = el.getBoundingClientRect();
        const c = el.querySelector(".modal-close").getBoundingClientRect();
        const f = el.querySelector(".modal-foot").getBoundingClientRect();
        return r.left >= 0 && r.right <= innerWidth && c.top >= 64 && c.right <= innerWidth && f.bottom <= innerHeight;
      });
      assert.equal(bounds, true);
      await noHorizontalOverflow(".modal-body");
      await page.focus('.modal [name="launchAtStartup"]');
      await page.keyboard.press("Space");
      assert.equal(await page.$eval('[name="launchAtStartup"]', el => el.checked), true);
      await page.focus('.modal [name="loginMethod"][value="previous"]');
      await page.keyboard.press("Space");
      assert.equal(await page.$eval('[name="launchGame"]', el => el.disabled), true);
      await page.focus('.modal [data-value="save"]');
      await page.keyboard.press("Tab");
      assert.equal(await page.$eval(".modal-close", el => el === document.activeElement), true);
      await page.keyboard.down("Shift");
      await page.keyboard.press("Tab");
      await page.keyboard.up("Shift");
      assert.equal(await page.$eval('[data-value="save"]', el => el === document.activeElement), true);
      assert.equal(await page.$eval('.modal [name="uiScale"]', el => el.value), "100");
      await page.select('.modal [name="language"]', "fr");
      await page.select('.modal [name="uiScale"]', "125");
      await page.click('.modal [data-value="save"]');
      await page.waitForSelector(".modal", { hidden: true });
      assert.equal(await text("#account-count"), "11 comptes sur 11");
      await page.click('[data-action="settings"]');
      await page.waitForSelector('.modal [name="uiScale"]');
      assert.equal(await page.$eval('.modal [name="uiScale"]', el => el.value), "125");
      // Formatted for the language: "125 %" in French.
      assert.match(await page.$eval('.modal [name="uiScale"]', el => el.selectedOptions[0].textContent), /^125\s%$/);
    });
    await t.test("client tooltips support focus, escaping, dismissal and removed owners", async () => {
      await open();
      const selector = '#accounts > .card:first-child [data-act="copy-riot-id"]';
      await page.focus(selector);
      await page.waitForSelector('[role="tooltip"]');
      assert.equal(await text('[role="tooltip"]'), "Copy Riot ID");
      assert.equal(await page.$eval(selector, el => el.getAttribute("aria-describedby")), "client-tooltip");
      await page.keyboard.press("Escape");
      assert.equal(await page.$('[role="tooltip"]'), null);
      assert.equal(await page.$eval(selector, el => el.hasAttribute("aria-describedby")), false);
      await page.$eval(selector, el => { el.dataset.tooltip = '<img src=x onerror="alert(1)">'; });
      await page.hover(selector);
      await page.waitForSelector('[role="tooltip"]');
      assert.equal(await page.$eval('[role="tooltip"]', el => el.children.length), 0);
      const bounds = await page.$eval('[role="tooltip"]', el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; });
      assert.equal(bounds, true);
      await page.select("#region-filter", "EUW");
      await page.waitForSelector('[role="tooltip"]', { hidden: true });
    });
    await t.test("Diamond and above count rank decay down and explain it; other ranks and TFT show none", async () => {
      await open();
      const chips = () => page.$$eval("#accounts > .card", cards => Object.fromEntries(cards
        .map(card => [card.querySelector(".game-name").textContent, card.querySelector(".chip-decay")])
        .filter(([, chip]) => chip)
        .map(([name, chip]) => [name, {
          label: chip.textContent.trim(),
          urgency: chip.className.replace("chip chip-decay", "").trim(),
          tooltip: chip.dataset.tooltip,
        }])));
      // The demo readings are two days old, so each card has subtracted two days.
      const decay = await chips();
      assert.deepEqual(Object.keys(decay).sort(), ["Arcane Scholar", "Hextech Fox", "Lux Main"]);
      assert.deepEqual([decay["Hextech Fox"].label, decay["Hextech Fox"].urgency], ["Decay in 9d", ""]);
      assert.deepEqual([decay["Lux Main"].label, decay["Lux Main"].urgency], ["Decay in 2d", "is-soon"]);
      assert.deepEqual([decay["Arcane Scholar"].label, decay["Arcane Scholar"].urgency], ["Decaying", "is-decaying"]);
      const [queues, rules, read] = decay["Lux Main"].tooltip.split("\n");
      assert.equal(queues, "Banked days before decay: Solo/Duo 2 · Flex 11");
      assert.match(rules, /7 days in Diamond \(up to 28\) or 1 day in Master and above \(up to 14\)/);
      assert.match(read, /^Read from the League client on .+\. Games played while League Accounts was closed/);
      await page.hover("#accounts .chip-decay.is-soon");
      await page.waitForSelector('[role="tooltip"]');
      // The explanation keeps its lines instead of running them together.
      assert.equal(await page.$eval('[role="tooltip"]', el => getComputedStyle(el).whiteSpace), "pre-line");
      await page.click('.mode-btn[data-mode="tft"]');
      assert.equal(await page.$$eval("#accounts .chip-decay", elements => elements.length), 0);
    });
    await t.test("accounts with a verified phone show the League mobile icon without text or overflow", async () => {
      await open("main", { width: 980, height: 640 });
      const phones = () => page.$$eval("#accounts > .card", cards => cards
        .map(card => [card.querySelector(".game-name").textContent, card.querySelector(".chip-phone")])
        .filter(([, chip]) => chip)
        .map(([name, chip]) => ({
          name,
          text: chip.textContent.trim(),
          label: chip.getAttribute("aria-label"),
          tooltip: chip.dataset.tooltip,
          hasNativeIcon: Boolean(chip.querySelector(".native-icon")),
        })));
      const found = await phones();
      assert.deepEqual(found.map(item => item.name).sort(), ["Hextech Fox", "Piltover Queen"]);
      assert.ok(found.every(item => item.text === "" && item.hasNativeIcon && item.label === "Has Phone linked" && /Clash/.test(item.tooltip)));
      await noHorizontalOverflow("#accounts");
      await page.click('[data-view="list"]');
      await noHorizontalOverflow("#accounts");
      assert.equal((await phones()).length, 2);
      // Every chip at once, with long labels and a long ID, on two cards. The
      // second has no Riot ID, so its card offers an action beside the rank.
      const addChips = () => page.evaluate(async () => {
        const { api } = await import('/src/api.ts');
        const accounts = await api.listAccounts();
        const fox = accounts.find(account => account.accountId === "mainacc01");
        const lux = accounts.find(account => account.accountId === "gm_lux");
        for (const account of [fox, lux]) Object.assign(account, { ban: { until: null }, phoneVerified: true, description: "note" });
        Object.assign(lux, { accountId: "a_rather_long_username_24", name: "" });
        // Banned without decay, so with its own mix of chips.
        accounts.find(account => account.accountId === "smurfy_tr").phoneVerified = true;
      });
      await addChips();
      // The chips never squeeze the ID out, reach the rank or change the card's height.
      const checkChips = async (width, lang) => {
        await page.setViewport({ width, height: 810, deviceScaleFactor: 1 });
        for (const view of ["grid", "list"]) {
          const at = `in the ${view} at ${width}px (${lang})`;
          await page.click(`[data-view="${view}"]`);
          const clipped = await page.$$eval("#accounts .acc-id", ids => ids
            .filter(id => id.scrollWidth > id.clientWidth + 1).map(id => id.textContent.trim()));
          assert.deepEqual(clipped, [], `account IDs clipped ${at}`);
          const covered = await page.$$eval("#accounts > .card", cards => cards.filter(card => {
            const id = card.querySelector(".acc-id").getBoundingClientRect();
            return [...card.querySelectorAll(".rank-name, .lp, .rank-notice, .rank-edit, .chip")].some(element => {
              const box = element.getBoundingClientRect();
              return box.left < id.right - 1 && box.right > id.left + 1 && box.top < id.bottom - 1 && box.bottom > id.top + 1;
            });
          }).map(card => card.querySelector(".acc-id").textContent.trim()));
          assert.deepEqual(covered, [], `account IDs cover other text ${at}`);
          const heights = await page.$$eval("#accounts > .card", cards => [...new Set(cards.map(card => card.offsetHeight))]);
          assert.equal(heights.length, 1, `card heights differ ${at}: ${heights}`);
          const broken = await page.$$eval("#accounts .chips", rows => rows.filter(row => {
            const right = element => element.getBoundingClientRect().right;
            return right(row.lastElementChild) > right(row.closest(".identity")) + 1
              || [...row.querySelectorAll(".chip-ban, .chip-decay")].some(chip => right(chip.querySelector(".icon")) > right(chip) - 4);
          }).map(row => row.nextElementSibling.textContent.trim()));
          assert.deepEqual(broken, [], `chips overflow or lose their icon ${at}`);
        }
      };
      for (const width of [980, 1180, 1260, 1440, 1920]) await checkChips(width, "en");
      // Longer buttons and labels leave the narrowest two-column rows least room.
      for (const lang of ["es", "fr", "pt"]) {
        await page.evaluateOnNewDocument(value => localStorage.setItem("leagueaccounts.dev.lang", value), lang);
        await page.reload({ waitUntil: "networkidle0" });
        await page.waitForSelector("body.ready #accounts > .card");
        await addChips();
        for (const width of [1260, 1280, 1546]) await checkChips(width, lang);
      }
      await page.click('.mode-btn[data-mode="tft"]');
      assert.equal((await phones()).length, 4);
    });
    await t.test("adding an account without a Riot ID retains one-click login and the edit action", async () => {
      await open("add");
      await page.waitForSelector(".drawer");
      await page.type('.drawer [name="accountId"]', "ui_test_only");
      await page.type('.drawer [name="password"]', "synthetic-test-password");
      await page.click('.drawer [data-panel="single"] button[type="submit"]');
      await page.waitForFunction(() => document.querySelectorAll("#accounts > .card").length === 12);
      await page.click(".drawer [data-close]");
      await page.waitForSelector(".drawer", { hidden: true });
      await page.type("#search", "ui_test_only");
      assert.equal(await count(), 1);
      assert.match(await text("#accounts"), /No Riot ID associated/);
      assert.ok(await page.$("#accounts .rank-edit"));
      assert.equal(await page.$eval("#accounts .btn-play", el => el.disabled), false);
    });
    await t.test("the Vietnamese profile preference survives reopening and saving the editor", async () => {
      await open("add");
      await page.waitForSelector(".drawer");
      await page.type('.drawer [name="accountId"]', "ui_vn_preference");
      await page.type('.drawer [name="password"]', "synthetic-test-password");
      await page.select('.drawer [data-panel="single"] [name="region"]', "VN");
      const toggle = '.drawer [name="skipProfileUpdate"]';
      assert.equal(await page.$eval(toggle, el => el.getClientRects().length > 0), true);
      await page.click(toggle);
      await page.select('.drawer [data-panel="single"] [name="locale"]', "zh_MY");
      await page.click('.drawer [data-panel="single"] button[type="submit"]');
      await page.waitForFunction(() => document.querySelectorAll("#accounts > .card").length === 12);
      await page.click(".drawer [data-close]");
      await page.waitForSelector(".drawer", { hidden: true });
      await page.type("#search", "ui_vn_preference");
      await page.click("#accounts .rank-edit");
      await page.waitForSelector('.modal [name="skipProfileUpdate"]');
      assert.equal(await page.$eval('.modal [name="skipProfileUpdate"]', el => el.checked), true);
      await page.$eval('.modal [name="description"]', el => { el.value = "updated note"; });
      await page.click('.modal [data-value="save"]');
      await page.waitForSelector(".modal", { hidden: true });
      await page.click("#accounts .rank-edit");
      await page.waitForSelector('.modal [name="skipProfileUpdate"]');
      assert.equal(await page.$eval('.modal [name="skipProfileUpdate"]', el => el.checked), true);
      assert.equal(await page.$eval('.modal [name="locale"]', el => el.value), "zh_MY");
      await page.keyboard.press("Escape");
      await page.waitForSelector(".modal", { hidden: true });
    });
    await t.test("rank crests stay static on hover and focus; login respects reduced motion", async () => {
      await open();
      await page.hover("#accounts > .card:nth-child(3)");
      await page.focus("#accounts > .card:nth-child(3)");
      assert.equal(await page.$$eval("video,audio,[data-crest-motion]", elements => elements.length), 0);
      await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
      await page.hover("#accounts > .card:first-child");
      assert.equal(await page.$$eval("video,audio", els => els.length), 0);
      await page.click("#accounts > .card:first-child .btn-play");
      await page.waitForSelector(".login-overlay");
      assert.equal(await page.$$eval("video,audio", els => els.length), 0);
      assert.equal(await page.$(".is-client-click"), null);
    });
    await t.test("login progress follows completed steps without video or audio", async () => {
      await open("login");
      await page.waitForSelector(".login-overlay");
      await page.waitForSelector(".login-update:not([hidden])");
      const update = await page.$eval(".login-update", el => ({
        percent: el.querySelector(".login-update-percent").textContent,
        eta: el.querySelector(".login-update-eta").textContent,
      }));
      assert.match(update.percent, /\d+%$/);
      assert.match(update.eta, /\d+:\d{2}/);
      assert.equal(await page.$$eval("video,audio", els => els.length), 0);
      await page.waitForFunction(() => Number(document.querySelector('[role="progressbar"]').getAttribute("aria-valuenow")) > 0);
      const progress = await page.$eval('[role="progressbar"]', el => ({
        value: Number(el.getAttribute("aria-valuenow")),
        max: Number(el.getAttribute("aria-valuemax")),
        resolved: document.querySelectorAll(".login-steps .done").length,
        current: el.getAttribute("aria-valuetext"),
        label: document.querySelector(".login-steps .active .step-label").textContent,
      }));
      assert.equal(progress.value, progress.resolved);
      assert.ok(progress.value < progress.max);
      assert.equal(progress.current, progress.label);
      await page.waitForSelector(".login-overlay.is-success", { timeout: 15000 });
      assert.equal(await page.$$eval("video,audio", els => els.length), 0);
      assert.equal(await page.$eval(".login-update", el => el.hidden), true);
      assert.equal(await page.$eval('[role="progressbar"]', el => el.getAttribute("aria-valuenow") === el.getAttribute("aria-valuemax")), true);
      await page.click('[data-login="close"]');
      await page.waitForSelector(".login-overlay", { hidden: true });
    });
    await t.test("a second patch replaces old progress and stays active until launch resumes", async () => {
      await open();
      const frames = await page.evaluate(async () => {
        const { openLoginOverlay } = await import('/src/login.ts');
        const overlay = openLoginOverlay({
          account: { name: "Patch Tester", accountId: "patch-tester" },
          tier: "Gold", viaRiot: true, closeLeague: false, launchGame: true,
          onCancel() {},
        });
        const snapshot = () => {
          const dialog = document.querySelector('.login-overlay');
          const line = dialog.querySelector('.login-update');
          const bar = dialog.querySelector('.login-progress');
          return {
            hidden: line.hidden || getComputedStyle(line).display === 'none',
            percent: line.querySelector('.login-update-percent').textContent,
            eta: line.querySelector('.login-update-eta').textContent,
            active: [...dialog.querySelectorAll('.login-steps .active')].map(row => row.dataset.step),
            label: dialog.querySelector('[data-step="launchGame"] .step-label').textContent,
            current: bar.getAttribute('aria-valuetext'),
            resolved: Number(bar.getAttribute('aria-valuenow')),
          };
        };
        const frames = [];
        for (const progress of [{ percent: 82, remainingMs: 42000 }, { percent: 17, remainingMs: 96000 }]) {
          overlay.step('updating');
          overlay.update(progress);
          frames.push(snapshot());
          overlay.step('launchGame');
          overlay.update(null);
          frames.push(snapshot());
        }
        overlay.close();
        return frames;
      });
      assert.match(frames[0].percent, /82%$/);
      assert.match(frames[0].eta, /0:42/);
      assert.match(frames[2].percent, /17%$/);
      assert.match(frames[2].eta, /1:36/);
      for (const index of [0, 2]) {
        assert.equal(frames[index].hidden, false);
        assert.deepEqual(frames[index].active, ['launchGame']);
        assert.equal(frames[index].current, frames[index].label);
        assert.equal(frames[index].resolved, frames[0].resolved);
      }
      for (const index of [1, 3]) {
        assert.equal(frames[index].hidden, true);
        assert.equal(frames[index].current, frames[index].label);
        assert.notEqual(frames[index].label, frames[index - 1].label);
      }
    });
    await t.test("logging in anyway to a banned account launches the game", async () => {
      await open("banned");
      await page.waitForSelector('.modal [data-value="login"]');
      await page.click('.modal [data-value="login"]');
      await page.waitForSelector(".login-overlay.is-success", { timeout: 15000 });
      await page.click('[data-login="close"]');
      await page.waitForSelector(".login-overlay", { hidden: true });
    });
    await t.test("framed dropdowns open flush under their frame, follow the keyboard and keep Escape", async () => {
      await open();
      const flyout = select => page.$eval(`${select} + .framed-dropdown .framed-dropdown-options`, (list, owner) => {
        const frame = document.querySelector(owner).closest(".select-wrap").getBoundingClientRect();
        const box = list.getBoundingClientRect();
        return { open: list.matches(":popover-open"), top: Math.round(box.top), width: Math.round(box.width), frameBottom: Math.round(frame.bottom), frameWidth: Math.round(frame.width) };
      }, select);
      await page.click("#sort + .framed-dropdown .framed-dropdown-current");
      const sort = await flyout("#sort");
      assert.equal(sort.open, true);
      assert.equal(sort.top, sort.frameBottom);
      assert.equal(sort.width, sort.frameWidth);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      assert.equal((await flyout("#sort")).open, false);
      assert.equal(await page.$eval("#sort", el => el.value), "name");
      assert.equal(await text("#sort + .framed-dropdown .framed-dropdown-current"), "Name ▲");
      // The frame's own label opens its first dropdown; the division appears with a tier that has one.
      assert.equal(await page.$eval("#friend-division + .framed-dropdown", el => getComputedStyle(el).display), "none");
      await page.click("#friend-wrap .select-label");
      assert.equal((await flyout("#friend-tier")).open, true);
      await page.keyboard.type("dia");
      await page.keyboard.press("Enter");
      assert.equal(await page.$eval("#friend-tier", el => el.value), "Diamond");
      assert.notEqual(await page.$eval("#friend-division + .framed-dropdown", el => getComputedStyle(el).display), "none");
      // A clicked option closes the flyout; the frame's label handler must not reopen it.
      await page.click("#friend-tier + .framed-dropdown .framed-dropdown-current");
      const gold = await page.$$eval("#friend-tier option", options => options.findIndex(option => option.value === "Gold"));
      // Wait until the animated flyout actually exposes the option to pointer events.
      const option = `#friend-tier + .framed-dropdown .framed-dropdown-option[data-index="${gold}"]`;
      await page.waitForFunction(selector => {
        const item = document.querySelector(selector);
        const box = item.getBoundingClientRect();
        return item.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      }, {}, option);
      await page.click(option);
      assert.equal(await page.$eval("#friend-tier", el => el.value), "Gold");
      assert.equal((await flyout("#friend-tier")).open, false);
      await page.click('[data-action="settings"]');
      await page.waitForSelector(".modal .framed-dropdown-current");
      await page.click(".modal .framed-dropdown-current");
      await page.waitForSelector(".modal .framed-dropdown-options:popover-open");
      await page.keyboard.press("Escape");
      assert.equal(await page.$(".framed-dropdown-options:popover-open"), null);
      assert.notEqual(await page.$(".modal"), null);
      await page.keyboard.press("Escape");
      await page.waitForSelector(".modal", { hidden: true });
    });
    await t.test("long tier names fit the narrowest cards", async () => {
      await open("main", { width: 1165, height: 760 });
      // German has the longest single-word tier name ("HERAUSFORDERER"); switch through Settings.
      await page.click('[data-action="settings"]');
      await page.waitForSelector(".modal .framed-dropdown-current");
      await page.click(".modal .framed-dropdown-current");
      await page.keyboard.type("deu");
      await page.keyboard.press("Enter");
      await page.click('.modal [data-value="save"]');
      await page.waitForSelector(".modal", { hidden: true });
      await page.waitForFunction(() => [...document.querySelectorAll("#accounts .rank-name")].some(name => name.textContent.includes("Herausforderer")));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const names = await page.$$eval("#accounts .rank-name", els => els.map(el => ({ text: el.textContent, fits: el.scrollWidth <= el.clientWidth, size: parseFloat(getComputedStyle(el).fontSize) })));
      for (const name of names) {
        assert.ok(name.fits, `${name.text} overflows its column`);
        assert.ok(name.size >= 13, `${name.text} shrank to ${name.size}px`);
      }
      assert.ok(names.some(name => name.size < 20), "the narrowest cards should need to shrink a long name");
    });
    await t.test("filtering keeps the layout still; the header countdown refreshes silently", async () => {
      await open();
      const layout = () => page.evaluate(() => {
        const box = selector => { const r = document.querySelector(selector).getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round); };
        return { toolbar: box(".toolbar"), card: box("#accounts > .card"), gridWidth: box("#accounts")[2] };
      });
      const before = await layout();
      assert.equal(await page.$eval(".main", el => el.scrollHeight > el.clientHeight), true);
      await page.type("#search", "Piltover");
      assert.equal(await count(), 1);
      assert.equal(await page.$eval(".main", el => el.scrollHeight > el.clientHeight), false);
      assert.deepEqual(await layout(), before);
      await page.$eval("#search", el => { el.value = ""; el.dispatchEvent(new Event("input", { bubbles: true })); });
      assert.deepEqual(await layout(), before);
      assert.match(await text("#schedule"), /Next rank update:\s*\d+:\d{2}/i);
      await page.click("#schedule");
      await page.waitForSelector("#schedule.running");
      await page.waitForSelector("#schedule:not(.running)", { timeout: 60000 });
      assert.equal(await page.$(".toast"), null);
    });
    await t.test("keyboard focus selects the actual account and void commands report success", async () => {
      await open();
      const target = await page.$eval('#accounts > .card:nth-child(2)', card => card.dataset.key);
      await page.$eval('#accounts > .card:nth-child(2)', card => card.focus());
      assert.equal(await page.$eval('#accounts > .selected', card => card.dataset.key), target);
      await page.keyboard.press("Delete");
      await page.waitForSelector('.modal [data-value="cancel"]');
      assert.equal(await page.$eval('.modal [data-value="cancel"]', button => button === document.activeElement), true);
      await page.keyboard.press("Enter");
      await page.waitForSelector('.modal', { hidden: true });
      assert.equal(await count(), 11);
      await page.evaluate(async () => {
        const { api } = await import('/src/api.ts');
        window.__copiedId = null;
        api.copyAccountId = async copied => { window.__copiedId = copied; };
      });
      await page.keyboard.down("Control");
      await page.keyboard.press("c");
      await page.keyboard.up("Control");
      await page.waitForFunction(() => window.__copiedId !== null);
      assert.equal(await page.evaluate(() => `${window.__copiedId.region}:${window.__copiedId.accountId}`), target);
      await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some(toast => /copied/i.test(toast.textContent)));
      await page.keyboard.press("Delete");
      await page.waitForSelector('.modal [data-value="delete"]');
      await page.click('.modal [data-value="delete"]');
      await page.waitForFunction(key => ![...document.querySelectorAll('#accounts > .card')].some(card => card.dataset.key === key), {}, target);
      assert.equal(await count(), 10);
    });
    await t.test("a pending modal save cannot be duplicated or dismissed and failures allow retry", async () => {
      await open();
      await page.evaluate(async () => {
        const { api, ApiError } = await import('/src/api.ts');
        const save = api.updateAccount;
        window.__saveCalls = 0;
        api.updateAccount = async (key, input) => {
          window.__saveCalls++;
          if (window.__saveCalls === 1) {
            await new Promise(resolve => { window.__finishSave = resolve; });
            throw new ApiError('save_failed');
          }
          return save(key, input);
        };
      });
      await page.click('#accounts > .card:first-child [data-act="menu"]');
      await page.click('aria/Edit');
      await page.waitForSelector('.modal [name="description"]');
      await page.$eval('.modal [name="description"]', input => { input.value = "Committed only once"; });
      await page.click('.modal [data-value="save"]');
      await page.waitForFunction(() => window.__saveCalls === 1);
      await page.keyboard.press("Enter");
      await page.keyboard.press("Escape");
      assert.notEqual(await page.$('.modal'), null);
      assert.equal(await page.evaluate(() => window.__saveCalls), 1);
      await page.evaluate(() => window.__finishSave());
      await page.waitForFunction(() => !document.querySelector('.modal [data-value="save"]').disabled);
      assert.notEqual(
        await page.$eval('#accounts > .card:first-child', card => card.querySelector('.chip-note')?.dataset.tooltip ?? ""),
        "Committed only once",
      );
      assert.match(await text('.modal .form-error[role="alert"]'), /Couldn.t save/);
      assert.equal(await page.$('.toast-error'), null);
      await page.click('.modal [data-value="save"]');
      await page.waitForSelector('.modal', { hidden: true });
      assert.equal(await page.evaluate(() => window.__saveCalls), 2);
      assert.equal(
        await page.$eval('#accounts > .card:first-child .chip-note', el => el.dataset.tooltip),
        "Committed only once",
      );
    });
    assert.deepEqual(errors, []);
  } finally {
    await demo.close();
  }
});
