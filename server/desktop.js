// desktop.js: hands InfoApps back and forth between the bridge and Guut Desktop.
// Both edit the same .sdp project, so only one of them may hold it at a time.
// Wired in from daemon.js; holds no state of its own apart from the call queue.

import path from "node:path";
import { homedir } from "node:os";
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";

const CONFIG_FILE = path.join(homedir(), ".guut", "config.json");   // written by Guut Desktop
const SAVE_WAIT_MS = 5000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mtime = (file) => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
const ok = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj) }] });
const fail = (e) => ({ isError: true, content: [{ type: "text", text: e?.message ?? String(e) }] });

// One Desktop operation at a time: multi-step handoffs must not interleave.
let queue = Promise.resolve();
function exclusive(fn) {
    const run = queue.then(fn);
    queue = run.catch(() => { });
    return run;
}

// POST to Guut Desktop. Never retries: a timed-out change may still have been applied.
export async function desktopCall(command, body = {}, timeoutMs = 60000) {
    let port;
    try {
        port = JSON.parse(readFileSync(CONFIG_FILE, "utf8")).servicePort;
    } catch (e) {
        throw new Error(`Can't read Guut Desktop's settings (${CONFIG_FILE}). Is Guut Desktop installed, and has it been started once?`);
    }
    if (!port) throw new Error(`No servicePort in ${CONFIG_FILE}. Start Guut Desktop and try again.`);

    let res, data;
    try {
        res = await fetch(`http://localhost:${port}/app_control/${command}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs)
        });
        data = await res.json();
    } catch (e) {
        if (e.name === "TimeoutError")
            throw new Error(`Guut Desktop did not answer '${command}' in ${timeoutMs / 1000}s. It may still have been applied, so check before trying again.`);
        if (res)
            throw new Error(`Guut Desktop sent an unreadable reply to '${command}' (HTTP ${res.status}).`);
        throw new Error("Can't connect to Guut Desktop. Is it running?");
    }
    if (!res.ok || !data || data.error) {
        const m = data?.message;
        throw new Error(`Guut Desktop refused '${command}': ` +
            (typeof m === "string" ? m : m ? JSON.stringify(m) : `HTTP ${res.status}`));
    }
    return data.message;
}

/**
 * deps come from daemon.js:
 *   HOME, openInfoApps, validInfoAppname, updateProject, closeInfoApp, openInfoAppURL, logWrite
 */
export function registerDesktopTools(server, deps) {
    const { HOME, openInfoApps, validInfoAppname, updateProject, closeInfoApp, openInfoAppURL, logWrite } = deps;

    function locate(infoAppID) {
        if (!validInfoAppname(infoAppID)) throw new Error("Not a valid infoAppID");
        let info;
        try { info = JSON.parse(readFileSync(path.join(HOME, infoAppID, "app.json"), "utf8")); }
        catch (e) { throw new Error("No saved InfoApp with that infoAppID"); }
        if (!info.projectFile) throw new Error("This InfoApp has no project file, so Guut Desktop can't edit it");
        const projectFile = path.join(HOME, info.projectFile);
        const reportFile = path.join(HOME, info.reportFile);
        const appid = JSON.parse(readFileSync(projectFile, "utf8")).appid;
        if (!appid) throw new Error("The project file has no appid");
        return { projectFile, reportFile, appid };
    }

    const tool = (name, description, schema, annotations, fn) =>
        server.tool(name, description, schema, annotations, async (args) => {
            logWrite(name);
            try { return ok(await exclusive(() => fn(args))); }
            catch (e) { logWrite(name + ": " + (e?.message ?? e)); return fail(e); }
        });

    tool(
        "desktop_status",
        "Check whether Guut Desktop is running and list the projects open in it. Only the desktop_* tools need Guut Desktop.",
        {},
        { title: "Guut Desktop status", readOnlyHint: true, openWorldHint: false },
        async () => ({ running: true, openProjects: await desktopCall("listOpenProjects", { type: "recent" }, 10000) })
    );

    tool(
        "desktop_open_infoapp",
        "Open an InfoApp in Guut Desktop so the user can edit it by hand. Saves it and closes it in the bridge first. Until desktop_return_infoapp is called, don't open or edit this InfoApp with other tools: the later save would overwrite the other.",
        { infoAppID: z.string().describe("infoAppID from list_infoapps") },
        { title: "Open in Guut Desktop", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        async ({ infoAppID }) => {
            const { projectFile, appid } = locate(infoAppID);
            await desktopCall("listOpenProjects", { type: "recent" }, 10000);   // before closing anything, check Desktop is there
            const wasOpen = !!openInfoApps[infoAppID];
            if (wasOpen) {
                if (!await updateProject(infoAppID)) throw new Error("The InfoApp could not be saved, so it was not handed to Guut Desktop");
                await closeInfoApp(infoAppID);
            }
            try {
                await desktopCall("openProject", { appid, file: projectFile });
            } catch (e) {
                if (wasOpen && !/did not answer/.test(e.message)) await openInfoAppURL(undefined, infoAppID);   // put it back
                throw e;
            }
            return { ok: true, infoAppID, appid, projectFile, next: "When the user has finished in Guut Desktop, call desktop_return_infoapp" };
        }
    );

    tool(
        "desktop_return_infoapp",
        "Bring an InfoApp back from Guut Desktop after desktop_open_infoapp: saves and closes it in Desktop, then reopens it in the bridge and regenerates its report. Set alreadySaved if the user has saved and closed it in Desktop themselves.",
        {
            infoAppID: z.string().describe("infoAppID passed to desktop_open_infoapp"),
            alreadySaved: z.boolean().default(false).describe("The user already saved and closed it in Guut Desktop; don't contact Desktop")
        },
        { title: "Return from Guut Desktop", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        async ({ infoAppID, alreadySaved }) => {
            const { projectFile, reportFile, appid } = locate(infoAppID);
            if (openInfoApps[infoAppID])
                throw new Error("This InfoApp is open in the bridge, so it isn't out in Guut Desktop. Nothing was changed.");
            if (!alreadySaved) {
                const before = mtime(projectFile);
                await desktopCall("saveProject", { appid });
                // Desktop can report success without saving, so wait for the file to change before closing it.
                for (let t = 0; mtime(projectFile) <= before && t < SAVE_WAIT_MS; t += 250) await sleep(250);
                if (mtime(projectFile) <= before)
                    throw new Error("Guut Desktop said it saved, but the project file didn't change. It is still open in Desktop: save and close it there, then call again with alreadySaved: true.");
                await desktopCall("closeProject", { appid });
            }
            JSON.parse(readFileSync(projectFile, "utf8"));                      // don't load a half-written file
            const r = await openInfoAppURL(undefined, infoAppID);
            if (r?.isError || !openInfoApps[infoAppID])
                throw new Error("Saved in Desktop, but the bridge couldn't reopen it: " + (r?.content?.[0]?.text ?? ""));
            const reportBefore = mtime(reportFile);
            if (!await updateProject(infoAppID) || mtime(reportFile) <= reportBefore)
                throw new Error("Reopened with Desktop's changes, but the report could not be regenerated; see trace.log");
            return { ok: true, infoAppID, reportFile };
        }
    );

    tool(
        "desktop_save_project",
        "Save a project that is open in Guut Desktop and return what Desktop knows about it. Use it to bring a project that started in Desktop into the bridge: save it, then pass its .sdp path to import_sdp. Get the appid from desktop_status.",
        { appid: z.string().describe("appid of the project open in Guut Desktop") },
        { title: "Save project in Guut Desktop", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        async ({ appid }) => {
            await desktopCall("saveProject", { appid });
            return { ok: true, appid, project: await desktopCall("getProjectInfo", { appid }), next: "Call import_sdp with the project's .sdp path" };
        }
    );
}
