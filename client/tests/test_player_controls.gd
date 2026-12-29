extends SceneTree
## What the keyboard does to both player controllers: which keys move, run and interact, and that
## one press of the interact key is one interaction however long it is held.
##
## Run headless (from client/):
##   godot --headless --script tests/test_player_controls.gd
## Exit 0 on PASS, 1 on any failure.

const FreePlayer := preload("res://scripts/player_controller.gd")
const SideOnPlayer := preload("res://player_controller.gd")

var _failures: Array[String] = []


func _init() -> void:
	_run.call_deferred()


func _run() -> void:
	await _test_movement_keys()
	await _test_hiding_ignores_movement()
	_test_interact_key("free", FreePlayer.new())
	_test_interact_key("side-on", SideOnPlayer.new())
	_test_side_on_noise()
	_test_side_on_gap_reach()
	if _failures.is_empty():
		print("T-0470 PASS: player controls")
		quit(0)
	else:
		for failure: String in _failures:
			printerr("player controls FAIL: " + failure)
		quit(1)


func _expect(actual: Variant, expected: Variant, what: String) -> void:
	if actual != expected:
		_failures.append("%s: expected %s, got %s" % [what, expected, actual])


func _key(keycode: Key, pressed: bool = true, echo: bool = false) -> InputEventKey:
	var event := InputEventKey.new()
	event.keycode = keycode
	event.physical_keycode = keycode
	event.pressed = pressed
	event.echo = echo
	return event


func _hold(keys: Array, pressed: bool) -> void:
	for keycode: Key in keys:
		Input.parse_input_event(_key(keycode, pressed))
	Input.flush_buffered_events()


func _free_player() -> Node:
	var player := FreePlayer.new()
	root.add_child(player)
	if not player.is_node_ready():
		await player.ready
	return player


func _test_movement_keys() -> void:
	var player: Node = await _free_player()
	var walk: float = FreePlayer.WALK_SPEED
	var diagonal: Vector2 = Vector2(1.0, 1.0).normalized() * walk
	var cases: Array = [
		[[], Vector2.ZERO, "IDLE"],
		[[KEY_RIGHT], Vector2.RIGHT * walk, "WALK"],
		[[KEY_D], Vector2.RIGHT * walk, "WALK"],
		[[KEY_LEFT], Vector2.LEFT * walk, "WALK"],
		[[KEY_A], Vector2.LEFT * walk, "WALK"],
		[[KEY_DOWN], Vector2.DOWN * walk, "WALK"],
		[[KEY_S], Vector2.DOWN * walk, "WALK"],
		[[KEY_UP], Vector2.UP * walk, "WALK"],
		[[KEY_W], Vector2.UP * walk, "WALK"],
		[[KEY_D, KEY_S], diagonal, "WALK"],
		[[KEY_A, KEY_D], Vector2.ZERO, "IDLE"],
		[[KEY_D, KEY_SHIFT], Vector2.RIGHT * FreePlayer.RUN_SPEED, "RUN"],
		[[KEY_SHIFT], Vector2.ZERO, "IDLE"],
	]
	for case: Array in cases:
		var names: String = ", ".join(case[0].map(func(k: Key) -> String: return OS.get_keycode_string(k)))
		_hold(case[0], true)
		player._physics_process(0.016)
		_hold(case[0], false)
		_expect(player.velocity.is_equal_approx(case[1]), true, "keys [%s] move by %s (got %s)" % [names, case[1], player.velocity])
		_expect(player.get_state_name(), case[2], "keys [%s] state" % names)
		_expect(player.is_making_noise(), case[2] == "RUN", "keys [%s] noise" % names)
	player.free()


func _test_hiding_ignores_movement() -> void:
	var player: Node = await _free_player()
	player.enter_hiding()
	_hold([KEY_D], true)
	player._physics_process(0.016)
	_expect(player.velocity, Vector2.ZERO, "a hidden player does not move")
	_expect(player.get_state_name(), "HIDE", "a hidden player stays hidden while a key is held")
	player.exit_hiding()
	player._physics_process(0.016)
	_expect(player.velocity.x > 0.0, true, "a player who left hiding moves again")
	_hold([KEY_D], false)
	player.free()


func _test_interact_key(label: String, player: Node) -> void:
	var count: Array[int] = [0]
	player.interact_pressed.connect(func() -> void: count[0] += 1)
	var cases: Array = [
		[_key(KEY_E), 1, "E"],
		[_key(KEY_SPACE), 1, "Space"],
		[_key(KEY_E, false), 0, "releasing E"],
		[_key(KEY_E, true, true), 0, "holding E"],
		[_key(KEY_SPACE, true, true), 0, "holding Space"],
		[_key(KEY_Q), 0, "Q"],
		[InputEventMouseButton.new(), 0, "a mouse button"],
	]
	for case: Array in cases:
		count[0] = 0
		player._unhandled_input(case[0])
		_expect(count[0], case[1], "%s player, interactions from %s" % [label, case[2]])
	player.free()


func _test_side_on_noise() -> void:
	var player := SideOnPlayer.new()
	_expect(player.is_loud, false, "a new side-on player is quiet")
	player.apply_input(1.0, false)
	player.update_state(0.016)
	_expect(player.velocity.x, SideOnPlayer.WALK_SPEED, "a side-on player walks unless told to run")
	player.apply_input(1.0, true)
	player.update_state(0.016)
	_expect(player.is_loud, true, "running is loud")
	player.apply_die()
	player.update_state(0.016)
	_expect(player.is_loud, false, "a dead player is quiet")
	player.free()


func _test_side_on_gap_reach() -> void:
	# The body is 12 px wide. Walking right for 0.1 s moves it 8 px.
	for case: Array in [
		[Rect2(5.0, -7.0, 16.0, 14.0), 0.0, true, "overlapping now"],
		[Rect2(5.0, -7.0, 16.0, 14.0), -1.0, true, "overlapping now, while turning away"],
		[Rect2(7.0, -7.0, 16.0, 14.0), 0.0, false, "just out of reach"],
		[Rect2(13.0, -7.0, 16.0, 14.0), 1.0, true, "reached this frame"],
		[Rect2(15.0, -7.0, 16.0, 14.0), 1.0, false, "not reached this frame"],
	]:
		var player := SideOnPlayer.new()
		player.drop_gaps = [case[0]]
		player.apply_input(case[1], false)
		player.update_state(0.1)
		_expect(player.anim_state == SideOnPlayer.AnimState.DIE, case[2], "gap " + case[3])
		player.free()
