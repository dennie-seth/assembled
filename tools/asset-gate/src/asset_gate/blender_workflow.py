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
export -- fails and says so.

Rules (every node counts, connected to the output or not):

* **Models:** the checkpoint, LoRA and extra model file names in the workflow
  are the same set as the record's ``base_model``, ``lora`` and
  ``other_models``. Only the file name is compared, so a subfolder in the
  workflow (``sdxl/x.safetensors``) matches the bare name in the record. One
  more or one fewer on either side fails and is named.
* **Images:** each image loader's file is matched to exactly one
  ``input_images[].workflow_input`` and back. Missing, contradicting or
  ambiguous mappings fail, as does an input whose record is not valid.
* **Prompt and seed:** every sampler's positive prompt equals the record's
  ``prompt`` and its seed equals ``seed``. The negative prompt is traced
  separately, so a record that holds the negative text is named as such.
* **ControlNet:** any node whose type contains "controlnet" fails.
* **Unknown nodes:** a node type not known here that holds a literal model or
  image file name fails as "not supported", naming the node.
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
_MODEL_EXT = (".safetensors", ".ckpt", ".pt", ".pth", ".bin", ".gguf", ".onnx", ".sft")
_IMAGE_EXT = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff")
_SHA = re.compile(r"[0-9a-f]{64}")
_MAX_HOPS = 64


def _base(name: str) -> str:
    return name.replace("\\", "/").rsplit("/", 1)[-1]


def _is_link(v: Any) -> bool:
    return isinstance(v, list) and len(v) == 2 and isinstance(v[0], str | int)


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

    def err(self, msg: str) -> None:
        full = f"{self.rel}: {msg}"
        if full not in self.errors:
            self.errors.append(full)

    # -- graph helpers
    def node(self, link: Any) -> tuple[str, dict] | None:
        if not _is_link(link):
            return None
        nid = str(link[0])
        n = self.wf.get(nid)
        return (nid, n) if isinstance(n, dict) else None

    def literal(self, v: Any, hops: int = 0) -> Any:
        """A literal value, following links to a node that holds one in ``value``."""
        if not _is_link(v):
            return v
        got = self.node(v)
        if got is None or hops > _MAX_HOPS:
            return None
        inputs = got[1]["inputs"]
        return self.literal(inputs["value"], hops + 1) if "value" in inputs else None

    def texts(self, link: Any, seen: frozenset[str] = frozenset()) -> list[str] | None:
        """The prompt texts behind a conditioning link, or None if not traceable."""
        got = self.node(link)
        if got is None or got[0] in seen or len(seen) > _MAX_HOPS:
            return None
        nid, node = got
        seen = seen | {nid}  # the path so far: a reused node is fine, a cycle is not
        if node["class_type"] == _TEXT:
            t = self.literal(node["inputs"].get("text"))
            return [t] if isinstance(t, str) else None
        out: list[str] = []
        for key, v in node["inputs"].items():
            if key.startswith("conditioning") and _is_link(v):
                sub = self.texts(v, seen)
                if sub is None:
                    return None
                out += sub
        return out or None

    # -- the four rules
    def models(self) -> None:
        found: dict[str, list[str]] = {}
        for nid, node in self.wf.items():
            cls = node["class_type"]
            for table in (_CHECKPOINT, _LORA, _EXTRA):
                if cls in table:
                    v = node["inputs"].get(table[cls])
                    if not isinstance(v, str) or not v.strip():
                        self.err(f"{_label(nid, node)}: {table[cls]} is not a literal file name")
                    else:
                        found.setdefault(_base(v), []).append(nid)
        wanted: set[str] = set()
        bm = self.ref.get("base_model")
        if isinstance(bm, dict) and isinstance(bm.get("name"), str):
            wanted.add(_base(bm["name"]))
        lora = self.ref.get("lora")
        if isinstance(lora, dict) and isinstance(lora.get("path"), str):
            wanted.add(_base(lora["path"]))
        for m in self.ref.get("other_models") or []:
            if isinstance(m, dict) and isinstance(m.get("name"), str):
                wanted.add(_base(m["name"]))
        for name in sorted(set(found) - wanted):
            self.err(
                f"model {name!r} is loaded by the workflow (node {found[name][0]!r}) "
                "but not in the record"
            )
        for name in sorted(wanted - set(found)):
            self.err(f"model {name!r} is in the record but no loader in the workflow loads it")

    def images(self) -> None:
        loaded: dict[str, list[str]] = {}
        for nid, node in self.wf.items():
            cls = node["class_type"]
            if cls in _IMAGE:
                v = node["inputs"].get(_IMAGE[cls])
                if not isinstance(v, str) or not v.strip():
                    self.err(f"{_label(nid, node)}: image is not a literal file name")
                else:
                    loaded.setdefault(_base(v), []).append(nid)
        recorded: dict[str, list[dict]] = {}
        for item in self.ref.get("input_images") or []:
            if not isinstance(item, dict) or not isinstance(item.get("workflow_input"), str):
                self.err("an input_images entry has no workflow_input")
                continue
            name = _base(item["workflow_input"])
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
        for name, nids in sorted(loaded.items()):
            if len(nids) > 1:
                self.err(f"input image {name!r}: ambiguous, loaded by {len(nids)} nodes {nids}")
            if name not in recorded:
                self.err(
                    f"input image {name!r} (node {nids[0]!r}) is loaded but not in input_images"
                )
        for name in sorted(set(recorded) - set(loaded)):
            self.err(f"input image {name!r} is in input_images but no image loader loads it")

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
            if pos is None:
                self.err(f"{lab}: positive prompt cannot be traced to a text node")
                continue
            for t in pos:
                if t != prompt:
                    why = " (the record holds the negative prompt)" if neg and prompt in neg else ""
                    self.err(f"{lab}: positive prompt differs from the record's prompt{why}")
                    break

    def forbidden(self) -> None:
        known = {*_CHECKPOINT, *_LORA, *_EXTRA, *_IMAGE, *_SAMPLERS, _TEXT}
        for nid, node in self.wf.items():
            cls = node["class_type"]
            if "controlnet" in cls.casefold():
                self.err(
                    f"{_label(nid, node)}: ControlNet is not allowed in a generated "
                    "reference (DL-33)"
                )
            elif cls not in known:
                exts = _MODEL_EXT + _IMAGE_EXT
                for key, v in node["inputs"].items():
                    if isinstance(v, str) and v.strip().casefold().endswith(exts):
                        self.err(
                            f"{_label(nid, node)}: not supported -- node type {cls} names "
                            f"the file {v!r} in {key}; the check cannot tell what it loads"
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
    c.models()
    c.images()
    c.sampling()
    return c.errors
