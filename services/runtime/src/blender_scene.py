"""Built into the runtime. Only used on a new, factory-startup Blender instance."""
import math
import sys
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector

shape, finish, receipt = sys.argv[sys.argv.index("--") + 1:]
if shape not in ("cube", "sphere", "torus", "cylinder", "cone"):
    raise ValueError("unknown mesh")
if finish not in ("wood", "marble", "checker"):
    raise ValueError("unknown finish")
if bpy.data.filepath or bpy.data.is_dirty:
    raise RuntimeError("expected an untouched startup scene")
if not Path(receipt).parent.is_dir():
    raise RuntimeError("request cancelled during startup")
# Session-only settings. The splash would cover the completed mesh.
bpy.context.preferences.use_preferences_save = False
bpy.context.preferences.view.show_splash = False

# Keep the startup camera and light. Only the new process's factory cube is replaced.
cube = bpy.data.objects.get("Cube")
if not cube or cube.type != "MESH" or len(bpy.context.scene.objects) != 3:
    raise RuntimeError("unexpected startup objects")
bpy.data.objects.remove(cube, do_unlink=True)
mesh = bpy.ops.mesh
if shape == "sphere":
    mesh.primitive_uv_sphere_add(segments=96, ring_count=64, radius=1.32)
elif shape == "torus":
    mesh.primitive_torus_add(major_segments=120, minor_segments=48,
                             major_radius=1.15, minor_radius=0.43,
                             rotation=(math.radians(17), math.radians(12), 0))
elif shape == "cone":
    mesh.primitive_cone_add(vertices=96, radius1=1.26, radius2=0, depth=2.6)
elif shape == "cylinder":
    mesh.primitive_cylinder_add(vertices=96, radius=1.04, depth=2.48)
else:
    mesh.primitive_cube_add(size=2.12)
obj = bpy.context.object
obj.name = shape.title() + " · " + finish.title()
if shape in ("sphere", "torus"):
    bpy.ops.object.shade_smooth()
else:
    bevel = obj.modifiers.new("Soft edge", "BEVEL")
    bevel.width = 0.075
    bevel.segments = 5
    bevel.harden_normals = True

# UV texture stored in the scene, independent of network access and external files.
edge = 768
v, u = np.mgrid[:edge, :edge].astype(np.float32) * (2 * np.pi / edge)
if finish == "wood":
    rings = 23 * v + 4 * np.sin(u + 2 * np.sin(v)) + 2 * np.cos(3 * v + u)
    shade = 0.44 + 0.22 * np.sin(rings) + 0.18 * np.sin(3 * rings) + 0.10 * np.cos(137 * v + rings)
    dark, light = (0.055, 0.012, 0.004), (0.95, 0.44, 0.14)
elif finish == "marble":
    warp = 3 * u + 2 * v + np.sin(4 * u + 3 * v) + 1.5 * np.sin(v - u)
    veins = np.abs(np.sin(warp + 0.16 * np.cos(11 * u - v) + 0.05 * np.sin(39 * v + 13 * u)))
    shade = 0.14 + 0.09 * np.sin(6 * warp) + 0.76 * np.exp(-8 * veins)
    dark, light = (0.006, 0.23, 0.18), (0.72, 0.99, 0.88)
else:
    shade = (np.sin(8 * u) * np.sin(8 * v) >= 0).astype(np.float32)
    dark, light = (0.018, 0.04, 0.105), (0.92, 0.54, 0.095)
pixels = np.ones((edge, edge, 4), dtype=np.float32)
for i in range(3):
    pixels[:, :, i] = dark[i] + shade * (light[i] - dark[i])
image = bpy.data.images.new(finish.title(), width=edge, height=edge)
image.pixels.foreach_set(pixels.ravel())
image.update()
image.pack()
material = bpy.data.materials.new(finish.title())
material.use_nodes = True
nodes = material.node_tree.nodes
shader = next(n for n in nodes if n.type == "BSDF_PRINCIPLED")
texture = nodes.new("ShaderNodeTexImage")
texture.image = image
texture.location = (-460, 290)
nodes.active = texture
shader.inputs["Roughness"].default_value = 0.34
material.node_tree.links.new(texture.outputs["Color"], shader.inputs["Base Color"])
obj.data.materials.append(material)

scene = bpy.context.scene
scene.camera.location = (4.8, -6.4, 4.1)
scene.camera.rotation_euler = (-scene.camera.location).to_track_quat("-Z", "Y").to_euler()
scene.camera.data.lens = 63
light_obj = next(o for o in scene.objects if o.type == "LIGHT")
light_obj.location = (3, -4, 5)
light_obj.data.energy = 1450
light_obj.data.shadow_soft_size = 2.7
scene.world.color = (0.14, 0.15, 0.18)
for area in bpy.context.screen.areas:
    if area.type == "VIEW_3D":
        space = area.spaces.active
        space.region_3d.view_location = Vector((0, 0, 0))
        space.region_3d.view_rotation = scene.camera.rotation_euler.to_quaternion()
        space.region_3d.view_distance = 5.6
        space.shading.type = 'SOLID'
        space.shading.color_type = 'TEXTURE'
        space.shading.show_cavity = True
        space.overlay.show_floor = False
        space.overlay.show_axis_x = False
        space.overlay.show_axis_y = False
        space.overlay.show_extras = False
        area.tag_redraw()
bpy.context.view_layer.update()
if not (len(obj.data.polygons) > 0 and obj.data.uv_layers.active
        and obj.active_material == material and image.packed_file
        and shader.inputs["Base Color"].links[0].from_node == texture
        and bpy.context.view_layer.objects.active == obj):
    raise RuntimeError("mesh or texture verification failed")
def confirm_scene():
    if not bpy.app.background and not any(
        area.type == "VIEW_3D" and area.spaces.active.shading.color_type == "TEXTURE"
        for area in bpy.context.screen.areas
    ):
        return None
    if Path(receipt).parent.is_dir():
        with Path(receipt).open("x", encoding="ascii") as proof:
            proof.write(f"{shape} {finish} {len(obj.data.polygons)} {image.size[0]}")


if bpy.app.background:
    confirm_scene()
else:
    bpy.app.timers.register(confirm_scene, first_interval=0.45)
