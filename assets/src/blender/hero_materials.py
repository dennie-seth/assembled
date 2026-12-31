"""Material tables of the hero, read by hero.py (in Blender) and pixelize.py (outside it).

LABELS are render-only colours: they never reach the sprite. pixelize.py swaps each one for a
slot of assets/final/palette/hero_signal_tower_palette.json, by slot name.

The palette has 15 visible slots for 15 materials in three bands, so some materials borrow slots
named after others: gloves and scarf use a boot slot, metal and filter use helmet slots. A palette
swap would change them together.
"""

LABELS = dict(
    coat="#4a8a5c",
    coat_dk="#2f5f78",
    lining="#1c3050",
    helmet="#9aa040",
    mask="#4a4478",
    frame="#b07048",
    lens="#00ff00",
    glove="#5c3a68",
    trouser="#8a8c98",
    boot="#8a5230",
    scarf="#5a2030",
    sole="#281c28",
    metal="#d8d8e0",
    filter="#d0a850",
    seam="#205048",
)

# How strongly a material counts when several share one sprite pixel (1 if not listed).
WEIGHT = dict(lens=4.0, filter=1.3, metal=1.1, seam=0.6, frame=1.2)

# Palette slot for the shadow, mid and light band of each material.
SLOTS = dict(
    coat=("coat-mid", "coat-light", "coat-lightest"),
    coat_dk=("coat-dark", "coat-mid", "coat-light"),
    lining=("lines", "lines", "coat-dark"),
    helmet=("helmet-dark", "helmet-mid", "helmet-light"),
    mask=("lines", "lines", "dark-parts"),
    frame=("lines", "dark-parts", "helmet-dark"),
    lens=("goggle-lens", "goggle-lens", "goggle-lens"),
    glove=("lines", "gloves", "boots-dark"),
    trouser=("dark-parts", "trousers-dark", "trousers-light"),
    boot=("gloves", "boots-dark", "boots-light"),
    scarf=("lines", "gloves", "boots-dark"),
    sole=("lines", "lines", "dark-parts"),
    metal=("dark-parts", "helmet-mid", "helmet-light"),
    filter=("dark-parts", "helmet-dark", "helmet-mid"),
    seam=("coat-dark", "coat-dark", "coat-mid"),
)
