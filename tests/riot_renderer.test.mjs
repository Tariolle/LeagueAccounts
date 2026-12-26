import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { constants, runInNewContext } from "node:vm";

const source = await readFile(new URL("../app/assets/riot_renderer.js", import.meta.url), "utf8");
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

async function form(t, response, layout = "exported", expected = true, autoSubmit = true, stay = false) {
  const fields = Object.fromEntries(["username", "password"].map(name => {
    const input = { value: "", disabled: false };
    input.__reactProps$test = {
      value: "",
      onChange: () => { input.__reactProps$test.value = input.value; },
    };
    return [name, input];
  }));
  const binding = { post: async () => {
    if (response instanceof Error) throw response;
    return response;
  } };
  // The production dynamic import resolves a module exporting getBinding.
  // Give each fixture its own module and remove its dummy binding afterward.
  const key = `leagueaccounts-renderer-test-${++sequence}`;
  globalThis[key] = binding;
  t.after(() => { delete globalThis[key]; });
  const { script, source: rendererSource } = bundle(layout, key);
  const windowActions = [];
  let tooltip = null;
  let captcha = false;
  let captchaWrapper = null;
  const context = {
    navigator: { webdriver: false },
    window: { riotInvoke: ({ request }) => windowActions.push(JSON.parse(request).name) },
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
        if (selector === '[data-testid="login-form-error-tooltip"]') return tooltip;
        if (selector === '[data-testid="hcaptcha-wrapper"]') return captchaWrapper;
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
  assert.equal(await login.fill("dummy-user", "dummy-password", stay), expected);
  if (expected !== true) return null;
  const submit = () => binding.post("/rso-authenticator/v1/authentication/riot-identity/complete", {
    username: "dummy-user", password: "dummy-password",
  });
  if (response instanceof Error) await assert.rejects(submit(), error => error === response);
  else if (autoSubmit) await submit();
  return {
    submit,
    windowActions,
    post: (username, password) => binding.post("/rso-authenticator/v1/authentication/riot-identity/complete", { username, password }),
    release: () => login.release(),
    ready: () => login.ready(),
    status: () => login.status(),
    reject(visible = true, errorId = null) {
      fields.password.value = "";
      tooltip = {
        checkVisibility: () => visible,
        ...(errorId ? { __reactProps$test: { children: { props: { id: errorId } } } } : {}),
      };
    },
    mountCaptcha({ apiReady = false, rendered = false } = {}) {
      context.window.hcaptcha = apiReady ? { execute() {} } : undefined;
      captchaWrapper = {
        querySelector: selector => (selector === "iframe" && rendered ? {} : null),
      };
    },
    showCaptcha() { captcha = true; },
  };
}

test("MFA followed by a reset login form reports rejection immediately", async t => {
  const login = await form(t, { type: "multifactor" });
  assert.equal(login.status(), "verification");
  login.reject();
  assert.equal(login.status(), "form_error_after_mfa");
});

test("form errors distinguish an unknown response from a prior success", async t => {
  for (const [response, expected] of [[{}, "form_error_after_response"], [{ type: "success" }, "form_error_after_success"]]) {
    const login = await form(t, response);
    login.reject();
    assert.equal(login.status(), expected);
  }
});

test("only visible form errors outside an active request stop login", async t => {
  const login = await form(t, { type: "success" }, "imported", true, false);
  login.reject(false);
  assert.equal(login.status(), "pending");
  login.reject(true, "captcha.hCaptchaError.error");
  assert.equal(login.status(), "captcha_error");
  login.reject(true, "captcha.hCaptchaError.expired");
  assert.equal(login.status(), "captcha_expired");
  login.reject(true, "error.loginUnknown");
  assert.equal(login.status(), "login_unknown_before_request");
  login.reject(true, "private.detail");
  assert.equal(login.status(), "form_error_before_request");
  const request = login.submit();
  assert.equal(login.status(), "pending");
  login.reject(false);
  await request;
  assert.equal(login.status(), "success");
});

test("ready waits until a mounted hCaptcha widget has loaded and rendered", async t => {
  const login = await form(t, { type: "success" }, "imported", true, false);
  assert.equal(login.ready(), true);
  login.mountCaptcha({ apiReady: false, rendered: false });
  assert.equal(login.ready(), false);
  login.mountCaptcha({ apiReady: true, rendered: false });
  assert.equal(login.ready(), false);
  login.mountCaptcha({ apiReady: false, rendered: true });
  assert.equal(login.ready(), false);
  login.mountCaptcha({ apiReady: true, rendered: true });
  assert.equal(login.ready(), true);
});

test("request exceptions expose only fixed categories", async t => {
  const timeout = Object.assign(new Error("private detail"), { name: "TimeoutError" });
  for (const [error, expected] of [[timeout, "request_timeout"], [new Error("private detail"), "request_exception"]]) {
    const login = await form(t, error, "imported");
    login.reject();
    assert.equal(login.status(), expected);
  }
});

test("terminal authentication errors are not hidden by a visible challenge", async t => {
  for (const [error, expected] of [
    ["captcha_invalid", "captcha_rejected"],
    ["rate_limited", "rate_limited"],
    ["auth_failure", "auth_failure"],
    ["invalid_request", "invalid_request"],
    ["SERVICE_UNAVAILABLE", "service_unavailable"],
    ["private detail", "other_error"],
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

test("the window is minimized unless the account was picked in it", async t => {
  const usual = await form(t, { type: "success" });
  assert.deepEqual(usual.windowActions, ["Window.Minimize"]);
  const picked = await form(t, { type: "success" }, "imported", true, true, true);
  assert.deepEqual(picked.windowActions, []);
});

test("a released form takes another account and forgets the last failure", async t => {
  const login = await form(t, { type: "success" }, "imported", true, false);
  await assert.rejects(login.post("other-user", "other-password"), /login_target_changed/);
  assert.equal(login.status(), "changed");
  login.release();
  assert.equal(login.status(), "pending");
  assert.deepEqual(await login.post("other-user", "other-password"), { type: "success" });
  assert.equal(login.status(), "pending");
});
