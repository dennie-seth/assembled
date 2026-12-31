extends SceneTree
## T-0545: a Signal Tower door stops the player until E is pressed.
##
## Every door and room is read from the layout (never listed here). The test
## walks/runs the real PlayerController with apply_input() + physics frames and
## never presses E except where a case says so.
##
## Run (from client/):
##   cd client && timeout 600 godot --headless --script tests/test_signal_tower_closed_doors.gd
## Exit 0 = PASS, exit 1 = FAIL.

const LevelScript := preload("res://scripts/signal_tower_level_sideon.gd")

const PlayerScript := preload("res://player_controller.gd")

## Distance to walk, as a multiple of the widest room's width (from the layout).
const TRAVEL_FACTOR: float = 3.0
## Every physics step must still count as 1/60 s for the player.
const STEP_SECONDS: float = 1.0 / 60.0

## Worked out from the layout and the player's speeds in _run().
var WALK_FRAMES: int = 0
var RUN_FRAMES: int = 0
const PLAYER_HALF_W: float = 6.0
const PLAYER_HEIGHT: float = 14.0

var _failures: Array[String] = []


func _initialize() -> void:
	call_deferred("_run")


func _run() -> void:
	# Faster game time, same step: 1200 ticks/s at time_scale 20 is 1/60 s per step.
	Engine.physics_ticks_per_second = 1200
	Engine.time_scale = 20.0
	Engine.max_physics_steps_per_frame = 64
	await physics_frame
	if not is_equal_approx(root.get_physics_process_delta_time(), STEP_SECONDS):
		printerr("T-0545 FAIL: physics step is %s, not 1/60" % str(root.get_physics_process_delta_time()))
		quit(1)
		return
	var probe: Node2D = await _new_level()
	if probe.get_layout() == null:
		printerr("T-0545 FAIL: level did not build")
		quit(1)
		return
	var widest: float = 0.0
	for tag: String in probe.get_built_room_tags():
		widest = maxf(widest, probe.get_room_world_rect(tag).size.x)
	_free_level(probe)
	WALK_FRAMES = int(ceil(TRAVEL_FACTOR * widest / PlayerScript.WALK_SPEED / STEP_SECONDS)) + 1
	RUN_FRAMES = int(ceil(TRAVEL_FACTOR * widest / PlayerScript.RUN_SPEED / STEP_SECONDS)) + 1
	_failures += await _test_layout_has_doors()
	_failures += await _test_doors_stop_player()
	_failures += await _test_e_still_works()
	_failures += await _test_outer_ends()
	_failures += await _test_only_player_blocked()
	_failures += await _test_arrive_and_continue()
	_failures += await _test_arrive_and_turn_back()
	_failures += await _test_visual_block_unchanged()
	if _failures.is_empty():
		print("T-0545 PASS: doors are closed until E is pressed")
		quit(0)
	else:
		for f: String in _failures:
			printerr("T-0545 FAIL: " + f)
		quit(1)


# ── Helpers ──────────────────────────────────────────────────────────────────

func _new_level() -> Node2D:
	var inst: Node2D = LevelScript.new()
	inst.set_physics_process(false)
	root.add_child(inst)
	inst.build_level()
	await physics_frame
	if inst.get_layout() == null or inst.get_player() == null:
		_failures.append("level did not build: %s" % inst.get_load_error())
	return inst


func _free_level(inst: Node2D) -> void:
	root.remove_child(inst)
	inst.free()


func _doors(level: Node2D) -> Array:
	var out: Array = []
	for rec: Dictionary in level.get_connector_records():
		if rec["type"] == "door":
			out.append(rec)
	return out


func _floor_y(level: Node2D, tag: String) -> float:
	return level.get_room_world_rect(tag).end.y - float(level.get_layout().tile_size_px)


## x of the shared wall plane of a door.
func _boundary_x(level: Node2D, rec: Dictionary) -> float:
	var a: Rect2 = level.get_trigger_area(rec["from"], rec["to"])
	var b: Rect2 = level.get_trigger_area(rec["to"], rec["from"])
	return maxf(a.position.x, b.position.x)


## Moves the player into [param target] using only the level's own transitions
## (E at each connector along the shortest connector path from where it is).
func _go_to_room(level: Node2D, target: String) -> void:
	var player: CharacterBody2D = level.get_player()
	player.apply_input(0.0, false)
	var start: String = level.get_current_room_tag()
	var prev: Dictionary = {start: ""}
	var queue: Array = [start]
	while not queue.is_empty():
		var cur: String = queue.pop_front()
		for rec: Dictionary in level.get_connector_records():
			for pair: Array in [[rec["from"], rec["to"]], [rec["to"], rec["from"]]]:
				if pair[0] == cur and not prev.has(pair[1]):
					prev[pair[1]] = cur
					queue.append(pair[1])
	var path: Array = []
	var node: String = target
	while node != start:
		path.push_front(node)
		node = prev[node]
	for next_tag: String in path:
		var area: Rect2 = level.get_trigger_area(level.get_current_room_tag(), next_tag)
		player.position = area.get_center()
		player.position.y = _floor_y(level, level.get_current_room_tag())
		player.interact_pressed.emit()
	await physics_frame


func _place(level: Node2D, tag: String, x: float) -> void:
	var player: CharacterBody2D = level.get_player()
	await _go_to_room(level, tag)
	player.floor_y = _floor_y(level, tag)
	player.position = Vector2(x, player.floor_y)
	await physics_frame


func _body_rect(player: CharacterBody2D) -> Rect2:
	return Rect2(
		player.position.x - PLAYER_HALF_W, player.position.y - PLAYER_HEIGHT, PLAYER_HALF_W * 2.0, PLAYER_HEIGHT
	)


func _in_view(player: CharacterBody2D) -> bool:
	var vp: Viewport = player.get_viewport()
	var visible: Rect2 = vp.get_canvas_transform().affine_inverse() * vp.get_visible_rect()
	return visible.encloses(_body_rect(player))


## Drives [param frames] frames in [param dir]; returns an error string ("" ok)
## if at any frame the body leaves [param room_rect] or leaves the camera view.
func _drive(level: Node2D, tag: String, dir: float, running: bool, frames: int) -> String:
	var player: CharacterBody2D = level.get_player()
	var room: Rect2 = level.get_room_world_rect(tag)
	player.apply_input(dir, running)
	var err: String = ""
	for i in range(frames):
		await physics_frame
		var body: Rect2 = _body_rect(player)
		if not room.encloses(body):
			err = "body %s left room %s (frame %d)" % [str(body), tag, i]
			break
		if level.get_current_room_tag() != tag:
			err = "level moved to %s without E" % level.get_current_room_tag()
			break
		if not _in_view(player):
			err = "player %s not in camera view (frame %d)" % [str(player.position), i]
			break
	player.apply_input(0.0, false)
	await physics_frame
	return err


# ── Tests ────────────────────────────────────────────────────────────────────

func _test_layout_has_doors() -> Array[String]:
	var f: Array[String] = []
	var level: Node2D = await _new_level()
	if level.get_layout() == null:
		return ["layout missing"]
	if _doors(level).is_empty():
		f.append("layout has no door at all")
	_free_level(level)
	return f


func _test_doors_stop_player() -> Array[String]:
	var f: Array[String] = []
	for running: bool in [false, true]:
		var frames: int = RUN_FRAMES if running else WALK_FRAMES
		var level: Node2D = await _new_level()
		for rec: Dictionary in _doors(level):
			for side: Array in [[rec["from"], rec["to"]], [rec["to"], rec["from"]]]:
				var tag: String = side[0]
				var bx: float = _boundary_x(level, rec)
				# Start well inside the room, away from the walls.
				var room: Rect2 = level.get_room_world_rect(tag)
				var start_x: float = room.get_center().x
				await _place(level, tag, start_x)
				var dir: float = 1.0 if bx >= start_x else -1.0
				var err: String = await _drive(level, tag, dir, running, frames)
				if err != "":
					f.append("door %s|%s from %s (run=%s): %s" % [rec["from"], rec["to"], tag, str(running), err])
		_free_level(level)
	return f


func _test_e_still_works() -> Array[String]:
	var f: Array[String] = []
	var level: Node2D = await _new_level()
	for rec: Dictionary in _doors(level):
		for side: Array in [[rec["from"], rec["to"]], [rec["to"], rec["from"]]]:
			var tag: String = side[0]
			var bx: float = _boundary_x(level, rec)
			var room: Rect2 = level.get_room_world_rect(tag)
			await _place(level, tag, room.get_center().x)
			var player: CharacterBody2D = level.get_player()
			var dir: float = 1.0 if bx >= player.position.x else -1.0
			var err: String = await _drive(level, tag, dir, false, WALK_FRAMES)
			if err != "":
				f.append("E case %s: %s" % [tag, err])
			var area: Rect2 = level.get_trigger_area(tag, side[1])
			if not area.has_point(player.position):
				f.append("E case %s->%s: player %s not in trigger %s" % [tag, side[1], str(player.position), str(area)])
			if not level.get_interaction_prompt_visible() or level.get_interaction_prompt_text() != "[E] Enter":
				f.append("E case %s->%s: prompt '[E] Enter' not visible" % [tag, side[1]])
			var before: int = level.get_room_change_count()
			player.interact_pressed.emit()
			await physics_frame
			if level.get_current_room_tag() != side[1] or level.get_room_change_count() != before + 1:
				f.append("E case %s->%s: E did not move player exactly once" % [tag, side[1]])
			else:
				if absf(player.floor_y - _floor_y(level, side[1])) > 0.01:
					f.append("E case %s->%s: floor_y not updated" % [tag, side[1]])
				var cam: Camera2D = level.get_camera()
				var r: Rect2 = level.get_room_world_rect(side[1])
				if (
					cam.limit_left != int(r.position.x)
					or cam.limit_right != int(r.end.x)
					or cam.limit_top != int(r.position.y)
					or cam.limit_bottom != int(r.end.y)
				):
					f.append("E case %s->%s: camera limits not updated" % [tag, side[1]])
				if not _in_view(player):
					f.append("E case %s->%s: player not in view after E" % [tag, side[1]])
	_free_level(level)
	return f


func _test_outer_ends() -> Array[String]:
	var f: Array[String] = []
	for running: bool in [false, true]:
		var frames: int = RUN_FRAMES if running else WALK_FRAMES
		var level: Node2D = await _new_level()
		for tag: String in level.get_built_room_tags():
			for dir: float in [-1.0, 1.0]:
				await _place(level, tag, level.get_room_world_rect(tag).get_center().x)
				var err: String = await _drive(level, tag, dir, running, frames)
				if err != "":
					f.append("room %s dir %s run=%s: %s" % [tag, str(dir), str(running), err])
		_free_level(level)
	return f


func _test_only_player_blocked() -> Array[String]:
	var f: Array[String] = []
	var level: Node2D = await _new_level()
	var player: CharacterBody2D = level.get_player()
	if player.collision_mask == 1:
		f.append("player mask is only the default layer; no closure layer in it")
	for rec: Dictionary in _doors(level):
		var bx: float = _boundary_x(level, rec)
		for side: Array in [[rec["from"], rec["to"]], [rec["to"], rec["from"]]]:
			var tag: String = side[0]
			var other: String = side[1]
			var mover := CharacterBody2D.new()
			var shape := CollisionShape2D.new()
			var box := RectangleShape2D.new()
			box.size = Vector2(12.0, 14.0)
			shape.shape = box
			shape.position = Vector2(0.0, -7.0)
			mover.add_child(shape)
			root.add_child(mover)
			var dir: float = 1.0 if level.get_room_world_rect(other).get_center().x > bx else -1.0
			mover.global_position = Vector2(bx - dir * 40.0, _floor_y(level, tag))
			await physics_frame
			var target_x: float = bx + dir * 40.0
			for i in range(120):
				mover.move_and_collide(Vector2(dir * 2.0, 0.0))
				await physics_frame
			if (mover.global_position.x - target_x) * dir < 0.0:
				f.append("mover through %s -> %s stuck at x=%.1f" % [tag, other, mover.global_position.x])
			root.remove_child(mover)
			mover.free()
	_free_level(level)
	return f


func _test_arrive_and_continue() -> Array[String]:
	var f: Array[String] = []
	var level: Node2D = await _new_level()
	for rec: Dictionary in _doors(level):
		for side: Array in [[rec["from"], rec["to"]], [rec["to"], rec["from"]]]:
			var tag: String = side[0]
			var bx: float = _boundary_x(level, rec)
			var room: Rect2 = level.get_room_world_rect(tag)
			await _place(level, tag, room.get_center().x)
			var player: CharacterBody2D = level.get_player()
			var dir: float = 1.0 if bx >= player.position.x else -1.0
			var first_err: String = await _drive(level, tag, dir, false, WALK_FRAMES)
			if first_err != "":
				f.append("continue %s->%s approach: %s" % [tag, side[1], first_err])
			player.interact_pressed.emit()
			await physics_frame
			var start_x: float = player.position.x
			var err: String = await _drive(level, side[1], dir, false, 60)
			if err != "":
				f.append("continue %s->%s: %s" % [tag, side[1], err])
			if (player.position.x - start_x) * dir < 20.0:
				f.append("continue %s->%s: held by door after arriving" % [tag, side[1]])
	_free_level(level)
	return f


func _test_arrive_and_turn_back() -> Array[String]:
	var f: Array[String] = []
	var level: Node2D = await _new_level()
	for rec: Dictionary in _doors(level):
		for side: Array in [[rec["from"], rec["to"]], [rec["to"], rec["from"]]]:
			var tag: String = side[0]
			var other: String = side[1]
			var bx: float = _boundary_x(level, rec)
			var room: Rect2 = level.get_room_world_rect(tag)
			await _place(level, tag, room.get_center().x)
			var player: CharacterBody2D = level.get_player()
			var dir: float = 1.0 if bx >= player.position.x else -1.0
			var first_err: String = await _drive(level, tag, dir, false, WALK_FRAMES)
			if first_err != "":
				f.append("turn back %s->%s approach: %s" % [tag, other, first_err])
			player.interact_pressed.emit()
			await physics_frame
			var err: String = await _drive(level, other, -dir, false, WALK_FRAMES)
			if err != "":
				f.append("turn back %s->%s: %s" % [tag, other, err])
			var area: Rect2 = level.get_trigger_area(other, tag)
			if not area.has_point(player.position):
				f.append("turn back %s->%s: not in trigger after being stopped" % [tag, other])
			player.interact_pressed.emit()
			await physics_frame
			if level.get_current_room_tag() != tag:
				f.append("turn back %s->%s: E did not return the player" % [tag, other])
			elif not _in_view(player):
				f.append("turn back %s->%s: player not in view after last E" % [tag, other])
	_free_level(level)
	return f


func _test_visual_block_unchanged() -> Array[String]:
	var f: Array[String] = []
	var level: Node2D = await _new_level()
	for rec: Dictionary in _doors(level):
		var v: ColorRect = level.get_connector_visual(rec["from"], rec["to"]) as ColorRect
		var expect: Rect2 = level.get_trigger_area(rec["from"], rec["to"]).merge(
			level.get_trigger_area(rec["to"], rec["from"])
		)
		if v == null or v.color != Color(0.55, 0.42, 0.18):
			f.append("door visual colour changed or missing")
		elif Rect2(v.position, v.size) != expect:
			f.append("door visual rect %s != %s" % [str(Rect2(v.position, v.size)), str(expect)])
	_free_level(level)
	return f
