"""Generic mesh, material and rig helpers. No character shapes live here."""

import math

import bpy
import numpy as np
from mathutils import Vector

coll = None
arm = None
M = {}
fit = None  # optional function(Vector) -> Vector applied to new vertices


def srgb(h):
    h = h.lstrip("#")
    c = [int(h[i : i + 2], 16) / 255 for i in (0, 2, 4)]
    return tuple(x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4 for x in c)


def toon(
    name,
    col=None,
    image=None,
    bands=((0, (0.40, 0.45, 0.56)), (0.13, (0.74, 0.79, 0.84)), (0.52, (1.06, 1.05, 1.0))),
    emit=False,
):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    nt.nodes.clear()
    N, L = nt.nodes.new, nt.links.new
    out = N("ShaderNodeOutputMaterial")
    em = N("ShaderNodeEmission")
    L(em.outputs[0], out.inputs[0])
    if image:
        t = N("ShaderNodeTexImage")
        t.image = image
        t.interpolation = "Linear"
        base = t.outputs[0]
    else:
        r = N("ShaderNodeRGB")
        r.outputs[0].default_value = (*srgb(col), 1)
        base = r.outputs[0]
    if emit:
        L(base, em.inputs[0])
        return m
    d = N("ShaderNodeBsdfDiffuse")
    d.inputs[0].default_value = (1, 1, 1, 1)
    s = N("ShaderNodeShaderToRGB")
    L(d.outputs[0], s.inputs[0])
    cr = N("ShaderNodeValToRGB")
    cr.color_ramp.interpolation = "CONSTANT"
    el = cr.color_ramp.elements
    while len(el) < len(bands):
        el.new(0.5)
    for e, (p, c) in zip(el, bands):
        e.position = p
        e.color = (*c, 1)
    L(s.outputs[0], cr.inputs[0])
    mul = N("ShaderNodeVectorMath")
    mul.operation = "MULTIPLY"
    L(base, mul.inputs[0])
    L(cr.outputs[0], mul.inputs[1])
    L(mul.outputs[0], em.inputs[0])
    m.diffuse_color = (*srgb(col or "#808080"), 1)
    return m


def pole_angle(base, ik, pole):
    n = (ik.tail_local - base.head_local).cross(pole - base.head_local)
    proj = n.cross(base.tail_local - base.head_local)
    ax = base.matrix_local.to_3x3().col[0]
    ang = ax.angle(proj)
    return -ang if ax.cross(proj).angle(base.tail_local - base.head_local) < 1 else ang


def mesh_obj(
    name,
    verts,
    faces,
    mats,
    fmat=None,
    uvs=None,
    weights=None,
    subsurf=1,
    solid=0,
    smooth=True,
    solid_mat=0,
):
    """weights: function(Vector rest position) -> {bone: w}"""
    if fit:
        verts = [fit(Vector(v)) for v in verts]
    me = bpy.data.meshes.new(name)
    me.from_pydata([tuple(v) for v in verts], [], faces)
    for m in mats:
        me.materials.append(M[m])
    if fmat is not None:
        me.polygons.foreach_set("material_index", fmat)
    me.polygons.foreach_set("use_smooth", [smooth] * len(me.polygons))
    if uvs is not None:
        l = me.uv_layers.new(name="UV")
        for i, uv in enumerate(uvs):
            l.data[i].uv = uv
    me.validate()
    me.update()
    o = bpy.data.objects.new(name, me)
    coll.objects.link(o)
    if weights:
        g = {}
        for i, v in enumerate(verts):
            for b, w in weights(Vector(v)).items():
                if w <= 0:
                    continue
                if b not in g:
                    g[b] = o.vertex_groups.new(name=b)
                g[b].add([i], w, "REPLACE")
        md = o.modifiers.new("Rig", "ARMATURE")
        md.object = arm
        o.parent = arm
    if solid:
        md = o.modifiers.new("Thickness", "SOLIDIFY")
        md.thickness = solid
        md.offset = -1
        md.material_offset = solid_mat
        md.material_offset_rim = 0
    if subsurf:
        md = o.modifiers.new("Smooth", "SUBSURF")
        md.levels = md.render_levels = subsurf
    return o


def recalc(o):
    import bmesh

    bm = bmesh.new()
    bm.from_mesh(o.data)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(o.data)
    bm.free()
    return o


def frame_to(d, up=Vector((0, -1, 0))):
    d = d.normalized()
    x = up.cross(d)
    if x.length < 1e-4:
        x = Vector((1, 0, 0))
    x.normalize()
    return x, d.cross(x)


def tube(name, rings, mats, weights, seg=16, caps=(True, True), mat_of=None, **kw):
    """rings: list of (centre, rx, ry, direction); closed lofted tube.
    x axis = side, y axis = 'forward/up'."""
    V, F, FM = [], [], []
    for c, rx, ry, d in rings:
        x, y = frame_to(Vector(d))
        for k in range(seg):
            a = 2 * math.pi * k / seg
            V.append(Vector(c) + x * rx * math.cos(a) + y * ry * math.sin(a))
    n = len(rings)
    for i in range(n - 1):
        for k in range(seg):
            F.append(
                (
                    i * seg + k,
                    i * seg + (k + 1) % seg,
                    (i + 1) * seg + (k + 1) % seg,
                    (i + 1) * seg + k,
                )
            )
            FM.append(mat_of(i, k) if mat_of else 0)
    for flag, i in ((caps[0], 0), (caps[1], n - 1)):
        if flag:
            V.append(Vector(rings[i][0]))
            c = len(V) - 1
            for k in range(seg):
                F.append((i * seg + k, i * seg + (k + 1) % seg, c))
                FM.append(mat_of(min(i, n - 2), k) if mat_of else 0)
    return recalc(mesh_obj(name, V, F, mats, FM, weights=weights, **kw))


def chain(pts):
    """blend weights along an ordered list [(bone, z_or_t start)...] with soft joints.
    Returns f(t) -> {bone: w}."""

    def f(t):
        for i in range(len(pts) - 1):
            b0, _ = pts[i]
            b1, (a, b) = pts[i + 1]
            if t < a:
                return {b0: 1}
            if t < b:
                w = (t - a) / (b - a)
                w = w * w * (3 - 2 * w)
                return {b0: 1 - w, b1: w}
        return {pts[-1][0]: 1}

    return f


only = lambda b: lambda v: {b: 1}
R3 = lambda t, xs, ys: float(np.interp(t, xs, ys))


def box(name, c, size, mat, w, rot=None, bevel=0.006):
    x, y, z = [s / 2 for s in size]
    V = [Vector((a * x, b * y, d * z)) for a in (-1, 1) for b in (-1, 1) for d in (-1, 1)]
    if rot:
        V = [rot @ v for v in V]
    V = [v + Vector(c) for v in V]
    F = [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)]
    o = recalc(mesh_obj(name, V, F, [mat], weights=w, subsurf=0, smooth=False))
    if bevel:
        md = o.modifiers.new("Bevel", "BEVEL")
        md.width = bevel
        md.segments = 1
    return o


def ellipsoid(name, c, r, mat, w, nu=20, nv=12, mat_of=None, mats=None, shape=None, **kw):
    V, F, FM = [], [], []
    for i in range(nv + 1):
        ph = math.pi * i / nv
        for k in range(nu):
            a = 2 * math.pi * k / nu
            p = Vector((math.sin(ph) * math.sin(a), -math.sin(ph) * math.cos(a), math.cos(ph)))
            if shape:
                p = shape(p)
            V.append(Vector((p.x * r[0], p.y * r[1], p.z * r[2])) + Vector(c))
    for i in range(nv):
        for k in range(nu):
            F.append(
                (i * nu + k, i * nu + (k + 1) % nu, (i + 1) * nu + (k + 1) % nu, (i + 1) * nu + k)
            )
            FM.append(mat_of(i / nv, k / nu) if mat_of else 0)
    o = mesh_obj(name, V, F, mats or [mat], FM, weights=w, **kw)
    import bmesh

    bm = bmesh.new()
    bm.from_mesh(o.data)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-5)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(o.data)
    bm.free()
    return o
