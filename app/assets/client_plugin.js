// League Accounts: "Switch account" in the League client's own "Quit?" dialog.
// A Pengu Loader plugin, written and removed by League Accounts. It never sees
// a password: it shows names, and asks the app to do the switch.
const TOKEN = "@@TOKEN@@";
const PORTS = [@@PORTS@@];
// Loaded by the Pengu Loader core that League Accounts brought along, only for this.
const OWN = @@OWN@@;
const DIALOG = ".app-controls-exit-dialog";

@@WHEEL@@
let base = null;

async function ask(path, body = "") {
  for (const url of base ? [base] : PORTS.map((port) => `http://127.0.0.1:${port}`)) {
    let response;
    try {
      response = await fetch(url + path, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "text/plain" },
        body,
      });
    } catch {
      continue;
    }
    if (response.status === 401 || response.status === 404) continue;
    base = url;
    return { status: response.status, data: await response.json().catch(() => null) };
  }
  base = null;
  return null;
}

async function username() {
  try {
    const response = await fetch("/lol-login/v1/session");
    return response.ok ? String((await response.json()).username ?? "") : "";
  } catch {
    return "";
  }
}

const CSS = `
.la-switch { display: flex; flex-direction: column; align-items: center; padding: 0 20px 38px; }
.la-list { width: 100%; max-height: 0; opacity: 0; visibility: hidden; overflow-y: auto; transition: max-height 0.22s ease-out, margin-top 0.22s ease-out, opacity 0.18s, visibility 0s 0.22s; }
.la-open .la-list { max-height: 216px; margin-top: 14px; opacity: 1; visibility: visible; transition-delay: 0s; }
.la-wheel { position: relative; overflow: hidden; perspective: 600px; -webkit-mask-image: linear-gradient(transparent, #000 22%, #000 78%, transparent); mask-image: linear-gradient(transparent, #000 22%, #000 78%, transparent); touch-action: none; }
.la-open .la-wheel { height: 184px; }
.la-wheel::before { content: ""; position: absolute; inset: calc(50% - 18px) 0 auto; height: 34px; border: solid #785a28; border-width: 1px 0; background: linear-gradient(90deg, transparent, rgba(200, 170, 110, 0.12), transparent); }
.la-wheel .la-row { position: absolute; top: calc(50% - 18px); left: 0; border-top-color: transparent; user-select: none; }
.la-row { display: flex; align-items: center; gap: 10px; box-sizing: border-box; width: 100%; height: 36px; padding: 0 12px; border: 0; border-top: 1px solid #1e2328; background: none; color: #cdbe91; font: 13px var(--font-body); text-align: left; cursor: pointer; }
.la-row:hover, .la-row:focus-visible { outline: 0; background: linear-gradient(90deg, #1e2328, rgba(30, 35, 40, 0.4)); color: #f0e6d2; }
.la-wheel .la-row:hover, .la-wheel .la-row:focus-visible { background: none; }
.la-row[disabled] { opacity: 0.5; pointer-events: none; }
.la-crest { flex: none; width: 22px; height: 22px; object-fit: contain; }
.la-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.la-rank { color: #a09b8c; font-size: 12px; white-space: nowrap; }
.la-message { margin: 12px 0 0; color: #a09b8c; font: 12px/1.35 var(--font-body); text-align: center; }
@media (prefers-reduced-motion: reduce) { .la-list { transition: none; } }
`;

// While the client starts, that core shows Rose's name and picture over the client's own. As this
// is not Rose, but its library at work for League Accounts, the client's own screen is put back.
// Done at once, and not in load(): the screen is gone by then.
if (OWN) {
  const own = document.createElement("style");
  own.textContent = `
html body div[id^="index_loading_div"]::before, html body div[id^="index_loading_div"]::after { display: none; }
html body div[id^="index_loading_div"] > img { display: revert; }
`;
  document.documentElement.append(own);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** The client's own small rank crest. */
function crest(tier) {
  const image = element("img", "la-crest");
  image.alt = "";
  image.addEventListener("error", () => { image.style.visibility = "hidden"; });
  image.src = `/fe/lol-static-assets/ranked-mini-crests/${/^[a-z]+$/.test(tier) ? tier : "unranked"}.svg`;
  return image;
}

// Kept ready, so that the button opens with the dialog instead of after it.
let latest = null;

async function refresh() {
  const answer = await ask("/accounts", await username());
  latest = answer?.status === 200 && answer.data.accounts.length ? answer.data : null;
  return latest;
}

function extend(content) {
  const root = element("div", "la-switch");
  // The client's own button element, so it looks and sounds like the others.
  const button = element("lol-uikit-flat-button");
  let list = element("div", "la-list");
  const message = element("p", "la-message");
  message.hidden = true;
  root.append(button, list, message);
  // The dialog handles Enter and clicks itself.
  for (const type of ["click", "keydown", "mousedown", "mouseup"]) root.addEventListener(type, (event) => event.stopPropagation());
  button.addEventListener("click", () => root.classList.toggle("la-open"));

  let shown = "";
  function show(data) {
    if (!data) return root.remove();
    const next = JSON.stringify(data);
    // Drawing the same list again could swallow a click.
    if (next === shown) return;
    shown = next;
    button.textContent = data.labels.switch;
    // A new element: the wheel's listeners go with the old one.
    const old = list;
    list = element("div", "la-list");
    list.append(...data.accounts.map((account) => {
      const row = element("button", "la-row");
      row.type = "button";
      row.append(crest(account.tier), element("span", "la-name", account.name), element("span", "la-rank", account.rank));
      row.addEventListener("click", () => void change(account.id, data.labels));
      return row;
    }));
    if (data.accounts.length > MANY) {
      list.classList.add("la-wheel");
      wheel(list);
    }
    old.replaceWith(list);
    if (!root.isConnected) content.append(root);
  }

  async function change(id, labels) {
    const lock = (locked) => { for (const row of list.children) row.disabled = locked; };
    lock(true);
    message.hidden = true;
    const result = await ask("/switch", id);
    // The app now closes this client, unless it asks the user to confirm first.
    if (result?.status === 200) {
      if (result.data?.confirm) lock(false);
      else setTimeout(() => lock(false), 5000);
      return;
    }
    message.textContent = labels[result?.data?.error] ?? labels.failed;
    message.hidden = false;
    lock(false);
  }

  if (latest) show(latest);
  void refresh().then((data) => { if (content.isConnected) show(data); });
}

export function load() {
  // Then its welcome window and command bar are of no use here.
  const style = element("style", "", OWN ? `${CSS}#pengu-root { display: none; }` : CSS);
  document.head.append(style);
  const seen = new WeakSet();
  const look = () => {
    for (const block of document.querySelectorAll(DIALOG)) {
      if (seen.has(block)) continue;
      seen.add(block);
      const content = block.closest(".dialog-content") ?? block.parentElement;
      if (content) extend(content);
    }
  };
  new MutationObserver(look).observe(document.documentElement, { childList: true, subtree: true });
  look();
  // Also tells the app that this client has the button, so it does not add its own.
  void refresh();
  setInterval(() => void refresh(), 30000);
}
