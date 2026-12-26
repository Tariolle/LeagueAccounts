// Runs only inside the owned Riot renderer. Never return credentials or tokens.
(() => {
  const state = { result: "pending", request: "idle" };
  const field = name => document.querySelector(`input[name="${name}"]`);
  const props = input => input?.[Object.keys(input).find(k => k.startsWith("__reactProps$"))];
  let release = () => {};
  const windowAction = name => window.riotInvoke({ request: JSON.stringify({ name, params: [] }) });
  // Riot mounts the login form as soon as riot-identity/start answers, while
  // hCaptcha's api.js is still downloading. Submitting before hCaptcha renders
  // causes Riot's executeChallenge() to resolve to undefined and throw before
  // riot-identity/complete is ever requested.
  const captchaReady = () => {
    const wrapper = document.querySelector('[data-testid="hcaptcha-wrapper"]');
    if (!wrapper) return true;
    return typeof window.hcaptcha?.execute === "function" && !!wrapper.querySelector("iframe");
  };
  // Riot's data binding module and the export name of its getBinding(),
  // or a fixed failure code.
  const bindingModule = async () => {
    const script = [...document.scripts].find(s => new URL(s.src || location.href).pathname.endsWith("/renderer.js"));
    if (!script) return "script_missing";
    const source = await (await fetch(script.src)).text();
    // Older clients bundled it into renderer.js and exported it at the end.
    const exported = source.slice(-30000).match(/getBinding as ([\w$]+)/)?.[1];
    if (exported) return [script.src, exported];
    // Since December 2026 renderer.js imports it from a shared chunk. The
    // same URL yields the page's own module instance, hence its live binding.
    for (const [, names, from] of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
      for (const specifier of names.split(",")) {
        const [imported, local = imported] = specifier.trim().split(/\s+as\s+/);
        if (local === "getBinding") return [new URL(from, script.src).href, imported];
      }
    }
    return "binding_missing";
  };
  globalThis.__leagueAccountsLogin = {
    ready: () => !!field("username") && !!field("password")
      && document.querySelector('[data-testid="login-form"]')?.dataset.loggingIn === "false"
      && captchaReady(),
    // Returns true, or a fixed failure code that the app logs. Never page data.
    // `stay`: the account was picked in this very window, so it isn't minimized.
    async fill(username, password, stay = false) {
      if (navigator.webdriver) return "automation_detected";
      if (!this.ready()) return "form_not_ready";
      const found = await bindingModule();
      if (typeof found === "string") return found;
      const [url, exportName] = found;
      const module = await import(url);
      if (typeof module[exportName] !== "function") return "binding_invalid";
      const binding = module[exportName]();
      if (typeof binding?.post !== "function") return "binding_invalid";
      const original = binding.post;
      release = () => { password = ""; binding.post = original; };
      // Capture fixed response categories before Riot resets its auth session.
      // Recheck the actual submitted account as well as the visible field state.
      binding.post = async function(route, body, ...rest) {
        if (route !== "/rso-authenticator/v1/authentication/riot-identity/complete") return original.call(this, route, body, ...rest);
        try {
          if (body?.username !== username || body?.password !== password) {
            state.result = "changed";
            throw new Error("login_target_changed");
          }
          password = "";
          state.request = "sending";
          const result = await original.call(this, route, body, ...rest);
          state.request = "answered";
          const error = typeof result?.error === "string" ? result.error.toLowerCase() : "";
          state.result = error.includes("captcha") ? "captcha_rejected"
            : error.includes("rate") ? "rate_limited"
            : error === "auth_failure" ? "auth_failure"
            : error.includes("invalid_request") ? "invalid_request"
            : error === "service_unavailable" ? "service_unavailable"
            : error ? "other_error"
              : result?.type === "multifactor" ? "verification"
                : result?.type === "success" ? "success" : "pending";
          return result;
        } catch (error) {
          if (state.result === "pending") {
            state.result = error?.name === "TimeoutError" ? "request_timeout" : "request_exception";
          }
          throw error;
        } finally { release(); }
      };
      if (!stay) windowAction("Window.Minimize");
      for (const [name, value] of [["username", username], ["password", password]]) {
        const input = field(name);
        if (typeof props(input)?.onChange !== "function" || input.disabled) return "handlers_missing";
        input.value = value;
        props(input).onChange({ target: input, currentTarget: input });
      }
      await new Promise(resolve => setTimeout(resolve, 300));
      return [["username", username], ["password", password]].every(([name, value]) =>
        field(name)?.value === value && props(field(name))?.value === value) || "values_not_kept";
    },
    submit() {
      const form = field("password")?.form;
      if (!form) return false;
      form.requestSubmit();
      return true;
    },
    // After a failure the form is Riot's again, also for another account typed by hand.
    release() {
      release();
      state.result = "pending";
      state.request = "idle";
      return true;
    },
    status() {
      // The first auth response can request MFA, then the native UI can reset
      // after rejection or expiry. Current failures must override that snapshot.
      if (!["pending", "success", "verification"].includes(state.result)) return state.result;
      // The form can clear while the request is still in flight. A mounted
      // tooltip alone is not evidence that Riot displayed an error.
      const password = field("password");
      const tooltip = document.querySelector('[data-testid="login-form-error-tooltip"]');
      if (state.request !== "sending" && password?.value === ""
          && tooltip?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
        if (state.result === "success") return "form_error_after_success";
        if (state.result === "verification") return "form_error_after_mfa";
        if (state.request === "idle") {
          const id = props(tooltip)?.children?.props?.id;
          if (id === "captcha.hCaptchaError.error") return "captcha_error";
          if (id === "captcha.hCaptchaError.expired") return "captcha_expired";
          if (id === "error.loginUnknown") return "login_unknown_before_request";
          return "form_error_before_request";
        }
        return "form_error_after_response";
      }
      const overlay = document.querySelector('[aria-label="hcaptcha challenge"]');
      const captcha = !!overlay && overlay.getBoundingClientRect().width > 0
        && getComputedStyle(overlay).visibility !== "hidden" && getComputedStyle(overlay).opacity !== "0";
      if (captcha || state.result === "verification") return "verification";
      return state.result;
    },
    showVerification() { windowAction("Window.Restore"); windowAction("Window.Show"); },
  };
  return true;
})()
