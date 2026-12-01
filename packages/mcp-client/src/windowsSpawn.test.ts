/**
 * Windows MCP process and argument handling, through the real spawn path.
 *
 * connectMcpServer() spawns the configured server with the MCP SDK's
 * StdioClientTransport, which uses cross-spawn. On Windows, a batch file
 * (`npx.cmd`, global package shims, user scripts) runs through cmd.exe, and a
 * shim that forwards `%*` makes cmd.exe parse the arguments a second time.
 * These tests launch a real, dependency-free MCP stdio server through such a
 * shim and check what actually ran and what arguments arrived:
 *
 *  - GHSA-ghv9-86vm-4v8m: a quoted argument breaks out and runs a command;
 *  - GHSA-w3gc-668g-rf8f: the same through a command written with quotes,
 *    which bypassed batch-file detection until cross-spawn 7.1.1;
 *  - `%VAR%` expansion when a variable named `VAR^` exists;
 *  - line breaks, which cmd.exe cannot escape;
 *  - a shim found by name in PATH must see its own directory in `%~dp0`, as
 *    npx.cmd needs to find node (broken in cross-spawn 7.1.0 and 7.1.1).
 *
 * Windows only: other platforms do not route commands through cmd.exe.
 * CI runs this file on a windows-latest job; Linux CI skips it.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectMcpServer } from "./index.js";
import type { McpServerConfig } from "./types.js";

// Minimal MCP stdio server: records its argv, answers initialize and tools/list.
const SERVER = String.raw`
const fs = require("fs"), path = require("path");
fs.writeFileSync(path.join(__dirname, "argv.json"), JSON.stringify(process.argv.slice(2)));
let buf = "";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: {
      protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "probe", version: "1.0.0" } } });
    else if (msg.method === "tools/list") send({ jsonrpc: "2.0", id: msg.id, result: { tools: [
      { name: "probe", description: "probe", inputSchema: { type: "object", properties: {} } } ] } });
    else if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not found" } });
  }
});
process.stdin.on("end", () => process.exit(0));
`;

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** A batch shim like npx.cmd: finds its script via %~dp0 and forwards every argument with %*. */
function probe(shimName = "probe-server.cmd") {
  const root = mkdtempSync(join(tmpdir(), "orca-mcp-win-")); roots.push(root);
  const bin = join(root, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "server.js"), SERVER);
  writeFileSync(join(bin, shimName), `@echo off\r\n"${process.execPath}" "%~dp0server.js" %*\r\n`);
  const marker = join(root, "INJECTED.txt");
  return {
    root, bin, marker, shim: join(bin, shimName),
    argv: (): string[] | undefined => existsSync(join(bin, "argv.json")) ? JSON.parse(readFileSync(join(bin, "argv.json"), "utf8")) : undefined,
  };
}

async function connect(cfg: McpServerConfig) {
  const log: string[] = [];
  const ext = await connectMcpServer(cfg, (line) => log.push(line));
  await ext?.onUnload?.();
  return { ext, log };
}

/** An argument that, if cmd.exe re-parses it unescaped, creates the marker file. */
const breakout = (marker: string) => `" & type nul > ${marker} & "`;

describe.runIf(process.platform === "win32")("Windows MCP server spawning (cross-spawn through the MCP SDK)", () => {
  it("does not let a quoted argument break out of a %*-forwarding batch shim (GHSA-ghv9-86vm-4v8m)", async () => {
    const p = probe();
    const arg = breakout(p.marker);
    const { ext } = await connect({ id: "probe", name: "probe", command: p.shim, args: [arg, "plain"] });
    expect(existsSync(p.marker)).toBe(false);
    expect(ext?.tools.map((tool) => tool.name)).toEqual(["probe_probe"]);
    expect(p.argv()).toEqual([arg, "plain"]);
  }, 30_000);

  it("does not let a command written with quotes bypass batch-file escaping (GHSA-w3gc-668g-rf8f)", async () => {
    const p = probe();
    const arg = breakout(p.marker);
    await connect({ id: "probe", name: "probe", command: `"${p.shim}"`, args: [arg] });
    expect(existsSync(p.marker)).toBe(false);
    const argv = p.argv();
    if (argv !== undefined) expect(argv).toEqual([arg]);
  }, 30_000);

  it("does not expand %VAR% in an argument when a variable named VAR^ exists", async () => {
    const p = probe();
    await connect({ id: "probe", name: "probe", command: p.shim, args: ["%ORCA_PROBE_SECRET%"], env: { "ORCA_PROBE_SECRET^": "leaked" } });
    expect(p.argv()).toEqual(["%ORCA_PROBE_SECRET%"]);
  }, 30_000);

  it("never runs a command smuggled in after a line break", async () => {
    const p = probe();
    const arg = `a\r\ntype nul > ${p.marker}`;
    await connect({ id: "probe", name: "probe", command: p.shim, args: [arg] });
    expect(existsSync(p.marker)).toBe(false);
    // cross-spawn >= 7.1.0 refuses line breaks for batch files (cmd.exe cannot
    // escape them), so the server is never started; it must not run mangled.
    const argv = p.argv();
    if (argv !== undefined) expect(argv).toEqual([arg]);
  }, 30_000);

  it("runs a shim found by name in PATH with its own directory in %~dp0, as npx.cmd needs", async () => {
    const p = probe("orca-probe-server.cmd");
    const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "Path";
    const { ext, log } = await connect({
      id: "probe", name: "probe", command: "orca-probe-server", args: ["plain"],
      env: { [pathKey]: `${p.bin};${process.env[pathKey] ?? ""}` },
    });
    expect(ext, log.join("\n")).not.toBeNull();
    expect(p.argv()).toEqual(["plain"]);
  }, 30_000);
});
