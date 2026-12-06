import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { constants, runInNewContext } from "node:vm";

const source = await readFile(new URL("../src/riot_renderer.js", import.meta.url), "utf8");
let sequence = 0;

// Riot's renderer either exports getBinding itself (older clients) or imports
// it from a shared chunk under a minified name (since December 2026).
function bundle(layout, key) {
  const module = `export const bind = () => globalThis[${JSON.stringify(key)}];`;
  const url = `data:text/javascript,${encodeURIComponent(module)}`;
  if (layout === "exported") return { script: `${url} // /renderer.js`, source: "export { getBinding as bind }" };
  if (layout === "missing") return { script: `${url} // /renderer.js`, source: `import{a as createStore}from"${url}";` };
  // The chunk URL is absolute here because a data: script cannot resolve relative paths.
  return {
    script: "data:text/javascript,// /renderer.js",
    source: `import{a as createStore,b as require_react}from"data:text/javascript,"; `
      + `import{_ as require_lodash,f as clearBinding,bind as getBinding,t as require_jsx_runtime}from"${url}";`,
  };
}

async function form(t, response, layout = "exported", expected = true) {
  const fields = Object.fromEntries(["username", "password"].map(name => {
    const input = { value: "", disabled: false };
    input.__reactProps$test = {
      value: "",
      onChange: () => { input.__reactProps$test.value = input.value; },
    };
    return [name, input];
  }));
  const binding = { post: async () => response };
  // The production dynamic import resolves a module exporting getBinding.
  // Give each fixture its own module and remove its dummy binding afterward.
  const key = `leagueaccounts-renderer-test-${++sequence}`;
  globalThis[key] = binding;
  t.after(() => { delete globalThis[key]; });
  const { script, source: rendererSource } = bundle(layout, key);
  let error = false;
  let captcha = false;
  const context = {
    navigator: { webdriver: false },
    window: { riotInvoke() {} },
    setTimeout,
    URL,
    fetch: async () => ({ text: async () => rendererSource }),
    getComputedStyle: () => ({ visibility: "visible", opacity: "1" }),
    document: {
      scripts: [{ src: script }],
      querySelector(selector) {
        const name = selector.match(/^input\[name="(.*)"\]$/)?.[1];
        if (name) return fields[name];
        if (selector === '[data-testid="login-form"]') return { dataset: { loggingIn: "false" } };
        if (selector === '[data-testid="login-form-error-tooltip"]') return error ? {} : null;
        if (selector === '[aria-label="hcaptcha challenge"]') {
          return captcha ? { getBoundingClientRect: () => ({ width: 100 }) } : null;
        }
        return null;
      },
    },
  };
  runInNewContext(source, context, {
    importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  });
  const login = context.__leagueAccountsLogin;
  assert.equal(await login.fill("dummy-user", "dummy-password"), expected);
  if (expected !== true) return null;
  await binding.post("/rso-authenticator/v1/authentication/riot-identity/complete", {
    username: "dummy-user", password: "dummy-password",
  });
  return {
    status: () => login.status(),
    reject() { fields.password.value = ""; error = true; },
    showCaptcha() { captcha = true; },
  };
}

test("MFA followed by a reset login form reports rejection immediately", async t => {
  const login = await form(t, { type: "multifactor" });
  assert.equal(login.status(), "verification");
  login.reject();
  assert.equal(login.status(), "rejected");
});

test("terminal authentication errors are not hidden by a visible challenge", async t => {
  for (const [error, expected] of [
    ["captcha_invalid", "captcha_rejected"],
    ["rate_limited", "rate_limited"],
    ["auth_failure", "rejected"],
  ]) {
    const login = await form(t, { error });
    login.showCaptcha();
    login.reject();
    assert.equal(login.status(), expected);
  }
});

test("the binding is found when renderer.js imports it from a chunk", async t => {
  const login = await form(t, { type: "success" }, "imported");
  assert.equal(login.status(), "success");
});

test("a renderer without a recognizable binding reports a fixed code", async t => {
  await form(t, {}, "missing", "binding_missing");
});

test("pending CAPTCHA and successful authentication retain their states", async t => {
  const pending = await form(t, {});
  assert.equal(pending.status(), "pending");
  pending.showCaptcha();
  assert.equal(pending.status(), "verification");
  const success = await form(t, { type: "success" });
  assert.equal(success.status(), "success");
});
