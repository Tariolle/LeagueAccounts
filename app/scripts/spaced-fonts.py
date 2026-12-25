"""Widens the letter spacing of the client's fonts, which the interface library can't do itself.

    python scripts/spaced-fonts.py ../ui/public/league/fonts assets/fonts
"""
import sys
from pathlib import Path

from fontTools.pens.t2CharStringPen import T2CharStringPen
from fontTools.ttLib import TTFont

# Source, result, and the CSS letter-spacing it replaces, in em.
FONTS = [
    ("beaufort-bold", "title", 0.03),
    ("beaufort-bold", "caps", 0.07),
    ("beaufort-medium", "heading", 0.08),
    ("spiegel-regular", "body", 0.025),
    ("spiegel-semibold", "strong", 0.03),
]

source, target = map(Path, sys.argv[1:])
for name, result, em in FONTS:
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
    family = f"LA {result}"
    for record in font["name"].names:
        if record.nameID in (1, 3, 4, 16):
            record.string = family
        elif record.nameID == 6:
            record.string = f"LA-{result}"
    font.save(target / f"{result}.otf")
