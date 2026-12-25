"""Cuts the Chinese fonts down to the characters the interface can show. Run it after changing a text.

    python app/scripts/chinese-fonts.py FOLDER

FOLDER holds LXGWWenKai-Medium.ttf, NotoSansSC-Regular.otf and NotoSansSC-Bold.otf, whole.
"""
import sys
from pathlib import Path

from fontTools import subset

APP = Path(__file__).resolve().parent.parent
FONTS = {
    "lxgw-wenkai-medium.ttf": "LXGWWenKai-Medium.ttf",
    "noto-sans-sc-regular.otf": "NotoSansSC-Regular.otf",
    "noto-sans-sc-bold.otf": "NotoSansSC-Bold.otf",
}

# Every text file with words for the screen, printable ASCII, and the punctuation put together.
texts = [*(APP / "assets" / "lang").glob("*.json"), *(APP / "src").rglob("*.blood")]
text = "".join(path.read_text("utf-8") for path in texts)
text += "".join(map(chr, range(0x20, 0x7F))) + "，。、；：？！（）《》「」『』【】…—·％＃＠"

for target, source in FONTS.items():
    path = Path(sys.argv[1]) / source
    options = subset.Options(layout_features=["*"], name_IDs=["*"], notdef_outline=True)
    font = subset.load_font(path, options)
    subsetter = subset.Subsetter(options)
    subsetter.populate(text=text)
    subsetter.subset(font)
    subset.save_font(font, APP / "assets" / "fonts" / target, options)
