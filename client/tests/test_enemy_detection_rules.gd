extends SceneTree
## Rules of the side-on sensors and the blockout Watcher that no other test pins down: when the
## detection signals fire, how a patrol moves, and what hiding blocks.
##
## Run headless (from client/):
##   godot --headless --script tests/test_enemy_detection_rules.gd
## Exit 0 on PASS, 1 on any failure.

const Sound := preload("res://sensors/sound_radius_sensor_v2.gd")
const Proximity := preload("res://sensors/proximity_patrol_sensor_v2.gd")
const Proximity2D := preload("res://sensors/proximity_patrol_sensor.gd")
const Watcher := preload("res://scripts/watcher_controller_sideon.gd")
const TILE: float = 16.0

var _failures: Array[String] = []


## Blocks only the listed sensor types.
class Blocker:
	var types: Array[int] = []

	func _init(blocked: Array[int]) -> void:
		types = blocked

	func blocks_sensor(sensor_type: int) -> bool:
		return sensor_type in types


func _init() -> void:
	_run.call_deferred()


func _run() -> void:
	_test_signals("sound", Sound.new())
	_test_signals("proximity", Proximity.new())
	_test_patrol_route()
	_test_exact_reach()
	_test_patrol_that_cannot_move()
	await _test_watcher_blocking()
	await _test_watcher_detection_signal()
	await _test_watcher_patrol()
	if _failures.is_empty():
		print("T-0469 PASS: enemy detection rules")
		quit(0)
	else:
		for failure: String in _failures:
			printerr("enemy detection rules FAIL: " + failure)
		quit(1)


func _expect(actual: Variant, expected: Variant, what: String) -> void:
	if actual != expected:
		_failures.append("%s: expected %s, got %s" % [what, expected, actual])


func _test_signals(label: String, sensor: Node) -> void:
	var log: Array = []
	sensor.target_detected.connect(func(x: float) -> void: log.append(x))
	sensor.target_cleared.connect(func() -> void: log.append("cleared"))
	var near: float = TILE
	var far: float = 20.0 * TILE
	var after_each: Array = []
	for x: float in [far, near, near, far, far, near]:
		sensor.check(x)
		after_each.append(log.duplicate())
		log.clear()
	_expect(after_each, [[], [near], [], ["cleared"], [], [near]], label + " signals fire once per change")
	sensor.free()


func _test_patrol_route() -> void:
	var sensor := Proximity.new()
	sensor.tile_size = TILE
	sensor.patrol_speed_tiles_per_sec = 2.0
	sensor.waypoints = [0.0, 32.0, -32.0]
	# 16 px per half second. 0 -> 32 -> -32 -> 0, then round again.
	var seen: Array = []
	for _step: int in range(9):
		sensor.advance(0.5)
		seen.append(sensor.entity_plane_x)
	_expect(seen, [16.0, 32.0, 16.0, 0.0, -16.0, -32.0, -16.0, 0.0, 16.0], "patrol visits waypoints in order")
	sensor.free()


func _test_exact_reach() -> void:
	var proximity := Proximity.new()
	var reach: float = proximity.catch_radius_tiles * proximity.tile_size
	_expect(proximity.check(reach), true, "caught at exactly the catch radius")
	_expect(proximity.check(reach + 0.5), false, "not caught just outside it")
	proximity.free()
	var sound := Sound.new()
	_expect(sound.check(3.0 * TILE), false, "a player who never ran is not heard at running distance")
	sound.free()


func _test_patrol_that_cannot_move() -> void:
	for route: Array in [[40.0], [40.0, 40.0]]:
		var sensor := Proximity.new()
		sensor.waypoints.assign(route)
		sensor.advance(1.0)
		sensor.advance(1.0)
		_expect(sensor.entity_plane_x, 40.0, "patrol %s stops at its only position" % [route])
		sensor.free()

		var sensor_2d := Proximity2D.new()
		for x: float in route:
			sensor_2d.waypoints.append(Vector2(x, 0.0))
		sensor_2d.advance(1.0)
		sensor_2d.advance(1.0)
		_expect(sensor_2d.entity_position, Vector2(40.0, 0.0), "2D patrol %s stops" % [route])
		sensor_2d.free()


func _watcher(left: float, right: float) -> Node:
	var watcher := Watcher.new()
	watcher.patrol_left_x = left
	watcher.patrol_right_x = right
	root.add_child(watcher)
	if not watcher.is_node_ready():
		await watcher.ready
	return watcher


func _test_watcher_blocking() -> void:
	# The Watcher starts at 0 facing left. Each spot is reached by the named sensors only.
	var ahead: float = -5.5 * TILE     # sight only
	var behind: float = 4.0 * TILE     # sound only, when running
	var touching: float = 1.0 * TILE   # sound and proximity, from behind
	var cases: Array = [
		["sight sees ahead", ahead, false, [], true],
		["hiding blocks sight", ahead, false, [0], false],
		["blocking other senses leaves sight", ahead, false, [1, 2], true],
		["running is heard behind", behind, true, [], true],
		["hiding blocks sound", behind, true, [1], false],
		["blocking other senses leaves sound", behind, true, [0, 2], true],
		["proximity alone catches", touching, false, [0, 1], true],
		["hiding from everything", touching, true, [0, 1, 2], false],
		["out of reach", 10.0 * TILE, true, [], false],
	]
	for case: Array in cases:
		var watcher: Node = await _watcher(-1000.0, 1000.0)
		var blocked: Array[int] = []
		blocked.assign(case[3])
		_expect(watcher.check_player(case[1], case[2], [Blocker.new(blocked)]), case[4], case[0])
		watcher.free()


func _test_watcher_detection_signal() -> void:
	var watcher: Node = await _watcher(-1000.0, 1000.0)
	var count: Array[int] = [0]
	watcher.player_detected.connect(func() -> void: count[0] += 1)
	_expect(watcher.detects_player, false, "a new Watcher detects nobody")
	var cone: PackedVector2Array = watcher.get_node("SightCone").polygon
	_expect(cone.size(), 12, "the drawn sight cone has a tip and 11 edge points")
	for i: int in range(1, cone.size()):
		# 100 degrees wide, centred on the direction faced, reaching as far as the Watcher sees.
		var expected := Vector2.LEFT.rotated(deg_to_rad(-50.0 + 10.0 * (i - 1))) * 6.0 * TILE
		_expect(cone[i].distance_to(expected) < 0.01, true, "drawn sight cone point %d" % i)
	var far: float = 20.0 * TILE
	for x: float in [far, -TILE, -TILE, far, -TILE]:
		watcher.check_player(x, false, [])
	_expect(count[0], 2, "player_detected fires once per new detection")
	watcher.free()


func _test_watcher_patrol() -> void:
	var watcher: Node = await _watcher(-4.0, 4.0)
	_expect(watcher.get_facing_dir(), -1.0, "the Watcher starts facing left")
	var turns: Array = []
	var lowest: float = 0.0
	var highest: float = 0.0
	for _frame: int in range(90):
		await physics_frame
		var facing: float = watcher.get_facing_dir()
		if turns.is_empty() or turns[-1] != facing:
			turns.append(facing)
		lowest = minf(lowest, watcher.position.x)
		highest = maxf(highest, watcher.position.x)
	# 32 px per second for 1.5 s covers the 8 px route several times.
	_expect(turns.slice(0, 4), [-1.0, 1.0, -1.0, 1.0], "the Watcher turns at both ends")
	_expect(lowest <= -4.0 and lowest > -6.0, true, "left end reached and not overrun (%s)" % lowest)
	_expect(highest >= 4.0 and highest < 6.0, true, "right end reached and not overrun (%s)" % highest)
	watcher.free()
