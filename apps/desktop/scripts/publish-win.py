"""Run over SSH on SM. stdin carries only the signed installer."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile


def version(value):
    if not re.fullmatch(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)", value):
        raise ValueError("Invalid release version")
    return tuple(map(int, value.split(".")))


def publish(directory, manifest, stream):
    latest = directory / "latest-win-x64.json"
    number = version(manifest["version"])
    name = f'Alter-{manifest["version"]}-x64.exe'
    target = directory / name
    exe = manifest["files"]["x64"]["exe"]
    if exe["url"] != "/gateway/desktop/files/" + name or not re.fullmatch("[A-F0-9]{40}", manifest["signer"]):
        raise ValueError("Invalid installer metadata")
    # Keep incomplete files outside the gateway's public files endpoint.
    with tempfile.TemporaryDirectory(dir=directory.parent) as temp:
        package = Path(temp) / name
        digest = hashlib.sha256()
        with package.open("xb") as out:
            while chunk := stream.read(1024 * 1024):
                out.write(chunk)
                digest.update(chunk)
            out.flush()
            os.fsync(out.fileno())
        if not exe["size"] or package.stat().st_size != exe["size"] or digest.hexdigest() != exe["sha256"]:
            raise ValueError("Installer transfer failed verification")
        staged = Path(temp) / latest.name
        staged.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
        package.chmod(0o644)
        staged.chmod(0o644)
        lock = directory.parent / ".publish-win.lock"
        lock.mkdir()
        try:
            if latest.exists():
                current = json.loads(latest.read_bytes())
                if number <= version(current["version"]):
                    raise ValueError("A newer or equal version is already live")
                if current["signer"] != manifest["signer"]:
                    raise ValueError("Windows signing certificate changed")
            try:
                os.link(package, target)
            except FileExistsError:
                with target.open("rb") as old:
                    if target.is_symlink() or hashlib.file_digest(old, "sha256").hexdigest() != exe["sha256"]:
                        raise ValueError("Version already exists with different bytes")
            os.replace(staged, latest)
        finally:
            lock.rmdir()


if __name__ == "__main__":
    publish(Path.home() / "app-configs/alter/data/gateway/desktop",
            json.loads(base64.b64decode(sys.argv[1])), sys.stdin.buffer)
