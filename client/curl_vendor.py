"""Build a verified, HTTP-only static curl for the native client."""
import hashlib
import io
import json
import os
import platform
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent / "vendor"
VERSION = (ROOT / "curl.version").read_text(encoding="ascii").strip()
PINS = {"8.24.0": "879678355aba249bff88332d297dae28c606dbd435720faa52d166c2abf15ef4"}
SHA256 = PINS[VERSION]
NAME = f"curl-{VERSION}"
ARCHIVE = NAME + ".tar.gz"
URL = "https://curl.se/download/" + ARCHIVE
LIB = "libcurl.lib" if os.name == "nt" else "libcurl.a"
LIMIT = 16 * 1024 * 1024


def digest(data):
    return hashlib.sha256(data).hexdigest()


def source(root):
    archive = root / ARCHIVE
    if archive.exists():
        with archive.open("rb") as f:
            data = f.read(LIMIT + 1)
    else:
        with urllib.request.urlopen(URL, timeout=60) as response:
            data = response.read(LIMIT + 1)
    if len(data) > LIMIT or digest(data) != SHA256:
        raise ValueError(f"SHA-256 mismatch for {archive}. Supply the verified archive from {URL}")
    if not archive.exists():
        with tempfile.TemporaryDirectory(dir=root) as temp:
            staged = Path(temp) / ARCHIVE
            staged.write_bytes(data)
            staged.replace(archive)
    return data


def build(data, work, prefix):
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tf:
        tf.extractall(work, filter="data")
    flags = [
        "CMAKE_BUILD_TYPE=Release", "CMAKE_POSITION_INDEPENDENT_CODE=ON",
        "CMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded", "CMAKE_INSTALL_LIBDIR=lib",
        "BUILD_SHARED_LIBS=OFF", "BUILD_CURL_EXE=OFF", "BUILD_TESTING=OFF",
        "BUILD_EXAMPLES=OFF", "CURL_ENABLE_SSL=OFF", "CURL_USE_OPENSSL=OFF",
        "CURL_USE_WOLFSSL=OFF", "CURL_USE_GNUTLS=OFF", "CURL_USE_MBEDTLS=OFF",
        "CURL_USE_SCHANNEL=OFF", "CURL_ZLIB=OFF", "CURL_BROTLI=OFF",
        "CURL_ZSTD=OFF", "CURL_USE_LIBPSL=OFF", "USE_NGHTTP2=OFF",
        "USE_LIBIDN2=OFF", "CURL_USE_LIBSSH2=OFF", "CURL_USE_LIBSSH=OFF",
    ]
    disabled = ("FTP FILE LDAP DICT TELNET TFTP RTSP POP3 IMAP SMTP GOPHER MQTT "
                "IPFS PROXY COOKIES NETRC WEBSOCKETS ALTSVC")
    flags.extend(f"CURL_DISABLE_{item}=ON" for item in disabled.split())
    generator = "Ninja" if shutil.which("ninja") or shutil.which("ninja-build") else "Unix Makefiles"
    directory = work / "build"
    subprocess.run(["cmake", "-S", work / NAME, "-B", directory, "-G", generator,
                    f"-DCMAKE_INSTALL_PREFIX={prefix}", *["-D" + x for x in flags]], check=True)
    subprocess.run(["cmake", "--build", directory, "--parallel", str(min(8, os.cpu_count() or 1))],
                   check=True)
    subprocess.run(["cmake", "--install", directory], check=True)
    shutil.copyfile(work / NAME / "COPYING", prefix / "COPYING")


def inventory(prefix):
    paths = [prefix / "lib" / LIB, prefix / "COPYING"]
    if not all(p.is_file() for p in paths):
        raise ValueError("Incomplete curl installation")
    paths.extend(sorted((prefix / "include").rglob("*")))
    if not (prefix / "include/curl/curl.h").is_file():
        raise ValueError("Missing curl headers")
    if any(p.is_symlink() for p in [prefix / "include", prefix / "lib", *paths]):
        raise ValueError("Unexpected link in curl cache")
    return {p.relative_to(prefix).as_posix(): digest(p.read_bytes())
            for p in paths if not p.is_dir()}


def ensure(root=ROOT, *, build_missing=True):
    # A new recipe or toolchain gets a separate cache. Never reuse old source trees.
    key = [SHA256, digest(Path(__file__).read_bytes()), platform.system(), platform.machine(),
           *[os.environ.get(k) for k in ("CC", "CFLAGS", "VCToolsVersion", "VSCMD_ARG_TGT_ARCH")]]
    prefix = root / (NAME + "-" + digest(json.dumps(key).encode())[:20])
    if not prefix.exists():
        if not build_missing:
            raise FileNotFoundError(f"Build the client first. Missing {prefix}")
        data = source(root)
        with tempfile.TemporaryDirectory(dir=root, prefix="curl-stage-") as temp:
            work = Path(temp)
            staged = work / "install"
            build(data, work, staged)
            manifest = inventory(staged)
            (staged / "manifest.json").write_text(json.dumps(manifest), encoding="ascii")
            try:
                staged.rename(prefix)
            except OSError:
                if not prefix.is_dir():
                    raise
    if prefix.is_symlink() or inventory(prefix) != json.loads(
            (prefix / "manifest.json").read_text(encoding="ascii")):
        raise ValueError(f"Invalid curl cache. Move {prefix} aside and rebuild.")
    return prefix
