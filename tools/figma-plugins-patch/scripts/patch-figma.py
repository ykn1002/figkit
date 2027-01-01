#!/usr/bin/env python3
"""Build a reversible Figma copy using shared desktop patch rules."""
import argparse
import hashlib
import json
import os
import pathlib
import plistlib
import re
import shutil
import struct
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
RULES_PATH = ROOT / "patches" / "desktop-rules.json"
FUSE_SENTINEL = b"dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX"
ASAR_INTEGRITY_FUSE_INDEX = 4  # Electron FuseV1Options.EnableEmbeddedAsarIntegrityValidation


def load_rules(path=RULES_PATH):
    rules = json.loads(path.read_text())
    if not isinstance(rules, list) or not rules:
        raise ValueError("Missing desktop patch rules")
    names = set()
    for rule in rules:
        if (not isinstance(rule, dict) or not isinstance(rule.get("name"), str) or not rule["name"]
                or rule["name"] in names or not isinstance(rule.get("pattern"), str)
                or not rule["pattern"] or not isinstance(rule.get("replacement"), str)):
            raise ValueError("Invalid or duplicate desktop patch rule")
        try:
            pattern = re.compile(rule["pattern"])
        except re.error as error:
            raise ValueError(f"Invalid patch pattern: {rule['name']}") from error
        if pattern.match("") or any(int(n) < 1 or int(n) > pattern.groups
                                     for n in re.findall(r"\{(\d+)\}", rule["replacement"])):
            raise ValueError(f"Invalid patch replacement or empty match: {rule['name']}")
        names.add(rule["name"])
    return rules


def matches_for(text, rule):
    return list(re.finditer(rule["pattern"], text))


def replacement_for(match, rule):
    if rule["name"] == "plugin-action" and "__figmaPluginAction" in match.groups():
        raise ValueError("Plugin action identifier conflicts with patch")
    return re.sub(r"\{(\d+)\}", lambda m: match.group(int(m.group(1))), rule["replacement"])


def sha(data):
    return hashlib.sha256(data).hexdigest()


def frontend_hook():
    # Embed dependencies: the app must keep working when the source folder moves.
    paths = {
        "../vendor/acorn.cjs": ROOT / "vendor/acorn.cjs",
        "./frontend-adapter.cjs": ROOT / "scripts/frontend-adapter.cjs",
        "./plugin-access-hook.cjs": ROOT / "scripts/plugin-access-hook.cjs",
    }
    sources = {name: path.read_text() for name, path in paths.items()}
    fingerprint = sha("\n".join(sources.values()).encode())
    name = "./plugin-access-hook.cjs"
    sources[name] = sources[name].replace('const ADAPTER_BUILD = "development";',
                                         f'const ADAPTER_BUILD = "{fingerprint}";')
    factories = ",".join(json.dumps(name) + ":function(module,exports,require){\n" + source + "\n}"
                         for name, source in sources.items())
    return ("const __nativeRequire=require,__factories={" + factories + "},__loaded={};"
            "function __load(name){if(!Object.hasOwn(__factories,name))return __nativeRequire(name);"
            "if(__loaded[name])return __loaded[name].exports;"
            "const item=__loaded[name]={exports:{}};__factories[name](item,item.exports,__load);return item.exports}"
            "module.exports=__load('./plugin-access-hook.cjs');")


def patch_main(original, rules, hook_source):
    modified = original.decode("utf8")
    for patch in rules:
        matches = matches_for(modified, patch)
        if len(matches) != 1:
            raise ValueError(f"Patch target is missing or ambiguous: {patch['name']}")
        match = matches[0]
        modified = modified[:match.start()] + replacement_for(match, patch) + modified[match.end():]
    if not modified.startswith('"use strict";'):
        raise ValueError("Unexpected main script prefix")
    hook_install = ("const __figmaExperimentRestoreWindows=(()=>{const module={exports:{}};"
                    + hook_source + ";module.exports.install();return module.exports.restoreWindows})();")
    return modified.replace('"use strict";', '"use strict";' + hook_install, 1).encode("utf8")


def read_asar(path):
    data = path.read_bytes()
    marker, header_size, payload_size, json_size = struct.unpack("<4I", data[:16])
    if marker != 4 or payload_size + 4 != header_size:
        raise ValueError("Unexpected ASAR header")
    header = json.loads(data[16:16 + json_size])
    return header, data[8 + header_size:]


def entries(tree):
    for value in tree.get("files", {}).values():
        if "files" in value:
            yield from entries(value)
        else:
            yield value


def replace_main(header, payload, main):
    entry = header["files"]["main.js"]
    start, old_size = int(entry["offset"]), entry["size"]
    delta = len(main) - old_size
    payload = payload[:start] + main + payload[start + old_size:]
    for item in entries(header):
        if "offset" in item and int(item["offset"]) >= start + old_size:
            item["offset"] = str(int(item["offset"]) + delta)
    block_size = entry["integrity"]["blockSize"]
    entry["size"] = len(main)
    entry["integrity"] = {
        "algorithm": "SHA256", "hash": sha(main), "blockSize": block_size,
        "blocks": [sha(main[i:i + block_size]) for i in range(0, len(main), block_size)],
    }
    raw_json = json.dumps(header, separators=(",", ":"), ensure_ascii=False).encode()
    pickle_payload = struct.pack("<I", len(raw_json)) + raw_json
    pickle_payload += b"\0" * (-len(pickle_payload) % 4)
    header_pickle = struct.pack("<I", len(pickle_payload)) + pickle_payload
    archive = struct.pack("<2I", 4, len(header_pickle)) + header_pickle + payload
    # Figma's native loader checks an eight-byte, base-36 archive-length trailer.
    value, trailer = len(archive) - 8, ""
    while value:
        value, digit = divmod(value, 36)
        trailer = "0123456789abcdefghijklmnopqrstuvwxyz"[digit] + trailer
    encoded_size = trailer.rjust(8, "0").encode()
    if len(encoded_size) != 8:
        raise ValueError("Archive exceeds the trailer's supported length")
    archive = archive[:-8] + encoded_size
    return archive, sha(raw_json)


def verify_archive(path):
    data = path.read_bytes()
    if int(data[-8:], 36) != len(data) - 8:
        raise ValueError("Figma archive-length trailer does not match")
    header, payload = read_asar(path)
    checked = 0
    for item in entries(header):
        if item.get("unpacked") or item.get("size", -1) < 0 or "offset" not in item:
            continue
        offset, size = int(item["offset"]), item["size"]
        content = payload[offset:offset + size]
        if len(content) != size:
            raise ValueError("Truncated ASAR entry")
        integrity = item.get("integrity")
        if integrity:
            if sha(content) != integrity["hash"]:
                raise ValueError("ASAR integrity verification failed")
            if content and integrity.get("blocks"):
                blocks = [sha(content[i:i + integrity["blockSize"]]) for i in range(0, len(content), integrity["blockSize"])]
                if blocks != integrity["blocks"]:
                    raise ValueError("ASAR block verification failed")
        checked += 1
    return checked


def is_windows_layout(source):
    return (source / "resources" / "app.asar").exists()


def windows_candidates():
    candidates = []
    local = os.environ.get("LOCALAPPDATA") or str(pathlib.Path.home() / "AppData" / "Local")
    figma_base = pathlib.Path(local) / "Figma"
    if figma_base.is_dir():
        if (figma_base / "resources" / "app.asar").exists():
            candidates.append(figma_base)
        for child in figma_base.glob("app-*"):
            if (child / "resources" / "app.asar").exists():
                candidates.append(child)
    for env in ("PROGRAMFILES", "PROGRAMFILES(X86)"):
        base = os.environ.get(env)
        if base:
            candidate = pathlib.Path(base) / "Figma"
            if (candidate / "resources" / "app.asar").exists():
                candidates.append(candidate)
    return candidates


def windows_version(source, executable):
    match = re.search(r"app-(\d+(?:\.\d+)+)", source.name)
    if match:
        return match.group(1)
    if sys.platform == "win32":
        try:
            result = subprocess.run(
                ["powershell", "-NoProfile", "-Command",
                 f"(Get-Item -LiteralPath '{executable}').VersionInfo.ProductVersion"],
                check=True, capture_output=True, text=True)
            value = result.stdout.strip()
            if value:
                return value
        except (OSError, subprocess.CalledProcessError):
            pass
    return "unknown"


def detect_source():
    if sys.platform == "win32":
        candidates = windows_candidates()
        if not candidates:
            raise ValueError("找不到 Figma 安装目录（%LOCALAPPDATA%\\Figma），请用 --source 指定")
        def sort_key(path):
            match = re.search(r"app-(\d+(?:\.\d+)*)", path.name)
            version = tuple(int(part) for part in match.group(1).split(".")) if match else ()
            return version, path.stat().st_mtime
        return max(candidates, key=sort_key)
    default = pathlib.Path("/Applications/Figma.app")
    if not default.exists():
        raise ValueError("找不到 /Applications/Figma.app，请用 --source 指定")
    return default


def inspect_layout(source):
    if (source / "Contents/Resources/app.asar").exists():
        info = plistlib.loads((source / "Contents/Info.plist").read_bytes())
        return {
            "platform": "darwin",
            "version": info["CFBundleShortVersionString"],
            "asar": source / "Contents/Resources/app.asar",
            "executable": source / "Contents/MacOS/Figma",
            "info": info,
        }
    if is_windows_layout(source):
        executable = next((item for item in (source / "Figma.exe", source / "figma.exe") if item.exists()), None)
        if executable is None:
            raise ValueError("Windows 布局缺少 Figma.exe")
        return {
            "platform": "win32",
            "version": windows_version(source, executable),
            "asar": source / "resources" / "app.asar",
            "executable": executable,
        }
    raise ValueError("Unsupported Figma layout: expected Contents/Resources/app.asar (macOS) or resources/app.asar (Windows)")


def find_fuse_wires(data):
    """Locate Electron fuse wire blocks (sentinel + version + length + wire bytes)."""
    wires = []
    start = 0
    while True:
        index = data.find(FUSE_SENTINEL, start)
        if index < 0:
            return wires
        if index + len(FUSE_SENTINEL) + 2 <= len(data):
            version = data[index + len(FUSE_SENTINEL)]
            length = data[index + len(FUSE_SENTINEL) + 1]
            wire_start = index + len(FUSE_SENTINEL) + 2
            if version == 1 and length >= 1 and wire_start + length <= len(data):
                wire = data[wire_start:wire_start + length]
                if all(byte in b"01r" for byte in wire):
                    wires.append((wire_start, length, wire))
        start = index + 1


def asar_integrity_fuse_state(executable):
    if not executable.exists():
        return "unknown"
    wires = find_fuse_wires(executable.read_bytes())
    states = []
    for _, length, wire in wires:
        if length > ASAR_INTEGRITY_FUSE_INDEX:
            states.append(chr(wire[ASAR_INTEGRITY_FUSE_INDEX]))
    if not states:
        return "unknown"
    if all(state == "0" for state in states):
        return "disabled"
    if any(state == "1" for state in states):
        return "enabled"
    return "unknown"


def disable_asar_integrity_fuse(executable):
    """Turn off Electron's embedded ASAR integrity validation fuse in a copied executable."""
    data = bytearray(executable.read_bytes())
    updated = 0
    for wire_start, length, _ in find_fuse_wires(data):
        if length > ASAR_INTEGRITY_FUSE_INDEX and data[wire_start + ASAR_INTEGRITY_FUSE_INDEX] == ord("1"):
            data[wire_start + ASAR_INTEGRITY_FUSE_INDEX] = ord("0")
            updated += 1
    if updated:
        executable.write_bytes(bytes(data))
    return updated


def copy_app(source, output, layout):
    if layout["platform"] == "darwin":
        run("ditto", str(source), str(output))
        return
    def ignore(directory, names):
        if pathlib.Path(directory) == source:
            return [name for name in names if name.startswith("app-")]
        return []
    if output.exists():
        shutil.rmtree(output)
    shutil.copytree(source, output, ignore=ignore)


def inspect_source(source, rules):
    layout = inspect_layout(source)
    version = layout["version"]
    archive_path = layout["asar"]
    header, payload = read_asar(archive_path)
    entry = header["files"].get("main.js")
    if not entry or entry.get("unpacked"):
        raise ValueError("Unsupported archive layout: expected app.asar with a packed main.js")
    original = payload[int(entry["offset"]):int(entry["offset"]) + entry["size"]]
    digest = sha(original)
    checks = [
        {"name": p["name"], "matches": len(matches_for(original.decode("utf8"), p))}
        for p in rules
    ]
    verified = verify_archive(archive_path)
    patch_error = None
    try:
        patch_main(original, rules, "")
    except ValueError as error:
        patch_error = str(error)
    report = {
        "source": str(source), "platform": layout["platform"], "version": version, "sourceMainSha256": digest,
        "sourceAsarSha256": sha(archive_path.read_bytes()),
        "compatible": patch_error is None,
        "patchChecks": checks, "patchError": patch_error, "verifiedAsarEntries": verified,
        "frontend": "Patch rules are checked separately against the web bundle at runtime.",
    }
    if layout["platform"] == "win32":
        report["asarIntegrityFuse"] = asar_integrity_fuse_state(layout["executable"])
    return report, layout, header, payload, original


def artifact_directory(output):
    return ROOT / ".local" / "builds" / sha(str(output.resolve()).encode())[:16]


def verify_refresh(output, artifacts, source_report, relative_asar=pathlib.Path("Contents/Resources/app.asar")):
    report_path = artifacts / "patch-report.json"
    if not report_path.exists():
        # The first release wrote a single report. Accept it only for its exact output.
        report_path = ROOT / ".local" / "patch-report.json"
    previous = json.loads(report_path.read_text())
    existing_archive = output / relative_asar
    if previous["output"] != str(output) or previous["patchedAsarSha256"] != sha(existing_archive.read_bytes()):
        raise ValueError("Existing output does not match the previous experiment report")
    if any(previous.get(key) != source_report[key] for key in ("version", "sourceAsarSha256")):
        raise ValueError("The source Figma build changed; perform a full rebuild instead of --refresh")


def run(*args):
    subprocess.run(args, check=True)


def sign_bundle(output, entitlements_path):
    helpers = []
    for helper in sorted((output / "Contents/Frameworks").glob("*.app")):
        result = subprocess.run(["codesign", "-d", "--entitlements", ":-", str(helper)],
                                check=True, capture_output=True)
        entitlements = plistlib.loads(result.stdout) if result.stdout else {}
        # Ad-hoc Electron helpers must load the separately re-signed framework.
        entitlements["com.apple.security.cs.disable-library-validation"] = True
        helper_entitlements = entitlements_path.parent / f"{helper.name}.entitlements.plist"
        helper_entitlements.write_bytes(plistlib.dumps(entitlements))
        helpers.append((helper, helper_entitlements))
    run("codesign", "--force", "--deep", "--sign", "-", "--options", "runtime",
        "--preserve-metadata=entitlements", str(output))
    for helper, helper_entitlements in helpers:
        run("codesign", "--force", "--sign", "-", "--options", "runtime",
            "--entitlements", str(helper_entitlements), str(helper))
    run("codesign", "--force", "--sign", "-", "--options", "runtime",
        "--entitlements", str(entitlements_path), str(output))
    run("codesign", "--verify", "--deep", "--strict", str(output))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=pathlib.Path, default=None,
                        help="Figma app directory (macOS: /Applications/Figma.app; Windows: folder with Figma.exe and resources/app.asar)")
    parser.add_argument("--output", type=pathlib.Path, default=None,
                        help="Output directory (default: .local/Figma Plugin Experiment[.app])")
    parser.add_argument("--refresh", action="store_true", help="Rebuild only a previously recorded experiment")
    parser.add_argument("--check", action="store_true", help="Print a read-only desktop compatibility report; exit 2 if rules do not match")
    args = parser.parse_args()
    try:
        rules = load_rules()
        source = (args.source or detect_source()).resolve()
        if args.output is None:
            if sys.platform == "win32" or is_windows_layout(source):
                output = (ROOT / ".local" / "Figma Plugin Experiment").resolve()
            else:
                output = (ROOT / ".local" / "Figma Plugin Experiment.app").resolve()
        else:
            output = args.output.resolve()
        compatibility, layout, header, payload, original = inspect_source(source, rules)
        if args.check:
            print(json.dumps(compatibility, indent=2))
            if not compatibility["compatible"]:
                raise SystemExit(2)
            return
        if not compatibility["compatible"]:
            parser.error(
                f"Desktop patch rules do not match Figma {compatibility['version']}. "
                "Run --check to collect compatibility details."
            )
        if source == output or source in output.parents or output in source.parents:
            parser.error("Output must be outside the source app")
        relative_asar = layout["asar"].relative_to(source)
        artifacts = artifact_directory(output)
        if output.exists():
            if not args.refresh:
                parser.error("Output exists; use --refresh only for a previously recorded experiment")
            verify_refresh(output, artifacts, compatibility, relative_asar)
        hook_source = frontend_hook()
        modified = patch_main(original, rules, hook_source)
        archive, header_hash = replace_main(header, payload, modified)
        with tempfile.TemporaryDirectory(prefix="figma-plugin-patch-") as temp:
            temp = pathlib.Path(temp)
            js = temp / "main.js"
            js.write_bytes(modified)
            run("node", "--check", str(js))
            output.parent.mkdir(parents=True, exist_ok=True)
            print(f"Copying {source} to {output}", flush=True)
            copy_app(source, output, layout)
            destination_archive = output / relative_asar
            destination_archive.write_bytes(archive)
            checked = verify_archive(destination_archive)
            if layout["platform"] == "darwin":
                info = layout["info"]
                info["ElectronAsarIntegrity"]["Resources/app.asar"]["hash"] = header_hash
                info["CFBundleIdentifier"] = "local.figma.PluginExperiment"
                info["CFBundleDisplayName"] = "Figma Plugin Experiment"
                (output / "Contents/Info.plist").write_bytes(plistlib.dumps(info))
                ent_result = subprocess.run(
                    ["codesign", "-d", "--entitlements", ":-", str(source)],
                    check=True, capture_output=True,
                )
                entitlements = plistlib.loads(ent_result.stdout)
                entitlements["com.apple.security.cs.disable-library-validation"] = True
                ent_path = temp / "entitlements.plist"
                ent_path.write_bytes(plistlib.dumps(entitlements))
                sign_bundle(output, ent_path)
            else:
                info = None
                output_exe = output / layout["executable"].relative_to(source)
                fuse_updated = disable_asar_integrity_fuse(output_exe)
                if asar_integrity_fuse_state(output_exe) == "enabled":
                    print("warning: copied Figma.exe still reports the ASAR integrity fuse enabled", file=sys.stderr)
        if sha(layout["asar"].read_bytes()) != compatibility["sourceAsarSha256"]:
            raise ValueError("The original app changed during this experiment")
        artifacts.mkdir(parents=True, exist_ok=True)
        (artifacts / "original-main.js").write_bytes(original)
        (artifacts / "patched-main.js").write_bytes(modified)
        report = {
            "source": str(source), "output": str(output), "platform": layout["platform"],
            "version": compatibility["version"], "artifactDirectory": str(artifacts),
            "sourceAsarSha256": compatibility["sourceAsarSha256"],
            "sourceMainSha256": compatibility["sourceMainSha256"],
            "patchedAsarSha256": sha(archive), "patchedMainSha256": sha(modified),
            "verifiedAsarEntries": checked, "patches": len(rules), "revision": 5,
            "frontendHookSha256": sha(hook_source.encode()),
            "scope": "Desktop plugin menu and frontend plugin selectors; document read-only state and server permissions remain unchanged.",
        }
        if layout["platform"] == "darwin":
            report["bundleIdentifier"] = info["CFBundleIdentifier"]
        else:
            report["asarIntegrityFuseDisabled"] = fuse_updated
        report_text = json.dumps(report, indent=2) + "\n"
        (artifacts / "patch-report.json").write_text(report_text)
        if output == ((ROOT / ".local" / "Figma Plugin Experiment").resolve()
                      if layout["platform"] == "win32" else (ROOT / ".local" / "Figma Plugin Experiment.app").resolve()):
            (ROOT / ".local" / "patch-report.json").write_text(report_text)
        print(report_text, end="")
    except (OSError, ValueError, KeyError, struct.error) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
