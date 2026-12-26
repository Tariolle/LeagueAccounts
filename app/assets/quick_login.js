// League Accounts: the saved accounts on the Riot Client's own sign-in screen.
// Runs only inside the Riot window that the app started. It knows names and ranks, never a
// password: it answers which account was picked, and the app then fills in Riot's form.
(() => {
@@WHEEL@@
  const FORM = '.login-form[data-testid="login-form"]';
  // Riot's own colors and font, so that its themes apply here too.
  const CSS = `
.login-form[data-la] { position: relative; }
.login-form[data-la="list"]:not([data-logging-in="true"]) > .interstitial { display: none; }
.login-form[data-logging-in="true"] > .la-quick { display: none; }
.la-quick { display: flex; flex-direction: column; color: var(--rcds-color-text-primary); }
[data-la="form"] > .la-quick { position: absolute; right: 0; bottom: 20px; left: 0; }
[data-la="form"] .la-title, [data-la="form"] .la-list, [data-la="form"] .la-note { display: none; }
[data-text-direction="dir-rtl"] .la-quick { direction: rtl; }
.la-title { margin: 72px 0 24px; font-size: 24px; font-weight: 700; line-height: 1.25; text-align: center; }
.login-sidebar[data-qrcode-tab="true"] .la-title { display: none; }
.login-sidebar[data-qrcode-tab="true"] .la-list { margin-top: 16px; }
.la-list { display: flex; flex-direction: column; gap: 6px; }
.la-row { display: flex; align-items: center; gap: 12px; box-sizing: border-box; flex: none; width: 100%; height: 44px; padding: 0 14px; border: 2px solid transparent; border-radius: 8px; background: var(--rcds-color-text-input-background-resting); color: inherit; font: inherit; font-size: 14px; text-align: start; cursor: pointer; transition: background-color 0.12s; }
.la-row:hover { background: var(--rcds-color-text-input-background-hover); }
.la-row:focus-visible, .la-other:focus-visible { outline: 0; border-color: var(--rcds-color-text-input-border-active); }
.la-row[disabled] { opacity: 0.5; pointer-events: none; }
.la-crest { flex: none; width: 24px; height: 24px; object-fit: contain; pointer-events: none; }
.la-name { flex: 1; min-width: 0; overflow: hidden; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.la-rank { flex: none; color: var(--rcds-color-text-secondary); font-size: 12px; white-space: nowrap; }
.la-wheel { position: relative; display: block; height: 252px; overflow: hidden; perspective: 700px; -webkit-mask-image: linear-gradient(transparent, #000 24%, #000 76%, transparent); mask-image: linear-gradient(transparent, #000 24%, #000 76%, transparent); touch-action: none; }
.la-wheel::before { content: ""; position: absolute; inset: calc(50% - 22px) 0 auto; height: 44px; border-radius: 8px; background: var(--rcds-color-text-input-background-hover); }
.la-wheel .la-row { position: absolute; top: calc(50% - 22px); left: 0; background: none; transition: none; user-select: none; }
.la-note { margin: 16px 0 0; color: var(--rcds-color-error-detail); font-size: 13px; line-height: 1.4; text-align: center; }
.la-note:empty { display: none; }
.la-other { align-self: center; margin-top: 16px; padding: 4px 8px; border: 2px solid transparent; border-radius: 6px; background: none; color: var(--rcds-color-text-secondary); font: inherit; font-size: 13px; cursor: pointer; }
.la-other:hover { color: var(--rcds-color-text-primary); }
[data-la="form"] .la-other { margin-top: 0; }
`;

  const element = (tag, className, text = "") => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.textContent = text;
    return node;
  };

  const root = element("div", "la-quick");
  const title = element("div", "la-title");
  const note = element("div", "la-note");
  const other = element("button", "la-other");
  note.setAttribute("role", "alert");
  other.type = "button";
  let list = element("div", "la-list");
  root.append(title, list, note, other);

  let view = "list";
  let data = null;
  /** The rows by account, in the order they are in, and which one a wheel is at. */
  let rows = new Map();
  let middle = null;
  let picked = "";

  const form = () => document.querySelector(FORM);

  /** Riot draws its form again after another tab, a check or a failure: the list comes back too. */
  function attach() {
    const place = form();
    if (!place || !data) return;
    if (root.parentElement !== place) place.append(root);
    if (place.dataset.la !== view) place.dataset.la = view;
  }

  function turn(next) {
    view = next;
    other.textContent = view === "list" ? data.labels.other : data.labels.title;
    attach();
  }

  function lock(locked) {
    for (const row of rows.values()) row.disabled = locked;
    other.disabled = locked;
  }

  function pick(id) {
    if (picked) return;
    picked = id;
    note.textContent = "";
    lock(true);
  }

  function fill(row, account) {
    const [crest, name, rank] = row.children;
    crest.src = data.crests[account.tier] ?? data.crests.unranked;
    name.textContent = account.name;
    rank.textContent = account.rank;
  }

  function build() {
    const at = middle && [...rows.keys()][middle()];
    const focused = [...rows].find(([, row]) => row === document.activeElement)?.[0];
    rows = new Map(data.accounts.map(({ id }) => {
      const row = element("button", "la-row");
      row.type = "button";
      const crest = element("img", "la-crest");
      crest.alt = "";
      row.append(crest, element("span", "la-name"), element("span", "la-rank"));
      row.addEventListener("click", () => pick(id));
      return [id, row];
    }));
    const old = list;
    list = element("div", "la-list");
    list.append(...rows.values());
    middle = null;
    if (rows.size > MANY) {
      list.classList.add("la-wheel");
      // Rows are this far apart in the middle: the one that is dragged stays under the pointer.
      middle = wheel(list, { radius: 132, row: 54, start: Math.max([...rows.keys()].indexOf(at), 0) });
    }
    old.replaceWith(list);
    rows.get(focused)?.focus({ preventScroll: true });
  }

  other.addEventListener("click", () => {
    turn(view === "list" ? "form" : "list");
    if (view === "form") form()?.querySelector('input[name="username"]')?.focus();
  });

  document.head.append(element("style", "", CSS));
  setInterval(attach, 100);

  globalThis.__leagueAccountsQuick = {
    /** Shows these accounts, or puts newer ones in their place. */
    show(next) {
      data = next;
      title.textContent = data.labels.title;
      // With the same accounts every row stays where it is, under a pointer that is about to click.
      if (data.accounts.length !== rows.size || data.accounts.some(({ id }) => !rows.has(id))) build();
      for (const account of data.accounts) fill(rows.get(account.id), account);
      if (picked) lock(true);
      turn(view);
      return true;
    },
    /** The account picked, until the sign-in begins or fails. */
    picked: () => picked,
    /** From here, Riot's own form shows how the sign-in goes. */
    begin() {
      turn("form");
      other.style.visibility = "hidden";
      return true;
    },
    /** Back to the list, with the reason. */
    fail(text) {
      picked = "";
      note.textContent = text;
      other.style.visibility = "";
      lock(false);
      turn("list");
      return true;
    },
  };
  return true;
})()
