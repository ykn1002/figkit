/** Where Figkit keeps per-user files (~/.config, $XDG_CONFIG_HOME, %APPDATA%). */

import os from "node:os";
import path from "node:path";

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.XDG_CONFIG_HOME) return env.XDG_CONFIG_HOME;
  if (env.HOME) return path.join(env.HOME, ".config");
  if (process.platform === "win32" && env.APPDATA) return env.APPDATA;
  return path.join(os.homedir(), ".config");
}
