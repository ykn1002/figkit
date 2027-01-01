import copy
import importlib.util
import json
import pathlib
import subprocess
import plistlib
import shutil
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location("patch_figma", ROOT / "scripts/patch-figma.py")
patch = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(patch)


class DesktopRulesTest(unittest.TestCase):

    def test_embedded_frontend_loads_without_source_directory(self):
        hook = patch.frontend_hook()
        self.assertNotIn('const ADAPTER_BUILD = "development";', hook)
        with tempfile.TemporaryDirectory() as folder:
            script = pathlib.Path(folder) / "standalone.cjs"
            script.write_text(hook + "\nfor(const key of ['patchBundle','prepareBundle','install'])"
                              "if(typeof module.exports[key]!=='function')throw Error(key);")
            subprocess.run(["node", str(script)], cwd=folder, check=True, capture_output=True)

    @unittest.skipUnless(sys.platform == "darwin", "Native signing requires macOS")
    def test_signing_preserves_helper_permissions_and_loads_nested_library(self):
        with tempfile.TemporaryDirectory() as folder:
            folder = pathlib.Path(folder)
            app = folder / "Parent.app"
            child = app / "Contents/Frameworks/Child.app"
            child_entitlements = {"com.apple.security.cs.allow-jit": True}
            main_entitlements = {"com.apple.security.device.camera": True,
                                 "com.apple.security.cs.disable-library-validation": True}
            library = app / "Contents/Frameworks/libProof.dylib"
            library.parent.mkdir(parents=True)
            subprocess.run(["xcrun", "clang", "-dynamiclib", "-x", "c", "-",
                            "-Wl,-install_name,@rpath/libProof.dylib", "-o", str(library)],
                           input="int proof(void) { return 42; }", text=True, check=True, capture_output=True)
            subprocess.run(["codesign", "--force", "--sign", "-", "--options", "runtime", str(library)],
                           check=True, capture_output=True)
            for bundle, identifier, entitlements in [
                (child, "local.signing.child", child_entitlements),
                (app, "local.signing.parent", main_entitlements),
            ]:
                executable = bundle / "Contents/MacOS/Probe"
                executable.parent.mkdir(parents=True)
                if bundle == child:
                    subprocess.run(["xcrun", "clang", "-x", "c", "-", "-x", "none", str(library),
                                    "-Wl,-rpath,@executable_path/../../..", "-o", str(executable)],
                                   input='#include <stdio.h>\nextern int proof(void);\nint main(void) { printf("%d\\n", proof()); }',
                                   text=True, check=True, capture_output=True)
                else:
                    shutil.copyfile("/usr/bin/true", executable)
                    executable.chmod(0o755)
                (bundle / "Contents/Info.plist").write_bytes(plistlib.dumps({
                    "CFBundleIdentifier": identifier, "CFBundleExecutable": "Probe",
                    "CFBundlePackageType": "APPL",
                }))
                entitlement_file = folder / f"{identifier}.plist"
                entitlement_file.write_bytes(plistlib.dumps(entitlements))
                subprocess.run(["codesign", "--force", "--sign", "-", "--options", "runtime",
                                "--entitlements", str(entitlement_file), str(bundle)],
                               check=True, capture_output=True)
            patch.sign_bundle(app, entitlement_file)
            expected_child = {**child_entitlements, "com.apple.security.cs.disable-library-validation": True}
            for bundle, expected in [(child, expected_child), (app, main_entitlements)]:
                signed = subprocess.run(["codesign", "-d", "--entitlements", ":-", str(bundle)],
                                        check=True, capture_output=True)
                self.assertEqual(plistlib.loads(signed.stdout), expected)
            loaded = subprocess.run([str(child / "Contents/MacOS/Probe")], check=True, capture_output=True, text=True)
            self.assertEqual(loaded.stdout, "42\n")

    def test_load_rejects_invalid_patch_definitions(self):
        with tempfile.TemporaryDirectory() as folder:
            invalid = copy.deepcopy(patch.load_rules())
            invalid[0]["pattern"] = ""
            rule_file = pathlib.Path(folder) / "rules.json"
            rule_file.write_text(json.dumps(invalid))
            with self.assertRaises(ValueError):
                patch.load_rules(rule_file)

    def test_patch_rejects_missing_or_ambiguous_rules(self):
        for original in [b'"use strict";nothing;', b'"use strict";target;target;']:
            rules = [{"name": "menu", "pattern": "target", "replacement": "changed"}]
            with self.subTest(original=original), self.assertRaisesRegex(ValueError, "missing or ambiguous"):
                patch.patch_main(original, rules, "")

    def test_patch_accepts_different_scripts_matching_same_rules(self):
        rules = [{"name": "menu", "pattern": r"target_([a-z]+)", "replacement": "changed_{1}"}]
        for original, expected in [(b'"use strict";target_one;', b'changed_one'),
                                   (b'"use strict";target_two;', b'changed_two')]:
            with self.subTest(original=original):
                self.assertIn(expected, patch.patch_main(original, rules, ""))

    def test_inspect_accepts_unregistered_version_and_unpinned_script(self):
        import plistlib
        with tempfile.TemporaryDirectory() as folder:
            source = pathlib.Path(folder)
            resources = source / "Contents/Resources"
            resources.mkdir(parents=True)
            (source / "Contents/Info.plist").write_bytes(plistlib.dumps({"CFBundleShortVersionString": "999.0"}))
            (resources / "app.asar").write_bytes(b"archive")
            original = b'"use strict";target_changed;'
            header = {"files": {"main.js": {"offset": "0", "size": len(original)}}}
            rules = [{"name": "menu", "pattern": r"target_([a-z]+)", "replacement": "changed_{1}"}]
            with mock.patch.object(patch, "read_asar", return_value=(header, original)), \
                 mock.patch.object(patch, "verify_archive", return_value=1):
                report, *_ = patch.inspect_source(source, rules)
            self.assertTrue(report["compatible"])
            self.assertEqual(report["version"], "999.0")
            self.assertEqual(report["patchChecks"][0]["matches"], 1)

    def test_rules_match_renamed_identifiers(self):
        rules = {rule["name"]: rule for rule in patch.load_rules()}
        action = 'function renamed(x,y){let z=y&&win.fromBrowserWindow(y);x&&x.pluginMenuAction&&z&&z.postMessageToActiveWebBinding("handlePluginMenuAction",x.pluginMenuAction)}'
        matches = patch.matches_for(action, rules["plugin-action"])
        self.assertEqual(len(matches), 1)
        result = patch.replacement_for(matches[0], rules["plugin-action"])
        self.assertIn('function renamed(x,y)', result)
        self.assertIn('win.fromBrowserWindow(y)', result)
        self.assertIn('z.postMessageToActiveWebBinding', result)
        self.assertIn('delete __figmaPluginAction.showError', result)
        self.assertEqual(patch.matches_for(action.replace('y&&win', 'x&&win'), rules["plugin-action"]), [])

    def test_restores_document_windows_without_duplicate_recents(self):
        rules = [rule for rule in patch.load_rules() if rule["name"] == "restore-windows"]
        self.assertEqual(len(rules), 1)
        source = b'"use strict";let restored=load(),limit=4;let deferred=queue(restored,limit);deferred.length>0&&trace("restoreTabsAfterStartup",()=>resume(deferred));return restored;'
        hook = 'module.exports={install(){},restoreWindows:require(process.argv[2]).restoreWindows};'
        with tempfile.TemporaryDirectory() as folder:
            script = pathlib.Path(folder) / "restore.cjs"
            script.write_text("""
const assert = require('node:assert/strict');
const recents = { path: '/files/team/example/recents-and-sharing/recently-viewed', params: '' };
const empty = { tabs: [], tabGroups: [], splitTabGroups: [], communityTab: {}, fileBrowserTab: recents, userId: 'user', x: 0 };
const document = { ...empty, activeTabPath: '/design/example', tabs: [{ path: '/design/example' }] };
const moved = { ...empty, x: 20 };
const otherAccount = { ...empty, userId: 'other' };
const otherPage = { ...empty, fileBrowserTab: { ...recents, path: '/files/team/example/drafts' } };
const queue = () => [];
function restore(load) {
""" + patch.patch_main(source, rules, hook).decode() + """
}
assert.deepEqual(restore(() => [empty, document, moved, otherAccount, otherPage]), [document, moved, otherAccount, otherPage]);
assert.deepEqual(restore(() => [empty]), [empty]);
assert.deepEqual(restore(() => [empty, { ...empty }]), [empty]);
assert.deepEqual(restore(() => [document, { ...document }]), [document, document]);
const uninitialized = { ...empty, fileBrowserTab: {}, userId: undefined, id: 'pending-a', x: 260, y: 30, width: 1400, height: 900 };
const duplicateUninitialized = { ...uninitialized, id: 'pending-b', y: 26 };
const pendingDesign = { ...uninitialized, activeTabPath: '/design/pending' };
assert.deepEqual(restore(() => [uninitialized, duplicateUninitialized]), [uninitialized]);
assert.deepEqual(restore(() => [uninitialized, document]), [document]);
assert.deepEqual(restore(() => [uninitialized, pendingDesign]), [pendingDesign]);
const separateRecents = [{ ...empty, y: 30 }, { ...empty, y: 26 }];
assert.deepEqual(restore(() => separateRecents), separateRecents);
""")
            subprocess.run(["node", str(script), str(ROOT / "scripts/plugin-access-hook.cjs")], check=True, capture_output=True)

    def test_activation_reuses_existing_hidden_window(self):
        rules = [rule for rule in patch.load_rules() if rule["name"] == "activate-existing-window"]
        hook = 'module.exports={install(){},restoreWindows(){}};'
        for creation in ["manager.createOrRestoreNewWindow().makeVisible()",
                         "(manager.isPendingWindowCreation=!0,manager.createOrRestoreNewWindow())"]:
            with self.subTest(creation=creation), tempfile.TemporaryDirectory() as folder:
                source = ('"use strict";shell.app.on("activate",(event,visible)=>{!visible&&!manager.isPendingWindowCreation&&'
                          + creation + '});').encode()
                script = pathlib.Path(folder) / "activation.cjs"
                script.write_text("""
const assert = require('node:assert/strict');
let activate, restored = 0, created = 0;
const existing = { tabs: [{ path: '/design/example' }], makeVisible() { restored++; } };
let windows = new Set([existing]);
const shell = { app: { on(event, callback) { activate = callback; } } };
const manager = { isPendingWindowCreation: false, windows() { return windows.values(); },
  lastFocusedWindow() { return this.windows().next().value ?? null; },
  createOrRestoreNewWindow() { created++; return { makeVisible() {} }; } };
""" + patch.patch_main(source, rules, hook).decode() + """
activate({}, false);
assert.equal(created, 0, 'Activating a loading window must not create a second window');
assert.equal(restored, 1);
assert.deepEqual([...windows], [existing]);
activate({}, true);
assert.equal(restored, 1);
manager.isPendingWindowCreation = true;
activate({}, false);
assert.equal(restored, 1);
assert.equal(created, 0);
manager.isPendingWindowCreation = false;
windows = new Set();
activate({}, false);
assert.equal(created, 1, 'Activation without an existing window still creates one');
""")
                subprocess.run(["node", str(script)], check=True, capture_output=True)

    def test_output_builds_keep_independent_reports(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(patch, "ROOT", pathlib.Path(folder)):
            first = pathlib.Path(folder) / "First.app"
            second = pathlib.Path(folder) / "Second.app"
            self.assertNotEqual(patch.artifact_directory(first), patch.artifact_directory(second))
            source = {"version": "126.11.8", "sourceAsarSha256": "original"}
            for output, content in [(first, b"first archive"), (second, b"second archive")]:
                archive = output / "Contents/Resources/app.asar"
                archive.parent.mkdir(parents=True)
                archive.write_bytes(content)
                artifacts = patch.artifact_directory(output)
                artifacts.mkdir(parents=True)
                (artifacts / "patch-report.json").write_text(json.dumps({
                    "output": str(output), "patchedAsarSha256": patch.sha(content),
                    **source,
                }))
            patch.verify_refresh(first, patch.artifact_directory(first), source)
            patch.verify_refresh(second, patch.artifact_directory(second), source)
            (first / "Contents/Resources/app.asar").write_bytes(b"modified externally")
            with self.assertRaisesRegex(ValueError, "does not match"):
                patch.verify_refresh(first, patch.artifact_directory(first), source)
            patch.verify_refresh(second, patch.artifact_directory(second), source)

    def test_refresh_rejects_a_different_source_build(self):
        with tempfile.TemporaryDirectory() as folder:
            folder = pathlib.Path(folder)
            output = folder / "Experiment.app"
            archive = output / "Contents/Resources/app.asar"
            archive.parent.mkdir(parents=True)
            archive.write_bytes(b"patched archive")
            recorded_source = {"version": "126.11.8", "sourceAsarSha256": "original"}
            (folder / "patch-report.json").write_text(json.dumps({
                "output": str(output), "patchedAsarSha256": patch.sha(archive.read_bytes()),
                **recorded_source,
            }))
            patch.verify_refresh(output, folder, recorded_source)
            for source in [
                {**recorded_source, "version": "126.11.11"},
                {**recorded_source, "sourceAsarSha256": "changed"},
            ]:
                with self.subTest(source=source), self.assertRaisesRegex(ValueError, "full rebuild"):
                    patch.verify_refresh(output, folder, source)

    def test_refresh_accepts_legacy_report_only_for_its_recorded_output(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(patch, "ROOT", pathlib.Path(folder)):
            output = pathlib.Path(folder) / "Legacy.app"
            archive = output / "Contents/Resources/app.asar"
            archive.parent.mkdir(parents=True)
            archive.write_bytes(b"legacy archive")
            latest = pathlib.Path(folder) / ".local/patch-report.json"
            latest.parent.mkdir(parents=True)
            source = {"version": "126.11.8", "sourceAsarSha256": "original"}
            latest.write_text(json.dumps({"output": str(output), "patchedAsarSha256": patch.sha(archive.read_bytes()), **source}))
            patch.verify_refresh(output, patch.artifact_directory(output), source)
            with self.assertRaisesRegex(ValueError, "does not match"):
                patch.verify_refresh(pathlib.Path(folder) / "Other.app", patch.artifact_directory(output), source)


if __name__ == "__main__":
    unittest.main()
