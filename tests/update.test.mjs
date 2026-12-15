import test from "node:test";
import assert from "node:assert/strict";
import { demoBrowser, demoPage } from "../scripts/demo-browser.mjs";

// The browser mock simulates the backend: `?scene=update` offers an update at
// launch, `?scene=update-manual` one the app can't install, `?scene=restart`
// one already installed.
test("updates: offer, install on request, restart on request", { timeout: 120000 }, async t => {
  const demo = await demoBrowser();
  const errors = [];
  const watch = page => {
    page.on("pageerror", error => errors.push(error.message));
    // Watched from navigation on, so the browser's own favicon request is seen too.
    page.on("response", response => {
      if (response.status() >= 400 && !response.url().endsWith("/favicon.ico")) errors.push(`${response.status()} ${response.url()}`);
    });
    return page;
  };
  async function launch(scene, lang = "en") {
    const page = watch(await demo.browser.newPage());
    await page.setViewport({ width: 1440, height: 810, deviceScaleFactor: 1 });
    await page.evaluateOnNewDocument(code => {
      localStorage.clear();
      localStorage.setItem("leagueaccounts.dev.lang", code);
    }, lang);
    await page.goto(`${demo.base}?scene=${scene}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("body.ready #accounts > .card");
    return page;
  }
  const bannerText = page => page.$eval(".update-banner", el => el.textContent.replace(/\s+/g, " ").trim());
  const progress = page => page.$eval(".update-banner .update-meter", el => Number(el.getAttribute("aria-valuenow")));
  try {
    await t.test("an update found at launch is offered; Install downloads it, Restart to update restarts", async () => {
      const page = await launch("update");
      try {
        await page.waitForSelector('.update-banner [data-update="install"]');
        assert.match(await bannerText(page), /Update available Version 3\.1\.0 is available\. Install/);
        await page.click('.update-banner [data-update="install"]');
        await page.waitForSelector(".update-banner[data-update-progress]");
        assert.match(await bannerText(page), /Downloading version 3\.1\.0/);
        const first = await progress(page);
        await page.waitForFunction(start => Number(document.querySelector(".update-banner .update-meter").getAttribute("aria-valuenow")) > start, {}, first);
        assert.match(await page.$eval(".update-progress-detail", el => el.textContent), /^\d+\.\d \/ 14\.0 MB$/);
        await page.waitForSelector('.update-banner [data-update="restart"]', { timeout: 15000 });
        assert.match(await bannerText(page), /Update ready Restart to use version 3\.1\.0, or it starts the next time you open League Accounts\. Restart to update/);
        // Installed, but nothing restarts until asked.
        await new Promise(resolve => setTimeout(resolve, 1500));
        assert.equal(new URL(page.url()).searchParams.get("scene"), "update");
        await Promise.all([
          page.waitForNavigation({ timeout: 5000 }),
          page.click('.update-banner [data-update="restart"]'),
        ]);
        // The new version starts like a fresh launch, without the demo scene.
        assert.equal(new URL(page.url()).search, "");
      } finally {
        await page.close();
      }
    });

    await t.test("closing the offer hides it; Settings › Check now offers it again", async () => {
      const page = await launch("update");
      try {
        await page.waitForSelector('.update-banner [data-update="install"]');
        await page.click('.update-banner [data-update="close"]');
        await page.waitForSelector(".update-banner", { hidden: true });
        await page.click('[data-action="settings"]');
        await page.waitForSelector(".modal [data-check-update]");
        await page.click(".modal [data-check-update]");
        await page.waitForFunction(() => /Version 3\.1\.0 is available/.test(document.querySelector(".update-result").textContent));
        await page.waitForSelector('.update-banner [data-update="install"]');
      } finally {
        await page.close();
      }
    });

    await t.test("an installed update waits for Restart to update, or for the next launch", async () => {
      const page = await launch("restart");
      try {
        await page.waitForSelector('.update-banner [data-update="restart"]');
        await new Promise(resolve => setTimeout(resolve, 1500));
        assert.equal(new URL(page.url()).searchParams.get("scene"), "restart");
        await page.click('.update-banner [data-update="close"]');
        await page.waitForSelector(".update-banner", { hidden: true });
      } finally {
        await page.close();
      }
    });

    await t.test("a release the app can't install links to its page", async () => {
      const page = await launch("update-manual");
      try {
        await page.waitForSelector('.update-banner [data-update="open"]');
        assert.match(await bannerText(page), /Update available Version 3\.1\.0 is ready to download\. Download/);
        assert.equal(await page.$('.update-banner [data-update="install"]'), null);
      } finally {
        await page.close();
      }
    });

    await t.test("Settings › Check now offers an update even with launch checks off", async () => {
      const page = watch(await demoPage(demo.browser, demo.base, "settings"));
      try {
        await page.waitForSelector('.modal [name="autoUpdate"]');
        const row = await page.$eval('.modal [name="autoUpdate"]', el => ({ checked: el.checked, text: el.closest(".toggle-row").textContent }));
        assert.equal(row.checked, true);
        assert.match(row.text, /Check for updates[\s\S]*It downloads only if you choose Install/);
        await page.click('.modal [name="autoUpdate"] + .switch');
        await page.click('.modal [data-value="save"]');
        await page.waitForSelector(".modal", { hidden: true });
        await page.click('[data-action="settings"]');
        await page.waitForSelector('.modal [name="autoUpdate"]');
        assert.equal(await page.$eval('.modal [name="autoUpdate"]', el => el.checked), false);
        await page.click(".modal [data-check-update]");
        await page.waitForFunction(() => /Version 3\.1\.0 is available/.test(document.querySelector(".update-result").textContent));
        await page.waitForSelector('.update-banner [data-update="install"]');
      } finally {
        await page.close();
      }
    });

    // A long button label squeezed the text into a one-word column: the French
    // "ready" banner was 448px tall with 39px of text.
    await t.test("a long button label moves below the text instead of squeezing it", async () => {
      for (const lang of ["fr", "tr", "de", "es", "pt", "en"]) {
        const page = await launch("restart", lang);
        try {
          await page.waitForSelector('.update-banner [data-update="restart"]');
          const box = await page.$eval(".update-banner", banner => {
            const body = banner.querySelector(".update-body").getBoundingClientRect();
            const button = banner.querySelector('[data-update="restart"]').getBoundingClientRect();
            return { body: body.width, height: banner.getBoundingClientRect().height, inside: button.right <= banner.getBoundingClientRect().right };
          });
          assert.ok(box.body >= 160, `${lang}: text is ${box.body}px wide`);
          assert.ok(box.height <= 160, `${lang}: banner is ${box.height}px tall`);
          assert.ok(box.inside, `${lang}: button overflows the banner`);
        } finally {
          await page.close();
        }
      }
    });

    // "zhTw" is not a BCP-47 tag: handed to Intl it threw, which broke both
    // the download size and the Settings page (#61).
    await t.test("Traditional Chinese can download an update and open Settings", async () => {
      const page = await launch("update", "zhTw");
      try {
        await page.waitForSelector('.update-banner [data-update="install"]');
        await page.click('.update-banner [data-update="install"]');
        await page.waitForSelector(".update-banner[data-update-progress]");
        await page.waitForFunction(() => /\d\.\d \/ 14\.0 MB/.test(document.querySelector(".update-progress-detail").textContent));
        await page.click('[data-action="settings"]');
        await page.waitForSelector('.modal [name="autoUpdate"]');
      } finally {
        await page.close();
      }
    });

    assert.deepEqual(errors, []);
  } finally {
    await demo.close();
  }
});
