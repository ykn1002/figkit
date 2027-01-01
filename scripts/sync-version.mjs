// Keep package-lock.json, server.json, the skill docs and release assets in step with package.json.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const read = (f) => readFileSync(path.join(root, f), "utf8");
const write = (f, text) => writeFileSync(path.join(root, f), text);

const args = process.argv.slice(2);
const release = args.includes("--release");
function argValue(flag) {
  const eq = args.find((a) => a.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1);
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const value = args[i + 1];
  if (!value || value.startsWith("-")) throw new Error(`${flag} needs a directory`);
  return value;
}

const lock = JSON.parse(read("package-lock.json"));
lock.version = version;
if (lock.packages?.[""]) lock.packages[""].version = version;
write("package-lock.json", `${JSON.stringify(lock, null, 2)}\n`);

const server = JSON.parse(read("server.json"));
server.version = version;
for (const p of server.packages ?? []) if (p.identifier === "@ykn1002/figkit") p.version = version;
write("server.json", `${JSON.stringify(server, null, 2)}\n`);

const skill = read("skills/figkit/SKILL.md");
write("skills/figkit/SKILL.md", skill.replace(/figkit-\d+\.\d+\.\d+\.tgz/g, `figkit-${version}.tgz`));

const DOC_FILES = ["SKILL.md", "README.md", path.join("references", "figma-patch.md")];

/** Update the Figkit version references in the figma-design skill docs. */
function syncSkillDocs(dir) {
  let changed = 0;
  for (const rel of DOC_FILES) {
    const file = path.join(dir, rel);
    if (!existsSync(file)) continue;
    const before = readFileSync(file, "utf8");
    const after = before
      .replace(/figkit-\d+\.\d+\.\d+\.tgz/g, `figkit-${version}.tgz`)
      .replace(/(figkit-\d+\.\d+\.\d+\.tgz`（)\d+\.\d+\.\d+(）)/g, `$1${version}$2`)
      .replace(/(`figkit --version` 为 )\d+\.\d+\.\d+( 或更新)/g, `$1${version}$2`)
      .replace(/(（)\d+\.\d+\.\d+(，含)/g, `$1${version}$2`)
    if (after !== before) {
      writeFileSync(file, after);
      changed++;
      console.log(`updated ${rel} in ${dir}`);
    }
  }
  return changed;
}

/** agent-kit is the skill source of truth; copy its docs over the local skill copy. */
function syncDocContent(agentKitDir, localDir) {
  if (!existsSync(agentKitDir) || !existsSync(localDir) || path.resolve(agentKitDir) === path.resolve(localDir)) return 0;
  let copied = 0;
  for (const rel of DOC_FILES) {
    const from = path.join(agentKitDir, rel);
    if (!existsSync(from)) continue;
    const to = path.join(localDir, rel);
    mkdirSync(path.dirname(to), { recursive: true });
    copyFileSync(from, to);
    copied++;
  }
  if (copied) console.log(`synced ${copied} doc file(s) to ${localDir}`);
  return copied;
}

/** Build, pack, and copy the tarball and plugin to every available skill directory. */
function syncReleaseAssets(dirs) {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  execFileSync(npm, ["run", "build"], { cwd: root, stdio: "inherit" });
  const packOut = execFileSync(npm, ["pack", "--silent"], { cwd: root, encoding: "utf8" }).trim();
  const packed = packOut.split(/\r?\n/).filter(Boolean).pop();
  if (!packed || !existsSync(path.join(root, packed))) throw new Error(`npm pack did not create ${packed ?? "a tarball"}`);
  // Scoped packages pack as <scope>-<name>-<version>.tgz; keep the asset name skill docs expect.
  const tgzName = `figkit-${version}.tgz`;
  const tgzPath = path.join(root, packed);
  const pluginDir = path.join(root, "plugin");
  const pluginDist = path.join(pluginDir, "dist");
  let copied = 0;
  for (const { label, dir } of dirs) {
    if (!existsSync(dir)) {
      console.log(`skipped ${label}: ${dir} not found`);
      continue;
    }
    const figkitDir = path.join(dir, "assets", "figkit");
    mkdirSync(path.join(figkitDir, "plugin", "dist"), { recursive: true });
    for (const file of readdirSync(figkitDir)) {
      if (/^figkit-\d+\.\d+\.\d+\.tgz$/.test(file) && file !== tgzName) unlinkSync(path.join(figkitDir, file));
    }
    copyFileSync(tgzPath, path.join(figkitDir, tgzName));
    copyFileSync(path.join(pluginDir, "manifest.json"), path.join(figkitDir, "plugin", "manifest.json"));
    for (const file of readdirSync(pluginDist)) {
      if (file.endsWith(".map")) continue;
      copyFileSync(path.join(pluginDist, file), path.join(figkitDir, "plugin", "dist", file));
    }
    copied++;
    console.log(`synced ${tgzName} and plugin to ${label} (${dir})`);
  }
  unlinkSync(tgzPath);
  if (!copied) console.log("no skill directories found: skipped syncing assets");
}

const skillDirs = [];
let agentKitSkillDir;
let localSkillDir;
const agentKitArg = argValue("--agent-kit") ?? process.env.AGENT_KIT_SKILL_DIR;
if (agentKitArg) {
  agentKitSkillDir = path.resolve(agentKitArg);
} else {
  const sibling = path.resolve(root, "../agent-kit/skills/figma-design");
  if (existsSync(sibling)) agentKitSkillDir = sibling;
}
if (agentKitSkillDir) skillDirs.push({ label: "agent-kit skill", dir: agentKitSkillDir });
const localArg = argValue("--local-skill") ?? process.env.FIGKIT_LOCAL_SKILL_DIR;
if (localArg) {
  localSkillDir = path.resolve(localArg);
} else {
  const local = path.join(os.homedir(), ".agents", "skills", "figma-design");
  if (existsSync(local)) localSkillDir = local;
}
if (localSkillDir) skillDirs.push({ label: "local skill", dir: localSkillDir });

for (const { label, dir } of skillDirs) {
  if (!existsSync(dir)) {
    console.log(`skipped ${label}: ${dir} not found`);
    continue;
  }
  const changed = syncSkillDocs(dir);
  console.log(`${changed ? "updated" : "up to date"}: ${label} (${dir})`);
}
if (agentKitSkillDir && localSkillDir) syncDocContent(agentKitSkillDir, localSkillDir);
if (release) syncReleaseAssets(skillDirs);
console.log(`synced version ${version}`);
if (release) console.log("release sync done: review and commit figkit and agent-kit, then push.");
