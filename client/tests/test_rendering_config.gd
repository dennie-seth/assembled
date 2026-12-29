## Regression test: the project's rendering method must be a value Godot recognises.
##
## An unknown value is not a load error. The engine prints one line and falls back to
## Forward+, so a typo silently changes the renderer (project.godot carried
## "gl_compatible" from T-0060 on; the valid name is "gl_compatibility").
##
## Run: godot --headless --script tests/test_rendering_config.gd
extends SceneTree

const VALID_METHODS: Array[String] = ["forward_plus", "mobile", "gl_compatibility"]
const KEYS: Array[String] = [
	"rendering/renderer/rendering_method",
	"rendering/renderer/rendering_method.mobile",
]


func _initialize() -> void:
	var config := ConfigFile.new()
	var failures: int = 0
	if config.load("res://project.godot") != OK:
		printerr("FAIL: could not read res://project.godot")
		quit(1)
		return
	for key: String in KEYS:
		var section: String = key.get_slice("/", 0)
		var name: String = key.trim_prefix(section + "/")
		if not config.has_section_key(section, name):
			continue
		var value: String = str(config.get_value(section, name))
		if value not in VALID_METHODS:
			printerr("FAIL: %s is '%s'; expected one of %s" % [key, value, VALID_METHODS])
			failures += 1
	if failures == 0:
		print("T-0468 PASS: RENDERING CONFIG PASS")
	quit(1 if failures > 0 else 0)
