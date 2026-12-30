"""Build the hero after the approved picture reference/front_32.png (DL-34).

blender -b --factory-startup --python-exit-code 1 -P assets/src/blender/hero.py -- <out>/hero.blend
"""

import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kit
from body import *
from hero_materials import LABELS as C

if __name__ == "__main__":
    p = Paint(C, "coat")
    p.put(p.seg(7, 0.60, 7, 1.40, 0.006), "seam")  # fly front, buttons hidden
    for s in (-1, 1):
        p.put(p.seg(s * 90, 0.60, s * 90, 1.40, 0.003), "seam")
    p.put(p.z < 0.625, "coat_dk")
    b = Body(
        C, p, ("coat", "coat_dk", "glove", "trouser", "boot", "scarf", "sole", "metal", "seam")
    )
    b.coat(gap=15)
    tw = b.tw
    LIMB = b.LIMB
    chin = b.b["chin_z"]
    kit.fit = b.torso_fit
    for s in (-1, 1):  # slanted pocket flaps
        sheet(
            f"Pocket{s}",
            [
                [
                    coat_pt(math.radians(s * (34 + 32 * k / 5)), z - 0.010 * k / 5, 0.010)
                    for k in range(6)
                ]
                for z in (0.975, 0.925)
            ],
            "coat_dk",
            tw,
            0.010,
            0,
        )
    tube(
        "Shirt",
        [
            ((0, 0.004, 0.84), 0.10, 0.09, Zup),
            ((0, 0.004, 0.92), 0.14, 0.105, Zup),
            ((0, 0.004, 1.05), 0.13, 0.10, Zup),
        ],
        ["trouser"],
        tw,
        seg=20,
    )
    kit.fit = None
    # ---- head: drawn 0.39 m tall, then scaled about the crown to the measured one
    hs = (1.85 - chin) / 0.39
    hw = only("head")
    HC = Vector((0, -0.004, 1.625))
    hf = kit.fit = lambda v: Vector((v.x * hs, v.y * hs, 1.85 - (1.85 - v.z) * hs))
    hood_w = chain([("chest", None), ("head", (b.nz - 0.02, b.nz + 0.10))])

    def sq(p, e=0.80):
        return Vector([math.copysign(abs(c) ** e, c) for c in p])

    ellipsoid(
        "Head",
        HC,
        (0.122, 0.132, 0.165),
        "mask",
        hw,
        shape=lambda p: Vector(
            (sq(p).x * (1 - 0.10 * max(0, -p.z)), sq(p).y * (1 - 0.06 * max(0, -p.z)), sq(p).z)
        ),
    )

    def visor(name, mat, w_deg, zt, zb, notch, off, thick):
        rows = []
        n = 20
        for i in range(7):
            r = []
            for k in range(n + 1):
                u = -1 + 2 * k / n
                cor = (1 - abs(u) ** 5) ** 0.4 if abs(u) < 1 else 0
                top = zt * (0.45 + 0.55 * cor)
                bot = zb * (0.45 + 0.55 * cor) - notch * math.exp(-((u / 0.16) ** 2))
                a = math.radians(w_deg) * u
                r.append(
                    Vector(
                        (
                            math.sin(a) * (0.125 + off),
                            HC.y - math.cos(a) * (0.140 + off),
                            1.640 - bot + (top + bot) * i / 6,
                        )
                    )
                )
            rows.append(r)
        o = sheet(name, rows, mat, hw, thick, 1)
        if o.data.polygons[60].normal.y > 0:
            o.data.flip_normals()

    visor("GoggleFrame", "frame", 74, 0.056, 0.062, 0.030, 0.004, 0.022)
    visor("Lens", "lens", 66, 0.043, 0.048, 0.024, 0.029, 0.006)
    # respirator: stubby cone with a round cap
    d = Vector((0, -1, -0.42)).normalized()
    c0 = Vector((0, -0.120, 1.545))
    tube(
        "Respirator",
        [
            (c0, 0.050, 0.052, d),
            (c0 + d * 0.050, 0.048, 0.050, d),
            (c0 + d * 0.062, 0.036, 0.038, d),
        ],
        ["filter"],
        hw,
        seg=14,
    )
    tube(
        "RespiratorCap",
        [(c0 + d * 0.060, 0.034, 0.036, d), (c0 + d * 0.078, 0.032, 0.034, d)],
        ["frame"],
        hw,
        seg=14,
        subsurf=0,
    )
    # hard hat: round crown, narrow brim, longer peak at the front
    V, F = [], []
    K = 28
    for z, rx, ry, pk in (
        (1.690, 0.150, 0.165, 0),
        (1.680, 0.172, 0.186, 0.040),
        (1.690, 0.174, 0.188, 0.042),
        (1.706, 0.160, 0.176, 0.006),
        (1.735, 0.158, 0.176, 0),
        (1.775, 0.146, 0.163, 0),
        (1.812, 0.115, 0.130, 0),
        (1.838, 0.066, 0.075, 0),
    ):
        for k in range(K):
            a = 2 * math.pi * k / K
            y = -math.cos(a) * ry - pk * max(0, math.cos(a)) ** 2
            V.append(Vector((math.sin(a) * rx, y + 0.006, z)))
    n = len(V) // K
    F = [
        (i * K + k, i * K + (k + 1) % K, (i + 1) * K + (k + 1) % K, (i + 1) * K + k)
        for i in range(n - 1)
        for k in range(K)
    ]
    V.append(Vector((0, 0.006, 1.848)))
    F += [((n - 1) * K + k, (n - 1) * K + (k + 1) % K, len(V) - 1) for k in range(K)]
    recalc(mesh_obj("Helmet", V, F, ["helmet"], weights=hw, subsurf=1))
    kit.fit = None
    # hood: raised under the helmet, open at the face; brown scarf in the opening
    rows = []
    top = hf(Vector((0, 0, 1.705))).z
    for t, r, ry, g, y0 in (
        (0, 0.150, 0.118, 20, 0.010),
        (0.16, 0.112, 0.108, 24, 0.012),
        (0.34, 0.098, 0.108, 36, 0.012),
        (0.58, 0.106, 0.116, 56, 0.012),
        (0.80, 0.108, 0.118, 66, 0.012),
        (1, 0.100, 0.112, 68, 0.010),
    ):
        z = b.nz - 0.035 + (top - b.nz + 0.035) * t
        rows.append(
            [
                Vector((math.sin(a) * r, -math.cos(a) * ry + y0, z))
                for k in range(29)
                for a in [math.radians(g + (360 - 2 * g) * k / 28)]
            ]
        )
    o = sheet("Hood", rows, "coat", lambda v: hood_w(v.z), 0.014, 0)
    m = o.modifiers.new("Smooth", "SUBSURF")
    m.levels = m.render_levels = 1
    nz = b.nz
    tube(
        "Scarf",
        [
            ((0, -0.012, nz - 0.05), 0.088, 0.092, Zup),
            ((0, -0.018, nz - 0.01), 0.100, 0.108, Zup),
            ((0, -0.020, nz + 0.03), 0.100, 0.110, Zup),
            ((0, -0.014, nz + 0.065), 0.086, 0.098, Zup),
        ],
        ["scarf"],
        lambda v: {"neck": 1},
        seg=18,
    )
    # ---- limbs
    b.arms(cuff="coat")
    b.boots()
    kit.fit = None
    b.legs(
        shin=(
            (0.1, 0.066),
            (0.25, 0.072),
            (0.40, 0.080),
            (0.50, 0.080),
            (0.58, 0.062),
            (0.66, 0.052),
        )
    )
    for S, s in (("L", 1), ("R", -1)):
        e, w = Vector(side(LIMB["elbow"], s)), Vector(side(LIMB["wrist"], s))
        fa = w - e
        tube(
            f"CuffStrap.{S}",
            [(e + fa * t, 0.076, 0.080, fa) for t in (0.755, 0.835)],
            ["coat_dk"],
            only(f"forearm.{S}"),
            seg=16,
            subsurf=0,
        )
        box(
            f"CuffBuckle.{S}",
            e + fa * 0.795 + Vector((s * 0.074, -0.012, 0)),
            (0.014, 0.040, 0.040),
            "metal",
            only(f"forearm.{S}"),
            None,
            0.003,
        )
    b.save(sys.argv[sys.argv.index("--") + 1])
