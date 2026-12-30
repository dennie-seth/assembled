"""Rig, cloth coat and limbs of the hero. hero.py adds the head, details and colours.

Proportions: hero_measurements.json. Axes: Z up, faces -Y, the character's left is +X, metres.
"""

import json
import math
import os
import sys

import bpy
import numpy as np
from mathutils import Vector

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kit
from kit import *

Zup = (0, 0, 1)
Z0, Z1 = 0.60, 1.44


def side(p, s):
    return (p[0] * s, p[1], p[2])


class Paint:
    """coat texture: theta degrees across, drawn height up"""

    def __init__(s, C, base, n=2048):
        s.C, s.n = C, n
        th = (np.arange(n) + 0.5) / n * 360
        s.th = np.where(th > 180, th - 360, th)[None, :].repeat(n, 0)
        s.z = (Z0 + (np.arange(n) + 0.5) / n * (Z1 - Z0))[:, None].repeat(n, 1)
        s.a = np.abs(s.th)
        s.img = np.zeros((n, n, 3), np.float32)
        s.put(s.a >= 0, base)

    def put(s, mask, c):
        s.img[mask] = [int(s.C[c][i : i + 2], 16) / 255 for i in (1, 3, 5)]

    def seg(s, t0, z0, t1, z1, w):
        k = math.radians(1) * 0.18
        px, pz, ax, az, bx, bz = s.th * k, s.z, t0 * k, z0, t1 * k, z1
        dx, dz = bx - ax, bz - az
        t = np.clip(((px - ax) * dx + (pz - az) * dz) / (dx * dx + dz * dz), 0, 1)
        return np.hypot(px - ax - t * dx, pz - az - t * dz) < w

    def image(s):
        rgba = np.ones((s.n, s.n, 4), np.float32)
        rgba[..., :3] = s.img
        im = bpy.data.images.new("coat_paint", s.n, s.n)
        im.pixels.foreach_set(rgba.ravel())
        im.pack()
        return im


cz = [0.62, 0.75, 0.88, 0.98, 1.10, 1.22, 1.32, 1.365, 1.395, 1.42]
crx = [0.238, 0.224, 0.210, 0.197, 0.182, 0.188, 0.196, 0.188, 0.155, 0.105]
cry = [0.200, 0.188, 0.174, 0.160, 0.146, 0.147, 0.142, 0.130, 0.112, 0.095]


def coat_pt(th, z, off=0.0):
    rx, ry = R3(z, cz, crx) + off, R3(z, cz, cry) + off
    s, c = math.sin(th), math.cos(th)
    e = 2 / 2.5
    return Vector(
        (
            math.copysign(abs(s) ** e, s) * rx,
            -math.copysign(abs(c) ** e, c) * ry + R3(z, [0.6, 1.0, 1.4], [0.014, 0.004, 0.010]),
            z,
        )
    )


def sheet(name, rows, mat, w, thick=0.012, off=1):
    n = len(rows[0])
    V = [p for r in rows for p in r]
    F = [
        (i * n + k, i * n + k + 1, (i + 1) * n + k + 1, (i + 1) * n + k)
        for i in range(len(rows) - 1)
        for k in range(n - 1)
    ]
    o = mesh_obj(name, V, F, [mat], weights=w, subsurf=0)
    m = o.modifiers.new("Thickness", "SOLIDIFY")
    m.thickness = thick
    m.offset = off
    return o


class Body:
    """fills the scene; every method returns nothing and adds parts to the rig"""

    def __init__(self, C, paint, far):
        global coll, arm, M
        for o in list(bpy.data.objects):
            bpy.data.objects.remove(o, do_unlink=True)
        coll = kit.coll = bpy.context.scene.collection
        M = kit.M
        M.update({k: toon(k, v) for k, v in C.items() if k != "lens"})
        B_ = [(0.40, 0.45, 0.56), (0.74, 0.79, 0.84)]
        for k in far:
            M[k + "_far"] = toon(k + "_far", C[k], bands=((0, B_[0]), (0.13, B_[0]), (0.52, B_[1])))
        M["coat_tex"] = toon("coat_tex", image=paint.image())
        M["lens"] = toon("lens", C["lens"], emit=True)
        for m in M.values():
            m.use_fake_user = True
        self.b = body = json.load(
            open(
                os.path.join(os.path.dirname(os.path.abspath(__file__)), "hero_measurements.json"),
                encoding="utf8",
            )
        )
        hipz, kneez, ankz, shz, chin = (
            body[k] for k in ("hip_z", "knee_z", "ankle_z", "shoulder_z", "chin_z")
        )
        shx, hipx = body["shoulder_x"], body["hip_x"]
        pz, nz = hipz + 0.025, chin - 0.065
        third = (nz - pz) / 3  # own choice: spine joints split the trunk into three equal parts
        Jt = dict(
            pelvis=(0, 0, pz),
            spine=(0, 0, pz + third),
            chest=(0, 0.005, pz + 2 * third),
            neck=(0, 0.01, nz),
            head=(0, 0, chin + 0.01),
            top=(0, 0, 1.85),
        )
        A = math.atan((body["arm_x"] - shx) / (shz - body["arm_x_z"]))
        half = (body["arm_length"] - body["hand_length"]) / 2
        sh = Vector((shx, 0.006, shz))
        el = sh + half * Vector((math.sin(A), 0.02, -math.cos(A))).normalized()
        wr = el + half * Vector((math.sin(A * 0.8), -0.12, -math.cos(A * 0.8))).normalized()
        hd = (
            wr
            + body["hand_length"]
            * Vector((math.sin(A * 0.5), -0.10, -math.cos(A * 0.5))).normalized()
        )
        LIMB = dict(
            clav=(0.03, 0.01, shz + 0.005),
            shoulder=tuple(sh),
            elbow=tuple(el),
            wrist=tuple(wr),
            hand=tuple(hd),
            hip=(hipx, 0, hipz),
            knee=(hipx + 0.001, -0.018, kneez),
            ankle=(hipx + 0.002, 0.012, ankz),
            ball=(hipx + 0.006, body["ball_y"], 0.028),
            toe=(hipx + 0.008, body["toe_y"], 0.028),
        )
        arm = kit.arm = bpy.data.objects.new("PlayerRig", bpy.data.armatures.new("PlayerRig"))
        coll.objects.link(arm)
        bpy.context.view_layer.objects.active = arm
        arm["head_scale"] = body["head_scale"]
        bpy.ops.object.mode_set(mode="EDIT")
        eb = arm.data.edit_bones

        def bone(n, h, t, parent=None, connect=False, deform=True, roll_to=(0, -1, 0)):
            b = eb.new(n)
            b.head = h
            b.tail = t
            b.use_deform = deform
            if parent:
                b.parent = eb[parent]
                b.use_connect = connect
            b.align_roll(Vector(roll_to))

        bone("root", (0, 0, 0), (0, -0.25, 0), deform=False, roll_to=Zup)
        for n, a, b, p, c in (
            ("pelvis", "pelvis", "spine", "root", 0),
            ("spine", "spine", "chest", "pelvis", 1),
            ("chest", "chest", "neck", "spine", 1),
            ("neck", "neck", "head", "chest", 1),
            ("head", "head", "top", "neck", 1),
        ):
            bone(n, Jt[a], Jt[b], p, bool(c))
        for S, s in (("L", 1), ("R", -1)):
            P = {k: side(v, s) for k, v in LIMB.items()}
            for n, a, b, p, c in (
                ("clavicle", "clav", "shoulder", "chest", 0),
                ("upper_arm", "shoulder", "elbow", f"clavicle.{S}", 1),
                ("forearm", "elbow", "wrist", f"upper_arm.{S}", 1),
                ("hand", "wrist", "hand", f"forearm.{S}", 1),
                ("thigh", "hip", "knee", "pelvis", 0),
                ("shin", "knee", "ankle", f"thigh.{S}", 1),
            ):
                bone(f"{n}.{S}", P[a], P[b], p, bool(c))
            bone(f"foot.{S}", P["ankle"], P["ball"], f"shin.{S}", True, roll_to=Zup)
            bone(f"toe.{S}", P["ball"], P["toe"], f"foot.{S}", True, roll_to=Zup)
            bone(f"ik_foot.{S}", P["ankle"], P["ball"], "root", deform=False, roll_to=Zup)
            k = Vector(P["knee"]) + Vector((0, -0.8, 0))
            bone(f"ik_knee.{S}", k, k + Vector((0, -0.1, 0)), "root", deform=False, roll_to=Zup)
        bpy.ops.object.mode_set(mode="POSE")
        B = arm.data.bones
        for S in "LR":
            c = arm.pose.bones[f"shin.{S}"].constraints.new("IK")
            c.target = c.pole_target = arm
            c.subtarget = f"ik_foot.{S}"
            c.pole_subtarget = f"ik_knee.{S}"
            c.chain_count = 2
            c.use_stretch = False
            c.pole_angle = pole_angle(B[f"thigh.{S}"], B[f"shin.{S}"], B[f"ik_knee.{S}"].head_local)
            r = arm.pose.bones[f"foot.{S}"].constraints.new("COPY_ROTATION")
            r.target = arm
            r.subtarget = f"ik_foot.{S}"
        for pb in arm.pose.bones:
            pb.rotation_mode = "QUATERNION"
        bpy.ops.object.mode_set(mode="OBJECT")
        torso_w = chain(
            [
                ("pelvis", None),
                ("spine", (Jt["spine"][2] - 0.06, Jt["spine"][2] + 0.06)),
                ("chest", (Jt["chest"][2] - 0.075, Jt["chest"][2] + 0.075)),
                ("neck", (nz + 0.02, nz + 0.08)),
            ]
        )
        self.tw = lambda v: torso_w(v.z)
        self.LIMB, self.Jt, self.nz, self.pz = LIMB, Jt, nz, pz
        # coat shapes are drawn at round heights, then fitted to the measured body
        self.torso_fit = lambda v: Vector(
            (
                v.x * body["torso_width"] / 0.392,
                v.y,
                R3(
                    v.z,
                    [0, 0.62, 0.92, 1.345, 1.42, 1.515, 1.60],
                    [0, body["hem_z"], pz, shz, nz + 0.023, chin + 0.055, chin + 0.140],
                ),
            )
        )

    def coat(self, gap=13):
        kit.fit = self.torso_fit
        tw = self.tw
        NU = 72
        zs = list(np.linspace(0.62, 0.94, 17)) + [
            0.97,
            1.0,
            1.04,
            1.08,
            1.12,
            1.17,
            1.22,
            1.27,
            1.31,
            1.34,
            1.365,
            1.385,
            1.405,
            1.42,
        ]
        V, F, UV, grid = [], [], [], []
        for z in zs:
            g = math.radians(R3(z, [0.62, 0.93], [gap, 0.6]))
            row = []
            for k in range(NU + 1):
                th = g + (2 * math.pi - 2 * g) * k / NU
                row.append((len(V), th / (2 * math.pi), (z - Z0) / (Z1 - Z0)))
                V.append(coat_pt(th, z))
            grid.append(row)
        for i in range(len(zs) - 1):
            for k in range(NU):
                q = (grid[i][k], grid[i][k + 1], grid[i + 1][k + 1], grid[i + 1][k])
                F.append([a[0] for a in q])
                UV += [(a[1], a[2]) for a in q]
        coat = mesh_obj("Coat", V, F, ["coat_tex", "lining"], uvs=UV, weights=tw, subsurf=0)
        if coat.data.polygons[NU * 22 + NU // 2].normal.y < 0:
            coat.data.flip_normals()
        pin = coat.vertex_groups.new(name="cloth_pin")
        for i, v in enumerate(V):
            pin.add([i], 1.0 if v.z > 0.925 else max(0, (v.z - 0.86) / 0.065) * 0.9, "REPLACE")
        cl = coat.modifiers.new("Skirt cloth", "CLOTH")
        cs = cl.settings
        cs.vertex_group_mass = "cloth_pin"
        cs.quality = 8
        cs.mass = 0.40
        cs.air_damping = 1.6
        cs.tension_stiffness = cs.compression_stiffness = 20
        cs.shear_stiffness = 9
        cs.bending_stiffness = 2.5
        cs.tension_damping = cs.compression_damping = 8
        cs.shear_damping = 6
        cs.bending_damping = 1
        cs.pin_stiffness = 3
        cc = cl.collision_settings
        cc.use_collision = True
        cc.distance_min = 0.010
        cc.collision_quality = 4
        cc.use_self_collision = False
        md = coat.modifiers.new("Thickness", "SOLIDIFY")
        md.thickness = 0.012
        md.offset = -1
        md.material_offset = 1
        md.material_offset_rim = 0
        md = coat.modifiers.new("Smooth", "SUBSURF")
        md.levels = md.render_levels = 1
        kit.fit = None

    def arms(self, cuff="coat_dk"):
        LIMB, _body = self.LIMB, self.b
        for S, s in (("L", 1), ("R", -1)):
            P = {k: Vector(side(v, s)) for k, v in LIMB.items()}
            ua, fa = P["elbow"] - P["shoulder"], P["wrist"] - P["elbow"]

            def arm_w(v, P=P, S=S, fa=fa, ua=ua):
                t = (v - P["elbow"]).dot((fa.normalized() + ua.normalized()).normalized())
                if t < -0.05:
                    q = min(1, max(0, ((v - P["shoulder"]).dot(ua.normalized()) + 0.05) / 0.07))
                    return {f"clavicle.{S}": 1 - q, f"upper_arm.{S}": q}
                w = min(1, max(0, (t + 0.05) / 0.10))
                w = w * w * (3 - 2 * w)
                return {f"upper_arm.{S}": 1 - w, f"forearm.{S}": w}

            rg = [
                (P["shoulder"] - ua * 0.22 + Vector((-s * 0.012, 0, 0)), 0.042, 0.052, ua),
                (P["shoulder"] - ua * 0.12, 0.068, 0.074, ua),
                (P["shoulder"] + ua * 0.08, 0.073, 0.080, ua),
            ]
            rg += (
                [
                    (
                        P["shoulder"] + ua * t,
                        R3(t, [0, 1], [0.072, 0.062]),
                        R3(t, [0, 1], [0.078, 0.066]),
                        ua,
                    )
                    for t in (0.3, 0.5, 0.7, 0.9)
                ]
                + [(P["elbow"], 0.061, 0.066, ua + fa)]
                + [(P["elbow"] + fa * t, 0.062, 0.065, fa) for t in (0.12, 0.3, 0.5, 0.76)]
            )
            tube(f"Sleeve.{S}", rg, ["coat"], arm_w, seg=16)
            tube(
                f"SleeveCuff.{S}",
                [
                    (P["elbow"] + fa * t, r, r * 1.05, fa)
                    for t, r in ((0.70, 0.060), (0.71, 0.070), (0.90, 0.072), (0.91, 0.052))
                ],
                [cuff],
                only(f"forearm.{S}"),
                seg=16,
                subsurf=0,
            )
            gw = only(f"hand.{S}")
            hv = (P["hand"] - P["wrist"]).normalized()
            fw = Vector((0, -1, 0))
            fw = (fw - hv * fw.dot(hv)).normalized()
            ou = hv.cross(fw).normalized()
            if ou.x * s < 0:
                ou = -ou
            rr = []
            for i in range(4):
                c = P["wrist"] - hv * (0.045 - i * 0.014)
                rr += [
                    (c, 0.040, 0.044, hv),
                    (c + hv * 0.009, 0.040, 0.044, hv),
                    (c + hv * 0.011, 0.036, 0.040, hv),
                ]
            tube(f"GloveRib.{S}", rr, ["glove"], only(f"forearm.{S}"), seg=12, subsurf=0)
            tube(
                f"Palm.{S}",
                [
                    (P["wrist"], 0.034, 0.042, hv),
                    (P["wrist"] + hv * 0.03, 0.035, 0.052, hv),
                    (P["wrist"] + hv * 0.070, 0.032, 0.054, hv),
                    (P["wrist"] + hv * 0.092, 0.026, 0.048, hv),
                ],
                ["glove"],
                gw,
                seg=12,
            )
            for i in range(4):
                b = P["wrist"] + hv * 0.080 + fw * (0.036 - 0.024 * i)
                L = [0.066, 0.074, 0.068, 0.054][i]
                m1 = b + (hv * 0.85 - ou * 0.3) * L * 0.5
                m2 = m1 + (hv * 0.6 - ou * 0.75) * L * 0.5
                tube(
                    f"Finger{i}.{S}",
                    [
                        (b, 0.0155, 0.0155, m1 - b),
                        (m1, 0.0155, 0.0155, m2 - b),
                        (m2, 0.012, 0.012, m2 - m1),
                    ],
                    ["glove"],
                    gw,
                    seg=8,
                )
            b = P["wrist"] + hv * 0.028 + fw * 0.040
            m1 = b + (hv * 0.55 + fw * 0.75) * 0.034
            m2 = m1 + (hv * 0.95 + fw * 0.1) * 0.034
            tube(
                f"Thumb.{S}",
                [
                    (b, 0.018, 0.018, m1 - b),
                    (m1, 0.017, 0.017, m2 - b),
                    (m2, 0.012, 0.012, m2 - m1),
                ],
                ["glove"],
                gw,
                seg=8,
            )

    def legs(
        self,
        mat="trouser",
        shin=((0.1, 0.062), (0.3, 0.060), (0.55, 0.057), (0.70, 0.054), (0.80, 0.050)),
    ):
        LIMB, _body = self.LIMB, self.b
        for S, s in (("L", 1), ("R", -1)):
            P = {k: Vector(side(v, s)) for k, v in LIMB.items()}
            # trousers, straight and slim, tucked into the boots
            th_, shn = P["knee"] - P["hip"], P["ankle"] - P["knee"]

            def leg_w(v, S=S, P=P):
                t = P["knee"].z - v.z
                w = min(1, max(0, (t + 0.06) / 0.12))
                w = w * w * (3 - 2 * w)
                h = min(1, max(0, (P["hip"].z + 0.04 - v.z) / 0.10))
                r = {f"thigh.{S}": (1 - w) * h, f"shin.{S}": w}
                if h < 1:
                    r["pelvis"] = 1 - h
                return r

            rg = [
                (P["hip"] + Vector((-s * 0.020, 0.003, 0.06)), 0.070, 0.086, th_),
                (P["hip"], 0.080, 0.094, th_),
            ] + [
                (
                    P["hip"] + th_ * t,
                    R3(t, [0, 1], [0.082, 0.064]),
                    R3(t, [0, 1], [0.094, 0.070]),
                    th_,
                )
                for t in (0.25, 0.5, 0.75, 0.92)
            ]
            rg += [(P["knee"], 0.063, 0.069, th_ + shn)] + [
                (P["knee"] + shn * t + Vector((0, 0.006, 0)), r, r * 1.08, shn) for t, r in shin
            ]  # ends inside the boot shaft
            tube(f"Trouser.{S}", rg, [mat], leg_w, seg=16)
            col = tube(
                f"Collider.{S}",
                [
                    (P["hip"] + Vector((-s * 0.02, 0, 0.06)), 0.074, 0.092, th_),
                    (P["hip"], 0.088, 0.102, th_),
                    (P["hip"] + th_ * 0.5, 0.084, 0.094, th_),
                    (P["knee"], 0.074, 0.082, th_ + shn),
                    (P["knee"] + shn * 0.5, 0.068, 0.076, shn),
                    (P["knee"] + shn * 0.75, 0.066, 0.074, shn),
                ],
                [mat],
                leg_w,
                seg=14,
                subsurf=0,
            )
            col.modifiers.new("Collision", "COLLISION")
            col.collision.thickness_outer = 0.012
            col.collision.thickness_inner = 0.05
            col.collision.cloth_friction = 3
            col.collision.damping = 0.6
            col.hide_render = True
            col.display_type = "WIRE"

    def boots(self):
        LIMB = self.LIMB
        k = self.b["foot_scale"]
        kit.fit = lambda v: Vector(
            (v.x, 0.012 + (v.y - 0.012) * (k + (1 - k) * min(1, max(0, (v.z - 0.10) / 0.06))), v.z)
        )  # foot length only; fades out up the shaft, 0.10 to 0.16 m
        for S, s in (("L", 1), ("R", -1)):
            P = {k: Vector(side(v, s)) for k, v in LIMB.items()}
            # boot: tall ankle, dark panel at the back of the collar, two lace bars, lugged sole
            an = P["ankle"]
            x = an.x + s * 0.004

            def boot_w(v, S=S):
                w = min(1, max(0, (0.150 - v.z) / 0.07))
                return {f"shin.{S}": 1 - w, f"foot.{S}": w}

            def shoe_w(v, S=S):
                w = min(1, max(0, (-v.y + self.b["ball_y"] + 0.025) / 0.05))
                return {f"foot.{S}": 1 - w, f"toe.{S}": w}

            tube(
                f"BootShaft.{S}",
                [
                    ((x, 0.012, z), rx, ry, (0, 0, -1))
                    for z, rx, ry in (
                        (0.262, 0.060, 0.068),
                        (0.265, 0.070, 0.080),
                        (0.215, 0.069, 0.080),
                        (0.205, 0.066, 0.077),
                        (0.150, 0.062, 0.075),
                        (0.095, 0.060, 0.078),
                        (0.050, 0.058, 0.076),
                    )
                ],
                ["boot", "sole"],
                boot_w,
                seg=18,
                mat_of=lambda i, k: 1 if i in (0, 1) else 0,
            )
            F0 = Vector((0, -1, 0))
            tube(
                f"BootToe.{S}",
                [
                    ((x, y, z), rx, rz, F0)
                    for y, z, rx, rz in (
                        (0.076, 0.072, 0.036, 0.040),
                        (0.02, 0.080, 0.058, 0.056),
                        (-0.04, 0.090, 0.060, 0.062),
                        (-0.085, 0.078, 0.062, 0.050),
                        (-0.13, 0.068, 0.064, 0.040),
                        (-0.175, 0.062, 0.060, 0.034),
                        (-0.205, 0.056, 0.046, 0.026),
                        (-0.218, 0.052, 0.024, 0.014),
                    )
                ],
                ["boot"],
                shoe_w,
                seg=16,
            )
            for i, (y, z) in enumerate(((-0.056, 0.190), (-0.060, 0.155))):
                box(
                    f"Lace{i}.{S}",
                    (x, y - 0.006, z),
                    (0.070, 0.018, 0.014),
                    "sole",
                    boot_w,
                    None,
                    0.004,
                )
            out = [
                (0.082, 0.030),
                (0.072, 0.050),
                (0.02, 0.062),
                (-0.04, 0.060),
                (-0.09, 0.066),
                (-0.14, 0.069),
                (-0.185, 0.062),
                (-0.215, 0.046),
                (-0.228, 0.024),
            ]
            V = [
                Vector((x + a * w, y, z))
                for y, w in out
                for a, z in ((-1, 0.016), (1, 0.016), (1, 0.046), (-1, 0.046))
            ]
            n = len(V)
            F = [(0, 1, 2, 3), (n - 1, n - 2, n - 3, n - 4)] + [
                (i * 4 + k, i * 4 + (k + 1) % 4, i * 4 + 4 + (k + 1) % 4, i * 4 + 4 + k)
                for i in range(len(out) - 1)
                for k in range(4)
            ]
            recalc(mesh_obj(f"Sole.{S}", V, F, ["sole"], weights=shoe_w, subsurf=0, smooth=False))
            for i, y in enumerate((0.052, 0.002, -0.075, -0.125, -0.175)):
                box(f"Lug{i}.{S}", (x, y, 0.010), (0.108, 0.034, 0.020), "sole", shoe_w, None, 0)

    def save(self, path):
        kit.fit = None
        path = os.path.abspath(path)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        me = bpy.data.meshes.new("Ground")
        me.from_pydata([(-3, -3, 0), (3, -3, 0), (3, 3, 0), (-3, 3, 0)], [], [(0, 1, 2, 3)])
        g = bpy.data.objects.new("GroundCollider", me)
        coll.objects.link(g)
        g.hide_render = True
        g.modifiers.new("Collision", "COLLISION")
        g.collision.thickness_outer = 0.01
        g.collision.cloth_friction = 12
        bpy.ops.wm.save_as_mainfile(filepath=path, compress=True)
        print("BUILD_OK objects", len(coll.objects), "bones", len(arm.data.bones))
