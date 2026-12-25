"""Widens the letter spacing of the client's fonts, which the interface library can't do itself.
The client's own files are in the history: `git archive f9a6178 ui/public/league/fonts`.

    python scripts/spaced-fonts.py ../ui/public/league/fonts assets/fonts
"""
import sys
from pathlib import Path

from fontTools.pens.t2CharStringPen import T2CharStringPen
from fontTools.ttLib import TTFont

# Source, result, the CSS letter-spacing it replaces in em, and the line height where text wraps.
FONTS = [
    ("beaufort-bold", "title", 0.03, None),
    ("beaufort-bold", "caps", 0.07, None),
    ("beaufort-medium", "heading", 0.08, None),
    ("spiegel-regular", "body", 0.025, None),
    ("spiegel-regular", "prose", 0.025, 1.42),
    ("spiegel-semibold", "strong", 0.03, None),
]

source, target = map(Path, sys.argv[1:])
for name, result, em, height in FONTS:
    font = TTFont(source / f"{name}.otf")
    extra = round(font["head"].unitsPerEm * em)
    metrics = font["hmtx"].metrics
    for glyph, (width, left) in metrics.items():
        if width:
            metrics[glyph] = (width + extra, left)
    # A CFF outline repeats its width, so each one is written again with the new one.
    top = font["CFF "].cff.topDictIndex[0]
    glyphs = font.getGlyphSet()
    outlines = {}
    for glyph in font.getGlyphOrder():
        private = top.CharStrings[glyph].private
        pen = T2CharStringPen(None, glyphs)
        glyphs[glyph].draw(pen)
        outline = pen.getCharString(private, top.GlobalSubrs)
        outline.program.insert(0, metrics[glyph][0] - private.nominalWidthX)
        outlines[glyph] = outline
    for glyph, outline in outlines.items():
        top.CharStrings[glyph] = outline
    # Two dashes stay two: they separate the parts of an account when adding several.
    if "GSUB" in font:
        for record in font["GSUB"].table.FeatureList.FeatureRecord:
            if record.FeatureTag == "liga":
                record.Feature.LookupListIndex = []
                record.Feature.LookupCount = 0
    if height:
        lines, os2 = font["hhea"], font["OS/2"]
        more = round((height * font["head"].unitsPerEm - (lines.ascent - lines.descent)) / 2)
        lines.ascent += more
        lines.descent -= more
        lines.lineGap = 0
        os2.sTypoAscender, os2.sTypoDescender, os2.sTypoLineGap = lines.ascent, lines.descent, 0
        os2.usWinAscent, os2.usWinDescent = lines.ascent, -lines.descent
    family = f"LA {result}"
    for record in font["name"].names:
        if record.nameID in (1, 3, 4, 16):
            record.string = family
        elif record.nameID == 6:
            record.string = f"LA-{result}"
    font.save(target / f"{result}.otf")

# Every character as a dot, for the password box: the text box itself has no such mode.
font = TTFont(source / "spiegel-semibold.otf")
dot = font.getBestCmap()[0x2022]
for table in font["cmap"].tables:
    if table.isUnicode():
        table.cmap = {code: dot for code in range(0x20, 0x3000)}
for record in font["name"].names:
    if record.nameID in (1, 3, 4, 16):
        record.string = "LA mask"
    elif record.nameID == 6:
        record.string = "LA-mask"
for unused in ("GPOS", "GSUB", "kern"):
    if unused in font:
        del font[unused]
font.save(target / "mask.otf")
