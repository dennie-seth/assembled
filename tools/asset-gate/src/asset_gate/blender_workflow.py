"""ComfyUI workflow against its generated-reference record (T-0480).

Implements DL-33 (``docs/decision-log.md``, "Generated references"): only SDXL
base, the project LoRA and the two listed IP-Adapter files may be behind a
generated reference, every image fed in must be a recorded, accepted input, and
"any other model in the workflow, such as ControlNet, needs its own decision".
``blender_files`` (T-0478) proves the workflow file is the one the record
hashes; this module reads what is inside it.

Only the ComfyUI *API format* is read (``{node_id: {class_type, inputs}}``,
what ``/prompt`` takes and what the repo's workflows use). Anything else --
not JSON, or JSON of another shape, including the editor's ``nodes``/``links``
export and a saved request (``{"prompt": {...}}``) -- fails and says so.

Rules (every node counts, connected to the output or not):

* **Models:** three sets are compared apart: checkpoint loaders with the
  record's ``base_model``, LoRA loaders with ``lora``, extra model loaders with
  ``other_models``. Only the file name is compared, so a subfolder in the
  workflow (``sdxl/x.safetensors``) matches the bare name in the record. One
  more or one fewer on either side fails and is named. Two different paths (or
  two records of one role) with one file name are ambiguous and fail.
* **Images:** each image loader's whole ``workflow_input`` (a backslash read as
  ``/``; a trailing `` [input]`` dropped, any other ``[...]`` suffix fails) is
  matched to exactly one ``input_images[].workflow_input`` and back. Missing,
  contradicting or ambiguous mappings fail, as does an input whose record is
  not valid. An ``is_changed`` sha256 on the loader must equal the record's.
* **Prompt and seed:** every sampler's positive prompt equals the record's
  ``prompt`` and its seed equals ``seed``. The negative prompt is traced
  separately, so a record that holds the negative text is named as such.
  Links are followed only through the primitive nodes (values) and the text and
  conditioning nodes (prompts), to an existing node and output 0.
* **Embeddings:** ``embedding:`` in any text node loads a file; it fails.
* **ControlNet:** any node whose type contains "controlnet" fails.
* **Unknown nodes:** only the node types listed below are understood. Every
  other type fails as "not supported", naming the node, whatever its inputs.
  ``CLIPTextEncodeSDXL`` is deliberately unsupported. In a listed node that
  loads nothing, a value naming a model or image file also fails (the
  ``filename_prefix`` of the save nodes is exempt).

To support a new node type: add it to the one set below that says what it does
(``_NO_LOAD`` if it loads nothing, ``_CONDITIONING``/``_PRIMITIVES`` if the
walk must pass through it), with a test. A node that loads a file needs its own
rule and a decision under DL-33 first.
"""

from __future__ import annotations

import json
import re
from typing import Any

CHECK_NAME = "blender_workflow"

_CHECKPOINT = {"CheckpointLoaderSimple": "ckpt_name"}
_LORA = {"LoraLoader": "lora_name", "LoraLoaderModelOnly": "lora_name"}
_EXTRA = {"IPAdapterModelLoader": "ipadapter_file", "CLIPVisionLoader": "clip_name"}
_IMAGE = {"LoadImage": "image", "LoadImageMask": "image"}
_SAMPLERS = {"KSampler": "seed", "KSamplerAdvanced": "noise_seed", "SamplerCustom": "noise_seed"}
_TEXT = "CLIPTextEncode"
_PRIMITIVES = {"PrimitiveInt", "PrimitiveString", "PrimitiveFloat", "PrimitiveBoolean"}
_CONDITIONING = {
    "ConditioningCombine",
    "ConditioningConcat",
    "ConditioningAverage",
    "ConditioningSetArea",
    "ConditioningSetAreaPercentage",
    "ConditioningSetMask",
    "ConditioningSetTimestepRange",
    "ConditioningZeroOut",
}
_SAVE = {"SaveImage", "PreviewImage"}
_NO_LOAD = {
    "VAEDecode",
    "VAEEncode",
    "VAEEncodeForInpaint",
    "EmptyLatentImage",
    "EmptyImage",
    "ImageScale",
    "ImageScaleBy",
    "ImageCrop",
    "ImageCompositeMasked",
    "ImagePadForOutpaint",
    "ImageInvert",
    "ImageToMask",
    "MaskToImage",
    "GrowMask",
    "SetLatentNoiseMask",
    "LatentUpscale",
    "LatentUpscaleBy",
    "SaveImage",
    "PreviewImage",
    "CLIPSetLastLayer",
    "IPAdapter",
    "IPAdapterAdvanced",
    *_CONDITIONING,
    *_PRIMITIVES,
}
_OUTPUTS = {  # number of outputs; every other listed type has 1
    "CheckpointLoaderSimple": 3,
    "LoraLoader": 2,
    "LoadImage": 2,
    "SamplerCustom": 2,
    "ImagePadForOutpaint": 2,
    "SaveImage": 0,
    "PreviewImage": 0,
}
_PROMPT_INPUTS = {  # the inputs of a conditioning node that carry a prompt
    "ConditioningCombine": ("conditioning_1", "conditioning_2"),
    "ConditioningConcat": ("conditioning_to", "conditioning_from"),
    "ConditioningAverage": ("conditioning_to", "conditioning_from"),
}
_ZERO = "\0zeroed"  # marks a prompt removed by ConditioningZeroOut
_SUPPORTED = {*_CHECKPOINT, *_LORA, *_EXTRA, *_IMAGE, *_SAMPLERS, _TEXT, *_NO_LOAD}
_FILE_EXT = (
    ".safetensors", ".ckpt", ".pt", ".pth", ".bin", ".gguf", ".onnx", ".sft",
    ".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff",
)  # fmt: skip
_SUFFIX = re.compile(r" \[([^\]]*)\]$")
_SHA = re.compile(r"[0-9a-f]{64}")
_MAX_HOPS = 64


def _norm(name: str) -> str:
    return name.strip().replace("\\", "/")


def _base(name: str) -> str:
    return _norm(name).rsplit("/", 1)[-1]


def _is_link(v: Any) -> bool:
    return (
        isinstance(v, list)
        and len(v) == 2
        and isinstance(v[0], str | int)
        and not isinstance(v[0], bool)
        and isinstance(v[1], int)
        and not isinstance(v[1], bool)
    )


def _image_name(v: str) -> tuple[str, str | None]:
    """(whole name, problem): backslash as ``/``, `` [input]`` dropped, other suffixes fail."""
    s = _norm(v)
    m = _SUFFIX.search(s)
    if m is None:
        return s, None
    if m.group(1) == "input":
        return s[: m.start()], None
    return s, f"has the suffix [{m.group(1)}], only [input] is accepted"


def _names_a_file(v: Any) -> str | None:
    """A text in ``v`` (also inside lists and objects) that names a model or image file."""
    if isinstance(v, str):
        s = _SUFFIX.sub("", v.strip()).casefold()
        return v if s.endswith(_FILE_EXT) else None
    if _is_link(v):
        return None
    for item in v.values() if isinstance(v, dict) else v if isinstance(v, list) else ():
        hit = _names_a_file(item)
        if hit is not None:
            return hit
    return None


def _label(nid: str, node: dict) -> str:
    title = (node.get("_meta") or {}).get("title") if isinstance(node.get("_meta"), dict) else None
    extra = f" titled {title!r}" if isinstance(title, str) and title else ""
    return f"node {nid!r} ({node['class_type']}{extra})"


def _load(data: bytes, rel: str) -> tuple[dict | None, str | None]:
    try:
        doc = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError) as exc:
        return None, f"{rel}: is not JSON ({exc})"
    shape = f"{rel}: is not a ComfyUI workflow (API format: node id -> class_type + inputs)"
    if not isinstance(doc, dict) or not doc:
        return None, shape
    for node in doc.values():
        if not (
            isinstance(node, dict)
            and isinstance(node.get("class_type"), str)
            and isinstance(node.get("inputs"), dict)
        ):
            return None, shape
    return doc, None


class _Check:
    def __init__(self, ref: dict, wf: dict, rel: str) -> None:
        self.ref, self.wf, self.rel = ref, wf, rel
        self.errors: list[str] = []
        self.visits = 0  # nodes whose prompt text was worked out (each at most once)
        self._memo: dict[str, tuple[str, ...] | None] = {}

    def err(self, msg: str) -> None:
        full = f"{self.rel}: {msg}"
        if full not in self.errors:
            self.errors.append(full)

    # -- graph helpers
    def node(self, link: Any) -> tuple[str, dict] | None:
        """The node a link points to, if it exists and has that output."""
        if not _is_link(link):
            return None
        nid = str(link[0])
        n = self.wf.get(nid)
        if not isinstance(n, dict):
            return None
        if not 0 <= link[1] < _OUTPUTS.get(n["class_type"], 1):
            return None
        return nid, n

    def links(self) -> None:
        """Every link in every node must name an existing node and one of its outputs."""
        for nid, node in self.wf.items():
            for key, v in node["inputs"].items():
                if not _is_link(v):
                    continue
                target = self.wf.get(str(v[0]))
                if not isinstance(target, dict):
                    self.err(
                        f"{_label(nid, node)}: input {key!r} links to node {v[0]!r}, "
                        "which does not exist"
                    )
                elif self.node(v) is None:
                    count = _OUTPUTS.get(target["class_type"], 1)
                    self.err(
                        f"{_label(nid, node)}: input {key!r} links to output {v[1]} of node "
                        f"{v[0]!r} ({target['class_type']}), which has {count} output(s)"
                    )

    def literal(self, v: Any, hops: int = 0) -> Any:
        """A literal value, following links only through primitive nodes."""
        if not _is_link(v):
            return v
        got = self.node(v)
        if got is None or hops > _MAX_HOPS or got[1]["class_type"] not in _PRIMITIVES:
            return None
        inputs = got[1]["inputs"]
        return self.literal(inputs["value"], hops + 1) if "value" in inputs else None

    def texts(self, link: Any, path: tuple[str, ...] = ()) -> tuple[str, ...] | None:
        """The distinct prompt texts behind a conditioning link, or None if not traceable.

        Remembered per node, with each text kept once, so a shared node costs one
        visit and the result cannot double at every level.
        """
        got = self.node(link)
        if got is None:
            return None
        nid, node = got
        if nid in self._memo:
            return self._memo[nid]
        if nid in path or len(path) > _MAX_HOPS:
            return None  # a cycle, or too deep
        self.visits += 1
        cls = node["class_type"]
        res: tuple[str, ...] | None = None
        if cls == _TEXT:
            t = self.literal(node["inputs"].get("text"))
            res = (t,) if isinstance(t, str) else None
        elif cls in _CONDITIONING:
            out: list[str] = []
            ok = True
            for key in _PROMPT_INPUTS.get(cls, ("conditioning",)):
                sub = self.texts(node["inputs"].get(key), (*path, nid))
                if sub is None:
                    ok = False
                    break
                out += sub
            if ok and cls == "ConditioningZeroOut":
                out.append(_ZERO)
            res = tuple(dict.fromkeys(out)) if ok and out else None
        self._memo[nid] = res
        return res

    # -- the rules
    def models(self) -> None:
        roles = {
            "checkpoint": (_CHECKPOINT, [self.ref.get("base_model")], "name"),
            "LoRA": (_LORA, [self.ref.get("lora")], "path"),
            "extra model": (_EXTRA, list(self.ref.get("other_models") or []), "name"),
        }
        for role, (table, records, key) in roles.items():
            found: dict[str, dict[str, str]] = {}  # file name -> {path: first node id}
            for nid, node in self.wf.items():
                cls = node["class_type"]
                if cls not in table:
                    continue
                v = node["inputs"].get(table[cls])
                if not isinstance(v, str) or not v.strip():
                    self.err(f"{_label(nid, node)}: {table[cls]} is not a literal file name")
                else:
                    found.setdefault(_base(v), {}).setdefault(_norm(v), nid)
            wanted: dict[str, int] = {}
            for m in records:
                if isinstance(m, dict) and isinstance(m.get(key), str):
                    wanted[_base(m[key])] = wanted.get(_base(m[key]), 0) + 1
            for name, paths in sorted(found.items()):
                if len(paths) > 1:
                    self.err(f"{role} {name!r} is ambiguous: loaded from {sorted(paths)}")
            for name, count in sorted(wanted.items()):
                if count > 1:
                    self.err(f"{role} {name!r} is ambiguous: the record lists it {count} times")
            for name in sorted(set(found) - set(wanted)):
                nid = next(iter(found[name].values()))
                self.err(
                    f"{role} {name!r} is loaded by the workflow (node {nid!r}) "
                    f"but not in the record as a {role}"
                )
            for name in sorted(set(wanted) - set(found)):
                self.err(
                    f"{role} {name!r} is in the record but no {role} loader "
                    "in the workflow loads it"
                )

    def images(self) -> None:
        loaded: dict[str, list[tuple[str, dict]]] = {}
        for nid, node in self.wf.items():
            cls = node["class_type"]
            if cls not in _IMAGE:
                continue
            v = node["inputs"].get(_IMAGE[cls])
            if not isinstance(v, str) or not v.strip():
                self.err(f"{_label(nid, node)}: image is not a literal file name")
                continue
            name, bad = _image_name(v)
            if bad:
                self.err(f"{_label(nid, node)}: image {v!r} {bad}")
            else:
                loaded.setdefault(name, []).append((nid, node))
        recorded: dict[str, list[dict]] = {}
        for item in self.ref.get("input_images") or []:
            if not isinstance(item, dict) or not isinstance(item.get("workflow_input"), str):
                self.err("an input_images entry has no workflow_input")
                continue
            name, _ = _image_name(item["workflow_input"])
            recorded.setdefault(name, []).append(item)
            rec = item.get("record")
            inner = rec.get("sha256") if isinstance(rec, dict) else None
            kind = rec.get("kind") if isinstance(rec, dict) else None
            if kind not in ("generated", "drawing", "picture") or not (
                isinstance(inner, str) and _SHA.fullmatch(inner) and inner == item.get("sha256")
            ):
                self.err(f"input image {name!r}: its record is not a valid input record")
        for name, items in sorted(recorded.items()):
            if len(items) > 1:
                same = len({i.get("sha256") for i in items}) == 1
                what = "ambiguous: listed more than once" if same else "contradicting records"
                self.err(f"input image {name!r}: {what} for one workflow_input")
        for name, nodes in sorted(loaded.items()):
            nids = [n for n, _ in nodes]
            if len(nids) > 1:
                self.err(f"input image {name!r}: ambiguous, loaded by {len(nids)} nodes {nids}")
            if name not in recorded:
                self.err(
                    f"input image {name!r} (node {nids[0]!r}) is loaded but not in input_images"
                )
            elif len(recorded[name]) == 1:
                for nid, node in nodes:
                    self._is_changed(nid, node, name, recorded[name][0].get("sha256"))
        for name in sorted(set(recorded) - set(loaded)):
            self.err(f"input image {name!r} is in input_images but no image loader loads it")

    def _is_changed(self, nid: str, node: dict, name: str, want: Any) -> None:
        for holder in (node, node["inputs"]):
            if "is_changed" not in holder:
                continue
            v = holder["is_changed"]
            if isinstance(v, list) and len(v) == 1:
                v = v[0]
            if not isinstance(v, str) or v.strip().casefold() != want:
                self.err(
                    f"{_label(nid, node)}: is_changed does not equal the sha256 "
                    f"of the recorded input {name!r}"
                )

    def sampling(self) -> None:
        prompt, seed = self.ref.get("prompt"), self.ref.get("seed")
        samplers = [(n, d) for n, d in self.wf.items() if d["class_type"] in _SAMPLERS]
        if not samplers:
            self.err("no sampler node, so the prompt and seed cannot be checked")
            return
        for nid, node in samplers:
            lab = _label(nid, node)
            key = _SAMPLERS[node["class_type"]]
            got = self.literal(node["inputs"].get(key))
            if isinstance(got, bool) or not isinstance(got, int):
                self.err(f"{lab}: seed is not a whole number the check can read")
            elif got != seed:
                self.err(f"{lab}: seed {got} differs from the record's seed {seed}")
            pos = self.texts(node["inputs"].get("positive"))
            neg = self.texts(node["inputs"].get("negative"))
            if neg is None:
                self.err(f"{lab}: negative prompt cannot be traced to a text node")
            if pos is None:
                self.err(f"{lab}: positive prompt cannot be traced to a text node")
                continue
            if _ZERO in pos:
                self.err(f"{lab}: positive prompt passes through ConditioningZeroOut (removed)")
                continue
            for t in pos:
                if t != prompt:
                    why = " (the record holds the negative prompt)" if neg and prompt in neg else ""
                    self.err(f"{lab}: positive prompt differs from the record's prompt{why}")
                    break

    def forbidden(self) -> None:
        for nid, node in self.wf.items():
            cls = node["class_type"]
            lab = _label(nid, node)
            if "controlnet" in cls.casefold():
                self.err(f"{lab}: ControlNet is not allowed in a generated reference (DL-33)")
            elif cls not in _SUPPORTED:
                self.err(f"{lab}: not supported -- node type {cls} is not one the check knows")
            elif cls == _TEXT:
                t = self.literal(node["inputs"].get("text"))
                if not isinstance(t, str):
                    self.err(f"{lab}: text is not a literal the check can read")
                elif "embedding:" in t.casefold():
                    self.err(f"{lab}: an embedding in the text loads a file, not allowed")
            elif cls in _NO_LOAD:
                for key, v in node["inputs"].items():
                    if cls in _SAVE and key == "filename_prefix":
                        continue
                    hit = _names_a_file(v)
                    if hit is not None:
                        self.err(
                            f"{lab}: not supported -- {cls} names the file {hit!r} in "
                            f"{key}; the check cannot tell what it loads"
                        )
                        break


def check_workflow(ref: dict, data: bytes, workflow_path: str) -> list[str]:
    """Problems found when a workflow's contents are held against its record.

    Args:
        ref: the ``generated_references`` entry (or nested generated record).
        data: the bytes of the workflow file, already matched to its sha256.
        workflow_path: the repo path, used to name the file in each message.

    Returns:
        A list of messages; empty when the workflow matches the record.
    """
    wf, why = _load(data, workflow_path)
    if wf is None:
        return [why or f"{workflow_path}: unreadable"]
    c = _Check(ref, wf, workflow_path)
    c.forbidden()
    c.links()
    c.models()
    c.images()
    c.sampling()
    return c.errors
