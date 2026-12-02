import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Shared by migration tooling and the application: never depend on cwd. */
export function dataDirectory(env = process.env, platform = process.platform) {
  if (env.STG_DATA_DIR) {
    if (!path.isAbsolute(env.STG_DATA_DIR)) throw new Error("STG_DATA_DIR must be absolute.");
    return path.resolve(env.STG_DATA_DIR);
  }
  if (platform === "win32") return path.join(env.PROGRAMDATA || "C:\\ProgramData", "ST-G");
  return path.join(env.XDG_DATA_HOME || path.join(homedir(), ".local", "share"), "st-g");
}

export function databaseConfiguration(env = process.env) {
  // Retain explicit legacy cloud configuration; do not silently migrate data.
  const url = env.TURSO_DATABASE_URL?.trim() || env.DIRECT_DATABASE_URL?.trim() || env.DATABASE_URL?.trim()
    || pathToFileURL(path.join(dataDirectory(env), "st-g.sqlite")).href;
  if (url.startsWith("file:")) return { url };
  const authToken = env.TURSO_AUTH_TOKEN?.trim() || env.DIRECT_DATABASE_AUTH_TOKEN?.trim();
  return authToken ? { url, authToken } : { url };
}

export function prepareDatabaseDirectory(config) {
  if (config.url.startsWith("file:") && config.url !== "file::memory:") {
    const filename = config.url.startsWith("file://") ? fileURLToPath(config.url) : config.url.slice(5);
    mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  }
}
