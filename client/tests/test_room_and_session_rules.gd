extends SceneTree
## Room layout, tear and first-run rules that no other test pins down.
##
## Run headless (from client/):
##   godot --headless --script tests/test_room_and_session_rules.gd
## Exit 0 on PASS, 1 on any failure.

const Tear := preload("res://tear_node.gd")
const OfflineMode := preload("res://offline_mode.gd")
const MARKER_PATH: String = "user://test_room_and_session_rules_chroma"

var _failures: Array[String] = []


func _init() -> void:
	_test_layout()
	_test_pocket_pool_is_fixed_by_the_first_crossing()
	_test_chain_tear_can_be_locked_again()
	_test_offline_mode()
	_test_first_run_reachability()
	_test_chroma_explanation_timing()
	if _failures.is_empty():
		print("T-0474 PASS: room and session rules")
		quit(0)
	else:
		for failure: String in _failures:
			printerr("room and session rules FAIL: " + failure)
		quit(1)


func _expect(actual: Variant, expected: Variant, what: String) -> void:
	if actual != expected:
		_failures.append("%s: expected %s, got %s" % [what, expected, actual])


func _test_layout() -> void:
	var layout := RoomLayout.new()
	var error: String = layout._load_from_dict({
		"tile_size_px": 10,
		"rooms": [
			{"anchor_tag": "a", "origin": {"x": 5, "y": 6}, "size": {"w": 2, "h": 3}},
			{"anchor_tag": "b", "origin": {"x": 9, "y": 7}, "size": {"w": 1, "h": 4}},
		],
		"connections": [{"from": "a", "to": "b", "type": "door"}],
	})
	_expect(error, "", "a small layout loads")
	_expect(layout.get_bounding_rect_px(), Rect2(50, 60, 50, 50), "bounds hold the rooms and nothing else")
	_expect(layout.get_connections()[0]["branch"], false, "a connection is a branch only if it says so")
	layout.get_connections()[0]["to"] = "changed"
	_expect(layout.get_connections()[0]["to"], "b", "changing a returned connection leaves the layout alone")


func _test_pocket_pool_is_fixed_by_the_first_crossing() -> void:
	var tear := Tear.new(1, "tear", Tear.TearType.POCKET)
	_expect(tear.is_open(), true, "a pocket tear is never locked")
	tear.cross([], [])
	tear.cross([], ["first"])
	tear.cross([], ["second", "third"])
	_expect(tear.get_pocket_pool(), ["first"], "a later crossing cannot change the pool (INV-6)")


func _test_chain_tear_can_be_locked_again() -> void:
	var tear := ChainTear.new()
	var inventory: Array[String] = [ChainTear.REQUIRED_KEY]
	_expect(tear.attempt_cross(inventory), "", "the key opens the tear")
	tear.reset()
	_expect(tear.is_open, false, "reset locks the tear")
	_expect(tear.attempt_cross(inventory) == "", false, "a reset tear needs a key again")


func _test_offline_mode() -> void:
	var offline := OfflineMode.new()
	_expect(offline.is_server_reachable(), true, "the server counts as reachable until a fetch fails")
	for case: Array in [
		[NoteClient.STATE_TIMEOUT, false],
		[NoteClient.STATE_HTTP_4XX, true],
		[NoteClient.STATE_NETWORK_ERROR, false],
		[NoteClient.STATE_HTTP_5XX, true],
		[NoteClient.STATE_TIMEOUT, false],
		[NoteClient.STATE_OK, true],
	]:
		offline._on_notes_fetched(1, case[0], 0, "")
		_expect(offline.is_server_reachable(), case[1], "reachable after fetch state %s" % case[0])
		_expect(offline.request_completion(), case[1], "ending available after fetch state %s" % case[0])


func _sequence() -> FirstRunSequence:
	var sequence := FirstRunSequence.new()
	sequence.set_chroma_marker_path(MARKER_PATH)
	return sequence


func _test_first_run_reachability() -> void:
	var sequence: FirstRunSequence = _sequence()
	_expect(sequence.is_server_reachable(), true, "a new session counts as reachable")
	sequence.notify_reachability(false)
	_expect(sequence.is_server_reachable(), false, "a lost server is noticed before the identity arrives")
	# A success with no phrase in it: the server answered, but there is no identity.
	sequence._on_identity_received(NoteClient.STATE_OK, 200, "")
	_expect(sequence.is_server_reachable(), true, "any answer proves the server is there")
	_expect(sequence.get_state(), FirstRunSequence.State.IDENTITY_FAILED, "no phrase means no identity")


func _test_chroma_explanation_timing() -> void:
	DirAccess.remove_absolute(MARKER_PATH)
	var shown: Array[int] = [0]
	var wait: float = FirstRunSequence.BASELINE_EXPLORATION_SECS
	var sequence: FirstRunSequence = _sequence()
	sequence.chroma_explanation_ready.connect(func(_text: String) -> void: shown[0] += 1)
	sequence._enter_room()
	sequence.tick(wait - 0.5)
	_expect(shown[0], 0, "the explanation waits")
	sequence.tick(0.5)
	_expect(shown[0], 1, "the explanation appears exactly when the wait is over")
	sequence.tick(wait)
	sequence._enter_room()
	sequence.tick(wait)
	_expect(shown[0], 1, "the explanation appears once, even after entering again")
	DirAccess.remove_absolute(MARKER_PATH)
