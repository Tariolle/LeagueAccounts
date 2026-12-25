// League Accounts: "Switch account" in the League client's own "Quit?" dialog.
// A Pengu Loader plugin, written and removed by League Accounts. It never sees
// a password: it shows names, and asks the app to do the switch.
const TOKEN = "@@TOKEN@@";
const PORTS = [@@PORTS@@];
// Loaded by the Pengu Loader core that League Accounts brought along, only for this.
const OWN = @@OWN@@;
const DIALOG = ".app-controls-exit-dialog";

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
.la-list { width: 100%; max-height: 216px; margin-top: 14px; overflow-y: auto; border-top: 1px solid #1e2328; }
.la-row { display: flex; align-items: center; box-sizing: border-box; width: 100%; height: 36px; padding: 0 12px; border: 0; border-bottom: 1px solid #1e2328; background: none; color: #cdbe91; font: 13px var(--font-body); text-align: left; cursor: pointer; }
.la-row:hover, .la-row:focus-visible { outline: 0; background: linear-gradient(90deg, #1e2328, rgba(30, 35, 40, 0.4)); color: #f0e6d2; }
.la-row[disabled] { opacity: 0.5; pointer-events: none; }
.la-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.la-rank { margin-left: 10px; color: #a09b8c; font-size: 12px; white-space: nowrap; }
.la-message { margin: 12px 0 0; color: #a09b8c; font: 12px/1.35 var(--font-body); text-align: center; }
`;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

async function extend(content) {
  const answer = await ask("/accounts", await username());
  if (answer?.status !== 200 || !answer.data.accounts.length || !content.isConnected) return;
  const { accounts, labels } = answer.data;

  const root = element("div", "la-switch");
  // The client's own button element, so it looks and sounds like the others.
  const button = element("lol-uikit-flat-button", "", labels.switch);
  const list = element("div", "la-list");
  const message = element("p", "la-message");
  list.hidden = message.hidden = true;
  root.append(button, list, message);
  // The dialog handles Enter and clicks itself.
  for (const type of ["click", "keydown", "mousedown", "mouseup"]) root.addEventListener(type, (event) => event.stopPropagation());

  const rows = accounts.map((account) => {
    const row = element("button", "la-row");
    row.type = "button";
    row.append(element("span", "la-name", account.name), element("span", "la-rank", account.rank));
    row.addEventListener("click", () => void change(account.id));
    return row;
  });
  list.append(...rows);
  button.addEventListener("click", () => { list.hidden = !list.hidden; });

  async function change(id) {
    for (const row of rows) row.disabled = true;
    message.hidden = true;
    const result = await ask("/switch", id);
    // The app now closes this client. Anything else is explained here.
    if (result?.status === 200) return;
    message.textContent = labels[result?.data?.error] ?? labels.failed;
    message.hidden = false;
    for (const row of rows) row.disabled = false;
  }
  content.append(root);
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
      if (content) void extend(content);
    }
  };
  new MutationObserver(look).observe(document.documentElement, { childList: true, subtree: true });
  look();
  // Tells the app that this client has the button, so it does not add its own.
  const hello = () => void ask("/hello");
  hello();
  setInterval(hello, 30000);
}
