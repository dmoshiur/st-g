import { constants } from "node:fs";
import { chmod, copyFile, link, lstat, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createClient } from "@libsql/client";
import { databaseConfiguration } from "./local-config.mjs";

async function regularFile(filename) {
  const info = await lstat(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error("Expected a regular, non-linked database file.");
}

export async function verifySnapshot(filename) {
  await regularFile(filename);
  const client = createClient({ url: pathToFileURL(path.resolve(filename)).href });
  try {
    const integrity = await client.execute("PRAGMA integrity_check");
    if (integrity.rows.length !== 1 || Object.values(integrity.rows[0])[0] !== "ok") throw new Error("SQLite integrity verification failed.");
    const foreignKeys = await client.execute("PRAGMA foreign_key_check");
    if (foreignKeys.rows.length) throw new Error("SQLite foreign-key verification failed.");
    const migrations = await client.execute("SELECT count(*) AS total FROM schema_migrations");
    if (Number(migrations.rows[0]?.total) < 1) throw new Error("Not a migrated ST-G database.");
  } finally { client.close(); }
}

async function publish(destination, work) {
  const output = path.resolve(destination);
  const temp = await mkdtemp(path.join(path.dirname(output), ".stg-snapshot-"));
  try {
    const staging = path.join(temp, "snapshot.sqlite");
    await work(staging);
    await verifySnapshot(staging);
    await chmod(staging, 0o600);
    // Atomic, no overwrite; output parent must already exist and support links.
    await link(staging, output);
  } finally { await rm(temp, { recursive: true, force: true }); }
  return output;
}

export async function backupDatabase(destination, config = databaseConfiguration()) {
  if (!config.url.startsWith("file:") || config.url === "file::memory:") throw new Error("This backup tool only accepts persistent local SQLite databases.");
  const source = config.url.startsWith("file://") ? fileURLToPath(config.url) : path.resolve(config.url.slice(5));
  await regularFile(source); // Do not silently create an empty source database.
  return publish(destination, async (staging) => {
    const client = createClient({ url: pathToFileURL(source).href });
    try { await client.execute({ sql: "VACUUM INTO ?", args: [staging] }); }
    finally { client.close(); }
  });
}

/** Prepare a verified NEW database. Never overwrites a running database. */
export async function restoreDatabase(source, destination) {
  await verifySnapshot(source);
  return publish(destination, (staging) => copyFile(source, staging, constants.COPYFILE_EXCL));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, source, destination] = process.argv.slice(2);
  try {
    let output;
    if (command === "backup" && source && !destination) output = await backupDatabase(source);
    else if (command === "restore" && source && destination) output = await restoreDatabase(source, destination);
    else throw new Error("Usage: node scripts/database-snapshot.mjs backup <new-output> | restore <snapshot> <new-database>");
    console.log(`Verified database snapshot prepared: ${output}`);
    console.log("Database only. Back up approved object roots separately with the server stopped. Protect this unencrypted snapshot as sensitive data.");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
