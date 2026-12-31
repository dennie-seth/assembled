"""Shared render stage: orthographic camera, one key light, flat colour management."""

import math

import bpy
from mathutils import Vector

PX_PER_M = 40 / 1.85  # the hero stands 40 px tall in game
CELL = (64, 48)  # sprite cell, px
SS = 12  # render at 12x, pixelise afterwards
GROUND_PX = 4  # px under the feet


def setup(ss=SS, cell=CELL, samples=8):
    sc = bpy.context.scene
    r = sc.render
    r.engine = "BLENDER_EEVEE"
    r.resolution_x, r.resolution_y, r.resolution_percentage = cell[0] * ss, cell[1] * ss, 100
    r.film_transparent = True
    r.filter_size = 0.5
    r.image_settings.file_format = "PNG"
    r.image_settings.color_mode = "RGBA"
    r.image_settings.compression = 30
    r.use_simplify = False
    sc.eevee.taa_render_samples = samples
    sc.view_settings.view_transform = "Standard"
    sc.view_settings.look = "None"
    sc.world = sc.world or bpy.data.worlds.new("World")
    sc.world.use_nodes = True
    bg = sc.world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs[1].default_value = 0
    cam = bpy.data.objects.get("SpriteCam") or bpy.data.objects.new(
        "SpriteCam", bpy.data.cameras.new("SpriteCam")
    )
    if cam.name not in sc.collection.objects:
        sc.collection.objects.link(cam)
    cam.data.type = "ORTHO"
    cam.data.ortho_scale = max(cell) / PX_PER_M
    cam.data.clip_start = 0.1
    cam.data.clip_end = 30
    sc.camera = cam
    sun = bpy.data.objects.get("Key") or bpy.data.objects.new(
        "Key", bpy.data.lights.new("Key", "SUN")
    )
    if sun.name not in sc.collection.objects:
        sc.collection.objects.link(sun)
    sun.data.energy = math.pi
    sun.data.angle = 0
    return sc, cam, sun


def aim(cam, sun, yaw_deg, cell=CELL, elev_deg=0.0, centre_y=0.0):
    """yaw 0 = side view facing screen-right, 90 = front view, -90 = back view.
    The light follows the camera."""
    y, e = math.radians(yaw_deg), math.radians(elev_deg)
    d = Vector(
        (math.cos(y) * math.cos(e), math.sin(y) * math.cos(e), -math.sin(e))
    )  # view direction
    # keep ground distances true on screen when the camera is turned a little, so feet do not slip
    k = abs(math.cos(y)) if abs(math.cos(y)) > 0.85 else 1.0
    r = bpy.context.scene.render
    cam.data.sensor_fit = "HORIZONTAL"
    cam.data.ortho_scale = cell[0] / PX_PER_M * k
    r.pixel_aspect_x = 1
    r.pixel_aspect_y = 1 / k
    zc = (cell[1] / 2 - GROUND_PX) / PX_PER_M
    cam.location = Vector((0, centre_y, zc)) - d * 8
    cam.rotation_euler = d.to_track_quat("-Z", "Y").to_euler()
    right = d.cross(Vector((0, 0, 1))).normalized()
    l = d * 0.62 - right * 0.50 - Vector((0, 0, 1)) * 0.75  # light travels in, left and down
    sun.rotation_euler = l.to_track_quat("-Z", "Y").to_euler()
