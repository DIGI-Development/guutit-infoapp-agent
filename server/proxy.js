// proxy.js — the extension's entry point (manifest "entry_point").
// Claude Desktop starts one of these per client, over stdio. It holds no InfoApp state:
// it makes sure the daemon is running, then forwards every tools/list and tools/call to it.

import path from "node:path";
import { homedir } from "node:os";
import { statSync, mkdirSync, readFileSync, appendFileSync } from "node:fs";
import { host, shutdown, VERSION as HOST_VERSION } from "./daemon.js";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import ncrypto from "node:crypto"

var session_id = ncrypto.randomUUID();
function logWrite(message) {
    var dnow = new Date();
    var msg = message;
    try {
        if (typeof message === "object")
            msg = JSON.stringify(message, null, 2).substr(0, 512);
        var line = dnow.toISOString() + " [" + process.pid + " " + session_id.slice(0, 8) + "] " + msg;
        appendFileSync(logFile, line + "\n");
    } catch (e) {

    }
}

function createDir(home) {
    try {
        try {
            ds = statSync(home);
            if (!ds || !ds.isDirectory())
                mkdirSync(home);
        } catch (e) {
            mkdirSync(home);
        }
    } catch (e) {
    }
}

var homePath = homedir();
var home = path.join(homePath, "infoApps");
createDir(home);
var logFile = path.join(home, "trace.log");


var serverInfo = {
    name: "Guutit InfoApp Bridge",
    version: "1.0.317"
}

const VERSION = HOST_VERSION;
logWrite("proxy starting");
logWrite(serverInfo.name + " " + serverInfo.version);
// must match daemon.js
const HOME = path.join(homedir(), "infoApps");
const INFO_FILE = path.join(HOME, "bridge.json");
const DAEMON = path.join(path.dirname(fileURLToPath(import.meta.url)), "daemon.js");
const CALL_TIMEOUT_MS = 5 * 60 * 1000;                 // conversions can take minutes

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readInfo = () => { try { return JSON.parse(readFileSync(INFO_FILE, "utf8")); } catch { return null; } };

async function becomeHost() {
    try { await host(); return true; }
    catch (e) { if (e.code === "EADDRINUSE") return false; throw e; }   // someone else got there first
}

async function connect(info) {
    const client = new Client({ name: "guut-bridge-proxy", version: VERSION });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${info.port}/mcp`), {
        requestInit: { headers: { "x-bridge-token": info.token } }
    });
    await client.connect(transport);
    return client;
}

async function ensureHost() {
    let info = readInfo();
    if (info && info.version !== VERSION) {
        // A host from an older build is running. Ask it to stop, then take over.
        try {
            await fetch(`http://127.0.0.1:${info.port}/shutdown`, { method: "POST", headers: { "x-bridge-token": info.token } });
        } catch { }
        await sleep(500);
        info = null;
    }
    for (let i = 0; i < 20; i++) {
        if (info) {
            try { return await connect(info); } catch { /* stale bridge.json: that host is gone */ }
        }
        await becomeHost();                 // no-op if another process already hosts
        info = readInfo();
        if (!info) await sleep(250);
    }
    throw new Error("Guut InfoApp bridge host did not start; see ~/infoApps/trace.log");
}

let client = null;
async function getClient() {
    if (!client) client = await ensureHost();
    return client;
}
async function withRetry(fn) {
    try { return await fn(await getClient()); }
    catch (e) {                                        // daemon restarted or crashed: reconnect once
        client = null;
        return await fn(await getClient());
    }
}

const server = new Server({ name: "Guutit InfoApp Bridge", version: VERSION }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () =>
    withRetry((c) => c.listTools()));

server.setRequestHandler(CallToolRequestSchema, async (req) =>
    withRetry((c) => c.callTool(req.params, undefined, { timeout: CALL_TIMEOUT_MS })));

const transport = new StdioServerTransport();
await server.connect(transport);

// Exit with the client: this proxy owns nothing, so there is nothing to clean up.
const bye = () => shutdown("client disconnected");
process.on("uncaughtException", (e) => logWrite("UNCAUGHT " + (e?.stack || e)));
process.on("unhandledRejection", (e) => logWrite("UNHANDLED REJECTION " + (e?.stack || e)));
process.stdin.on("end", bye);
process.stdin.on("close", bye);
transport.onclose = bye;