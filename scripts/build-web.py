"""Builds the local Blood + WebAssembly interactive demo into `target/web-demo/`.

Usage:
    python scripts/build-web.py [--test]
"""

import argparse
import base64
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
APP = ROOT / "app"
WEB = ROOT / "web"
OUT = ROOT / "target" / "web-demo"
UI_WEB_COMMIT = "41b020de0f8213cccfbd1d538d937ca0eb4b9c1a"  # Blood v0.0.24, matching app/package.lock
UI_WEB_CACHE = Path(tempfile.gettempdir()) / f"blood-ui-web-{UI_WEB_COMMIT}"

UI_WEB_FILES = [
    "package.blood",
    "surface.blood",
    "js/abi.js",
    "js/editor.js",
    "js/host.js",
    "js/render.js",
    "js/trap.js",
    "js/window.js",
]

# Pure Blood modules from app/src that la.view + la.tools.demo depend on (no Win32 FFI).
PURE_SRC = [
    "base.blood",
    "locales.blood",
    "log.blood",
    "models.blood",
    "regions.blood",
    "settings.blood",
    "standing.blood",
    "words.blood",
    "zone.blood",
    "tools/demo.blood",
]

INKS = {
    "Gold": 0xC8AA6E,
    "Cream": 0xF0E6D2,
    "Quiet": 0xCDBE91,
    "Muted": 0xA09B8C,
    "Dim": 0x6B6A64,
    "Bronze": 0x785A28,
    "Danger": 0xFF2345,
    "Ice": 0xA3C7C7,
    "Rust": 0xE06D62,
    "Soft": 0x8C8778,
    "Dark": 0x67737A,
}

TIERS = [
    "Challenger", "Grandmaster", "Master", "Diamond", "Emerald",
    "Platinum", "Gold", "Silver", "Bronze", "Iron", "Unranked",
]

# Keep in exact sync with app/src/view/art.blood.
ICONS = [
    ("search", 16, ["Gold"]),
    ("icon_plus", 13, ["Gold", "Cream", "Dim"]),
    ("icon_plus", 16, ["Gold", "Cream"]),
    ("layout-grid", 15, ["Dim", "Quiet", "Cream"]),
    ("list", 15, ["Dim", "Quiet", "Cream"]),
    ("refresh", 13, ["Gold", "Cream"]),
    ("refresh", 12, ["Gold", "Cream"]),
    ("refresh", 15, ["Gold", "Cream"]),
    ("ellipses", 16, ["Dark", "Cream"]),
    ("icon_copy", 13, ["Dark", "Cream"]),
    ("icon_copy", 12, ["Gold", "Cream"]),
    ("warning", 11, ["Rust"]),
    ("warning", 17, ["Danger"]),
    ("warning", 18, ["Gold", "Danger"]),
    ("warning", 16, ["Danger"]),
    ("clock", 11, ["Bronze", "Gold", "Rust"]),
    ("mobile", 20, ["Gold", "Cream"]),
    ("info-icon", 12, ["Soft", "Cream"]),
    ("info-icon", 17, ["Gold"]),
    ("icon_next", 14, ["Ice", "Cream", "Dim"]),
    ("icon_next", 12, ["Gold", "Cream"]),
    ("check", 17, ["Gold"]),
    ("check", 13, ["Gold"]),
    ("check", 14, ["Gold"]),
    ("check", 16, ["Gold"]),
    ("icon_edit", 12, ["Gold", "Cream"]),
    ("icon_delete", 12, ["Danger"]),
    ("icon_delete", 14, ["Muted", "Cream"]),
    ("lock", 12, ["Gold", "Cream"]),
    ("profile", 12, ["Gold", "Cream"]),
    ("external-link-mask", 12, ["Gold", "Cream"]),
    ("preview", 15, ["Muted", "Cream"]),
    ("eye-off", 15, ["Muted", "Cream"]),
    ("control-settings", 17, ["Muted", "Cream"]),
    ("control-hide", 18, ["Muted", "Cream"]),
    ("control-close", 18, ["Muted", "Danger"]),
    ("control-close", 17, ["Quiet", "Cream", "Muted"]),
    ("control-close", 14, ["Muted", "Cream"]),
    ("control-close", 16, ["Gold", "Quiet", "Cream"]),
    ("control-close", 13, ["Danger"]),
    ("maximize", 18, ["Muted", "Cream"]),
    ("restore", 18, ["Muted", "Cream"]),
    ("download", 15, ["Gold", "Cream"]),
    ("upload", 15, ["Gold", "Cream"]),
    ("folder-open", 15, ["Gold", "Cream"]),
    ("keyboard", 15, ["Gold", "Cream"]),
]

PICTURES = [
    ("controls/sheen.png", 48, 48),
    ("icons/app.png", 28, 28),
    ("icons/lol.png", 23, 23),
    ("icons/tft.png", 23, 23),
    ("icons/empty-poro.png", 88, 88),
    ("controls/nav-pointer.png", 28, 14),
    ("controls/nav-highlight.png", 225, 67),
    ("controls/up-down-arrow.png", 13, 18),
    ("controls/up-down-arrow-locked.png", 13, 18),
    ("controls/dropdown-check.png", 14, 11),
    ("frame/title_divider.png", 332, 4),
    ("frame/close.png", 18, 18),
    ("frame/frame-button-close-top-down.png", 38, 68),
    ("frame/tooltip-system-caret.png", 16, 11),
]

SPRITES = [
    ("controls/checkbox-spritesheet.png", 14, 14, 4),
    ("controls/radio.png", 20, 20, 8),
]

DEMO_ADD_SUBTITLE = {
    "en": "Browser demo only — data stays in memory and resets on reload. Do not enter real passwords.",
    "fr": "Démo navigateur — données en mémoire uniquement, effacées au rechargement. N'entrez pas de vrais mots de passe.",
    "de": "Nur Browser-Demo — Daten bleiben im Arbeitsspeicher und werden beim Neuladen gelöscht. Keine echten Passwörter eingeben.",
    "es": "Solo demo en navegador — los datos permanecen en memoria y se borran al recargar. No introduzcas contraseñas reales.",
    "pt": "Apenas demo no navegador — os dados ficam na memória e são apagados ao recarregar. Não insira senhas reais.",
    "tr": "Yalnızca tarayıcı demosu — veriler bellekte tutulur ve yenilendiğinde sıfırlanır. Gerçek şifre girmeyin.",
    "zh": "仅浏览器演示 — 数据仅保存在内存中，刷新即重置。请勿输入真实密码。",
    "zhTw": "僅瀏覽器示範 — 資料僅儲存在記憶體中，重新整理即重設。請勿輸入真實密碼。",
}

LATIN_FACE_FILES = [
    (16, "title.otf"),
    (17, "caps.otf"),
    (18, "heading.otf"),
    (19, "body.otf"),
    (20, "strong.otf"),
    (21, "mask.otf"),
    (22, "prose.otf"),
]

CJK_FACE_FILES = [
    (16, "lxgw-wenkai-medium.ttf"),
    (17, "lxgw-wenkai-medium.ttf"),
    (18, "lxgw-wenkai-medium.ttf"),
    (19, "noto-sans-sc-regular.otf"),
    (20, "noto-sans-sc-bold.otf"),
    (21, "mask.otf"),
    (22, "noto-sans-sc-regular.otf"),
]


def as_member(text: str) -> str:
    text = re.sub(r"\n\s*test_deps: \[.*?\]\n(?=\s*[a-z}])", "\n", text, flags=re.S)
    text = re.sub(r"\n\s*batches: \[.*?\n?\s*\]\n(?=\s*[a-z}])", "\n", text, flags=re.S)
    text = re.sub(r", source: \.\w+( \{[^}]*\})?", "", text)
    return re.sub(r", allow_callbacks: \[[^]]*\]", "", text)


def ui_web_complete(root: Path) -> bool:
    return all((root / rel).is_file() and (root / rel).stat().st_size > 0 for rel in UI_WEB_FILES)


@contextmanager
def build_lock(path: Path):
    """Process-owned lock; OS releases it even when a build crashes."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as lock:
        if os.name == "nt":
            import msvcrt
            # Lock one byte at offset zero (Windows permits locking past EOF).
            while True:
                lock.seek(0)
                try:
                    msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError as exc:
                    if getattr(exc, "winerror", None) not in (33, 36) and exc.errno != 13:
                        raise
                    time.sleep(0.1)
            try:
                yield
            finally:
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(lock.fileno(), fcntl.LOCK_UN)


def ensure_ui_web() -> Path:
    """Fetch the pinned package once. Never remove a complete published cache."""
    with build_lock(UI_WEB_CACHE.with_name(UI_WEB_CACHE.name + ".lock")):
        if ui_web_complete(UI_WEB_CACHE):
            return UI_WEB_CACHE
        with tempfile.TemporaryDirectory(prefix=f"{UI_WEB_CACHE.name}.tmp-", dir=UI_WEB_CACHE.parent) as temp:
            tmp_dir = Path(temp) / "package"
            (tmp_dir / "js").mkdir(parents=True)
            for rel in UI_WEB_FILES:
                raw = subprocess.check_output(
                    ["gh", "api", f"repos/anomalyco/blood/contents/pkg/ui/web/{rel}?ref={UI_WEB_COMMIT}", "--jq", ".content"]
                )
                data = base64.b64decode(raw)
                if not data:
                    raise RuntimeError(f"Downloaded empty file for pkg/ui/web/{rel}")
                (tmp_dir / rel).write_bytes(data)
            if not ui_web_complete(tmp_dir):
                raise RuntimeError("Incomplete pkg/ui/web download")
            if UI_WEB_CACHE.exists():
                shutil.rmtree(UI_WEB_CACHE)
            tmp_dir.rename(UI_WEB_CACHE)
    return UI_WEB_CACHE


def build_art_manifest() -> tuple[list[dict], str]:
    """Produces (art.json entries, register_web_art + register_panel_mode_art Blood code)."""
    entries: list[dict] = []
    seen: dict[str, int] = {}

    def add(name: str, spec: dict) -> int:
        if name in seen:
            return seen[name]
        slot = len(entries) + 1
        seen[name] = slot
        entries.append({"id": slot, "name": name, **spec})
        return slot

    add("backgrounds/magic.jpg", {"file": "assets/backgrounds/magic.jpg", "kind": "raw"})

    for icon, size, inks in ICONS:
        for ink_name in inks:
            rgb = INKS[ink_name]
            name = f"{icon}/{size}/{rgb}"
            spec = {"file": f"assets/icons/{icon}.png", "kind": "icon", "size": size, "rgb": rgb}
            if icon == "mobile":
                spec["mobileCrop"] = True
            add(name, spec)

    for path, w, h in PICTURES:
        add(f"{path}/{w}", {"file": f"assets/{path}", "kind": "fit", "w": w, "h": h})

    for path, w, h, states in SPRITES:
        for state in range(states):
            add(f"{path}/{state}", {"file": f"assets/{path}", "kind": "sprite", "w": w, "h": h, "state": state, "states": states})

    add("rail/top-left", {"file": "assets/frame/sub-border-secondary-horizontal.png", "kind": "rail", "edge": "left"})
    add("rail/top-right", {"file": "assets/frame/sub-border-secondary-horizontal.png", "kind": "rail", "edge": "right"})
    add("rail/bottom-left", {"file": "assets/frame/sub-border-primary-horizontal.png", "kind": "rail", "edge": "left"})
    add("rail/bottom-right", {"file": "assets/frame/sub-border-primary-horizontal.png", "kind": "rail", "edge": "right"})
    add("rail/side-top", {"file": "assets/frame/sub-border-primary-vertical.png", "kind": "rail", "edge": "top"})
    add("rail/side-bottom", {"file": "assets/frame/sub-border-primary-vertical.png", "kind": "rail", "edge": "bottom"})
    add("ring", {"file": "assets/controls/spinner.png", "kind": "ring", "w": 24, "h": 24})

    row_lol_slots: list[tuple[int, int, int]] = []
    row_tft_slots: list[tuple[int, int, int]] = []
    for tier_idx, tier_name in enumerate(TIERS):
        lo = tier_name.lower()
        for w, h in ((100, 77), (48, 37), (328, 254)):
            add(f"rank/{w}/{tier_idx}", {"file": f"assets/ranks/{lo}.png", "kind": "fit", "w": w, "h": h})
        for w, h in ((100, 77), (48, 37)):
            add(f"rank/{w}/{tier_idx + 100}", {"file": f"assets/ranks/{lo}.png", "kind": "faded", "w": w, "h": h})
        for mode in ("lol", "tft"):
            src = f"assets/crests/{lo}.png" if mode == "lol" else f"assets/crests/{lo}-tft.png"
            mini = f"mini/{mode}/{tier_idx}"
            add(mini, {"file": src, "kind": "fit", "w": 30, "h": 28})
            add(f"{mini}/lit", {"file": src, "kind": "lit", "w": 30, "h": 28})
        for sz in (22, 26):
            lol_slot = add(f"row/lol/{sz}/{tier_idx}", {"file": f"assets/crests/{lo}.png", "kind": "fit", "w": sz, "h": sz})
            tft_src = f"assets/crests/{lo}-tft.png" if tier_name != "Unranked" else "assets/crests/unranked.png"
            tft_slot = add(f"row/tft/{sz}/{tier_idx}", {"file": tft_src, "kind": "fit", "w": sz, "h": sz})
            row_lol_slots.append((sz, tier_idx, lol_slot))
            row_tft_slots.append((sz, tier_idx, tft_slot))

    for icon, sz, rgb in (("warning", 12, 0xFF2345), ("check", 16, 0x67CDB0), ("control-close", 12, 0xA09B8C)):
        add(f"panel/{icon}", {"file": f"assets/icons/{icon}.png", "kind": "icon", "size": sz, "rgb": rgb})

    lines = [
        "/// Generated by scripts/build-web.py — registers browser image slot IDs.",
        "namespace la.web",
        "",
        "fn register_web_art(mut art: la.view.Art) {",
    ]
    for e in entries:
        esc = e["name"].replace("\\", "\\\\").replace('"', '\\"')
        lines.append(f'    art.register("{esc}", ui.ImageId {{ raw: {e["id"]}u32 }})')
    lines += [
        "}",
        "",
        "fn register_panel_mode_art(mut art: la.view.Art, tft: bool) {",
        "    if tft {",
    ]
    for sz, tier_idx, slot_id in row_tft_slots:
        lines.append(f'        art.register("row/{sz}/{tier_idx}", ui.ImageId {{ raw: {slot_id}u32 }})')
    lines.append("    } else {")
    for sz, tier_idx, slot_id in row_lol_slots:
        lines.append(f'        art.register("row/{sz}/{tier_idx}", ui.ImageId {{ raw: {slot_id}u32 }})')
    lines += ["    }", "}"]
    return entries, "\n".join(lines) + "\n"


def blood_str_literal(s: str) -> str:
    out = ['"']
    for ch in s:
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "$":
            out.append("\\$")
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def build_lang_blood() -> str:
    langs = ["en", "fr", "de", "es", "pt", "tr", "zh", "zhTw"]
    lines = [
        "/// Generated by scripts/build-web.py — bundled UI translations.",
        "namespace la.web",
        "",
        "fn lang_json(code: str) -> str {",
        "    match code {",
    ]
    for code in langs:
        obj = json.loads((APP / "assets" / "lang" / f"{code}.json").read_text("utf-8"))
        # Replace the Windows Credential Manager claim with an honest browser-demo warning.
        obj["add.subtitle"] = DEMO_ADD_SUBTITLE.get(code, DEMO_ADD_SUBTITLE["en"])
        text = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
        lines.append(f'        "{code}" => {blood_str_literal(text)}')
    lines.append('        _ => ""')
    lines.append("    }")
    lines.append("}")
    return "\n".join(lines) + "\n"


WEB_STUBS = '''/// Minimal domain stubs for the zero-import WebAssembly demo.
namespace la

pub shareable service Assets {
    fn read(name: str) -> Vec<u8> from {} fails { Missing }
}

pub struct Missing { pub name: str }

pub struct QuitDialog { pub at: la.win.Rect, pub scale: f64 }

pub fn AccountKey.credential(k: AccountKey) -> str { "${k.server}:${k.account_id}" }

pub fn new_account(id: str, name: str, server: str, password: str, description: str, locale: str, skip_profile: bool) -> Option<Account> {
    let code = region_from_display(server)?
    .Some(Account {
        account_id: id.trim().clone(), name: name.trim().clone(), server: code, region_display: server.clone()
        password: password.trim().clone(), description: description.trim().clone(), locale: normalize_locale(locale)
        skip_profile_update: skip_profile, tier: "Unranked", reached_last_season: "N/A", finished_last_season: "N/A"
    })
}
'''

WIN_RECT_STUB = '''namespace la.win

@repr(C) @derive(Copy, Eq)
pub struct Rect { pub left: i32 = 0, pub top: i32 = 0, pub right: i32 = 0, pub bottom: i32 = 0 }
'''


def parse_otf_font(path: Path) -> tuple[float, float, float, list[float], dict[int, float]]:
    """Extracts (line_h_em, ascent_em, cap_em, ascii_widths[95], extra_widths) from OpenType."""
    data = path.read_bytes()
    num_tables = struct.unpack_from(">H", data, 4)[0]
    tables: dict[str, tuple[int, int]] = {}
    for i in range(num_tables):
        tag, _, off, length = struct.unpack_from(">4sIII", data, 12 + i * 16)
        tables[tag.decode("latin1")] = (off, length)
    upem = struct.unpack_from(">H", data, tables["head"][0] + 18)[0]
    hhea_off = tables["hhea"][0]
    ascent, descent, linegap = struct.unpack_from(">hhh", data, hhea_off + 4)
    num_hmetrics = struct.unpack_from(">H", data, hhea_off + 34)[0]
    hmtx_off = tables["hmtx"][0]
    advances = [struct.unpack_from(">H", data, hmtx_off + i * 4)[0] for i in range(num_hmetrics)]

    # Actual cap height from OS/2 v2+ sCapHeight (fallback to 0.72 * ascent).
    cap_em = (ascent / upem) * 0.72
    if "OS/2" in tables:
        os2_off, os2_len = tables["OS/2"]
        if os2_len >= 90:
            os2_ver = struct.unpack_from(">H", data, os2_off)[0]
            if os2_ver >= 2:
                s_cap = struct.unpack_from(">h", data, os2_off + 88)[0]
                if s_cap > 0:
                    cap_em = s_cap / upem

    cmap_off = tables["cmap"][0]
    nsub = struct.unpack_from(">H", data, cmap_off + 2)[0]
    sub_off = None
    for i in range(nsub):
        _, _, off = struct.unpack_from(">HHI", data, cmap_off + 4 + i * 8)
        fmt = struct.unpack_from(">H", data, cmap_off + off)[0]
        if fmt == 4 and sub_off is None:
            sub_off = cmap_off + off
        if fmt == 12:
            sub_off = cmap_off + off
            break
    assert sub_off is not None, f"no cmap 4/12 in {path}"

    wanted_extra = [
        0x00A0, 0x00B7, 0x00C0, 0x00C7, 0x00C9, 0x00D6, 0x00DC, 0x00DF,
        0x00E0, 0x00E2, 0x00E4, 0x00E7, 0x00E8, 0x00E9, 0x00EA, 0x00EB,
        0x00EE, 0x00EF, 0x00F1, 0x00F3, 0x00F4, 0x00F6, 0x00F9, 0x00FB, 0x00FC,
        0x0130, 0x0131, 0x011E, 0x011F, 0x015E, 0x015F,
        0x2013, 0x2014, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2026,
        0x2190, 0x2191, 0x2192, 0x2193, 0x25B2, 0x25BC, 0x4E2D,
    ]
    wanted_set = set(range(32, 127)) | set(wanted_extra)
    cmap: dict[int, int] = {}
    fmt = struct.unpack_from(">H", data, sub_off)[0]
    if fmt == 4:
        seg2 = struct.unpack_from(">H", data, sub_off + 6)[0]
        segs = seg2 // 2
        end_at = sub_off + 14
        start_at = end_at + seg2 + 2
        delta_at = start_at + seg2
        range_at = delta_at + seg2
        for s in range(segs):
            ec = struct.unpack_from(">H", data, end_at + s * 2)[0]
            sc = struct.unpack_from(">H", data, start_at + s * 2)[0]
            delta = struct.unpack_from(">h", data, delta_at + s * 2)[0]
            ro = struct.unpack_from(">H", data, range_at + s * 2)[0]
            if sc == 0xFFFF:
                break
            for ch in wanted_set:
                if sc <= ch <= ec:
                    if ro == 0:
                        gid = (ch + delta) & 0xFFFF
                    else:
                        loc = range_at + s * 2 + ro + (ch - sc) * 2
                        gid = struct.unpack_from(">H", data, loc)[0]
                        if gid:
                            gid = (gid + delta) & 0xFFFF
                    if gid:
                        cmap[ch] = gid
    elif fmt == 12:
        ng = struct.unpack_from(">I", data, sub_off + 12)[0]
        for g in range(ng):
            sc, ec, sg = struct.unpack_from(">III", data, sub_off + 16 + g * 12)
            for ch in wanted_set:
                if sc <= ch <= ec:
                    cmap[ch] = sg + (ch - sc)

    def width_of(ch: int, fallback: float) -> float:
        gid = cmap.get(ch)
        if gid is None:
            return fallback
        adv = advances[gid] if gid < len(advances) else advances[-1]
        return adv / upem

    widths = [width_of(ch, 0.55) for ch in range(32, 127)]
    extra = {ch: width_of(ch, -1.0) for ch in wanted_extra if ch in cmap}
    asc_em = ascent / upem
    line_em = (ascent - descent + max(0, linegap)) / upem
    return line_em, asc_em, cap_em, widths, extra


def build_web_fonts_blood() -> tuple[str, dict]:
    """Generates Latin + CJK OpenType advance and box tables inside namespace `ui`."""
    lines = [
        "/// Generated by scripts/build-web.py — real OpenType metrics (Latin + CJK) for WASM layout.",
        "namespace ui",
        "",
    ]
    latin_boxes: list[str] = []
    cjk_boxes: list[str] = []
    latin_extra_cases: list[str] = []
    cjk_extra_cases: list[str] = []
    js_metrics: dict[str, dict[str, float]] = {"latin": {}, "cjk": {}}

    for prefix, face_files, box_rows, extra_rows, js_key in (
        ("LATIN", LATIN_FACE_FILES, latin_boxes, latin_extra_cases, "latin"),
        ("CJK", CJK_FACE_FILES, cjk_boxes, cjk_extra_cases, "cjk"),
    ):
        for slot, fname in face_files:
            line_em, asc_em, cap_em, widths, extra = parse_otf_font(APP / "assets" / "fonts" / fname)
            arr = ", ".join(f"{w:.4f}f32" for w in widths)
            lines.append(f"const WEB_{prefix}_ADV_{slot}: [f32; 95] = [{arr}]")
            box_rows.append(f"        {slot}u8 => ({line_em:.4f}f32 * size_pt, {asc_em:.4f}f32 * size_pt, {cap_em:.4f}f32 * size_pt)")
            js_metrics[js_key][str(slot)] = round(line_em, 4)

            ell = extra.get(0x2026, 0.85)
            dot = extra.get(0x00B7, 0.30)
            emdash = extra.get(0x2014, 0.90)
            endash = extra.get(0x2013, 0.55)
            bullet = extra.get(0x2022, 0.45)
            quote = extra.get(0x201C, 0.42)
            squote = extra.get(0x2019, 0.25)
            tri = extra.get(0x25BC, 0.72)
            arrow = extra.get(0x2190, 0.75)
            cjk_w = extra.get(0x4E2D, 1.00)
            extra_rows.append(
                f"        {slot}u8 => match cp {{ 0x2026u32 => {ell:.4f}f32, 0x00B7u32 => {dot:.4f}f32, "
                f"0x2014u32 => {emdash:.4f}f32, 0x2013u32 => {endash:.4f}f32, 0x2022u32 => {bullet:.4f}f32, "
                f"0x201Cu32 | 0x201Du32 => {quote:.4f}f32, 0x2018u32 | 0x2019u32 => {squote:.4f}f32, "
                f"0x25B2u32 | 0x25BCu32 => {tri:.4f}f32, 0x2190u32 | 0x2191u32 | 0x2192u32 | 0x2193u32 => {arrow:.4f}f32, "
                f"_ => if cp >= 0x2E80u32 {{ {cjk_w:.4f}f32 }} else {{ 0.58f32 }} }}"
            )

    lines += [
        "",
        "fn web_decode_utf8(bytes: [u8], at: u64, to: u64) -> (u32, u64) {",
        "    let b0 = bytes[at]",
        "    if b0 < 0x80u8 { return (b0.to_u32(), 1u64) }",
        "    if (b0 & 0xE0u8) == 0xC0u8 && at + 1u64 < to {",
        "        let cp = ((b0 & 0x1Fu8).to_u32() << 6u32) | (bytes[at + 1u64] & 0x3Fu8).to_u32()",
        "        return (cp, 2u64)",
        "    }",
        "    if (b0 & 0xF0u8) == 0xE0u8 && at + 2u64 < to {",
        "        let cp = ((b0 & 0x0Fu8).to_u32() << 12u32) | ((bytes[at + 1u64] & 0x3Fu8).to_u32() << 6u32) | (bytes[at + 2u64] & 0x3Fu8).to_u32()",
        "        return (cp, 3u64)",
        "    }",
        "    if (b0 & 0xF8u8) == 0xF0u8 && at + 3u64 < to {",
        "        let cp = ((b0 & 0x07u8).to_u32() << 18u32) | ((bytes[at + 1u64] & 0x3Fu8).to_u32() << 12u32) | ((bytes[at + 2u64] & 0x3Fu8).to_u32() << 6u32) | (bytes[at + 3u64] & 0x3Fu8).to_u32()",
        "        return (cp, 4u64)",
        "    }",
        "    (0xFFFDu32, 1u64)",
        "}",
        "",
        "fn web_cp_em(cjk: bool, face: u8, cp: u32) -> f32 {",
        "    if cp >= 32u32 && cp <= 126u32 {",
        "        let ix = (cp - 32u32).to_u64()",
        "        if cjk {",
        "            return match face {",
        "                16u8 => WEB_CJK_ADV_16[ix]",
        "                17u8 => WEB_CJK_ADV_17[ix]",
        "                18u8 => WEB_CJK_ADV_18[ix]",
        "                19u8 => WEB_CJK_ADV_19[ix]",
        "                20u8 => WEB_CJK_ADV_20[ix]",
        "                21u8 => WEB_CJK_ADV_21[ix]",
        "                22u8 => WEB_CJK_ADV_22[ix]",
        "                _ => WEB_CJK_ADV_19[ix]",
        "            }",
        "        }",
        "        return match face {",
        "            16u8 => WEB_LATIN_ADV_16[ix]",
        "            17u8 => WEB_LATIN_ADV_17[ix]",
        "            18u8 => WEB_LATIN_ADV_18[ix]",
        "            19u8 => WEB_LATIN_ADV_19[ix]",
        "            20u8 => WEB_LATIN_ADV_20[ix]",
        "            21u8 => WEB_LATIN_ADV_21[ix]",
        "            22u8 => WEB_LATIN_ADV_22[ix]",
        "            _ => WEB_LATIN_ADV_19[ix]",
        "        }",
        "    }",
        "    if cjk {",
        "        return match face {",
        *cjk_extra_cases,
        "            _ => if cp >= 0x2E80u32 { 1.0f32 } else { 0.58f32 }",
        "        }",
        "    }",
        "    match face {",
        *latin_extra_cases,
        "        _ => if cp >= 0x2E80u32 { 1.0f32 } else { 0.58f32 }",
        "    }",
        "}",
        "",
        "pub fn web_measure_span(cjk: bool, face: u8, size_pt: f32, letter_spacing: f32, bytes: [u8], from: u64, to: u64) -> f32 {",
        "    let total: f32 = 0.0f32",
        "    let i = from",
        "    while i < to {",
        "        let (cp, step) = web_decode_utf8(bytes, i, to)",
        "        total += web_cp_em(cjk, face, cp) * size_pt + letter_spacing",
        "        i += step",
        "    }",
        "    total",
        "}",
        "",
        "pub fn web_font_box(cjk: bool, face: u8, size_pt: f32) -> (f32, f32, f32) {",
        "    if cjk {",
        "        return match face {",
        *cjk_boxes,
        "            _ => (size_pt * 1.4480f32, size_pt * 1.1600f32, size_pt * 0.7330f32)",
        "        }",
        "    }",
        "    match face {",
        *latin_boxes,
        "        _ => (size_pt * 1.1000f32, size_pt * 0.7700f32, size_pt * 0.6630f32)",
        "    }",
        "}",
    ]
    return "\n".join(lines) + "\n", js_metrics


def patch_ui_web_metrics(ui_dir: Path, ui_web_dir: Path) -> dict:
    """Wires exact OpenType Latin + CJK metrics into OutlineText, TextMeasureCache, and Surface."""
    fonts_blood, js_metrics = build_web_fonts_blood()
    (ui_dir / "inspect" / "web_fonts.blood").write_text(fonts_blood, "utf-8")

    tape_path = ui_dir / "inspect" / "tape.blood"
    tape = tape_path.read_text("utf-8")
    old_struct = "pub struct OutlineText { advance: f32 = 7.0, line: f32 = 16.0, ascent: f32 = 12.0, cap: f32 = 9.0 }"
    new_struct = "pub struct OutlineText { advance: f32 = 7.0, line: f32 = 16.0, ascent: f32 = 12.0, cap: f32 = 9.0, pub cjk: bool = false }"
    assert old_struct in tape, "Could not locate OutlineText struct in pkg/ui/inspect/tape.blood"
    tape = tape.replace(old_struct, new_struct, 1)

    old_impl = '''impl ui.engine.TextSystem for ui.OutlineText {
    fn line(t: ui.OutlineText, font: ui.Font, bytes: Vec<u8>, at: u32, len: u32) -> ui.engine.GlyphMetrics {
        let scalars: u64 = 0
        let (from, to) = clamp_span(bytes.len(), at, len)
        for i in from..to { if ui.utf8_is_lead(bytes[i]) { scalars = scalars + 1 } }
        let sc = font.effective_scale()
        font.set_lines(ui.engine.GlyphMetrics { w: (t.advance * sc + font.letter_spacing) * scalars.to_f32(), h: t.line * sc, base: t.ascent * sc, cap: t.cap * sc }, 1u64)
    }
    fn wrap(t: ui.OutlineText, font: ui.Font, bytes: Vec<u8>, at: u32, len: u32, width: f32) -> ui.engine.GlyphMetrics {
        let sc = font.effective_scale()
        let advance = t.advance * sc + font.letter_spacing
        let ratio = if advance > 0.0 { width / advance } else { 0.0 }
        let fit: u64 = if !(ratio >= 1.0) { 1 } else if ratio >= 1073741824.0 { 1073741824 } else { ratio.to_u64() }
        let b = ui.Breaker { fit }
        let breaks = ui.SoftBreaks.new()
        let word: u64 = 0
        let spaces: u64 = 0
        let (from, to) = clamp_span(bytes.len(), at, len)
        for i in from..to {
            let c = bytes[i]
            if c == ' ' {
                take_word(mut b, mut spaces, word)
                word = 0
                spaces = spaces + 1
            } else if c == '\\n' {
                take_word(mut b, mut spaces, word)
                word = 0
                take_spaces(mut b, spaces, 0u64)
                spaces = 0
                if b.cur > b.widest { b.widest = b.cur }
                b.lines = b.lines + 1
                b.cur = 0
            } else if ui.utf8_is_lead(c) {
                if breaks.at(bytes.view_of(), from, i, to) {
                    take_word(mut b, mut spaces, word)
                    word = 0
                }
                word = word + 1
            }
        }
        take_word(mut b, mut spaces, word)
        take_spaces(mut b, spaces, 0u64)
        let widest = if b.cur > b.widest { b.cur } else { b.widest }
        font.set_lines(ui.engine.GlyphMetrics { w: advance * widest.to_f32(), h: t.line * sc * b.lines.to_f32(), base: t.ascent * sc, cap: t.cap * sc }, b.lines)
    }
    fn empty(t: ui.OutlineText, font: ui.Font) -> ui.engine.GlyphMetrics {
        let sc = font.effective_scale()
        font.set_lines(ui.engine.GlyphMetrics { w: 0.0, h: t.line * sc, base: t.ascent * sc, cap: t.cap * sc }, 1u64)
    }
}'''
    new_impl = '''impl ui.engine.TextSystem for ui.OutlineText {
    fn line(t: ui.OutlineText, font: ui.Font, bytes: Vec<u8>, at: u32, len: u32) -> ui.engine.GlyphMetrics {
        let (from, to) = clamp_span(bytes.len(), at, len)
        let size_pt = font.effective_pt()
        let (lh, asc, cap) = ui.web_font_box(t.cjk, font.face, size_pt)
        let w = ui.web_measure_span(t.cjk, font.face, size_pt, font.letter_spacing, bytes.view_of(), from, to)
        font.set_lines(ui.engine.GlyphMetrics { w, h: lh, base: asc, cap }, 1u64)
    }
    fn wrap(t: ui.OutlineText, font: ui.Font, bytes: Vec<u8>, at: u32, len: u32, width: f32) -> ui.engine.GlyphMetrics {
        let (from, to) = clamp_span(bytes.len(), at, len)
        let size_pt = font.effective_pt()
        let (lh, asc, cap) = ui.web_font_box(t.cjk, font.face, size_pt)
        let (lines, cur_w, widest): (u64, f32, f32) = (1u64, 0.0f32, 0.0f32)
        let (word_w, space_w): (f32, f32) = (0.0f32, 0.0f32)
        let limit = if width > 1.0f32 { width } else { 1.0f32 }
        let view = bytes.view_of()
        let i = from
        while i < to {
            let (cp, step) = ui.web_decode_utf8(view, i, to)
            if cp == 32u32 {
                if word_w > 0.0f32 {
                    if cur_w > 0.0f32 && cur_w + space_w + word_w > limit {
                        if cur_w > widest { widest = cur_w }
                        lines += 1u64
                        cur_w = word_w
                    } else {
                        cur_w = cur_w + space_w + word_w
                    }
                    word_w = 0.0f32
                    space_w = 0.0f32
                }
                space_w += ui.web_cp_em(t.cjk, font.face, 32u32) * size_pt + font.letter_spacing
            } else if cp == 10u32 {
                if word_w > 0.0f32 {
                    if cur_w > 0.0f32 && cur_w + space_w + word_w > limit {
                        if cur_w > widest { widest = cur_w }
                        lines += 1u64
                        cur_w = word_w
                    } else {
                        cur_w = cur_w + space_w + word_w
                    }
                    word_w = 0.0f32
                    space_w = 0.0f32
                }
                if cur_w > widest { widest = cur_w }
                lines += 1u64
                cur_w = 0.0f32
                space_w = 0.0f32
            } else {
                let cw = ui.web_cp_em(t.cjk, font.face, cp) * size_pt + font.letter_spacing
                let is_cjk = cp >= 0x2E80u32
                if is_cjk {
                    // Flush any preceding Latin word before placing a CJK character.
                    if word_w > 0.0f32 {
                        if cur_w > 0.0f32 && cur_w + space_w + word_w > limit {
                            if cur_w > widest { widest = cur_w }
                            lines += 1u64
                            cur_w = word_w
                        } else {
                            cur_w = cur_w + space_w + word_w
                        }
                        word_w = 0.0f32
                        space_w = 0.0f32
                    }
                    if cur_w > 0.0f32 && cur_w + space_w + cw > limit {
                        if cur_w > widest { widest = cur_w }
                        lines += 1u64
                        cur_w = cw
                        space_w = 0.0f32
                    } else {
                        cur_w = cur_w + space_w + cw
                        space_w = 0.0f32
                    }
                } else if word_w + cw > limit && word_w > 0.0f32 {
                    if cur_w > 0.0f32 {
                        if cur_w > widest { widest = cur_w }
                        lines += 1u64
                        cur_w = 0.0f32
                        space_w = 0.0f32
                    }
                    if word_w > widest { widest = word_w }
                    lines += 1u64
                    word_w = cw
                } else {
                    word_w += cw
                }
            }
            i += step
        }
        if word_w > 0.0f32 {
            if cur_w > 0.0f32 && cur_w + space_w + word_w > limit {
                if cur_w > widest { widest = cur_w }
                lines += 1u64
                cur_w = word_w
            } else {
                cur_w = cur_w + space_w + word_w
            }
        }
        if cur_w > widest { widest = cur_w }
        font.set_lines(ui.engine.GlyphMetrics { w: widest, h: lh * lines.to_f32(), base: asc, cap }, lines)
    }
    fn empty(t: ui.OutlineText, font: ui.Font) -> ui.engine.GlyphMetrics {
        let size_pt = font.effective_pt()
        let (lh, asc, cap) = ui.web_font_box(t.cjk, font.face, size_pt)
        font.set_lines(ui.engine.GlyphMetrics { w: 0.0, h: lh, base: asc, cap }, 1u64)
    }
}'''
    assert old_impl in tape, "Could not locate OutlineText impl in pkg/ui/inspect/tape.blood"
    tape_path.write_text(tape.replace(old_impl, new_impl, 1), "utf-8")

    # Preserve `font.letter_spacing` and `c.fontset_rev` (Latin vs CJK) in headless `measure_bytes`.
    view_path = ui_dir / "view.blood"
    view_src = view_path.read_text("utf-8")
    old_vb = "let (w, missed) = v.measure.lookup_or_queue(text, size_pt, sc, font.face, font.feature_bits())"
    new_vb = "let (w, missed) = v.measure.lookup_or_queue(text, size_pt, sc, font.face, font.feature_bits(), font.letter_spacing)"
    assert old_vb in view_src, "Could not locate measure_bytes call in pkg/ui/view.blood"
    view_path.write_text(view_src.replace(old_vb, new_vb, 1), "utf-8")

    mc_path = ui_dir / "text" / "measure_cache.blood"
    mc = mc_path.read_text("utf-8")
    old_mc_sig = '''fn TextMeasureCache.lookup_or_queue(
    mut c: TextMeasureCache,
    text: [u8],
    size_pt: f32,
    sc: f32,
    slot: u8,
    features: u32 = 0u32,
) -> (f32, bool) {
    let face = slot.to_u32() | (features << 8u32)
    let n = text.len()
    if c.handle == 0u64 || n > MAX_MEASURE_SINGLE_STR {
        return (host_fallback_width(c.fallback_adv, sc, text, face), false)
    }'''
    new_mc_sig = '''fn TextMeasureCache.lookup_or_queue(
    mut c: TextMeasureCache,
    text: [u8],
    size_pt: f32,
    sc: f32,
    slot: u8,
    features: u32 = 0u32,
    letter_spacing: f32 = 0.0f32,
) -> (f32, bool) {
    let face = slot.to_u32() | (features << 8u32)
    let n = text.len()
    if c.handle == 0u64 || n > MAX_MEASURE_SINGLE_STR {
        let cjk = (c.fontset_rev & 1u64) != 0u64
        return (ui.web_measure_span(cjk, slot, size_pt, letter_spacing, text, 0u64, n), false)
    }'''
    assert old_mc_sig in mc, "Could not locate lookup_or_queue in pkg/ui/text/measure_cache.blood"
    mc_path.write_text(mc.replace(old_mc_sig, new_mc_sig, 1), "utf-8")

    # Wire `cjk` from `s.shell.fontset_rev` into `ui.OutlineText` in staged `pkg/ui.web/surface.blood`.
    surf_path = ui_web_dir / "surface.blood"
    surf = surf_path.read_text("utf-8")
    old_sw = "let _ = s.win.step_with(app, mut s.shell, ui.OutlineText {}, draw)"
    new_sw = "let _ = s.win.step_with(app, mut s.shell, ui.OutlineText { cjk: (s.shell.fontset_rev & 1u64) != 0u64 }, draw)"
    old_st = "let _ = s.win.step(app, mut s.shell, ui.OutlineText {})"
    new_st = "let _ = s.win.step(app, mut s.shell, ui.OutlineText { cjk: (s.shell.fontset_rev & 1u64) != 0u64 })"
    assert old_sw in surf and old_st in surf, "Could not locate OutlineText in pkg/ui.web/surface.blood"
    surf_path.write_text(surf.replace(old_sw, new_sw, 1).replace(old_st, new_st, 1), "utf-8")
    return js_metrics


def find_tool(variable: str, mise_tool: str, windows_exe: str) -> str:
    """Use an explicitly provisioned executable, or the existing local mise setup."""
    explicit = os.environ.get(variable)
    if explicit:
        resolved = shutil.which(explicit)
        if not resolved:
            sys.exit(f"{variable} does not name an executable: {explicit}")
        return resolved
    return find_mise_tool(mise_tool, windows_exe)


def find_mise_tool(tool: str, exe: str) -> str:
    root = subprocess.check_output(["mise", "where", tool], text=True).strip()
    found = next(Path(root).rglob(exe), None)
    if not found:
        sys.exit(f"Could not find {exe} under {root}")
    return str(found)


def main(run_tests: bool = False) -> None:
    # Separate compiler staging per invocation, even across different checkouts.
    with tempfile.TemporaryDirectory(prefix="leagueaccounts-web-build-") as temp:
        build(Path(temp), ensure_ui_web(), run_tests=run_tests)


def build(stage: Path, ui_web_dir: Path, *, run_tests: bool = False) -> None:

    # Copy locked packages from Blood's cache (matching scripts/blood-workspace.py)
    members = ["la_web"]
    lock_text = (APP / "package.lock").read_text("utf-8")
    env = {**os.environ}
    blood_exe = find_tool("BLOOD_WEB_COMPILER", "github:anomalyco/blood", "blood.exe")

    for name in re.findall(r'LockedDep \{\s*name: "([^"]+)"', lock_text):
        if name in ("ui.app", "ui.desktop"):
            continue
        info = subprocess.run(
            [blood_exe, "pkg", "info", name, "--json"],
            cwd=APP, check=True, capture_output=True, encoding="utf-8",
        )
        src = Path(json.loads(info.stdout)["cache_path"])
        dst = stage / "pkg" / name
        shutil.copytree(src, dst, ignore=shutil.ignore_patterns("*_tests.blood", ".blood"))
        # Blood caches can be read-only on Unix; only the private stage is patched.
        for entry in [dst, *dst.rglob("*")]:
            entry.chmod(entry.stat().st_mode | 0o200)
        desc = dst / "package.blood"
        desc.write_text(as_member(desc.read_text("utf-8")), "utf-8")
        members.append(f"pkg/{name}")

    # Apply our Blood UI patches onto pkg/ui
    for patch in ("ui.patch", "pictures.patch", "motion.patch", "cleartype.patch", "scroll.patch"):
        subprocess.run(
            ["git", "apply", "--whitespace=nowarn", str(APP / "patches" / patch)],
            cwd=stage / "pkg" / "ui", check=True,
            env={**env, "GIT_CEILING_DIRECTORIES": str(stage.parent)},
        )

    # Add pkg/ui.web
    dst_ui_web = stage / "pkg" / "ui.web"
    dst_ui_web.mkdir(parents=True)
    shutil.copy2(ui_web_dir / "surface.blood", dst_ui_web / "surface.blood")
    (dst_ui_web / "package.blood").write_text(
        as_member((ui_web_dir / "package.blood").read_text("utf-8")), "utf-8"
    )
    members.append("pkg/ui.web")

    js_metrics = patch_ui_web_metrics(stage / "pkg" / "ui", dst_ui_web)

    # Stage la_web package
    pkg_dir = stage / "la_web"
    src_dir = pkg_dir / "src"
    src_dir.mkdir(parents=True)
    for rel in PURE_SRC:
        dst = src_dir / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(APP / "src" / rel, dst)
    shutil.copytree(APP / "src" / "view", src_dir / "view")
    shutil.copy2(WEB / "src" / "web.blood", src_dir / "web.blood")
    (src_dir / "web_stubs.blood").write_text(WEB_STUBS, "utf-8")
    (src_dir / "win_rect.blood").write_text(WIN_RECT_STUB, "utf-8")

    art_entries, art_blood = build_art_manifest()
    (src_dir / "art_data.blood").write_text(art_blood, "utf-8")
    (src_dir / "lang_data.blood").write_text(build_lang_blood(), "utf-8")

    (pkg_dir / "package.blood").write_text(
        '''Package {
    name: "la_web"
    src: "src"
    deps: [
        Dep { name: "ui", allow_ffi: true }
        Dep { name: "ui.web" }
        Dep { name: "image" }
    ]
    ffi: Ffi {
        symbols: [
            "open_surface", "close_surface", "step_surface", "edit_surface",
            "set_demo_panel", "is_panel_mode", "is_chinese", "ui_scale",
            "demo_wakeup_ms", "cursor_of", "masked_field_id", "many_control_id",
            "set_many_text", "read_many_text", "read_surface_*"
        ]
    }
}
''',
        "utf-8",
    )

    (stage / "workspace.blood").write_text(
        "Workspace { members: [" + ", ".join(f'"{m}"' for m in members) + "] }\n", "utf-8"
    )

    if run_tests:
        subprocess.run(
            [blood_exe, "test", "la_web", "-k", "browser SaveEdit", "--engine", "vm"],
            cwd=stage, check=True, env=env,
        )

    # Compile to wasm32-unknown-unknown
    env["BLOOD_CC"] = find_tool("BLOOD_CC", "clang", "clang.exe")
    env["BLOOD_WASM_LD"] = find_tool("BLOOD_WASM_LD", "conda:lld", "wasm-ld.exe")
    wasm_out = stage / "surface.wasm"
    print("Compiling la_web -> surface.wasm (wasm32-unknown-unknown)...")
    subprocess.run(
        [blood_exe, "build", "la_web", "--emit", "cdylib", "--target", "wasm32-unknown-unknown", "--opt", "2", "-o", str(wasm_out)],
        cwd=stage, check=True, env=env,
    )
    print(f"Built {wasm_out} ({wasm_out.stat().st_size:,} bytes)")

    # Assemble entirely in the private stage, then serialize publication for
    # concurrent builds of the same checkout (no mixed files).
    site = stage / "site"
    site.mkdir()
    shutil.copy2(wasm_out, site / "surface.wasm")
    (site / "art.json").write_text(json.dumps({"slots": art_entries, "lineEm": js_metrics}, separators=(",", ":")), "utf-8")

    for js_file in (ui_web_dir / "js").glob("*.js"):
        shutil.copy2(js_file, site / js_file.name)
    for site_file in (WEB / "site").iterdir():
        if site_file.is_file():
            shutil.copy2(site_file, site / site_file.name)

    assets_out = site / "assets"
    for sub in ("backgrounds", "controls", "crests", "fonts", "frame", "icons", "ranks"):
        shutil.copytree(APP / "assets" / sub, assets_out / sub)

    with build_lock(OUT.with_suffix(".lock")):
        if OUT.exists():
            shutil.rmtree(OUT)
        shutil.copytree(site, OUT)

    print(f"Web demo ready at: {OUT}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--test", action="store_true", help="Run the staged Blood demo mutation regression before compiling.")
    main(run_tests=parser.parse_args().test)
