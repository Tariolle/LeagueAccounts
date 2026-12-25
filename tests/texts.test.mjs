// The interface's texts: every one the code names exists, and the bundled fonts can write them.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const app = join(import.meta.dirname, "../app");
const texts = (code) => JSON.parse(readFileSync(join(app, `assets/lang/${code}.json`), "utf8"));
const languages = readdirSync(join(app, "assets/lang")).map((file) => file.replace(".json", ""));

test("every text the code names exists in every language", () => {
  const english = texts("en");
  const families = new Set(Object.keys(english).map((key) => key.split(".")[0]));
  const missing = new Set();
  for (const file of readdirSync(join(app, "src"), { recursive: true })) {
    if (!file.endsWith(".blood") || file.endsWith("_tests.blood") || file.startsWith("tools")) continue;
    const code = readFileSync(join(app, "src", file), "utf8").split(/^test "/m)[0];
    // Every quoted word that looks like a key, except the address of a Riot server.
    for (const [, key] of code.matchAll(/"([a-z]+\.[A-Za-z]+(?:\.[A-Za-z]+)*)"/g)) {
      if (!key.endsWith(".zing.vn") && families.has(key.split(".")[0]) && !(key in english)) missing.add(`${file}: ${key}`);
    }
    for (const [, key] of code.matchAll(/say(?:_with)?\("([^"$]+)"/g)) if (!(key in english)) missing.add(`${file}: ${key}`);
  }
  assert.deepEqual([...missing], []);
  for (const code of languages) {
    assert.deepEqual(Object.keys(english).filter((key) => !(key in texts(code))), [], code);
  }
});

/** The characters a font file has, from the table that maps them to its glyphs. */
function characters(file) {
  const font = readFileSync(join(app, "assets/fonts", file));
  const found = new Set();
  let cmap = 0;
  for (let i = 0; i < font.readUInt16BE(4); i++) {
    if (font.toString("latin1", 12 + i * 16, 16 + i * 16) === "cmap") cmap = font.readUInt32BE(20 + i * 16);
  }
  for (let i = 0; i < font.readUInt16BE(cmap + 2); i++) {
    const at = cmap + font.readUInt32BE(cmap + 8 + i * 8);
    if (font.readUInt16BE(at) === 4) {
      const size = font.readUInt16BE(at + 6);
      for (let s = 0; s < size; s += 2) {
        const [end, start] = [font.readUInt16BE(at + 14 + s), font.readUInt16BE(at + 16 + size + s)];
        for (let c = start; c <= end && c < 0xffff; c++) found.add(c);
      }
    } else if (font.readUInt16BE(at) === 12) {
      for (let g = 0; g < font.readUInt32BE(at + 12); g++) {
        const group = at + 16 + g * 12;
        for (let c = font.readUInt32BE(group); c <= font.readUInt32BE(group + 4); c++) found.add(c);
      }
    }
  }
  return found;
}

test("the Chinese fonts have every character of the Chinese texts and dates", () => {
  const needed = new Set([..."年月日上午下午", ...Object.values(texts("zh")).join(""), ...Object.values(texts("zhTw")).join("")]);
  for (const file of ["lxgw-wenkai-medium.ttf", "noto-sans-sc-regular.otf", "noto-sans-sc-bold.otf"]) {
    const has = characters(file);
    // Run app/scripts/chinese-fonts.py after changing a text.
    assert.deepEqual([...needed].filter((c) => c > "\x7e" && !has.has(c.codePointAt(0))), [], file);
  }
});
