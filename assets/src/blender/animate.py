"""Animate the hero's idle, simulate the coat and render the frames at 12x.

blender -b --factory-startup <out>/hero.blend --python-exit-code 1
    -P assets/src/blender/animate.py -- idle <out>/raw --yaw=20

The motion is written by hand below as a few sine curves. No motion capture and no reference.
"""

import argparse
import math
import os
import sys

import bpy
import numpy as np
from mathutils import Matrix, Vector

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import stage

ap = argparse.ArgumentParser()
ap.add_argument("clip")
ap.add_argument("out")
ap.add_argument("--yaw", type=int, default=20)
A = ap.parse_args(sys.argv[sys.argv.index("--") + 1 :])
rig = bpy.data.objects["PlayerRig"]
PB = rig.pose.bones
B = rig.data.bones
coat = bpy.data.objects["Coat"]
SUB = 4  # simulation frames per sprite frame
BLEND = 24  # frames from the rest pose to the first pose, so that the coat settles
PX = stage.PX_PER_M
sin, pi, rad = math.sin, math.pi, math.radians

# clip: sprite frames, sprite frames per second, cycles simulated before recording starts
CLIPS = {"idle": dict(n=12, fps=8, warm=3)}

ANKLE = {S: B[f"ik_foot.{S}"].head_local.copy() for S in "LR"}


class Pose:
    """f = forward metres (character faces -Y), z = up, angles in degrees,
    + pitch leans forward"""

    def __init__(s):
        s.pelvis = dict(f=0, x=0, z=0, pitch=0, yaw=0, roll=0)
        s.rot = {}  # bone -> (pitch, yaw, roll) relative to its parent
        s.foot = {S: dict(f=0, x=0, z=0) for S in "LR"}  # soles stay flat on the floor

    def arm(s, S, swing, elbow, out=0, wrist=0):
        k = 1 if S == "L" else -1
        s.rot[f"upper_arm.{S}"] = (-swing, 0, -out * k)
        s.rot[f"forearm.{S}"] = (-elbow, 0, 0)
        s.rot[f"hand.{S}"] = (-wrist, 0, 0)


def pose_idle(ph):
    """standing and breathing; ph is the phase of the cycle, 0 to 1"""
    P = Pose()
    b = sin(2 * pi * ph)
    b2 = sin(2 * pi * ph - 0.7)
    P.pelvis.update(z=-0.016 - 0.004 * b, x=0.006, f=-0.01, pitch=1)
    P.foot["R"].update(f=-0.075, x=-0.01)
    P.foot["L"].update(f=0.065, x=0.01)
    P.rot = {
        "spine": (2 - 0.8 * b, 0, 0),
        "chest": (6 - 2.0 * b, 0, 0),
        "neck": (8 + 0.8 * b, 0, 0),
        "head": (-9 + 1.6 * b2, 0, 0),
    }
    for S in "LR":
        k = 1 if S == "L" else -1
        P.rot[f"clavicle.{S}"] = (0, 0, -2.4 * b * k)
        P.arm(S, (12 if S == "L" else 4) - 2.8 * b + 0.8 * b2, 18 + b2, out=-8, wrist=6)
    return P


POSES = {"idle": pose_idle}


def R(p, y, r):
    return (
        Matrix.Rotation(rad(y), 3, "Z")
        @ Matrix.Rotation(rad(p), 3, "X")
        @ Matrix.Rotation(rad(r), 3, "Y")
    )


def set_world(name, loc, rot):
    rest = B[name].matrix_local
    m = (rot @ rest.to_3x3()).to_4x4()
    m.translation = loc
    PB[name].matrix_basis = rest.inverted() @ m  # parents (root) stay at rest


def boot_low(S, ankle):
    """lowest point of the flat boot for an ankle at this place, from the rest mesh"""
    low = 9
    for o in bpy.data.objects:
        if (
            o.type == "MESH"
            and not o.hide_render
            and o.name.endswith("." + S)
            and {"foot." + S, "toe." + S} & set(o.vertex_groups.keys())
        ):
            g = {v.index: n for n, v in o.vertex_groups.items()}
            for v in o.data.vertices:
                if sum(x.weight for x in v.groups if g[x.group] in ("foot." + S, "toe." + S)) > 0.5:
                    low = min(low, (o.matrix_world @ v.co).z)
    return low - ANKLE[S].z + ankle.z


_last = {}


def key(name, fr, loc=False):
    pb = PB[name]
    q = pb.rotation_quaternion
    if name in _last and q.dot(_last[name]) < 0:
        pb.rotation_quaternion = q = -q
    _last[name] = q.copy()
    pb.keyframe_insert("rotation_quaternion", frame=fr)
    if loc:
        pb.keyframe_insert("location", frame=fr)


def apply(P, fr):
    p = P.pelvis
    h = B["pelvis"].head_local
    set_world("pelvis", h + Vector((p["x"], -p["f"], p["z"])), R(p["pitch"], p["yaw"], p["roll"]))
    key("pelvis", fr, True)
    for n in [
        b.name
        for b in B
        if b.use_deform and not b.name.startswith(("pelvis", "thigh", "shin", "foot"))
    ]:
        r3 = B[n].matrix_local.to_3x3()
        PB[n].matrix_basis = (r3.inverted() @ R(*P.rot.get(n, (0, 0, 0))) @ r3).to_4x4()
        key(n, fr)
    for S in "LR":
        f = P.foot[S]
        a = ANKLE[S] + Vector((f["x"], -f["f"], f["z"]))
        a.z += max(0, -LOW[S] - f["z"])  # lift the foot when the boot would go below the floor
        set_world(f"ik_foot.{S}", a, Matrix.Identity(3))
        key(f"ik_foot.{S}", fr, True)
        set_world(
            f"ik_knee.{S}",
            Vector((a.x * 1.05, -p["f"] - f["f"] * 0.4 - 0.9, 0.55)),
            Matrix.Identity(3),
        )
        key(f"ik_knee.{S}", fr, True)


LOW = {S: boot_low(S, ANKLE[S]) for S in "LR"}


def author(clip):
    """rest pose, first pose, warm-up, two recorded cycles. Returns the first recorded frame."""
    c = CLIPS[clip]
    n = c["n"] * SUB
    sc = bpy.context.scene
    rig.animation_data_create()
    rig.animation_data.action = bpy.data.actions.new(clip)
    PB["head"].scale = (rig["head_scale"],) * 3  # large head, so that the goggles read at 40 px
    apply(Pose(), 1)
    for i in range(n * (c["warm"] + 2) + 1):
        apply(POSES[clip](i / n % 1), BLEND + i)
    sc.frame_start = 1
    sc.frame_end = BLEND + n * (c["warm"] + 2)
    sc.render.fps = c["fps"] * SUB
    cache = coat.modifiers["Skirt cloth"].point_cache
    cache.frame_start = 1
    cache.frame_end = sc.frame_end
    return BLEND + n * c["warm"]


def coat_pts():
    o = coat.evaluated_get(bpy.context.evaluated_depsgraph_get())
    a = np.empty(len(o.data.vertices) * 3, np.float32)
    o.data.vertices.foreach_get("co", a)
    return a


def set_far(yaw):
    """limbs on the side away from the camera use the darker material set"""
    c = math.cos(rad(yaw))
    far = "L" if c > 0.5 else "R" if c < -0.5 else None
    for o in bpy.data.objects:
        if o.type == "MESH" and o.name.endswith((".L", ".R")):
            for sl in o.material_slots:
                b = sl.material.name.removesuffix("_far")
                sl.material = bpy.data.materials[
                    b + "_far"
                    if o.name.endswith("." + str(far)) and b + "_far" in bpy.data.materials
                    else b
                ]


def run(clip):
    sc, cam, sun = stage.setup()
    first = author(clip)
    n = CLIPS[clip]["n"]
    for m in ("Thickness", "Smooth"):
        coat.modifiers[m].show_viewport = False
    sim = []
    for f in range(1, sc.frame_end + 1):
        sc.frame_set(f)
        sim.append(coat_pts())
    baked = bpy.data.objects.new("CoatBaked", coat.data.copy())
    sc.collection.objects.link(baked)
    for m in ("Thickness", "Smooth"):
        a, b = coat.modifiers[m], baked.modifiers.new(m, coat.modifiers[m].type)
        for k in (
            "thickness",
            "offset",
            "material_offset",
            "material_offset_rim",
            "levels",
            "render_levels",
        ):
            if hasattr(a, k):
                setattr(b, k, getattr(a, k))
    coat.hide_render = True
    coat.modifiers["Skirt cloth"].show_viewport = False
    g = lambda i: sim[first + i * SUB - 1]
    cloth = [
        (1 - i / n) * g(n + i) + (i / n) * g(i) for i in range(n)
    ]  # cross-fade two simulated cycles, so the loop closes
    set_far(A.yaw)
    stage.aim(cam, sun, A.yaw)
    bpy.ops.render.render(
        write_still=False
    )  # the first render after start-up differs slightly from later ones
    out = os.path.join(os.path.abspath(A.out), clip)
    os.makedirs(out, exist_ok=True)
    for i in range(n):
        sc.frame_set(first + i * SUB)
        baked.data.vertices.foreach_set("co", cloth[i])
        baked.data.update()
        bpy.context.view_layer.update()
        sc.render.filepath = os.path.join(out, f"y{A.yaw}_{i:02d}.png")
        bpy.ops.render.render(write_still=True)
    print("CLIP_OK", clip, n, "frames")


run(A.clip)
