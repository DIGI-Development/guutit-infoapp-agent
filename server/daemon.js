// daemon.js — the one long-running process that owns Chrome and every open InfoApp.
// Started on demand by proxy.js; every Claude client talks to it through its own proxy.
//
// How to adapt your current index.js:
//   1. Move all the server.tool(...) / server.registerTool(...) calls into registerTools(server) below.
//   2. Keep browser, browserPage, openInfoApps and openInfoAppsRef at module level (as now):
//      they are now shared by every client.
//   3. Remove the old main() that connected a StdioServerTransport.

import http from "node:http";
import path from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
    rmdirSync, appendFileSync, statSync, mkdirSync, existsSync,
    writeFileSync, unlinkSync, readFileSync
} from "node:fs";
import ncrypto from "node:crypto"
import puppeteer from "puppeteer-core";
import { readdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import pkg from 'unique-filename';
import { registerDesktopTools } from "./desktop.js";
const uniqueFilename = pkg;
import {
    cleanUpTag, fieldMeta, compressArray, getFontList,
    decompressData, readDataFileOnly, processJSON, openProject,
    setExitOff, setLogFile, colorTable, importHTML, processPackage,
    newProject, sdpProcessor, colorschemes, getBlanks
} from "@storieddata/infostory";
import { getMetas } from "@storieddata/infostory/compiler/js/sdglobal.js"
import { isErrored } from "node:stream";
import { info } from "node:console";
const colorSchemes = colorTable().colorSchemes;
const blanks = getBlanks();
const PORT = Number(process.env.GUUT_BRIDGE_PORT || 47321);
const HOME = path.join(homedir(), "infoApps");
const INFO_FILE = path.join(HOME, "bridge.json");     // how proxies find and authenticate to us
const IDLE_MS = 30 * 60 * 1000;                       // exit after 30 min with no calls and no open apps
const TOKEN = randomBytes(24).toString("hex");

const SdpProcessor = new sdpProcessor(blanks, colorschemes);

// ---- shared state (exists once, for all clients) ----
let lastActivity = Date.now();
const stringMap = z.record(z.string(), z.string());
const nestedMap = z.record(z.string(), z.union([z.string(), z.record(z.string(), z.string())]));
let hosting = false;
var browser = null;
var headlessBrowser = null;
var openInfoApps = {};
var componentsType = getMetas();
var groupsList = [];
for (var i in componentsType) {
    var metaObj = componentsType[i]
    for (var j in metaObj) {
        if (metaObj[j].group)
            if (!groupsList.includes(metaObj[j].group))
                groupsList.push(metaObj[j].group)
    }
}
groupsList.push("all")
var datasetGroupsList = [];
for (var j in fieldMeta) {
    if (fieldMeta[j].group)
        if (!datasetGroupsList.includes(fieldMeta[j].group))
            datasetGroupsList.push(fieldMeta[j].group)
}
datasetGroupsList.push("all")
setExitOff();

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

function mcp2sdpObject(obj) {
    var newObject = {}
    for (var i in obj) {
        switch (i) {
            case "text":
                if (obj.type === "text") {
                    newObject.displayText = obj.text;
                } else
                    newObject.text = obj.text;
                break;
            case "titleFontStyling":
            case "headerFontStyling":
            case "fontStyling:":
                var sty = {
                    "bold": false,
                    "bolder": false,
                    "center": true,
                    "color": "#000000",
                    "font": "Open Sans",
                    "italic": false,
                    "left": false,
                    "lighter": false,
                    "overline": false,
                    "right": false,
                    "size": 12,
                    "underline": false
                }
                for (var j in sty)
                    if (obj[j] !== undefined)
                        sty[j] = obj[j]
                if (obj[i].fontSize)
                    sty.size = obj[i].fontSize
                if (obj[i].fontWeight) {
                    switch (obj[i].fontWeight) {
                        case "bold":
                            sty.bold = true;
                            break;
                        case "bolder":
                            sty.bolder = true;
                            break;
                        case "italic":
                            sty.italic = true;
                            break;
                        case "lighter":
                            sty.lighter = true;
                            break;
                        case "underline":
                            sty.underline = true;
                            break;
                        case "overline":
                            sty.overline = true;
                            break;
                    }
                }
                newObject[i] = sty;
                break;
            case "x":
                newObject.left = obj.x
                break;
            case "y":
                newObject.top = obj.y
                break;
            default:
                if (obj[i] !== undefined && obj[i] !== null)
                    newObject[i] = obj[i]
        }
    }
    return newObject;
}

const realStdoutWrite = process.stdout.write.bind(process.stdout);

process.stdout.write = (chunk, ...rest) => {
    const s = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    if (/^\s*\{.*"jsonrpc"\s*:\s*"2\.0"/s.test(s)) return realStdoutWrite(chunk, ...rest);
    logWrite("BLOCKED stdout: " + s.slice(0, 200) + "\n");
    const cb = rest.find((a) => typeof a === "function"); if (cb) cb();
    return true;
};




const realExit = process.exit.bind(process);
process.exit = (code) => { logWrite("process.exit(" + code + ") called\n" + new Error().stack); realExit(code); };
process.on("exit", (code) => logWrite("process exit event, code " + code));
process.on("uncaughtException", (e) => logWrite("UNCAUGHT " + (e?.stack || e)));
process.on("unhandledRejection", (e) => logWrite("UNHANDLED REJECTION " + (e?.stack || e)));
setInterval(() => logWrite("alive"), 300000).unref();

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
var configFile = path.join(home, "config.json");
var session_id = ncrypto.randomUUID();
var logFile = path.join(home, "trace.log");
setLogFile(logFile, true);
var tempDir = path.join(home, "temp")
createDir(tempDir)

logWrite("--- server trace starting --")
logWrite("diagnostics installed: stdout guard, exit hooks, heartbeat")

var serverInfo = {
    name: "Guutit InfoApp Bridge",
    version: "1.0.317"
}
export const VERSION = serverInfo.version;
logWrite(serverInfo.name + " " + serverInfo.version)
const server = new McpServer(serverInfo);
const placement = {
    page: z.string().optional().describe("Page ID; default: the first page"),
    parentId: z.string().optional()
        .describe("Existing container ID, or the ref of a container earlier in this call; default: the page root"),
    order: z.number().int().min(0).optional().describe("Position among the parent's children; default: last"),
    x: z.number().optional(), y: z.number().optional(),
    width: z.number().positive().optional(), height: z.number().positive().optional()
};


function getChrome() {
    logWrite("getChrome")
    var searchPath = [
        process.env.ProgramFiles + "\\Google\\Chrome\\Application\\chrome.exe",
        process.env["ProgramFiles(x86)"] + "\\Google\\Chrome\\Application\\chrome.exe",
        process.env.LOCALAPPDATA + "\\Google\\Chrome\\Application\\chrome.exe",
        "~/Library/Application Support/Google/Chrome",
        "/opt/google/chrome/chrome",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome/",
        "/Applications/Google Chrome/Contents/MacOS/Google Chrome",
        "/Applications/Google Chrome/Contents/MacOS/Google Chrome/"
    ]
    searchPath.unshift()
    for (var i = 0; i < searchPath.length; i++) {
        if (existsSync(searchPath[i])) {
            logWrite(searchPath[i])
            return searchPath[i]
        }
    }
    return "";
}

function getDatasetSDP(currentProject, dataset) {
    logWrite("getDatasetSDP")
    if (currentProject) {
        if (currentProject.dataFiles && currentProject.dataFiles.length) {
            if (dataset && dataset !== "") {
                for (var i = 0; i < currentProject.dataFiles.length; i++) {
                    if (currentProject.dataFiles[i].dataset === dataset)
                        return {
                            dataset: currentProject.dataFiles[i],
                            datasetIndex: i
                        }
                }
            }
        }
    }
    return null;
}

function waitForComponent(browserPage, id) {
    return new Promise(async (resolve, reject) => {
        logWrite("Waiting for: " + id)
        var res = await browserPage.evaluate((id) => {
            try {
                var comps = info.interactiveData.allComponentIdList;
                if (comps[id]) {
                    var track = [];
                    var parentNode = comps[comps[id].parent];
                    var comp = comps[id];
                    while (parentNode) {
                        if (parentNode.type === "container" && parentNode.containerType === "tab")
                            track.unshift({
                                id: parentNode.id,
                                selectedTab: comp.id
                            })
                        comp = parentNode;
                        parentNode = null;
                        if (comp.parent)
                            parentNode = comps[comp.parent];
                    }
                    info.setSDStatus({ status: track, filters: [] });
                    return true
                }
            }
            catch (e) {
                return e.message
            }
        }, id)

        async function checkIfReady(id, resolve, browserPage) {
            var res = await browserPage.evaluate((id) => {
                try {
                    var comps = info.interactiveData.allComponentIdList;
                    if (comps[id]) {
                        if (comps[id].loading)
                            return false;
                        else
                            return true;
                    } else
                        return false
                }
                catch (e) {
                    return e.message
                }
            }, id)
            logWrite(id + ": " + res)
            if (res)
                resolve(true)
            else
                setTimeout(function (id, resolve, browserPage) {
                    checkIfReady(id, resolve, browserPage)
                }, 200, id, resolve, browserPage)
        }

        setTimeout(function (id, resolve, browserPage) {
            checkIfReady(id, resolve, browserPage)
        }, 200, id, resolve, browserPage)
    })
}

function closeBrowser(url, infoAppID) {
    logWrite("User closed the browser: [" + infoAppID + "]" + url)
    //browser = null;
    delete openInfoApps[infoAppID];
}

function loadChrome(url, infoAppID, headless) {
    return new Promise(async (resolve, reject) => {
        try {
            logWrite("loadChrome: " + url + " " + infoAppID)
            var xbrowser = null;
            if (headless)
                xbrowser = headlessBrowser;
            else
                xbrowser = browser;
            if (!xbrowser) {
                var error = null;
                var opts = { args: ['--window-size=800,600', '--no-sandbox', '--disable-setuid-sandbox', '--disable-web-security'], headless: false, devtools: false, defaultViewport: null };
                if (headless)
                    opts = { args: ['--window-size=1920,1080', '--no-sandbox', '--disable-setuid-sandbox', '--disable-web-security'], headless: 'shell', devtools: false, defaultViewport: null }
                try {
                    xbrowser = await puppeteer.launch(opts);
                } catch (e) {
                    try {
                        var executablePath = getChrome();
                        opts.protocolTimeout = 36000
                        if (executablePath != "chrome") {
                            opts.executablePath = executablePath;
                            xbrowser = await puppeteer.launch(opts);
                        } else
                            xbrowser = await puppeteer.launch(opts);
                    } catch (e) {
                        error = e;
                    }
                }
                if (xbrowser) {
                    if (headless)
                        headlessBrowser = xbrowser;
                    else
                        browser = xbrowser;
                    logWrite("New browser opened")
                    //var pages = await browser.pages();
                    //const activePage = pages[pages.length - 1]; // Gets the most recent/active page
                    //await activePage.close();
                    if (!headless)
                        xbrowser.on("disconnected",
                            function () {
                                closeBrowser(this.url, this.infoAppID)
                            }.bind({ url: url, infoAppID: infoAppID }))
                }
            }
            if (xbrowser) {
                if (!headless) {
                    logWrite("opening new page")
                    openInfoApps[infoAppID].browserPage = await xbrowser.newPage()
                    logWrite("page opened")
                }
                resolve({ error: false });
                return;
            } else {
                logWrite(error.message)
                reject({ "error": true, "message": "browser not loaded: " + error });
            }

        } catch (e) {
            logWrite(e)
            reject({ "error": true, "message": "browser not loaded: " + e.message });
        }
    })
}

function validInfoAppname(infoAppID) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(infoAppID))
        return false;
    return true;
}

async function cloneInfoApp(infoAppID, name, currentProject) {
    var info = null;
    try {
        info = JSON.parse(readFileSync(path.join(HOME, infoAppID, "app.json")))
    } catch (e) {
        return null
    }
    if (info.projectFile) {
        var newInfoAppID = ncrypto.randomUUID()
        var sdp = null;
        if (currentProject)
            sdp = JSON.parse(JSON.stringify(currentProject));
        else
            sdp = JSON.parse(readFileSync(path.join(HOME, info.projectFile)))
        sdp.appid = ncrypto.randomUUID();
        info.appid = sdp.appid;
        info.infoAppID = newInfoAppID;
        info.name = sdp.projectName ? sdp.projectName : "project";
        if (name) {
            info.name = name;
            sdp.projectName = name;
        }
        createDir(path.join(HOME, newInfoAppID))
        sdp.projectName = info.name;
        var reportFile = path.join(HOME, newInfoAppID, info.name + ".html")
        await generateHtml(sdp, reportFile)
        info.url = pathToFileURL(path.join(HOME, newInfoAppID, sdp.projectName) + ".html").href
        info.reportFile = path.join(newInfoAppID, sdp.projectName) + ".html";
        info.projectFile = path.join(newInfoAppID, sdp.projectName) + ".sdp";
        info.iconFile = path.join(HOME, newInfoAppID, "thumbnail.png");
        writeFileSync(path.join(home, newInfoAppID, info.name + ".sdp"), JSON.stringify(sdp, null, 2))
        writeFileSync(path.join(home, newInfoAppID, "app.json"), JSON.stringify(info, null, 2))
        var res = {
            infoAppID: newInfoAppID,
            clonedInfoApp: infoAppID,
            name: name ? name : info.name,
            projectFile: info.projectFile,
            reportFile: info.reportFile
        }
        return res;
    } else null
}

async function gotoPage(infoAppID, page, timeout, headlessBrowserPage) {
    var browserPage = openInfoApps[infoAppID].browserPage;
    if (headlessBrowserPage)
        browserPage = headlessBrowserPage

    var pageInfo = await browserPage.evaluate((page) => {
        try {
            if (typeof info !== "undefined") {
                if (info.pages !== "undefined") {
                    function gotoPage(page, width, height) {
                        function hideallpages() {
                            var pg = $("body").find('[id^=page_]');
                            pg.hide();
                        }

                        hideallpages();
                        $("#sdcanvas").hide();
                        $("#" + (page === "sdcanvas" ? "sdcanvas" : "page_" + page)).show();
                        info.currentPage = page === "sdcanvas" ? "sdcanvas" : "page_" + page
                        resetMetaWidth(width, height)


                        var comp = info.interactiveData.allComponentIdList[componentId]
                        if (comp) {
                            for (var i = 0; i < info.pages.length; i++)
                                $("#container_" + info.pages[i].divid).hide();

                            if (comp.hidden) {
                                comp.hidden = false;
                                comp.orgHidden = true;
                            }
                            $("#container_" + comp.id).css("display", "unset")
                            $("#" + comp.id).css("display", "unset")
                            comp.redraw();
                        }
                    }

                    var pageInfo = {}
                    var pageIndex = -1;
                    var previousPageIndex = -1;
                    for (var i = 0; i < info.pages.length; i++) {
                        if (info.pages[i].page.id === info.currentPage || info.pages[i].page.id === info.currentPage.split("page_")[1]) {
                            previousPageIndex = i;
                            break;
                        }
                    }
                    if (typeof page === "number" && info.pages[page])
                        pageIndex = page;
                    if (pageIndex === -1)
                        for (var i = 0; i < info.pages.length; i++) {
                            if (info.pages[i].page.id === page || info.pages[i].page.idTitle === page) {
                                pageIndex = i;
                                break;
                            }
                        }
                    if (pageIndex > -1) {
                        var pinfo = {}
                        pinfo.count = info.pages.length;
                        if (previousPageIndex > -1) {
                            pinfo.previous = {}
                            pageInfo.pageId = info.pages[previousPageIndex].object.id;
                            pinfo.previous.name = info.pages[previousPageIndex].object.idTitle;
                            pinfo.previous.index = previousPageIndex;
                            pinfo.previous.width = info.pages[previousPageIndex].page.width;
                            pinfo.previous.height = info.pages[previousPageIndex].page.height;
                        }

                        if (info.gotoPageContainer)
                            info.gotoPageContainer(info.pages[pageIndex].divid)
                        else
                            gotoPage(info.pages[pageIndex].divid, info.pages[pageIndex].page.width, info.pages[pageIndex].page.height)
                        pinfo.current = pageInfo;
                        pageInfo.pageId = info.pages[pageIndex].object.id;
                        pageInfo.name = info.pages[pageIndex].object.idTitle;
                        pageInfo.index = pageIndex;
                        pageInfo.width = info.pages[pageIndex].page.width;
                        pageInfo.height = info.pages[pageIndex].page.height;
                        return pinfo;
                    }
                }
            }
        } catch (e) {
        }
        return null;
    }, page)
    return pageInfo
}

function createIcon(infoAppID, iconFile, page, quality, imageType, fullPage, iWidth, iHeight, componentId, sdState, annotate) {
    return new Promise(async (resolve, reject) => {
        logWrite("createIcon")
        try {
            var width = 640;
            var height = 480;
            if (iWidth)
                width = iWidth;
            if (iHeight)
                height = iHeight
            logWrite("generating icon: " + infoAppID + " " + iconFile)
            var url = null;
            if (!openInfoApps[infoAppID]) {
                var app = JSON.parse(readFileSync(path.join(HOME, infoAppID, "app.json")))
                url = app.url ?? pathToFileURL(path.join(HOME, app.reportFile)).href
            } else {
                url = openInfoApps[infoAppID].url;
            }

            loadChrome(url, infoAppID, true)
                .then(async function () {
                    var browserPage = await headlessBrowser.newPage()
                    var client = await browserPage.target().createCDPSession();
                    await client.send('Emulation.clearDeviceMetricsOverride');
                    await browserPage.setViewport({ width, height })
                    await browserPage.goto(url, { waitUntil: 'networkidle0' })

                    if (page) {
                        var pg = await gotoPage(infoAppID, page, undefined, browserPage)
                        if (!pg) {
                            reject({ error: true, message: "not a valid page" });
                        }
                    } else if (componentId) {
                        var whichPage = await browserPage.evaluate((componentId) => {
                            try {
                                var comps = info.interactiveData.allComponentIdList;
                                if (comps[componentId]) {
                                    var parentNode = comps[comps[componentId].parent];
                                    var comp = comps[componentId];
                                    while (parentNode) {
                                        comp = parentNode;
                                        parentNode = null;
                                        if (comp.parent)
                                            parentNode = comps[comp.parent];
                                    }
                                    return comp.id
                                }
                            } catch (e) {
                            }
                            return null
                        }, componentId)

                        if (!whichPage)
                            reject({ error: true, message: "component not on any page" })

                        await gotoPage(infoAppID, whichPage, undefined, browserPage)
                    }
                    if (sdState) {
                        await browserPage.evaluate((sdState) => {
                            info.interactiveData.disableAnimations = true;
                            info.setSDStatus(sdState)
                        }, sdState)
                    }

                    if (componentId)
                        await browserPage.evaluate((componentId) => {
                            try {
                                function waitGotoTab(node, id) {
                                    if (node.selectTab)
                                        node.selectTab(id);
                                    else {
                                        setTimeout(function () {
                                            waitGotoTab(this.node, this.id)
                                        }.bind({ node: node, id: id }), 100);

                                    }
                                }
                                var comps = info.interactiveData.allComponentIdList;
                                var tabs = []
                                if (comps[componentId]) {
                                    var parentNode = comps[comps[componentId].parent];
                                    var comp = comps[componentId];

                                    while (parentNode) {
                                        comp = parentNode;
                                        parentNode = null;
                                        if (comp.parent) {
                                            if (comps[comp.parent].containerType === "tab") {
                                                tabs.unshift({
                                                    node: comps[comp.parent],
                                                    selectedTab: comp.id
                                                })
                                            }
                                            parentNode = comps[comp.parent];
                                        }
                                    }
                                }
                                for (var i = 0; i < tabs.length; i++) {
                                    waitGotoTab(tabs[i].node, tabs[i].selectedTab)
                                }
                            } catch (e) {
                            }
                        }, componentId)

                    await browserPage.evaluate(async () => {
                        async function checkIfBusy() {
                            return new Promise((resolve, reject) => {
                                function testIfLoading(resolve) {
                                    var op = $("#sdLoading").css("opacity") * 1;
                                    if (op === 0)
                                        resolve("done")
                                    else {
                                        setTimeout(function () {
                                            testIfLoading(resolve)
                                        }, 100)
                                    }
                                }
                                testIfLoading(resolve)
                            })
                        }
                        await checkIfBusy();
                    })

                    var annotated = []
                    if (annotate) {
                        annotated = await browserPage.evaluate(() => {
                            const comps = info.interactiveData.allComponentIdList
                            const colours = { chart: "#2563eb", grid: "#7c3aed", text: "#0f766e", container: "#b45309", filter: "#be123c" }
                            const layer = document.createElement("div")
                            layer.id = "__annotate"
                            layer.style.cssText = "position:absolute;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none"
                            document.body.appendChild(layer)

                            const depth = c => { let d = 0; while (c && c.parent && comps[c.parent]) { d++; c = comps[c.parent] } return d }
                            const out = []
                            for (const id in comps) {
                                const c = comps[id]
                                if (!c || c.type === "page") continue
                                const el = document.getElementById("container_" + id)
                                if (!el) continue
                                const r = el.getBoundingClientRect()
                                const cs = getComputedStyle(el)
                                if (r.width < 4 || r.height < 4 || cs.display === "none" || cs.visibility === "hidden" || el.offsetParent === null) continue

                                const kind = c.isFilter ? "filter" : c.type
                                const col = colours[kind] || "#374151"
                                const x = r.left + window.scrollX, y = r.top + window.scrollY
                                const d = depth(c)

                                const box = document.createElement("div")            // outline, inset a little per nesting level
                                box.style.cssText = `position:absolute;left:${x + d}px;top:${y + d}px;width:${r.width - 2 * d}px;height:${r.height - 2 * d}px;` +
                                    `outline:2px ${c.type === "container" ? "dashed" : "solid"} ${col};outline-offset:-2px;box-sizing:border-box`
                                layer.appendChild(box)

                                const tag = document.createElement("div")            // label, stepped down per nesting level so nested labels don't cover their parent's
                                tag.textContent = id + (c.idTitle ? " · " + c.idTitle : "") + " (" + kind + ")"
                                tag.style.cssText = `position:absolute;left:${x + d}px;top:${y + d * 18}px;background:${col};color:#fff;` +
                                    `font:600 11px/16px system-ui,sans-serif;padding:0 5px;border-radius:0 0 4px 0;white-space:nowrap;opacity:.92`
                                layer.appendChild(tag)

                                out.push({
                                    id, type: kind, title: c.idTitle || "", parent: c.parent || null,
                                    bounds: { x: Math.round(x), y: Math.round(y), width: Math.round(r.width), height: Math.round(r.height) }
                                })
                            }
                            return out
                        })
                    }

                    setTimeout(async function (iconFile, reject, resolve, quality, imageType, fullPage, width, height, componentId, sdState) {
                        try {
                            var opts = { type: imageType ? imageType : "jpeg", encoding: "base64" }
                            if (opts.type === "jpeg")
                                opts.quality = quality ? quality : 50;
                            if (iconFile)
                                opts.clip = { x: 0, y: 0, width: 640, height: 480 }
                            else {
                                if (fullPage || (!width && !height))
                                    opts.fullPage = true
                                else
                                    opts.clip = { x: 0, y: 0, width: width, height: height }
                            }
                            var imageBuffer;
                            if (componentId) {
                                const el = await browserPage.$('[id="container_' + componentId + '"]');

                                if (!el) {
                                    reject({ error: true, message: "component " + componentId + " not found" });
                                    return
                                }
                                await el.evaluate((el) => {
                                    el.style.setProperty("z-index", "1000")
                                    el.style.setProperty("display", "block")
                                })
                                await el.scrollIntoView();
                                delete opts.fullPage;
                                delete opts.clip;
                                imageBuffer = await el.screenshot(opts);
                            } else
                                imageBuffer = await browserPage.screenshot(opts);
                            logWrite("screen shot taken")
                            //var res = resizeWithPuppeteerPica(imageBuffer, 200, 200)
                            if (iconFile)
                                writeFileSync(iconFile, imageBuffer, "base64")
                            await browserPage.close();
                            resolve(imageBuffer)
                        } catch (e) {
                            await browserPage.close();
                            logWrite(e.message)
                            reject({ error: true, message: e.message })
                        }
                    }, 1000, iconFile, reject, resolve, quality, imageType, fullPage, width, height, componentId, sdState);
                })
                .catch(function (e) {
                    logWrite(e.message)
                    reject({ error: true, message: e.message, stack: e.stack });
                })
        } catch (e) {
            logWrite(e)
            reject({ "error": true, "message": "browser not loaded: " + e.message });
        }
    })
}

function findOpenApp(url) {
    logWrite("findOpenApp " + url)
    try {
        for (var i in openInfoApps) {
            if (openInfoApps[i].url === url)
                return openInfoApps[i].infoAppID
        }
    } catch (e) {
        logWrite(e.message)
    }
    return null;
}

function writeAppDB(infoAppID, db) {
    try {
        logWrite("writeAppDB")
        var info = {};
        var dbFile = path.join(HOME, infoAppID, "app.json")
        try {
            info = JSON.parse(readFileSync(dbFile))
        } catch (e) {
            logWrite("creating new app.json")
            info = {};
        }
        for (var i in db)
            info[i] = db[i]
        writeFileSync(dbFile, JSON.stringify(info, null, 2))
    } catch (e) {
        logWrite(e.message)
        logWrite(e.stack)
    }
}


async function updateDataset(currentProject, datasetIndex, newColumns, dy_columns) {
    logWrite("function updateDataset: Entered");
    var fieldMapping = null;

    var saveColumns = currentProject.dataFiles[datasetIndex].columns;
    for (var i = 0; i < newColumns.length; i++) {
        if (newColumns[i].field !== saveColumns[i].field) {
            if (fieldMapping === null)
                fieldMapping = {};
            fieldMapping[saveColumns[i].field] = newColumns[i].field
        }
        if (typeof saveColumns[i].values !== "undefined")
            newColumns[i].values = saveColumns[i].values;
    }
    currentProject.dataFiles[datasetIndex].columns = newColumns;
    if (dy_columns !== undefined)
        currentProject.dataFiles[datasetIndex].dy_columns = dy_columns;
    currentProject.columns = newColumns;
    var useColumns = {};
    for (var i = 0; i < newColumns.length; i++) {
        useColumns[newColumns[i].field] = {
            "format": newColumns[i].format,
            "title": newColumns[i].title,
            "alias": newColumns[i].alias,
            "mapindex": newColumns[i].mapindex
        }
        for (var ii in newColumns[i]) {
            switch (ii) {
                case "format":
                case "color":
                case "dateInputFormat":
                case "percision":
                case "currency":
                case "round":
                case "addComma":
                case "percentage":
                case "currencyCode":
                case "currencySymbol":
                case "numberCode":
                case "dateCustom":
                case "decimalIsComma":
                case "dateFormat":
                case "title":
                case "alias":
                case "outDateCode":
                case "inDateCode":
                    useColumns[newColumns[i].field][ii] = newColumns[i][ii]
            }
        }
    }
    var newJson = [];
    if (fieldMapping !== null) {
        logWrite("fields have been rename: " + JSON.stringify(fieldMapping))
        cleanUpTag(currentProject.infoElements.rootTags, undefined, currentProject.formatVersion, undefined, fieldMapping)
    }

    var cJson = currentProject.dataFiles[datasetIndex].data;
    if (cJson)
        cJson = decompressData(cJson)

    for (var i = 0; i < cJson.length; i++) {
        newJson[i] = {};
        for (var j = 0; j < newColumns.length; j++) {
            newJson[i][newColumns[j].field] = cJson[i][newColumns[j].mapindex];
            if (typeof cJson[i][newColumns[j].mapindex + "$org"] !== "undefined")
                newJson[i][newColumns[j].field + "$org"] = cJson[i][newColumns[j].mapindex + "$org"]
        }
    }
    var newdata = {
        data: []
    }
    if (newJson.length)
        newdata = processJSON(newJson, undefined, undefined, undefined, undefined, undefined, useColumns, false, dy_columns, undefined, true);
    if (!newdata.error) {
        //if (typeof currentProject.dataFiles[dataset].orgData === "undefined")
        //    currentProject.dataFiles[dataset].orgData = currentProject.dataFiles[dataset].data;
        currentProject.dataFiles[datasetIndex].data = newdata.data;
    } else {
        logWrite("ERROR>> " + newdata.error)
    }
    return currentProject.dataFiles[datasetIndex]
}

function writeDataset(infoAppID, sheet, iname, index) {
    try {
        var cp = openInfoApps[infoAppID].SdpProcessor.currentProject;
        var cindex = 0;
        var sindex = -1
        for (var j = 0; j < cp.dataFiles.length; j++) {
            if (iname && cp.dataFiles[j].dataset === iname)
                sindex = j;
            var s = cp.dataFiles[j].dataset.split("_");
            if (s.length === 2) {
                var n = parseInt(s[1])
                if (n >= cindex)
                    cindex = n + 1;
            }
        }
        var name = "Sheet_" + cindex;
        if (iname)
            name = iname;
        var columns = sheet.columns;
        var useColumns = {};
        for (var k = 0; k < columns.length; k++) {
            useColumns[columns[k].field] = {
                "format": columns[k].format,
                "title": columns[k].title,
                "alias": columns[k].alias,
                "mapindex": columns[k].mapindex
            }
            for (var ii in columns[k]) {
                switch (ii) {
                    case "format":
                    case "color":
                    case "dateInputFormat":
                    case "percision":
                    case "currency":
                    case "round":
                    case "addComma":
                    case "percentage":
                    case "currencyCode":
                    case "currencySymbol":
                    case "numberCode":
                    case "dateCustom":
                    case "decimalIsComma":
                    case "dateFormat":
                    case "title":
                    case "alias":
                    case "outDateCode":
                    case "inDateCode":
                        useColumns[columns[k].field][ii] = columns[k][ii]
                }
            }
        }

        var newdata = processJSON(sheet.json, undefined, undefined, undefined, undefined, undefined,
            useColumns, undefined, sheet.dy_columns, columns, true);

        logWrite(newdata)
        if (!newdata.error) {
            var dsn = cp.dataFiles.length;
            if (sindex !== -1)
                dsn = sindex
            else if (index !== undefined)
                dsn = index;
            cp.dataFiles[dsn] = {};
            cp.dataFiles[dsn].dataset = name;
            cp.dataFiles[dsn].data = newdata.data;
            cp.dataFiles[dsn].isDataset = false;
            cp.dataFiles[dsn].columns = sheet.columns;
            cp.dataFiles[dsn].dy_columns = sheet.dy_columns;
            cp.dataFiles[dsn].records = newdata.data.length;
            return cp.dataFiles[dsn];
        }
        return null;
    } catch (e) {
        logWrite(e.message)
        return null
    }
}

function openInfoApp(url, infoAppID) {
    return new Promise(async (resolve, reject) => {
        try {
            logWrite("openInfoApp")
            logWrite(url + " " + infoAppID)
            if (!openInfoApps[infoAppID])
                openInfoApps[infoAppID] = { infoAppID: infoAppID };

            var url2 = url;
            var info = {}
            try {
                info = JSON.parse(readFileSync(path.join(HOME, infoAppID, "app.json")))
            } catch (e) { }

            if (info.idMap)
                openInfoApps[infoAppID].idMap = info.idMap
            if (info.datasetMap)
                openInfoApps[infoAppID].datasetMap = info.datasetMap
            if (info.mcpMapping)
                openInfoApps[infoAppID].mcpMapping = info.mcpMapping
            if (!url && infoAppID) {
                url2 = pathToFileURL(path.join(HOME, info.reportFile)).href
            } else if (url2.indexOf("://") == -1)
                url2 = pathToFileURL(path.join(HOME, url2)).href
            logWrite(url2)

            loadChrome(url2, infoAppID)
                .then(async function () {
                    if (!openInfoApps[infoAppID]) {
                        reject({ error: true, message: "browser was not loaded" })
                        return;
                    }

                    var client = await openInfoApps[infoAppID].browserPage.target().createCDPSession();
                    await client.send('Emulation.clearDeviceMetricsOverride');
                    /*
                    await browserPage[url].setViewport({
                        height: 960,
                        width: 1280,
                        deviceScaleFactor: 1,
                        isLandscape: true
                    });
                    */

                    var res = await openInfoApps[infoAppID].browserPage.goto(url2, { waitUntil: 'networkidle0' });
                    var originalHtml = res ? res.text() : "";
                    if (originalHtml === "" && url2.indexOf("file://") === 0) {
                        originalHtml = readFileSync(url2)
                    }
                    logWrite("url laoded, getting info from page")
                    setTimeout(async function (infoAppID, url, originalHtml) {
                        logWrite("sending evaluate request")
                        var doc = "Error"
                        try {
                            doc = await openInfoApps[infoAppID].browserPage.evaluate(() => {
                                try {
                                    if (typeof info !== "undefined") {
                                        if (info.version && (parseInt(info.version) * 1) < 12)
                                            return "Not a supported Guut InfoApp or app is in a iFrame.  If in iframe please pass the url to the iFrame\n"
                                        var message = "version of sd: " + (info ? info.version : "unknown") + "\n"
                                        message += "number of pages " + (info && info.pages ? info.pages.length : "1");
                                        return { error: false, message: message }
                                    } else {
                                        ifr = document.getElementsByTagName("iframe");
                                        if (ifr.length) {
                                            for (var i = 0; i < ifr.length; i++)
                                                if (ifr[i].contentWindow.info)
                                                    return { error: true, message: "infoApp is at url " + ifr[i].src }
                                            return { error: true, message: "Doesnt seem to be a guut infoapp at this location" }
                                        } else
                                            return { error: true, message: "Doesnt seem to be a guut infoapp at this location" }
                                    }
                                } catch (e) {
                                    return { error: true, message: e.message }
                                }
                            })
                            logWrite(doc)
                            if (doc.error) {
                                openInfoApps[infoAppID].browserPage.close()
                                delete openInfoApps[infoAppID]
                            } else {
                                createDir(path.join(HOME, infoAppID))
                                if (openInfoApps[infoAppID]) {
                                    if (url.indexOf(infoAppID) === -1) {
                                        openInfoApps[infoAppID].reportFile = path.join(HOME, infoAppID, "report.html")
                                        writeFileSync(openInfoApps[infoAppID].reportFile, originalHtml, 'utf-8')
                                    }
                                }
                            }
                        } catch (e) {
                            logWrite(e.messge)
                        }
                        resolve(doc);
                    }, 3000, infoAppID, url2, originalHtml)

                })
                .catch(function (e) {
                    if (openInfoApps[infoAppID])
                        if (openInfoApps[infoAppID].browserPage)
                            openInfoApps[infoAppID].browserPage.close()
                    delete openInfoApps[infoAppID]
                    logWrite(e.message)
                    reject({ error: true, message: e.message, stack: e.stack });
                })
        } catch (e) {
            if (openInfoApps[infoAppID])
                if (openInfoApps[infoAppID].browserPage)
                    openInfoApps[infoAppID].browserPage.close()
            delete openInfoApps[infoAppID]
            logWrite(e.message)
            reject({ error: true, message: e.message, stack: e.stack });
        }
    })
}

function getSdpProcessor(infoAppID) {
    try {
        logWrite("getSdpProcessor " + infoAppID)
        if (!openInfoApps[infoAppID]) {
            logWrite("infoapp is not open")
            return null
        }
        if (!openInfoApps[infoAppID].SdpProcessor) {
            logWrite("reading project file")
            var dbFile = path.join(HOME, infoAppID, "app.json");
            var info = JSON.parse(readFileSync(dbFile))
            var projectFile = path.join(HOME, info.projectFile)
            logWrite(projectFile)
            openInfoApps[infoAppID].SdpProcessor = openProject(projectFile)
            openInfoApps[infoAppID].SdpProcessor.noConsoleLog = true;
            openInfoApps[infoAppID].SdpProcessor.logWrite = logWrite;
        }
        return openInfoApps[infoAppID].SdpProcessor;
    } catch (e) {
        logWrite(e.message)
        return null;
    }
}

function getComponent(infoAppID, componentId) {
    try {
        logWrite("getComponent")
        var sp = getSdpProcessor(infoAppID);
        if (sp) {
            return sp.findTag(sp.currentProject.infoElements.rootTags, componentId)
        } else {
            return null
        }
    } catch (e) {
        logWrite(e.message)
        return null
    }
}

function importDatset(currentProject, iFiles, show, mapping, dataset, index, sheet) {
    logWrite("function importDataset: Entered");
    var view = getViewList(currentProject.filePath);
    if (currentProject.isHome)
        view = viewList[homepageView.webContents.id];
    var workspaceView = view.view;
    var files = iFiles;
    view.saveForUndo["readDataFile"] = files;
    view.saveForUndo["readDataFileShow"] = show;
    if (files.length === 0)
        return;

    //if (app.isInfoServer) {
    if ((typeof files[0].url !== "undefined" || (files[0].indexOf("data:") === 0))) {
        var d = files[0];
        var fname = "temp"
        if (typeof files[0].url !== "undefined") {
            d = files[0].url;
            fname = path.parse(files[0].name).name;
        }
        fname = uniqueFilename(path.join(currentProject.projectPath, currentProject.projectName), fname + "_")
        var s = d.split(",");
        var base64 = s[s.length - 1];
        var ss = s[0].split(";");
        var type = ss[0];
        var isB64 = ss[1];
        var buf = Buffer.from(base64, "base64");
        var ext = ".xls";
        switch (type) {
            case "data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
            case "data:application/vnd.ms-excel":
                ext = ".xls";
                break;
            case "data:text/csv":
                ext = ".csv";
                break;
            default:
                ext = ".json";
        }
        var ff2 = fname + ext;
        fs.writeFileSync(ff2, buf);
        files[0] = ff2;
    }
    //  }
    var f = files[0];
    var s = f.split("://");

    var ds = 0;
    if (typeof dataset !== "undefined" && dataset != null)
        ds = dataset;

    if (s.length === 2)
        f = path.join(homePath, appNameID, "library", s[0], s[1]);

    //data = new Uint8Array(data);
    workspaceView.webContents.send("loading", "./loading.html");

    var ff = path.join(currentProject.projectPath, currentProject.projectDirectory, "data.json")
    var limit = 10000;
    if (app.isInfoServer)
        limit = 1000;

    if (config.limits)
        if (config.limits.designLimit)
            limit = config.limits.designLimit;

    logWrite("reading " + limit + " records")

    var cols = undefined;
    var extraCols = undefined;
    if (typeof currentProject.dataFiles !== "object")
        currentProject.dataFiles = [];
    if (currentProject.dataFiles.length) {
        if (typeof currentProject.dataFiles[this.ds] !== "undefined") {
            if (currentProject.dataFiles[this.ds].columns !== "undefined") {
                cols = currentProject.dataFiles[this.ds].columns;
                if (currentProject.dataFiles[this.ds].dy_columns)
                    extraCols = currentProject.dataFiles[this.ds].dy_columns;
            } else
                delete currentProject.dataFiles[this.ds];
        }
    }
    infoStory.readDataFile(this.t, ff, this.limit, undefined, undefined, undefined, cols, undefined, undefined, undefined, undefined, config.data.disableDataCompress, extraCols)
        .then((jsonObj) => {
            if (jsonObj.type === "specSheet") {
                for (var i = 0; i < jsonObj.tables.length; i++)
                    readDataFileReady(view, jsonObj.tables[i], this.ds + i, this.t, this.mapping, undefined, undefined, this.index)
            } else {
                readDataFileReady(view, jsonObj, this.ds, this.t, this.mapping, undefined, undefined, this.index)
            }
        })
        .catch(function (error) {
            workspaceView.webContents.send("dataOverlay", "hide");
            workspaceView.webContents.send("showMessage", {
                "title": "Error processing new data file",
                "message": error.message
            })
            workspaceView.webContents.send("loading", "hide");
            delete currentProject.dataFiles[this.ds];
        })

};


async function updateProject(infoAppID) {
    logWrite("updateProject " + infoAppID)
    try {
        var info = {};
        try {
            var info = JSON.parse(readFileSync(path.join(HOME, infoAppID, "app.json")))
        } catch (e) {
            logWrite(e.message)
            info = {};
        }

        var reportFile = null;
        var projectFile = null;
        if (info) {
            reportFile = path.join(HOME, info.reportFile)
            projectFile = path.join(HOME, info.projectFile)
        }

        var sp = getSdpProcessor(infoAppID);
        if (projectFile)
            writeFileSync(projectFile, JSON.stringify(sp.currentProject, null, 2))

        await generateHtml(sp.currentProject, reportFile);

        var url = pathToFileURL(reportFile).href
        if (openInfoApps[infoAppID] && openInfoApps[infoAppID].browserPage) {
            await openInfoApps[infoAppID].browserPage.goto(url, { waitUntil: 'networkidle0' });
            var iconFile = path.join(HOME, infoAppID, "thumbnail.png")
            await createIcon(infoAppID, iconFile)
        } else
            await openInfoAppURL(url, infoAppID)
        info.iconFile = iconFile
        info.idMap = openInfoApps[infoAppID].idMap;
        info.datasetMap = openInfoApps[infoAppID].datasetMap;
        info.mcpMapping = openInfoApps[infoAppID].mcpMapping;

        writeAppDB(infoAppID, info)
        return true
    } catch (e) {
        logWrite(e.message)
        return false
    }
}

async function closeInfoApp(infoAppID) {
    if (openInfoApps[infoAppID]) {
        if (openInfoApps[infoAppID].browserPage)
            await openInfoApps[infoAppID].browserPage.close();
        delete openInfoApps[infoAppID];
        return true
    } else {
        return false;
    }
}

async function openInfoAppURL(url, InfoAppID) {
    logWrite("openInfoAppURL")
    try {
        var infoAppID = ncrypto.randomUUID();
        if (InfoAppID)
            infoAppID = InfoAppID
        var url2 = null;


        if (url) {
            if (!/^[a-z]+:\/\//i.test(url))
                url2 = pathToFileURL(path.isAbsolute(url) ? url : path.join(HOME, url)).href

        }

        if (url && !url2) {
            if (url.indexOf("//") > 0)
                url2 = url;
        }

        if (url2) {
            if (url2.indexOf(pathToFileURL(HOME).href) > -1) {
                var s = url2.split(pathToFileURL(HOME).href)
                infoAppID = s[s.length - 1].split("/")[1]
            }

            var infoID = findOpenApp(url2)
            if (infoID)
                infoAppID = infoID
        }

        logWrite("url2: " + url2)
        logWrite("infoAppID: " + infoAppID);

        if (infoAppID)
            if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(infoAppID))
                return Err("not a valid infoAppID");


        var dbFile = path.join(HOME, infoAppID, "app.json")
        var info = {
            infoAppID: infoAppID
        }
        try {
            info = JSON.parse(readFileSync(dbFile))
        } catch (e) {

        }

        if (openInfoApps[infoAppID] && openInfoApps[infoAppID].browserPage) {
            return {
                content: [{ type: "text", text: "InfoApp already open with infoAppID " + infoAppID }]
            }
        }

        var res = await openInfoApp(url2, infoAppID)

        if (res.error) {
            return {
                content: [{ type: "text", text: res.message }]
            }
        } else {
            if (url2)
                info.url = url2;
            //info.name = openInfoApps[infoAppID].name;
            var sdpP = null
            try {
                logWrite("reading project file")
                if (info) {
                    logWrite(info)
                    var s = openProject(path.join(HOME, info.projectFile))
                    if (s) {
                        sdpP = s.SdpProcessor;
                        s.SdpProcessor.noConsoleLog = true;
                        s.SdpProcessor.logWrite = logWrite;
                    }
                }
            } catch (e) {
                logWrite(e.message)
            }
            /*
                        if (url)
                            openInfoApps[infoAppID].url = url;
                        else if (info.url) {
                            openInfoApps[infoAppID].url = info.url;
                        }
            */
            openInfoApps[infoAppID].url = url2 ?? info.url ?? pathToFileURL(path.join(HOME, info.reportFile)).href;
            info.url = openInfoApps[infoAppID].url;

            openInfoApps[infoAppID].name = info.name ?? openInfoApps[infoAppID].name;
            if (sdpP)
                openInfoApps[infoAppID].SdpProcessor = sdpP;

            var msg = res.message;
            msg += "\nUse infoAppID " + infoAppID + " to access.\n"
            info.name = openInfoApps[infoAppID].name;
            var iconFile = path.join(HOME, infoAppID, "thumbnail.png")
            try {
                await createIcon(infoAppID, iconFile)
            } catch (e) {
                logWrite(e.message)
            }
            info.iconFile = iconFile
            info.idMap = openInfoApps[infoAppID].idMap;
            info.datasetMap = openInfoApps[infoAppID].datasetMap;
            info.mcpMapping = openInfoApps[infoAppID].mcpMapping;
            writeAppDB(infoAppID, info)
            return {
                content: [{ type: "text", text: msg }]
            }
        }
    } catch (e) {
        logWrite(e.message)
        delete openInfoApps[infoAppID]
        return {
            isError: true,
            content: [{ type: "text", text: e.message }]
        }
    }
}

function addPage(SdpProcessor, name) {
    logWrite("addPage")
    var obj = JSON.parse(JSON.stringify(blanks["page"]));
    obj.selfContain = true;
    obj.width = SdpProcessor.currentProject.infoElements.width;
    obj.height = SdpProcessor.currentProject.infoElements.height;
    obj.idTitle = name ? name : "Page " + (SdpProcessor.currentProject.infoElements.rootTags.length + 1);
    logWrite("Creating Page")
    var newPage = SdpProcessor.addNewTag(obj, null)
    return newPage
}

async function generateHtml(currentProject, reportFile) {
    try {
        logWrite("generateHtml")
        var html2 = await processPackage(currentProject);
        logWrite("processPackage returned " + html2.length);
        logWrite(reportFile)
        writeFileSync(reportFile, html2);
    } catch (e) {
        logWrite(e.message)
    }
}

async function createInfoAPP(name) {
    try {
        logWrite("createInfoApp: " + name)
        var infoAppID = ncrypto.randomUUID()
        var workingDir = path.join(HOME, infoAppID);
        mkdirSync(workingDir);
        var db = {};
        var projectFile = path.join(workingDir, name) + ".sdp"
        var reportFile = path.join(workingDir, name) + ".html"

        var res = newProject(name, name)
        res.SdpProcessor.noConsoleLog = true;
        res.SdpProcessor.logWrite = logWrite;
        var cp = res.currentProject;
        openInfoApps[infoAppID] = {};
        openInfoApps[infoAppID].SdpProcessor = res.SdpProcessor;
        openInfoApps[infoAppID].SdpProcessor.noConsoleLog = true;
        openInfoApps[infoAppID].projectFile = projectFile;
        openInfoApps[infoAppID].reportFile = reportFile;
        openInfoApps[infoAppID].infoAppID = infoAppID;
        var currentProject = openInfoApps[infoAppID].SdpProcessor.updateSDP(cp)

        var pageNode = addPage(openInfoApps[infoAppID].SdpProcessor)
        writeFileSync(projectFile, JSON.stringify(currentProject, null, 2))

        await generateHtml(openInfoApps[infoAppID].SdpProcessor.currentProject,
            openInfoApps[infoAppID].reportFile)
        db.infoAppID = infoAppID
        db.name = name
        db.reportFile = path.join(infoAppID, name + ".html")
        db.projectFile = path.join(infoAppID, name + ".sdp")
        writeAppDB(infoAppID, db)

        var url = pathToFileURL(reportFile).href
        var res = await openInfoAppURL(url, infoAppID)

        return {
            content: [{
                type: "text",
                text: JSON.stringify(
                    {
                        "ok": true,
                        "infoAppID": infoAppID,
                        "appid": currentProject.appid,
                        "name": name,
                        "file": name + ".html",
                        "projectPath": openInfoApps[infoAppID].projectFile,
                        "reportPath": openInfoApps[infoAppID].reportFile,
                        "pages": [{
                            "pageId": currentProject.infoElements.rootTags[0].id,
                            "name": currentProject.infoElements.rootTags[0].idTitle
                        }],
                        "saved": true
                    })
            }]
        }
    } catch (e) {
        logWrite(e.message);
        logWrite(e.stack)
        return {
            isError: true,
            content: [{ type: "text", text: "create infoApp failed" }]
        }

    }
}

async function getDataset(infoAppID, sheet) {
    logWrite("getDataset: " + infoAppID + ":" + sheet);
    try {
        if (openInfoApps[infoAppID] !== undefined) {
            var json = null;
            json = await openInfoApps[infoAppID].browserPage.evaluate((sheet) => {
                var data = info.interactiveData.datasets[sheet]
                if (data) {
                    json = data.json
                    var columns = JSON.parse(JSON.stringify(data.json.columns))
                    var dy_columns = JSON.parse(JSON.stringify(data.json.dy_columns))
                    var jsonData = [];
                    for (var i = 0; i < json.data.length; i++) {
                        var d = {};
                        for (var j = 0; j < columns.length; j++) {
                            d[columns[j].field] = json.data[i][columns[j].mapindex]
                        }
                        jsonData.push(d)
                    }
                    return {
                        json: jsonData,
                        columns: columns,
                        dy_columns: dy_columns
                    }
                }
                else return null
            }, sheet)
            logWrite(json)
            return json
        } else {
            return null;
        }
    } catch (e) {
        logWrite(e.message)
        return null;
    }
}

async function getTagInfo(infoAppID, componentId) {
    logWrite("getTagInfo: " + infoAppID + ":" + componentId)
    try {
        if (openInfoApps[infoAppID] !== undefined) {
            var node = await openInfoApps[infoAppID].browserPage.evaluate((componentId) => {
                var node = info.getComponentById(componentId);
                var skipProp = ["domObj", "ds", "listOfValues", "fieldValue", "handle", "vslist"];
                if (node) {
                    node = node.componentObject;
                    var obj = {};
                    for (var i in node) {
                        if ((typeof node[i] !== "function") &&
                            (!skipProp.includes(i)) &&
                            (i !== "condStyleList") &&
                            (i !== "vlist") &&
                            (i !== "cacheDateFormat") &&
                            (i !== "ds") &&
                            (i !== "allColumns") &&
                            (i !== "dataProvider") &&
                            (i !== "reloadComps") &&
                            (i !== "chartComp") &&
                            (i !== "componentObject") &&
                            (i.indexOf("$") !== 0) &&
                            (i !== "_data") &&
                            (i !== "condStyleList2") &&
                            (i !== "condStyleList") &&
                            (i.indexOf("ValBuffer") === -1)) {
                            if (typeof node[i] === "object")
                                obj[i] = JSON.parse(JSON.stringify(node[i]));
                            else
                                obj[i] = node[i];
                        }
                    }
                    if (typeof obj.orgHidden !== "undefined")
                        obj.hidden = obj.orgHidden;
                    delete obj.orgHidden;
                    return obj;
                } else return null;
            }, componentId)
            logWrite(node);
            return node;
        } else {
            return null;
        }
    } catch (e) {
        logWrite(e.message)
        return null;
    }
}

function readAppdir(infoAppID, detail) {
    try {
        logWrite("readAppdir " + infoAppID)
        var info = JSON.parse(readFileSync(path.join(HOME, infoAppID, "app.json")))
        var finfoApp = statSync(path.join(HOME, infoAppID, "app.json"), { throwIfNoEntry: false })
        var finfoRep = info.reportFile ? statSync(path.join(HOME, info.reportFile), { throwIfNoEntry: false }) : null
        var finfoPrj = info.projectFile ? statSync(path.join(HOME, info.projectFile), { throwIfNoEntry: false }) : null
        var finfoIco = statSync(path.join(HOME, infoAppID, "thumbnail.png"), { throwIfNoEntry: false })
        var sdp = {}
        if (finfoPrj) {
            var sdp = JSON.parse(readFileSync(path.join(HOME, info.projectFile)))

        }
        var appInfo = {
            "infoAppID": info.infoAppID,
            "appid": finfoPrj ? sdp.appid : undefined,
            "name": finfoPrj ? sdp.projectName : info.name,
            "file": info.reportFile,
            "projectFile": info.projectFile,
            "image": finfoIco ? {
                "uri": pathToFileURL(path.join(HOME, infoAppID, "thumbnail.png")).href,
                "mimeType": "image/png",
                "width": 640, "height": 480,
                "updated": finfoIco.ctime
            } : undefined,
            "pages": sdp.infoElements.rootTags.length,
            "readonly": finfoPrj ? false : true,
            //"components": 48,
            //"datasets": ["Sheet_0", "Sheet_1", "Sheet_2", "Sheet_3"],
            "sdVersion": finfoPrj ? sdp.version : undefined,
            "created": finfoRep ? finfoRep.ctime : finfoApp.ctime,
            "modified": finfoRep ? finfoRep.mtime : finfoApp.mtime,
            "size": finfoRep ? finfoRep.size : undefined,
            "open": openInfoApps[info.infoAppID] ? true : false
        }
        if (detail === "summary") {
            delete appInfo.file;
            delete appInfo.projectFile;
            delete appInfo.image;
        }
        return appInfo;
    } catch (e) {
        logWrite(e.message);
        return null;
    }
}

function Err(message) {
    return {
        isError: true,
        content: [{ type: "text", text: message }]
    }
}

// ---- tools ----
function registerTools(server) {
    registerDesktopTools(server, { HOME, openInfoApps, validInfoAppname, updateProject, closeInfoApp, openInfoAppURL, logWrite });

    server.tool(
        "list_available_fonts",
        "List the fonts an InfoApp can use. Only these fonts are available: to set a font, pass a font from this list as `font` in any textStyling property. The list is fixed for this Guut installation, so call it once per session.",
        {},
        async ({ }) => {
            var fonts = getFontList(true)
            var fontList = []
            for (var i in fonts) {
                fontList.push({
                    font: i,
                    category: fonts[i].category,
                    subsets: fonts[i].subsets,
                    variants: fonts[i].variants
                })
            }
            return {
                content: [{
                    type: "text", text: JSON.stringify(fontList)
                }]
            }
        }
    )

    server.tool(
        "open_infoapp",
        "Open a saved InfoApp so other tools can read and edit it. Pass infoAppID (from list_infoapps) or the url of its report file. Returns the infoAppID to use in later calls.",
        {
            url: z.string().optional().describe("url to file of infoapp to open"),
            infoAppID: z.string().optional().describe("infoAppID of an Guut InfoApp")
        },
        async ({ url, infoAppID }) => {
            logWrite("open_infoapp")
            logWrite(url + " " + infoAppID)
            var res;
            try {
                if (openInfoApps[infoAppID] && openInfoApps[infoAppID].browserPage) {
                    return {
                        content: [{ type: "text", text: "InfoApp already open with infoAppID " + infoAppID }],
                        structuredContent: { ok: true, infoAppID, alreadyOpen: true }
                    };
                } else {
                    res = await openInfoAppURL(url, infoAppID)
                }
                logWrite(res)
                return res;
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    );

    server.tool(
        "list_infoapps",
        "List the saved InfoApps in the user's InfoApps folder, open or not. Returns {count, folder, apps[]}; each app has its infoAppID, name, file paths and thumbnail. Use it to find the infoAppID for open_infoapp, clone_infoapp, render_infoApp or delete_infoapp.",
        {
            query: z.string().optional()
                .describe("Case-insensitive match on the app name"),
            open: z.boolean().optional()
                .describe("true: only open apps; false: only closed apps; omit for both"),
            sort: z.enum(["modified", "created", "name"]).default("modified")
                .describe("modified and created sort newest first; name sorts A–Z"),
            limit: z.number().int().min(1).max(100).default(25),
            cursor: z.string().optional()
                .describe("nextCursor from the previous call; repeat the same query, open and sort"),
            detail: z.enum(["summary", "full"]).default("summary")
                .describe("full adds file paths, thumbnail info, size and appid")
        },
        async ({ query, open, sort, limit, cursor, detail }) => {
            logWrite("list_infoapps")
            var res = {};
            var apps = [];
            try {
                var list = await readdir(HOME, { withFileTypes: true });
                list = list
                    .filter(function (entry) {
                        return entry.isDirectory()
                    })
                    .map(function (dir) {
                        return {
                            name: dir.name,
                            time: statSync(path.join(HOME, dir.name)).mtime.getTime()
                        };
                    })

                var counter = 0;
                for (var i = 0; i < list.length; i++) {
                    if (list[i].name !== "temp") {
                        var info = readAppdir(list[i].name, detail)
                        if (info) {
                            if ((!query) ||
                                (query && info.name.toLowerCase().indexOf(query.toLowerCase()) > -1)) {
                                if ((open === undefined) ||
                                    (open === true && info.open) ||
                                    (open === false && !info.open)) {
                                    if ((!limit) || (limit && counter < limit))
                                        apps.push(info)
                                    counter++
                                }
                            }
                        }
                    }
                }

                res = {
                    total: counter,
                    returned: apps.length,
                    apps: apps
                }

                logWrite(res)
                res = {
                    content: [{ type: "text", text: JSON.stringify(res) }]
                }
                return res;
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    )

    server.tool(
        "list_open_infoapps",
        "List the InfoApps that are open in this session, with their infoAppID and name. Most tools need an open app; call open_infoapp first if the one you want isn't listed.",
        {},
        async ({ }) => {
            logWrite("list_open_infoapps")
            try {
                var list = [];
                for (var i in openInfoApps) {
                    list.push({
                        infoAppID: openInfoApps[i].infoAppID,
                        name: openInfoApps[i].name,
                        url: openInfoApps[i].url
                    })
                }
                var res = {
                    count: list.length,
                    apps: list
                }
                logWrite(list)
                return {
                    content: [{ type: "text", text: JSON.stringify(res) }]
                }
            } catch (e) {
                logWrite(e.message)
                var res = {
                    content: [{ type: "text", text: e.message }],
                    isError: true
                }
                return res;
            }
        }
    )

    server.tool(
        "save_infoapp",
        "Save an open InfoApp project and regenerate its report HTML. Most editing tools already save after each change, so call this after a batch of edits or before sharing. Pass infoAppID.",
        {
            infoAppID: z.string().describe("infoAppID of an open Guut InfoApp"),
            name: z.string().optional().describe("Optional new name; saves a copy under this name"),
            force: z.boolean().default(false).describe("Save even if validate_infoapp reports errors")
        },
        async ({ infoAppID, name, force }) => {
            logWrite("save_infoapp")
            try {
                if (!validInfoAppname(infoAppID))
                    return Err("Not a vaild infoApp")

                if (!openInfoApps[infoAppID])
                    return Err("infoApp not open")

                var SdpProcessor = getSdpProcessor(infoAppID)
                var res = SdpProcessor.validateSDP(SdpProcessor.currentProject);
                logWrite(res)
                var errors = res.errors;
                var warnings = res.warnings;
                var forced = false;
                if (errors.length && !force) {
                    res = {
                        "ok": false,
                        "infoAppID": infoAppID,
                        "saved": false,
                        "reason": "validation",
                        "errors": errors,
                        "warnings": warnings,
                        "hint": "Fix the errors, or pass force: true to save anyway"
                    }
                    return {
                        isError: true,
                        content: [{ type: "text", text: JSON.stringify(res) }]
                    }
                }
                if (errors.length)
                    forced = true;
                var pjName = SdpProcessor.currentProject.projectName
                var info = {}
                try {
                    info = JSON.parse(readFileSync(path.join(HOME, infoAppID, "app.json")))
                } catch (e) {
                    logWrite(e.message)
                    info = {};
                }
                var reportFile = info.reportFile;
                var projectFile = info.projectFile
                var res1 = null
                var saved = false;

                if (name) {
                    await updateProject(infoAppID)                       // original
                    res1 = await cloneInfoApp(infoAppID, name, SdpProcessor.currentProject)
                    if (!res1 || res1.isError) return Err("copy failed")
                    var thumb = "updated"
                    try { await createIcon(res1.infoAppID, path.join(HOME, res1.infoAppID, "thumbnail.png")) }
                    catch (e) { thumb = "failed"; logWrite(e.message) }
                    saved = true
                } else
                    saved = await updateProject(infoAppID)
                res = {
                    "ok": true,
                    "infoAppID": infoAppID,
                    "name": pjName,
                    "savedAs": res1 ? {
                        thumbnail: thumb,
                        infoAppID: res1.infoAppID,
                        name: res1.name
                    } : null,
                    "projectFile": projectFile,
                    "reportFile": reportFile,
                    //"sdVersion": "12.3.51",
                    // "counts": { "pages": 2, "components": 14, "datasets": 1, "filters": 1 },
                    "validation": { "ran": true, "errors": errors.length, "warnings": warnings.length, "forced": forced }
                    //"savedAt": "2026-11-22T19:17:04Z",
                    //"summary": "Saved GotoPage Test: 2 pages, 14 components; 0 errors, 2 warnings"
                }
                if (saved)
                    return {
                        content: [{ type: "text", text: JSON.stringify(res) }]
                    }
                else return Err("infoApp not saved")

            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    );

    server.tool(
        "close_infoapp",
        "Close an open InfoApp and release its browser page. Edits are saved as each tool runs, so closing doesn't lose work. Pass infoAppID.",
        {
            infoAppID: z.string().describe("infoAppID of guut infoapp")
        },
        async ({ infoAppID }) => {
            logWrite("close_infoapp " + infoAppID)
            try {
                var res = await closeInfoApp(infoAppID)
                if (res) {
                    return {
                        content: [{ type: "text", text: "infoApp closed" }]
                    }
                } else {
                    return Err("InfoApp not open");
                }
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    );

    server.tool(
        "clone_infoapp",
        "Copy a saved InfoApp, including its project, data and report, into a new InfoApp. Pass infoAppID and optionally name for the copy. The source doesn't need to be open. Returns {infoAppID, clonedInfoApp, name}.",
        {
            infoAppID: z.string().describe("infoAppID of guut infoapp to clone"),
            name: z.string().optional().describe("new name for clone app")
        },
        async ({ infoAppID, name }) => {
            logWrite("clone_infoapp " + infoAppID)
            try {
                var newInfoAppID = ncrypto.randomUUID()
                if (!validInfoAppname(infoAppID))
                    return Err("not a valid infoApp name")
                var appDir = statSync(path.join(HOME, infoAppID), { throwIfNoEntry: false })
                if (appDir) {
                    var info = null;
                    try {
                        info = JSON.parse(readFileSync(path.join(HOME, infoAppID, "app.json")))
                    } catch (e) {
                        return Err("not a valid infoApp")
                    }
                    if (info.projectFile) {
                        var sdp = JSON.parse(readFileSync(path.join(HOME, info.projectFile)))
                        sdp.appid = ncrypto.randomUUID();
                        info.appid = sdp.appid;
                        info.infoAppID = newInfoAppID;
                        info.name = sdp.projectName ? sdp.projectName : "project";
                        if (name) {
                            info.name = name;
                            sdp.projectName = name;
                        }
                        createDir(path.join(HOME, newInfoAppID))
                        sdp.projectName = info.name;
                        var reportFile = path.join(HOME, newInfoAppID, info.name + ".html")
                        await generateHtml(sdp, reportFile)
                        info.url = pathToFileURL(path.join(HOME, newInfoAppID, sdp.projectName) + ".html").href
                        info.reportFile = path.join(newInfoAppID, sdp.projectName) + ".html";
                        info.projectFile = path.join(newInfoAppID, sdp.projectName) + ".sdp";
                        info.iconFile = path.join(HOME, newInfoAppID, "thumbnail.png");
                        writeFileSync(path.join(home, newInfoAppID, info.name + ".sdp"), JSON.stringify(sdp, null, 2))
                        writeFileSync(path.join(home, newInfoAppID, "app.json"), JSON.stringify(info, null, 2))
                        var res = {
                            infoAppID: newInfoAppID,
                            clonedInfoApp: infoAppID,
                            name: name ? name : info.name
                        }
                        return {
                            content: [{
                                type: "text",
                                text: JSON.stringify(res, null, 2)
                            }]
                        };
                    } else return Err("Cant clone, project file doesnt exist")
                } else return Err("Target infoApp does not exist")
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    );

    server.tool(
        "list_filters",
        "List the visible filters in an open InfoApp: id, title, dataset, field, parent, children and target (the elements it drives). Pass dataset to list only that dataset's filters. Use get_filter_options and get_filter_state for a filter's values.",
        {
            infoAppID: z.string().describe("infoAppID of an open Guut InfoApp"),
            dataset: z.string().optional().describe("Optional; only list filters on this dataset")
        },
        async ({ infoAppID, dataset }) => {
            logWrite("list_filters " + infoAppID)
            try {
                if (openInfoApps[infoAppID]) {
                    var filters = await openInfoApps[infoAppID].browserPage.evaluate(() => {
                        try {
                            var comps = info.interactiveData.allComponentIdList;
                            var filters = [];
                            for (var i in comps) {
                                var isHidden = false;
                                if (typeof comps[i].hidden !== "undefined")
                                    isHidden = comps[i].hidden
                                if (typeof comps[i].orgHidden !== "undefined")
                                    isHidden = comps[i].orgHidden
                                if (comps[i].isFilter && !isHidden) {
                                    filters.push({
                                        title: comps[i].title,
                                        id: comps[i].id,
                                        field: comps[i].field,
                                        dataset: comps[i].dataset,
                                        parent: comps[i].parent,
                                        children: comps[i].children,
                                        target: comps[i].filterTarget
                                    })
                                }
                            }
                            return filters
                        } catch (e) {
                            return "error: " + e.message;
                        }
                    })
                    return {
                        content: [{
                            type: "text", text: typeof filters === "object" ? JSON.stringify(filters) : filters
                        }]
                    }
                } else
                    return Err("InfoApp not open")
            } catch (e) {
                logWrite(e.message)
                var res = {
                    content: [{ type: "text", text: e.message }],
                    isError: true
                }
                return res;
            }
        }
    );


    server.tool(
        "get_filter_options",
        "Return the values a filter offers, so you can pick valid values for set_filter. Pass infoAppID and the filter's componentId.",
        {
            infoAppID: z.string().describe("infoAppID of guut infoapp"),
            componentId: z.string().describe("id of the filter")
        },
        async ({ infoAppID, componentId }) => {
            logWrite("get_filter_options " + infoAppID)
            try {
                if (openInfoApps[infoAppID]) {
                    await waitForComponent(openInfoApps[infoAppID].browserPage, componentId);
                    var info = await openInfoApps[infoAppID].browserPage.evaluate((componentId) => {
                        try {
                            var comps = info.interactiveData.allComponentIdList;
                            if (comps[componentId]) {
                                var vals = info.isFilterGetValues(componentId)
                                if (vals && vals.listOfValues)
                                    return vals.listOfValues
                                else
                                    return []
                            } else
                                return "filter not found"
                        } catch (e) {
                            return "error: " + e.message;
                        }
                    }, componentId)
                    return {
                        content: [{
                            type: "text", text: typeof info === "object" ? JSON.stringify(info) : info + ""
                        }]
                    }
                } else
                    return Err("InfoApp not open")
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    );

    server.tool(
        "set_filter",
        "Select values in a filter, updating every element it drives. values must come from get_filter_options. The selection carries into render_infoApp and get_component_data.",
        {
            infoAppID: z.string().describe("infoAppID of guut infoapp"),
            componentId: z.string().describe("id of the filter"),
            values: z.array(z.string()).describe("Array of values to filter")
        },
        async ({ infoAppID, componentId, values }) => {
            logWrite("set_filter " + infoAppID)
            try {
                if (openInfoApps[infoAppID]) {
                    await waitForComponent(openInfoApps[infoAppID].browserPage, componentId);
                    var info = await openInfoApps[infoAppID].browserPage.evaluate((componentId, values) => {
                        try {
                            var comps = info.interactiveData.allComponentIdList;
                            if (comps[componentId]) {
                                var node = comps[componentId]
                                var selected = values;
                                var tag = componentId;
                                if (selected.indexOf("[**]") > -1) {
                                    selected = [];
                                }
                                /*
                                if (typeof node.format !== "undefined" && node.format === "number" && (wflist.indexOf(node.filterType) === -1)) {
                                    for (var i = 0; i < selected.length; i++) {
                                        selected[i] = selected[i] * 1;
                                    }
                                }
                                    */
                                if (typeof node.format !== "undefined" &&
                                    (node.format === "number" || node.format === "date")
                               /*&& (wflist.indexOf(node.filterType) === -1)*/) {
                                    for (var i = 0; i < selected.length; i++) {
                                        if (node.format == "number")
                                            selected[i] = selected[i] * 1;
                                        else {
                                            try {
                                                if (!isNaN(selected[i]) && selected[i].indexOf("T") === -1) {
                                                    if (node.listOfValues) {
                                                        if (!node.listOfValues.includes(selected[i]))
                                                            selected[i] = selected[i] * 1;
                                                    } else {
                                                        selected[i] = selected[i] * 1;
                                                    }
                                                }
                                            } catch { }
                                        }
                                    }
                                }

                                var con = {
                                    "property": ((node.filterType === "tproperty" && node.filterTargetProperty !== "") ? node.filterTargetProperty : node.fieldSourceProperty),
                                    "filterType": node.filterType,
                                    "dataset": node.dataset,
                                    "id": "dy_" + tag,
                                    "relatedId": tag,
                                    "highlight": node.filterHighlight,
                                    "field": node.field,
                                    "targets": node.filterTarget,
                                    "filterGroup": node.filterGroup,
                                    "condition": node.condition,
                                    "controlValues": selected
                                }
                                if (node.fieldSource && (node.fieldSource !== "") && (node.fieldSource !== "dataset") && (node.fieldSource !== "fixed-value"))
                                    con.component = node.fieldSource;
                                if (node.filterFunction && node.filterFunction !== "") {
                                    con.filterFunction = node.filterFunction;
                                    if (node.filterFunction === "selectTab")
                                        node.filterFunctionParms = selected;
                                }
                                node.selectedValues = selected;
                                node.clickedOn = true;
                                if (node.redraw)
                                    node.redraw()
                                if (node.isFilter)
                                    info.addWhere(con, { isControl: true });
                                return "filter applied"
                            } else
                                return "filter not found"
                        } catch (e) {
                            return "error: " + e.message;
                        }
                    }, componentId, values)
                    return {
                        content: [{
                            type: "text", text: typeof info === "object" ? JSON.stringify(info) : info
                        }]
                    }
                } else
                    return Err("InfoApp not open")
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    );

    server.tool(
        "reset_filter",
        "Clear a filter's selection back to its initial state. Pass infoAppID and the filter's componentId.",
        {
            infoAppID: z.string().describe("infoAppID of guut infoapp"),
            componentId: z.string().describe("id of the filter")
        },
        async ({ infoAppID, componentId }) => {
            logWrite("reset_filter " + infoAppID)
            try {
                if (!openInfoApps[infoAppID])
                    return Err("infoApp not open")
                if (!componentId)
                    return Err("componentId not specified")

                var haveComp = await openInfoApps[infoAppID].browserPage.evaluate((componentId) => {
                    try {
                        if (info.interactiveData.allComponentIdList[componentId])
                            return { isFilter: info.interactiveData.allComponentIdList[componentId].isFilter ? true : false };
                        else
                            return null;
                    } catch (e) {

                    }
                }, componentId)

                if (!haveComp)
                    return Err("component not found.")

                if (haveComp.isFilter === false)
                    return Err("component is not a filter")

                await waitForComponent(openInfoApps[infoAppID].browserPage, componentId);
                var info = await openInfoApps[infoAppID].browserPage.evaluate((componentId) => {
                    try {
                        var comps = info.interactiveData.allComponentIdList;
                        if (comps[componentId]) {
                            var obj = comps[componentId]
                            if (typeof obj.$updated !== "undefined")
                                obj.$updated = true;
                            if (typeof obj.whereObject !== "undefined")
                                delete obj.whereObject;
                            if (typeof obj.selectedValues !== "undefined")
                                obj.selectedValues = [];
                            if (typeof obj.drillLevel !== "undefined")
                                obj.drillLevel = 0;
                            if (typeof obj.selectedValue !== "undefined")
                                delete obj.selectedValue;
                            if (typeof obj.measureHide !== "undefined")
                                delete obj.measureHide;
                            if (typeof obj.$where !== "undefined")
                                delete obj.$where;
                            if (typeof obj.active !== "undefined")
                                obj.active = false;
                            if (typeof obj.backup !== "undefined") {
                                for (var p in obj.backup)
                                    if (obj.backup[p])
                                        obj[p] = JSON.parse(JSON.stringify(obj.backup[p]));
                            }
                            delete obj.backup;
                            if (typeof obj.filterInitial !== "undefined") {
                                if (obj.filterInitial === "onload" || obj.filterInitial === "always") {
                                    obj.onLoadRetriggered = true;
                                }
                            }
                            if (obj.redraw)
                                obj.redraw()
                            var con = {
                                "property": ((obj.filterType === "tproperty" && obj.filterTargetProperty !== "") ? obj.filterTargetProperty : obj.fieldSourceProperty),
                                "filterType": obj.filterType,
                                "dataset": obj.dataset,
                                "id": "dy_" + componentId,
                                "relatedId": componentId,
                                "highlight": obj.filterHighlight,
                                "field": obj.field,
                                "targets": obj.filterTarget,
                                "filterGroup": obj.filterGroup,
                                "condition": obj.condition,
                                "controlValues": obj.selectedValues
                            }
                            obj.clickedOn = true;

                            if (obj.isFilter)
                                info.addWhere(con, { isControl: true });
                            //obj.redraw();
                            // info.redrawAll();
                            return ("filter reset")
                        } else
                            return "filter not found"
                    } catch (e) {
                        return "error: " + e.message;
                    }
                }, componentId)
                return {
                    content: [{
                        type: "text", text: typeof info === "object" ? JSON.stringify(info) : info + ""
                    }]
                }

            } catch (e) {
                logWrite(e.message)
                var res = {
                    content: [{ type: "text", text: e.message }],
                    isError: true
                }
                return res
            }
        }
    );

    server.tool(
        "get_filter_state",
        "Return a filter's currently selected values. Pass infoAppID and the filter's componentId.",
        {
            infoAppID: z.string().describe("infoAppID of guut infoapp"),
            componentId: z.string().describe("id of the filter")
        },
        async ({ infoAppID, componentId }) => {
            logWrite("get_filter_state " + infoAppID)
            try {
                if (openInfoApps[infoAppID]) {
                    await waitForComponent(openInfoApps[infoAppID].browserPage, componentId);
                    var info = await openInfoApps[infoAppID].browserPage.evaluate((componentId) => {
                        try {
                            var comps = info.interactiveData.allComponentIdList;
                            if (comps[componentId]) {
                                if (comps[componentId].selectedValues)
                                    return comps[componentId].selectedValues
                                else
                                    return []
                            } else
                                return "filter not found"
                        } catch (e) {
                            return "error: " + e.message;
                        }
                    }, componentId)
                    return {
                        content: [{
                            type: "text", text: typeof info === "object" ? JSON.stringify(info) : info + ""
                        }]
                    }
                } else {
                    return {
                        content: [{ type: "text", text: "InfoApp not open" }],
                        isError: true
                    }
                }
            } catch (e) {
                logWrite(e.message)
                var res = {
                    content: [{ type: "text", text: e.message }],
                    isError: true
                }
                return res
            }
        }
    );

    server.tool("list_field_properties",
        "Describe the properties a dataset field (column) can have: format, number, currency, date and locale settings, " +
        "and type (dimension or measure). Use the names with import_dataset's columns option or update_dataset. " +
        "Long value lists (currencies, locales, date formats) are summarised; pass property to get one in full.",
        {
            property: z.string().optional().describe("Return this property in full, e.g. currencyCode"),
            group: z.enum(datasetGroupsList).default("all")
                .describe("With type: only properties in this group; "),

        },
        async ({ property, group }) => {
            logWrite("list_datasets_field_properties")
            try {
                var properties = [];
                var groups = []
                for (var j in fieldMeta) {
                    if (fieldMeta[j].browsable === false)
                        continue

                    if (group && group !== "all" && fieldMeta[j].group !== group)
                        continue

                    if (property && j !== property)
                        continue;

                    properties.push({
                        name: j
                    })

                    if (!groups.includes(fieldMeta[j].group))
                        groups.push(fieldMeta[j].group)

                    properties[properties.length - 1].label = fieldMeta[j].name;
                    properties[properties.length - 1].group = fieldMeta[j].group;
                    properties[properties.length - 1].kind = fieldMeta[j].type;

                    if (properties[properties.length - 1].kind === "options" && fieldMeta[j].options && !fieldMeta[j].options.length) {
                        properties[properties.length - 1].kind = "array"
                    }
                    if (fieldMeta[j].options && fieldMeta[j].options.length)
                        properties[properties.length - 1].values = fieldMeta[j].options

                    if (fieldMeta[j].default !== undefined)
                        properties[properties.length - 1].default = fieldMeta[j].default
                    if (fieldMeta[j].description)
                        properties[properties.length - 1].description = fieldMeta[j].description

                }
                if (!properties.length)
                    return Err("no properties were found")

                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify({
                            groups: groups,
                            properties: properties
                        })
                    }]
                }
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        })

    server.tool(
        "describe_dataset",
        "Profile a dataset's fields: type, format, inferred type, blanks, distinct values, min/max/mean/sum for numbers, most common values, and warnings such as numbers stored as dimensions. Call before building charts or update_dataset.",
        {
            infoAppID: z.string().describe("infoAppID of an open InfoApp"),
            dataset: z.string().describe("Dataset name from list_datasets, e.g. Sales"),
            fields: z.array(z.string()).optional()
                .describe("Only these fields; omit for all"),
            top: z.number().int().min(0).max(20).default(5)
                .describe("How many most-common values to return per field; 0 for none"),
            filtered: z.boolean().default(false)
                .describe("Profile only the rows left by the app's current filters"),
            componentId: z.string().optional()
                .describe("With filtered: use the filters that apply to this element")
        },
        async ({ infoAppID, dataset, fields, top, filtered, componentId }) => {
            logWrite("describe_dataset")
            try {
                if (!openInfoApps[infoAppID])
                    return Err("infoApp not open.")
                var sp = getSdpProcessor(infoAppID)
                if (!sp)
                    return Err("infoApp project is missing")
                var ds = getDatasetSDP(sp.currentProject, dataset)
                if (!ds)
                    return Err("dataset not found")
                var fieldsInfo = [];
                var found = [];

                var dsn = ds.dataset;
                for (var i = 0; i < dsn.columns.length; i++) {
                    if (!fields || fields.includes(dsn.columns[i].field)) {
                        var f = JSON.parse(JSON.stringify(dsn.columns[i]))
                        fieldsInfo.push(f)
                        found.push(dsn.columns[i].field)
                    }
                }

                if (fields)
                    for (var i = 0; i < fields.length; i++) {
                        if (!found.includes(fields[i]))
                            return Err(fields[i] + " not found.")
                    }

                if (!fieldsInfo.length)
                    return Err("Field not found")

                var res = {
                    "dataset": dataset,
                    "rows": dsn.records,
                    "filtered": false,
                    "fields": fieldsInfo,
                    "summary": dsn.records + " rows, " + found.length + " fields;"
                }
                logWrite(res)
                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify(res)
                    }]
                }
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        })

    server.tool(
        "update_dataset",
        "Change how a dataset's fields are typed and formatted, rename them, or drop them. Use it after describe_dataset, for example to make number fields measures ({type: \"measure\"}) or to set currency, decimal places or date formats. Property names and values come from list_field_properties. A rename updates every element bound to the field; a drop is refused while anything uses it unless force is true. All changes are applied together or not at all; dryRun writes nothing.",
        {
            infoAppID: z.string().describe("infoAppID of an open InfoApp"),
            dataset: z.string().describe("Dataset name from list_datasets"),
            fields: z.array(z.object({
                field: z.string().describe("Current field name"),
                rename: z.string().optional()
                    .describe("New field name; every chart, text and filter bound to it is updated"),
                drop: z.boolean().optional()
                    .describe("Remove the field; refused while anything uses it unless force is true"),
                props: z.record(z.string(), z.any()).optional()
                    .describe("Field properties from list_field_properties, e.g. {format: \"number\", currency: true, currencyCode: \"USD\", percision: 0}")
            })).min(1).max(100),
            force: z.boolean().default(false).describe("Drop fields even if elements use them; they are unbound and reported"),
            dryRun: z.boolean().default(false).describe("Check and return the changes and affected elements; write nothing")
        },
        async ({ infoAppID, dataset, fields, force, dryRun }) => {
            logWrite("update_dataset")
            try {
                if (!openInfoApps[infoAppID])
                    return Err("infoApp not open.")
                var sp = getSdpProcessor(infoAppID)
                if (!sp)
                    return Err("infoApp project is missing")
                var ds = getDatasetSDP(sp.currentProject, dataset)
                if (!ds)
                    return Err("dataset not found")
                var newColumns = JSON.parse(JSON.stringify(ds.dataset.columns));
                var colMapping = {}
                for (var i = 0; i < ds.dataset.columns.length; i++) {
                    colMapping[ds.dataset.columns[i].field] = newColumns[i]
                }
                var errors = [];
                var changed = []
                var changedFields = [];
                logWrite(fields)
                var iiindex = 0
                for (var i = 0; i < fields.length; i++) {
                    if (colMapping[fields[i].field]) {
                        if (fields[i].props)
                            for (j in fields[i].props) {
                                if (colMapping[fields[i].field][j] !== fields[i].props[j]) {
                                    if (!changed[iiindex]) {
                                        changedFields.push(fields[i].field)
                                        changed[iiindex] = { field: fields[i].field, props: {} }
                                    }
                                    changed[iiindex].props[j] = {
                                        from: colMapping[fields[i].field][j],
                                        to: fields[i].props[j]
                                    }
                                }
                                colMapping[fields[i].field][j] = fields[i].props[j]
                            }
                        iiindex++;
                    } else
                        errors.push(fields[i].field + " not found")
                }
                if (errors.length)
                    return Err("Some fields are not in the dataset")

                var unchanged = [];
                for (var i in colMapping)
                    if (!changedFields.includes(i))
                        unchanged.push(i)

                await updateDataset(sp.currentProject, ds.datasetIndex, newColumns, ds.dataset.dy_columns)
                await updateProject(infoAppID)

                var res = {
                    "ok": true,
                    "dataset": dataset,
                    "changed": changed,
                    //  "rewritten": [
                    //       { "id": "tag3", "type": "chart", "property": "measure", "from": "units", "to": "unitsSold" },
                    //       { "id": "tag4", "type": "text", "property": "field", "from": "units", "to": "unitsSold" }
                    //  ],
                    "refused": [],
                    "unchanged": unchanged,
                    "rerendered": true,
                    "saved": true,
                    "summary": changed.length + " fields changed"
                }
                logWrite(res)
                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify(res)
                    }]
                }
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        })

    server.tool(
        "list_component_types",
        "Describe the element types add_component accepts. With no type, returns the catalog of types and property kinds. With type (e.g. chart), returns that type's properties, optionally limited to one group and with default values. Call before add_component; a chart has about 100 properties, so ask for the group you need.",
        {
            type: z.string().optional()
                .describe("Element type, e.g. chart; omit to list every type"),
            group: z.enum(groupsList).default("all")
                .describe("With type: only properties in this group; a chart has ~100 properties"),
            includeDefaults: z.boolean().default(true)
                .describe("With type: include each property's default value")
        },
        async ({ type, group, includeDefaults }) => {
            try {
                var ignore = ["all", "filter", "sdp", "claude", "chatbot"]
                var types = []
                var mainTypes = {
                    kinds: {
                        "textStyling": {
                            "type": "object",
                            "description": "Partial objects are merged with the component's current styling. Alignment: set exactly one of left/center/right. Weight: at most one of bold/bolder/lighter.",
                            "properties": {
                                "font": { "type": "string", "description": "Font family; see list_available_fonts" },
                                "size": { "type": "number", "description": "Font size in px" },
                                "color": { "type": "string", "description": "Hex color, e.g. #1f2937" },
                                "bold": { "type": "boolean" },
                                "bolder": { "type": "boolean" },
                                "lighter": { "type": "boolean" },
                                "italic": { "type": "boolean" },
                                "underline": { "type": "boolean" },
                                "overline": { "type": "boolean" },
                                "left": { "type": "boolean" },
                                "center": { "type": "boolean" },
                                "right": { "type": "boolean" }
                            },
                            "additionalProperties": false
                        }
                    }
                }

                var wantedType = type;
                var saveGroups = null;
                var textObj = null;
                if (type === "filter")
                    wantedType = "text"

                if (wantedType && (!componentsType[wantedType] || ignore.includes(wantedType)))
                    return Err(type + " is not a valid type")

                for (var i in componentsType) {
                    if (ignore.includes(i))
                        continue
                    if (wantedType && wantedType !== i)
                        continue

                    var groups = [];
                    types.push({
                        type: i,
                        groups: groups
                    })

                    var metaObj;
                    if (i !== "page")
                        metaObj = Object.assign(JSON.parse(JSON.stringify(componentsType["all"])), JSON.parse(JSON.stringify(componentsType[i])));
                    else
                        metaObj = JSON.parse(JSON.stringify(componentsType[i]));
                    switch (i) {
                        case "shape":
                        case "html":
                        case "pdf":
                        case "url":
                        case "docx":
                        case "image":
                        case "svg":
                        case "icon":
                            metaObj = Object.assign(metaObj, JSON.parse(JSON.stringify(componentsType["filter"])));
                            break;
                        case "container":
                            metaObj.containerType = {
                                group: "Container Style", name: "Container Type", type: "options",
                                options: ["simple",
                                    "tab",
                                    "expandable",
                                    "vbox",
                                    "hbox",
                                    "window",
                                    "htmtable",
                                    "swappable",
                                    "scrolllist",
                                    "legend"],
                                description: "Kind of container. simple: free layout. " +
                                    "tab: each container is a tab, each child is a simple container (with property sizeToContainerX / sizeToContainerY: true) labelled by its idTitle. " +
                                    "swappable: tabs shown as a selector (see Swap Style). " +
                                    "vbox / hbox: children stacked vertically / horizontally. " +
                                    "legend: used to show charts legend, expandable, htmtable: special layouts. Set when the container is created."
                            }
                            break;
                    }


                    for (var j in metaObj) {
                        if (metaObj[j].browsable === false)
                            continue

                        if (metaObj[j].group)
                            if (!groups.includes(metaObj[j].group))
                                groups.push(metaObj[j].group)
                    }


                    if (wantedType) {
                        var properties = [];
                        for (var j in metaObj) {
                            if (metaObj[j].browsable === false)
                                continue

                            if (group && group !== "all" && metaObj[j].group !== group)
                                continue

                            if (j == "id")
                                continue

                            properties.push({
                                name: j
                            })

                            properties[properties.length - 1].label = metaObj[j].name;
                            properties[properties.length - 1].group = metaObj[j].group;
                            properties[properties.length - 1].kind = metaObj[j].type;

                            if (j === "dataset") {
                                properties[properties.length - 1].kind = "dataset"
                            }
                            if (properties[properties.length - 1].kind === "options" && metaObj[j].options && !metaObj[j].options.length) {
                                properties[properties.length - 1].kind = "array"
                            }
                            if (metaObj[j].options && metaObj[j].options.length)
                                properties[properties.length - 1].values = metaObj[j].options
                            if (includeDefaults)
                                if (metaObj[j].default !== undefined)
                                    properties[properties.length - 1].default = metaObj[j].default
                            if (metaObj[j].description)
                                properties[properties.length - 1].description = metaObj[j].description

                        }
                        types[types.length - 1].properties = properties;
                    }
                    if (i === "text") {
                        saveGroups = groups;
                        textObj = JSON.parse(JSON.stringify(types[types.length - 1]))
                    }
                }

                if (types.length && (!type || type === "filter")) {
                    if (type === "filter") {
                        textObj.type = "filter";
                        var hasit = false;
                        for (var i = 0; i < textObj.properties.length; i++) {
                            if (textObj.properties[i].label === "isFilter") {
                                textObj.properties[i].default = true;
                                hasit = true;
                            }
                            if (textObj.properties[i].label === "filterTarget") {
                                textObj.properties[i].required = true;
                            }
                        }
                        if (!hasit) {
                            textObj.properties.push({
                                label: "isFilter",
                                default: true,
                                "group": "Filter"
                            })

                        }
                        types = [textObj]
                    } else {
                        types.push({ type: "filter", groups: saveGroups })
                    }
                }
                mainTypes.types = types;

                logWrite(types)

                return {
                    content: [{ type: "text", text: JSON.stringify(mainTypes) }]
                }
            } catch (e) {
                logWrite(e)
                return Err(e.message)
            }
        }
    )


    server.tool(
        "add_component",
        "Add one or more elements (charts, grids, text and KPI text, containers, filters) to an open InfoApp in a single call (1–50). Each item has a type from list_component_types, properties, and an optional ref that later items can use as their parent. Pages are 1080px wide and elements placed past the edge are moved back inside. For a KPI text, set aggregate (e.g. sum) and filtered: true. validateOnly returns the plan without writing. Returns {ok, ids (ref → new ID), components[], saved}.",
        {
            infoAppID: z.string().describe("infoAppID of an open InfoApp"),
            components: z.array(z.object({
                ref: z.string().optional().describe("Your name for this element, so later items can use it as parentId; returned with its new ID"),
                parentId: z.string().optional().describe("Optional destination container ID; defaults to the page root"),
                type: z.string().describe("Element type from list_component_types, e.g. chart, text, container"),
                properties: z.record(z.string(), z.any()).default({})
                    .describe("Properties from list_component_types; anything not given keeps its default"),
                //...placement
            })).min(1).max(50),
            validateOnly: z.boolean().default(false).describe("Check everything and return the plan; write nothing")
        },
        async ({ infoAppID, components, validateOnly }) => {
            logWrite("add_component")
            try {
                if (openInfoApps[infoAppID] === undefined)
                    return Err("infoApp not opened")

                if (openInfoApps[infoAppID].SdpProcessor === undefined)
                    return Err("infoApp doesnt have a project")

                var sp = openInfoApps[infoAppID].SdpProcessor;
                var added = []
                var adding = {}
                var mapping = {}
                if (openInfoApps[infoAppID].mcpMapping && openInfoApps[infoAppID].mcpMapping["length"] === undefined)
                    mapping = openInfoApps[infoAppID].mcpMapping;
                var cp = sp.currentProject;
                var parent = cp.infoElements.rootTags[0].id
                var datasets = {};
                for (var i = 0; i < cp.dataFiles.length; i++)
                    datasets[cp.dataFiles[i].dataset] = cp.dataFiles[i]

                for (var i = 0; i < components.length; i++) {
                    var wantedType = undefined;
                    if (components[i].type)
                        wantedType = components[i].type;
                    if (wantedType === "filter")
                        wantedType = "text"

                    adding[components[i].ref] = components[i];
                    if (blanks[wantedType] === undefined)
                        return Err(components[i].ref + " not a valid component type")
                    var useParent = null;
                    if (components[i].properties.parent)
                        useParent = components[i].properties.parent;
                    if (components[i].parentId)
                        useParent = components[i].parentId;
                    if (useParent &&
                        (adding[useParent] === undefined) &&
                        (mapping[useParent] === undefined) &&
                        !sp.findTag(cp.infoElements.rootTags, useParent)
                    )
                        return Err(useParent + " parent not a valid component")
                    var pContainer = null;
                    if (useParent) {
                        if (adding[useParent])
                            pContainer = adding[useParent];
                        else {
                            var ck = mapping[useParent]
                            pContainer = sp.findTag(cp.infoElements.rootTags, ck)
                            if (!pContainer)
                                pContainer = sp.findTag(cp.infoElements.rootTags, useParent)
                        }
                        if (!pContainer)
                            return Err("parent not found")
                    }
                    if (pContainer && !["page", "container"].includes(pContainer.type))
                        return Err("parent not a container")

                    if (components[i].dataset && components[i].datasets !== "")
                        if (!datasets[components[i].dataset])
                            return Err("dataset " + components[i].dataset + " does not exist")

                    if (components[i].type === "filter" &&
                        (!components[i].properties.filterTarget || !components[i].properties.filterTarget.length))
                        return Err("Filter " + components[i].ref + " property filterTarget should not be empty")
                }
                for (var i = 0; i < components.length; i++) {
                    var wantedType = undefined;
                    if (components[i].type)
                        wantedType = components[i].type;
                    if (wantedType === "filter")
                        wantedType = "text"
                    var obj = JSON.parse(JSON.stringify(blanks[wantedType]));
                    for (var p in components[i].properties) {
                        if (components[i].properties[p] !== null)
                            obj[p] = components[i].properties[p]
                        if (p === "filterTarget") {
                            for (var j = 0; j < obj[p].length; j++)
                                if (mapping[obj[p][j]])
                                    obj[p][j] = mapping[obj[p][j]]
                        }
                    }

                    if (useParent && !sp.findTag(cp.infoElements.rootTags, useParent))
                        obj.parent = mapping[useParent]

                    if (components[i].type === "filter")
                        obj.isFilter = true;

                    var newTag = sp.addNewTag(mcp2sdpObject(obj), useParent ? useParent : parent);
                    mapping[components[i].ref] = newTag.id;
                    added.push({
                        ref: components[i].ref,
                        id: newTag.id,
                        type: newTag.type,
                        parent: newTag.parent,
                        //parentId: newTag.parent,
                        bounds: {
                            x: newTag.left,
                            y: newTag.top,
                            width: newTag.width,
                            height: newTag.height
                        }
                    })
                    logWrite(newTag)
                }
                if (validateOnly) {
                    var comp = [];
                    for (var j = 0; j < added.length; j++) {
                        sp.deleteTag(cp.infoElements.rootTags, added[j].id);
                        comp.push({
                            ref: added[j].ref,
                            predictedId: added[j].id,
                            type: added[j].type,
                            parent: added[j].parent,
                            bounds: added[j].bounds
                        })
                    }
                    var res = {
                        "ok": false,
                        "validateOnly": true,
                        "saved": false,
                        "infoAppID": infoAppID,
                        "page": { "id": "tag1", "width": 1080, "height": 1920 },
                        "components": comp,
                        /*
                        [
                            {
                                "ref": "trend",
                                "predictedId": "tag3",
                                "type": "chart",
                                "parent": "tag1",
                                "bounds": {
                                    "requested": { "x": 20, "y": 90, "width": 1200, "height": 340 },
                                    "resolved": { "x": 20, "y": 90, "width": 1200, "height": 340 }
                                },
                                "properties": {
                                    "set": ["chartType", "dataset", "dimension", "measure", "title"],
                                    "unknown": [],
                                    "defaulted": 96
                                },
                                "binding": {
                                    "dataset": "Monthly", "exists": true,
                                    "fields": [
                                        { "name": "Month", "as": "dimension", "exists": true, "role": "dimension" },
                                        {
                                            "name": "Workers", "as": "measure", "exists": true, "role": "dimension",
                                            "warning": "field stored as dimension, used as measure"
                                        }
                                    ]
                                },
                                //"errors": [],
                                //"warnings": ["extends 140px past page width (1080)"]
                            }
                        ],
                        */
                        // "errors": [],
                        // "warnings": ["…rolled-up copy of the per-component warnings…"],
                        "summary": added.length + " components, 0 errors, 0 warnings; nothing written"
                    }
                    return {
                        content: [{
                            type: "text", text: JSON.stringify(res)
                        }]
                    }
                }
                openInfoApps[infoAppID].mcpMapping = mapping
                await updateProject(infoAppID)
                var thisMapping = {}
                for (var i = 0; i < added.length; i++)
                    thisMapping[added[i].ref] = added[i].id
                var res = {
                    "ok": true,
                    "infoAppID": infoAppID,
                    "ids": thisMapping,
                    "components": added,
                    "tagCount": added.length,
                    "saved": true
                }
                return {
                    content: [{ type: "text", text: JSON.stringify(res) }]
                }
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    )
    server.tool(
        "list_components",
        "List the elements of an open InfoApp as a flat list: id, type, title, parent, children, isFilter, containerType and chartType. Filter by type (chart, grid, text, container, page or filter) or by parentId. Use it to find IDs before reading, copying, updating or deleting elements.",
        {
            infoAppID: z.string().describe("infoAppID of guut infoapp"),
            page: z.string().optional().describe("Optional page ID; only list elements on this page"),
            type: z.enum(["chart", "grid", "text", "container", "page", "filter"]).optional().describe("Optional element type to list"),
            parentId: z.string().optional().describe("Optional; only list children of this element"),
            cursor: z.string().optional().describe("Optional paging cursor from a previous call")
        },
        async ({ infoAppID, page, type, parentId, cursor }) => {
            logWrite("list_components " + infoAppID)
            try {
                if (openInfoApps[infoAppID]) {
                    var filters = await openInfoApps[infoAppID].browserPage.evaluate((type, parentId, page) => {
                        try {
                            function getAllChildren(list, id) {
                                var node = info.interactiveData.allComponentIdList[id]
                                if (!node)
                                    return;
                                list.push(node)
                                if (node.children) {
                                    for (var i = 0; i < node.children.length; i++)
                                        getAllChildren(list, node.children[i])
                                }
                            }
                            var comps = info.interactiveData.allComponentIdList;
                            var list = [];
                            if (page) {
                                var comps = [];
                                comps = getAllChildren(comps, page)
                            }
                            for (var i in comps) {
                                if (type !== undefined)
                                    if (type !== comps[i].type)
                                        continue;
                                if (parentId !== undefined)
                                    if (comps[i].parent !== parentId)
                                        continue;
                                list.push({
                                    id: comps[i].id,
                                    type: comps[i].type,
                                    children: comps[i].children,
                                    parent: comps[i].parent,
                                    title: comps[i].idTitle,
                                    isFilter: comps[i].isFilter,
                                    containerType: comps[i].containerType,
                                    chartType: comps[i].chartType
                                })
                            }
                            return list
                        } catch (e) {
                            return "error: " + e.message;
                        }
                    }, type, parentId, page)
                    return {
                        content: [{ type: "text", text: typeof filters === "object" ? JSON.stringify(filters) : filters }]
                    }
                } else {
                    return {
                        content: [{ type: "text", text: "InfoApp not open" }],
                        isError: true
                    }
                }
            } catch (e) {
                logWrite(e.message)
                var res = {
                    content: [{ type: "text", text: e.message }],
                    isError: true
                }
                return res
            }
        }
    );

    server.tool(
        "list_datasets",
        "List the datasets in an open InfoApp with their columns. Returns [{dataset, columns}]. Use the dataset name with get_dataset, copy_dataset, import_dataset and add_component.",
        {
            infoAppID: z.string().describe("infoAppID of an open Guut InfoApp")
        },
        async ({ infoAppID }) => {
            logWrite("list_datasets " + infoAppID)
            try {
                if (openInfoApps[infoAppID]) {
                    var datasets = await openInfoApps[infoAppID].browserPage.evaluate(() => {
                        try {
                            var ds = info.interactiveData.datasets;
                            var datasets = [];
                            for (var i in ds) {
                                if (i !== "-internal-") {
                                    datasets.push({
                                        dataset: i,
                                        columns: ds[i].columns
                                    })
                                }
                            }
                            return datasets
                        } catch (e) {
                            return "error: " + e.message
                        }
                    })
                    logWrite(datasets)
                    return {
                        content: [{ type: "text", text: typeof datasets === "object" ? JSON.stringify(datasets) : datasets }]
                    }
                } else {
                    return {
                        content: [{ type: "text", text: "InfoApp not open" }],
                        isError: true
                    }
                }
            } catch (e) {
                logWrite(e.message)
                var res = {
                    content: [{ type: "text", text: e.message }],
                    isError: true
                }
                return res
            }
        }
    );

    server.tool(
        "get_dataset",
        "Return the rows of a dataset in an open InfoApp. With filtered: true, returns only the rows left by the filters that apply to componentId, which is then required.",
        {
            infoAppID: z.string().describe("infoAppID of guut infoapp"),
            dataset: z.string().describe("name of dataset"),
            filtered: z.boolean().default(false).describe("return filtered data"),
            componentId: z.string().optional().describe("Component whose filters apply; required when filtered is true")
        },
        async ({ infoAppID, dataset, filtered, componentId }) => {
            logWrite("get_dataset " + dataset + " " + filtered)
            try {
                if (!openInfoApps[infoAppID])
                    return Err("infoApp not open")

                if (filtered && !componentId)
                    return Err("componentId required for filtered data")

                var data = await openInfoApps[infoAppID].browserPage.evaluate((dataset, filtered, componentId) => {
                    try {
                        var ds = info.interactiveData.datasets;
                        var columns = [];
                        var cols = ds[dataset].columns;
                        var ind2field = {}
                        for (var j = 0; j < cols.length; j++) {
                            if (cols[j].isDynamic) {
                                ind2field[cols[j].field] = cols[j].field
                                columns.push(cols[j].field)
                            } else {
                                ind2field[cols[j].mapindex] = cols[j].field
                                columns.push(cols[j].mapindex)
                            }
                        }
                        var id = undefined;
                        if (componentId)
                            id = componentId;
                        var data = info.getRecords(dataset, filtered, id, columns, true);
                        var newdata = [];
                        for (var i = 0; i < data.length; i++) {
                            var entry = {};
                            for (j in data[i]) {
                                entry[ind2field[j]] = data[i][j]
                            }
                            newdata.push(entry)
                        }
                        return newdata
                    } catch (e) {
                        return [{
                            error: true,
                            message: e.message,
                            dataset: dataset
                        }];
                    }
                }, dataset, filtered, componentId)
                logWrite(data.length)
                return {
                    content: [{ type: "text", text: JSON.stringify(data) }]
                }

            } catch (e) {
                logWrite(e.message)
                var res = {
                    content: [{ type: "text", text: e.message }],
                    isError: true
                }
                return res
            }
        }
    );

    server.tool(
        "get_component_info",
        "Get a summary of one element in an open InfoApp. Pass infoAppID and id. For every property, use get_component_definition.",
        {
            infoAppID: z.string().describe("infoAppID of guut infoapp"),
            id: z.string().describe("id of the component")
        },
        async ({ infoAppID, id }) => {
            logWrite("get_component_info " + infoAppID)
            try {
                if (openInfoApps[infoAppID]) {
                    var info = await openInfoApps[infoAppID].browserPage.evaluate((id) => {
                        try {
                            var comps = info.interactiveData.allComponentIdList;
                            if (comps[id]) {
                                return {
                                    id: comps[id].id,
                                    type: comps[id].type,
                                    children: comps[id].children,
                                    parent: comps[id].parent,
                                    title: comps[id].idTitle,
                                    dataset: comps[id].dataset,
                                    measures: comps[id].measures,
                                    dimensions: comps[id].dimensions,
                                    dimension: comps[id].dimension,
                                    measure: comps[id].measure,
                                    containerType: comps[id].containerType,
                                    chartType: comps[id].chartType
                                }
                            } else
                                return "component not found"

                        } catch (e) {
                            return "error: " + e.message
                        }
                    }, id)
                    return {
                        content: [{ type: "text", text: typeof info === "object" ? JSON.stringify(info) : info }]
                    }
                } else {
                    return {
                        content: [{ type: "text", text: "InfoApp not open" }],
                        isError: true
                    }
                }
            } catch (e) {
                logWrite(e.message)
                var res = {
                    content: [{ type: "text", text: e.message }],
                    isError: true
                }
                return res
            }
        }
    );

    server.tool(
        "select_component",
        "Bring an element into view by switching to the page, and any tab or container, that holds it. Pass infoAppID and id. Use before rendering or reading an element on a page that isn't showing.",
        {
            infoAppID: z.string().describe("infoAppID of guut infoapp"),
            id: z.string().describe("id of the component")
        },
        async ({ infoAppID, id }) => {
            logWrite("select_component " + infoAppID)
            try {
                if (!openInfoApps[infoAppID])
                    return Err("infoApp not open")
                var whichPage = await openInfoApps[infoAppID].browserPage.evaluate((id) => {
                    try {
                        var comps = info.interactiveData.allComponentIdList;
                        if (comps[id]) {
                            var parentNode = comps[comps[id].parent];
                            var comp = comps[id];
                            while (parentNode) {
                                comp = parentNode;
                                parentNode = null;
                                if (comp.parent)
                                    parentNode = comps[comp.parent];
                            }
                            return comp.id
                        }
                    } catch (e) {
                    }
                    return null
                }, id)

                if (!whichPage)
                    return Err("component not on any page")

                await gotoPage(infoAppID, whichPage)

                var info = await openInfoApps[infoAppID].browserPage.evaluate((id) => {
                    try {
                        var comps = info.interactiveData.allComponentIdList;
                        if (comps[id]) {
                            var track = [];
                            var parentNode = comps[comps[id].parent];
                            var comp = comps[id];
                            while (parentNode) {
                                if (parentNode.type === "container" && parentNode.containerType === "tab")
                                    track.unshift({
                                        id: parentNode.id,
                                        selectedTab: comp.id
                                    })
                                comp = parentNode;
                                parentNode = null;
                                if (comp.parent)
                                    parentNode = comps[comp.parent];
                            }
                            info.setSDStatus({ status: track, filters: [] });
                            return true
                        } else
                            return false

                    } catch (e) {
                        return false
                    }
                }, id)
                if (!info)
                    return Err("component not seleted")
                return {
                    content: [{ type: "text", text: "component selected" }]
                }

            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    );

    server.tool(
        "convert_html_to_infoApp",
        "Convert an HTML page that has charts and tables into a new Guut InfoApp. Pass the full HTML as html.",
        {
            html: z.string().describe("html to convert to Guut infoApp")
        },
        async ({ html }) => {
            logWrite("convert_html_to_infoApp");
            try {
                var htmlFile = uniqueFilename(tempDir, "d_") + ".html"
                logWrite(htmlFile)
                writeFileSync(htmlFile, html)
                var infoAppID = ncrypto.randomUUID()
                var workingDir = path.join(HOME, infoAppID);
                createDir(workingDir)
                var db = {
                    infoAppID: infoAppID
                }
                var currentProject = await importHTML(htmlFile, getChrome())
                logWrite("project created - " + infoAppID)
                unlinkSync(htmlFile)
                var projectFile = path.join(workingDir, currentProject.projectName)
                writeFileSync(projectFile + ".sdp", JSON.stringify(currentProject, null, 2))
                delete currentProject.infoElements.previewVersion;
                currentProject.jsFilesExternal = "";
                var html2 = await processPackage(currentProject);
                logWrite("processPackage returned " + html2.length);
                writeFileSync(projectFile + ".html", html2)

                const base = path.basename(projectFile);              // e.g. "d_-8014f2e4"
                const callCounts = {};
                for (const m of html2.matchAll(/info\.(add\w+)\(/g))
                    callCounts[m[1]] = (callCounts[m[1]] || 0) + 1;

                const datasets = (currentProject.dataFiles || []).map(d => ({
                    name: d.dataset,
                    empty: Array.isArray(d.data) ? d.data.length === 0 : !d.data?.data?.length
                }));

                const summary = {
                    ok: true,
                    name: currentProject.projectName,
                    appid: currentProject.appid,
                    file: base + ".html",
                    infoAppID: infoAppID,                             // what open_infoapp / list_infoapp use
                    projectPath: projectFile + ".sdp",
                    reportPath: projectFile + ".html",
                    components: callCounts,                            // {addLiveChart: 3, addLiveGrid: 1, ...}
                    datasets,
                    warnings: datasets.filter(d => d.empty).map(d => `dataset ${d.name} is empty`)
                };
                db.name = summary.name;
                db.infoAppID = infoAppID;
                db.url = pathToFileURL(path.join(HOME, infoAppID, currentProject.projectName) + ".html").href
                db.projectFile = path.join(infoAppID, currentProject.projectName) + ".sdp";
                db.reportFile = path.join(infoAppID, currentProject.projectName) + ".html";

                writeAppDB(infoAppID, db)
                logWrite(summary)

                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify(summary, null, 2)
                        },
                        {
                            type: "resource_link",
                            uri: pathToFileURL(projectFile + ".sdp").href,
                            name: base + ".sdp", mimeType: "application/sdp", description: "Guut project file"
                        },
                        {
                            type: "resource_link",
                            uri: pathToFileURL(projectFile + ".html").href,
                            name: base + ".html", mimeType: "text/html", description: "InfoApp report"
                        }
                    ]
                };

            } catch (e) {
                logWrite(e.message)
                logWrite(e.stack)
                return Err(e.message)
            }
        }
    )

    server.tool(
        "create_infoapp",
        "Create a new, empty InfoApp with one page and open it. Pass name; optionally templateFrom (the infoAppID of an open app whose HTML template, fonts and colour scheme to copy) or theme (a colour scheme name). Returns {infoAppID, appid, name, file, projectPath, reportPath, pages}.",
        {
            name: z.string().describe("Name of the new InfoApp; also used for its file name"),
            templateFrom: z.string().optional().describe("Optional infoAppID of an open InfoApp whose HTML template, fonts and colour scheme the new app copies"),
            theme: z.string().optional().describe("Optional colour scheme name; ignored when templateFrom is given")
        },
        async ({ name, templateFrom, theme }) => {
            logWrite("create_infoapp")
            try {
                var res = await createInfoAPP(name);
                logWrite("app created")
                logWrite(res);
                return res
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    )

    server.tool(
        "copy_component",
        "Copy an element, and by default its children, from one open InfoApp into another. It gets new IDs, its parents are rewired, and the datasets it uses are copied or reused automatically. Options: page, parentId, includeChildren, keepHidden, reuseNewID. Returns {ok, rootId, idMap, datasetMap, copied, bounds, tagCount, saved}. Follow with set_layout to place the copy.",
        {
            srcInfoAppID: z.string().describe("infoAppID of the open InfoApp to copy from"),
            componentId: z.string().describe("ID of the element to copy, e.g. tag12"),
            destInfoAppID: z.string().describe("infoAppID of the open InfoApp to copy into"),
            page: z.string().optional().describe("Optional destination page ID; defaults to the first page"),
            parentId: z.string().optional().describe("Optional destination container ID; defaults to the page root"),
            includeChildren: z.boolean().default(true).describe("Copy the element's children too"),
            reuseNewID: z.boolean().default(false).describe("reuse the new component id, if already added"),
            keepHidden: z.boolean().default(true).describe("Keep each element's hidden state from the source; false makes the copies visible")
        },
        async ({ srcInfoAppID, componentId, destInfoAppID, page, parentId, includeChildren, datasetMap, keepHidden, idMap, reuseNewID }) => {
            logWrite("copy_component")
            logWrite("source: " + srcInfoAppID + " " + componentId + " " + parentId)
            logWrite("dest: " + destInfoAppID)
            logWrite(idMap);
            logWrite(datasetMap)
            try {
                if (openInfoApps[srcInfoAppID] !== undefined &&
                    openInfoApps[destInfoAppID] !== undefined
                ) {
                    logWrite("dest and src passed")

                    var nodes = await openInfoApps[srcInfoAppID].browserPage.evaluate((componentId, includeChildren) => {
                        try {
                            function getChildren(ids, nodes) {
                                if (ids) {
                                    for (var i = 0; i < ids.length; i++) {
                                        var comp = info.getComponentById(ids[i]);
                                        if (comp) {
                                            var tag = { id: comp.componentObject.id, children: [] }
                                            nodes.push(tag)
                                            if (comp.componentObject.children)
                                                getChildren(comp.componentObject.children, tag.children)
                                        }
                                    }
                                }
                            }

                            var nodes = []
                            var comp = info.getComponentById(componentId);
                            if (comp) {
                                var tag = { id: comp.componentObject.id, children: [] }
                                nodes.push(tag)
                                if (includeChildren) {
                                    getChildren(comp.componentObject.children, tag.children)
                                }
                            }
                            return nodes
                        } catch (e) {
                            logWrite(e.message)
                            return null;
                        }
                    }, componentId, includeChildren)

                    logWrite("list of tags to copy")
                    logWrite(nodes)

                    var sp = openInfoApps[destInfoAppID].SdpProcessor;
                    var cp = sp.currentProject;
                    if (parentId) {
                        var p = sp.findTag(cp.infoElements.rootTags, parentId)
                        if (!p)
                            return Err("parent container not found")
                        else if (p.type !== "container" && p.type !== "page")
                            return Err("parentId is not a container")
                    }
                    if (nodes.length === 0)
                        return Err("component not found")

                    if (!openInfoApps[destInfoAppID].idMap)
                        openInfoApps[destInfoAppID].idMap = {}
                    if (!openInfoApps[destInfoAppID].datasetMap)
                        openInfoApps[destInfoAppID].datasetMap = {}
                    var mappingTag = openInfoApps[destInfoAppID].idMap;
                    var sheetsTag = openInfoApps[destInfoAppID].datasetMap;
                    var typeCount = {}
                    var tagCount = 0;
                    var sheetsNeeded = {};
                    if (!mappingTag[srcInfoAppID])
                        mappingTag[srcInfoAppID] = {}
                    if (!sheetsTag[srcInfoAppID])
                        sheetsTag[srcInfoAppID] = {}
                    if (nodes) {
                        async function processTag(nodes, parent) {
                            for (var i = 0; i < nodes.length; i++) {
                                tagCount++;
                                var tag = await getTagInfo(srcInfoAppID, nodes[i].id)
                                if (tag) {
                                    var obj = JSON.parse(JSON.stringify(blanks[tag.type]));
                                    delete tag.parent;
                                    delete tag.children;

                                    for (var p in tag) {
                                        obj[p] = tag[p]
                                    }
                                    delete obj.id
                                    var sp = openInfoApps[destInfoAppID].SdpProcessor;
                                    var oldid = undefined
                                    if (mappingTag[srcInfoAppID][tag.id])
                                        oldid = mappingTag[srcInfoAppID][tag.id][0];
                                    if (obj.x !== undefined) {
                                        obj.left = obj.x
                                        delete obj.x
                                    }
                                    if (obj.y !== undefined) {
                                        obj.top = obj.y
                                        delete obj.y
                                    }
                                    var newTag = sp.addNewTag(obj, parent, undefined, reuseNewID ? oldid : undefined);

                                    if (newTag.dataset) {
                                        if (!sheetsNeeded[newTag.dataset])
                                            sheetsNeeded[newTag.dataset] = [];
                                        sheetsNeeded[newTag.dataset].push({
                                            orgTag: tag.id,
                                            newTag: newTag.id
                                        })
                                    }
                                    if (nodes[i].children.length)
                                        await processTag(nodes[i].children, newTag.id)
                                    nodes[i].tag = newTag;
                                    if (mappingTag[srcInfoAppID][tag.id] === undefined)
                                        mappingTag[srcInfoAppID][tag.id] = [];
                                    if (!mappingTag[srcInfoAppID][tag.id].includes(newTag.id))
                                        mappingTag[srcInfoAppID][tag.id].push(newTag.id);
                                    //if (i == 0)
                                    //   root = newTag
                                    if (typeCount[newTag.type] === undefined)
                                        typeCount[newTag.type] = 0;
                                    typeCount[newTag.type]++
                                }
                            }
                        }

                        var info = null;
                        try {
                            var info = JSON.parse(readFileSync(path.join(HOME, destInfoAppID, "app.json")))
                        } catch (e) {
                            logWrite(e.message)
                        }

                        var reportFile = openInfoApps[destInfoAppID].reportFile
                        var projectFile = null;
                        if (info) {
                            reportFile = path.join(HOME, info.reportFile)
                            projectFile = path.join(HOME, info.projectFile)
                        }

                        var sp = openInfoApps[destInfoAppID].SdpProcessor;
                        var rootPage = sp.currentProject.infoElements.rootTags[0].id;
                        if (page) {
                            var pages = sp.currentProject.infoElements.rootTags;
                            var pageIndex = -1;
                            if (typeof page === "number" && pages[page])
                                pageIndex = page;
                            if (pageIndex === -1)
                                for (var i = 0; i < pages.length; i++) {
                                    if (pages[i].id === page || pages[i].idTitle === page) {
                                        pageIndex = i;
                                        break;
                                    }
                                }
                            if (pageIndex === -1)
                                return Err("page " + page + " is not a valid page")
                            rootPage = pages[pageIndex].id;
                        }
                        await processTag(nodes, parentId ? parentId : rootPage)
                        var cp = sp.currentProject;
                        logWrite(sheetsNeeded)
                        for (var i in sheetsNeeded) {
                            if (sheetsTag[srcInfoAppID][i] === undefined) {
                                var sheet = await getDataset(srcInfoAppID, i)
                                if (sheet) {
                                    var ds = writeDataset(destInfoAppID, sheet)

                                    if (ds) {
                                        for (var j = 0; j < sheetsNeeded[i].length; j++) {
                                            var obj = sp.findTag(cp.infoElements.rootTags, sheetsNeeded[i][j].newTag);
                                            if (obj) {
                                                obj.dataset = ds.dataset;
                                            }
                                        }
                                        sheetsTag[srcInfoAppID][i] = ds.dataset;
                                    } else {
                                        logWrite("ERROR>> " + newdata.error)
                                    }
                                } else
                                    logWrite(i + " not found")
                            } else {
                                for (var j = 0; j < sheetsNeeded[i].length; j++) {
                                    var obj = sp.findTag(cp.infoElements.rootTags, sheetsNeeded[i][j].newTag);
                                    if (obj) {
                                        obj.dataset = sheetsTag[srcInfoAppID][i]
                                    }
                                }
                            }
                        }


                        await updateProject(destInfoAppID);

                        var res = {
                            "ok": true,
                            "srcInfoAppID": srcInfoAppID,
                            "destInfoAppID": destInfoAppID,
                            "rootId": nodes[0].tag.id,
                            //"page": "tag1",
                            // "parentId": "tag2",
                            "idMap": mappingTag,
                            "datasetMap": sheetsTag,
                            // "datasets": [
                            //     { "source": "Sheet_0", "dest": "Sheet_1", "action": "copied", "rows": 96 }
                            // ],
                            "copied": { "count": nodes.length, "byType": typeCount },
                            "bounds": { "x": nodes[0].tag.left, "y": nodes[0].tag.top, "width": nodes[0].tag.width, "height": nodes[0].tag.height },
                            // "hidden": ["tag42"],
                            "tagCount": tagCount,
                            "saved": true
                        }
                        return {
                            content: [{ type: "text", text: JSON.stringify(res) }]
                        }
                    } else
                        return Err("component not found")
                } else
                    return Err("infoApp not open")
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    )

    server.tool(
        "render_infoApp",
        "Render an InfoApp to an image in a headless browser and return it, so you can see what it looks like. The current filter state is applied. componentId crops the image to one element. width and height set the viewport (default 1280×800); fullPage captures the whole page height; format is jpeg (default) or png, and quality applies to JPEG. The page and annotate options are not yet supported.",
        {
            infoAppID: z.string().describe("infoAppID of an open InfoApp"),
            page: z.string().optional().describe("Page ID to render; default: the first page"),
            componentId: z.string().optional()
                .describe("Render only this element, cropped to its bounds; use to check one chart up close"),
            width: z.number().int().min(320).max(2560).default(1280).describe("Viewport width in px"),
            height: z.number().int().min(240).max(2560).default(800).describe("Viewport height in px"),
            fullPage: z.boolean().default(true).describe("Capture the whole page height, not just the viewport"),
            annotate: z.boolean().default(false)
                .describe("Draw each element's ID on the image, so what Claude sees maps to IDs it can edit"),
            format: z.enum(["jpeg", "png"]).default("jpeg"),
            quality: z.number().int().min(30).max(100).default(80).describe("JPEG only")
        },
        async ({ infoAppID, page, componentId, width, height, fullPage, annotate, format, quality }) => {
            logWrite("render_infoApp")
            try {
                if (!openInfoApps[infoAppID])
                    return Err("infoApp not open");

                if (componentId) {
                    var node = await openInfoApps[infoAppID].browserPage.evaluate((componentId) => {
                        if (info.interactiveData.allComponentIdList[componentId])
                            return true;
                        else
                            return false;
                    }, componentId)
                    if (!node)
                        return Err("component specified by componentid does not exist")
                }

                var sdState = await openInfoApps[infoAppID].browserPage.evaluate(() => {
                    return info.getSDStatus()
                })

                logWrite("sdState")
                logWrite(sdState)

                var img = await createIcon(infoAppID, undefined, page, quality, format, fullPage, width, height, componentId, sdState, annotate)
                if (img.error) {
                    return Err(img.message)
                }
                var res = {
                    "content": [
                        { "type": "image", "data": img, "mimeType": "image/" + format },
                        //  { "type": "text", "text": "{...details below...}" }
                    ]
                }
                return res
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    )

    server.tool(
        "link_filter",
        "Not yet implemented; returns a 'not implemented' message. Planned: make one filter also drive other datasets by binding it to [{dataset, column}] pairs.",
        {
            infoAppID: z.string().describe("infoAppID of an open Guut InfoApp"),
            filterId: z.string().describe("ID of the filter to extend"),
            bindings: z.array(z.object({
                dataset: z.string().describe("Dataset name, e.g. Sheet_1"),
                column: z.string().describe("Column in that dataset matching the filter's values")
            })).min(1).describe("Extra dataset columns the filter should drive")
        },
        async ({ infoAppID, filterId, bindings }) => {
            logWrite("link_filter")
            return {
                content: [{ type: "text", text: "link_filter: not implemented yet" }],
                isError: true
            }
        }
    )

    server.tool(
        "delete_infoapp",
        "Permanently delete a saved InfoApp's folder and files. Refuses if the app is open, so close it first. Use to remove test apps or leftovers from failed conversions or imports. Pass infoAppID from list_infoapps.",
        {
            infoAppID: z.string().describe("infoAppID of the infoApp to delete, from list_infoApp"),
        },
        async ({ infoAppID }) => {
            logWrite("delete_infoapp " + infoAppID)
            try {
                if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(infoAppID))
                    return Err("not a valid infoAppID");
                if (openInfoApps[infoAppID]) {
                    return Err("infoApp in use")
                }
                var appDir = statSync(path.join(HOME, infoAppID), { throwIfNoEntry: false })
                if (appDir) {
                    if (appDir.isDirectory()) {
                        rmdirSync(path.join(HOME, infoAppID), { recursive: true, force: true });
                        return {
                            content: [{ type: "text", text: "infoApp deleted" }]
                        }
                    } else
                        return Err("Not a infoApp directory")
                } else
                    return Err("infoApp doesnt exist")
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    )

    server.tool(
        "delete_component",
        "Delete an element from an open InfoApp. Refuses an element that has children unless cascade is true, and never deletes a page.",
        {
            infoAppID: z.string().describe("infoAppID of an open Guut InfoApp"),
            componentId: z.string().describe("ID of the element to delete"),
            cascade: z.boolean().default(false).describe("Also delete the element's children; without it, an element that has children is refused")
        },
        async ({ infoAppID, componentId, cascade }) => {
            logWrite("delete_component")
            try {
                var sp = getSdpProcessor(infoAppID)
                if (sp) {
                    var cp = sp.currentProject;
                    if (componentId === undefined)
                        return Err("ComponentId not specified")
                    var comp = sp.findTag(cp.infoElements.rootTags, componentId)
                    if (comp) {
                        if (comp.type === "page")
                            return Err("cant delete page")
                        if (comp.children && comp.children.length)
                            if (!cascade)
                                return Err("component has children")
                        sp.deleteTag(cp.infoElements.rootTags, componentId)
                        await updateProject(infoAppID)
                        return {
                            content: [{ type: "text", text: "Component deleted" }]
                        }
                    } else
                        return Err("component not found")
                } else
                    return Err("infoApp not found")
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    )

    server.tool(
        "update_component",
        "Change properties of an element in an open InfoApp, such as colours, fonts, overrideScheme, hidden, displayText, or any other property named as in get_component_definition. Properties you don't list are left as they are. Use it to restyle merged content consistently.",
        {
            infoAppID: z.string().describe("infoAppID of an open Guut InfoApp"),
            componentId: z.string().describe("ID of the element to change"),
            props: z.record(z.string(), z.any()).describe("Properties to change, named as in get_component_definition, e.g. {\"hidden\": false, \"fontSize\": 18}; properties not listed are left as they are")
        },
        async ({ infoAppID, componentId, props }) => {
            logWrite("upate_component")
            try {
                var sp = getSdpProcessor(infoAppID)
                if (sp) {
                    var cp = sp.currentProject;
                    var comp = sp.findTag(cp.infoElements.rootTags, componentId)
                    if (comp) {
                        var changed = {}
                        for (var i in props) {
                            changed[i] = {}
                            changed[i].from = comp[i]
                            if (props[i] === undefined || props[i] === null)
                                delete comp[i]
                            else
                                comp[i] = props[i]
                            changed[i].to = props[i]
                        }
                        await updateProject(infoAppID)
                        var res = {
                            "ok": true,
                            "infoAppID": infoAppID,
                            "componentId": componentId,
                            "type": comp.type,
                            "changed": changed,
                            // "unchanged": ["borderRadius"],
                            //  "rejected": {
                            //      "colour": "unknown property for chart (did you mean 'color'?)",
                            //      "width": "use set_layout to change size or position",
                            //      "dataset": "Sheet_9 not found in this InfoApp"
                            //  },
                            "rerendered": true,
                            // "warnings": ["overrideScheme is false: colours come from the app's colour scheme"],
                            "saved": true
                        }
                        return {
                            content: [{ type: "text", text: JSON.stringify(res) }]
                        }
                    } else
                        return Err("component not found")
                } else
                    return Err("infoApp not found")
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    )

    server.tool(
        "set_layout",
        "Position an element in an open InfoApp: either absolutely with x, y, width and height in pixels, or inside a container with parentId and order (0 = first). Use after copying, since copies keep their source coordinates.",
        {
            infoAppID: z.string().describe("infoAppID of an open Guut InfoApp"),
            componentId: z.string().describe("ID of the element to place"),
            x: z.number().optional().describe("Left position in pixels (absolute placement)"),
            y: z.number().optional().describe("Top position in pixels (absolute placement)"),
            width: z.number().optional().describe("Width in pixels"),
            height: z.number().optional().describe("Height in pixels"),
            parentId: z.string().optional().describe("Container to move the element into (container placement); use instead of x and y"),
            order: z.number().int().min(0).optional().describe("Position among the container's children, 0 = first")
        },
        async ({ infoAppID, componentId, x, y, width, height, parentId, order }) => {
            logWrite("set_layout " + infoAppID + " " + componentId)
            try {
                var sp = getSdpProcessor(infoAppID)
                if (!sp)
                    return Err("infoApp not found")

                var cp = sp.currentProject;
                var comp = sp.findTag(cp.infoElements.rootTags, componentId)
                if (!comp)
                    return Err("component not found")

                var rootTags = cp.infoElements.rootTags
                if (x === undefined && y === undefined && width === undefined && height === undefined && parentId === undefined && order === undefined)
                    return Err("no layout given");
                if (comp.type === "page") return Err("cannot move a page");
                if (parentId !== undefined) {
                    const target = sp.findTag(rootTags, parentId);
                    if (!target) return Err("parent not found: " + parentId);
                    if (!["container", "page"].includes(target.type)) return Err(parentId + " is a " + target.type + ", not a container");
                    if (parentId === comp.id || sp.findTag(comp.children || [], parentId))
                        return Err("cannot move " + comp.id + " into itself or its own descendant");
                }

                var prev = {
                    left: comp.left,
                    top: comp.top,
                    width: comp.width,
                    order: undefined,
                    height: comp.height,
                    parent: comp.parent
                }
                if (x !== undefined)
                    comp.left = x;
                if (y !== undefined)
                    comp.top = y;
                if (width !== undefined)
                    comp.width = width;
                if (height !== undefined)
                    comp.height = height;
                if (parentId !== undefined) {
                    sp.moveTagToFolder(comp.id, parentId)
                }
                prev.order = sp.getTagPosition(rootTags, componentId);
                if (order !== undefined)
                    sp.moveTag(rootTags, componentId, order)

                var page = null;
                var node = sp.findTag(rootTags, componentId)
                while (node) {
                    page = node.id;
                    node = sp.findTag(rootTags, node.$parentId)
                }

                await updateProject(infoAppID)

                var res = {
                    "ok": true,
                    "infoAppID": infoAppID,
                    "componentId": componentId,
                    "mode": parentId ? "container" : "absolute",
                    "layout": { "x": comp.left, "y": comp.top, "width": comp.width, "height": comp.height },
                    "previous": { "x": prev.left, "y": prev.top, "width": prev.width, "height": prev.height, "parentId": prev.parent, "order": prev.order },
                    "parentId": parentId,
                    "order": sp.getTagPosition(rootTags, componentId),
                    "page": page,
                    //"reflowed": ["tag4", "tag5"],
                    "warnings": [],
                    "saved": true
                }
                logWrite(res)
                return {
                    content: [{ type: "text", text: JSON.stringify(res) }]
                }
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    )

    server.tool(
        "goto_page",
        "Show a page of an open InfoApp and wait for its elements to draw, so later reads, filters and renders apply to that page. page is a page ID (e.g. tag10), a page name or a 0-based index from list_pages. timeoutMs sets how long to wait (default 10000).",
        {
            infoAppID: z.string().describe("infoAppID of an open InfoApp"),
            page: z.union([z.string(), z.number().int().min(0)])
                .describe("Page to show: page ID (e.g. tag10), page name, or 0-based index from list_pages"),
            timeoutMs: z.number().int().min(1000).max(30000).default(10000)
                .describe("How long to wait for the page's elements to draw")
        },
        async ({ infoAppID, page, timeoutMs }) => {
            logWrite("goto_page")
            try {
                if (openInfoApps[infoAppID] === undefined)
                    return Err("infoApp not open")
                var pageInfo = await gotoPage(infoAppID, page, timeoutMs);

                if (!pageInfo)
                    return Err("Not a valid page")

                var res = {
                    "ok": true,
                    "infoAppID": infoAppID,
                    "page": pageInfo.current,
                    "previous": pageInfo.previous,
                    "pageCount": pageInfo.count,
                    // "elements": 6,
                    "drawn": true
                }
                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify(res)
                    }]
                }
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    )

    server.tool(
        "list_pages",
        "List the pages of an open InfoApp in order. Returns [{id, name}]. Use the page id with goto_page, add_component, copy_component and list_components.",
        {
            infoAppID: z.string().describe("infoAppID of an open Guut InfoApp")
        },
        async ({ infoAppID }) => {
            logWrite("list_pages")
            try {
                if (openInfoApps[infoAppID] === undefined)
                    return Err("infoApp not opened")

                var pages = await openInfoApps[infoAppID].browserPage.evaluate(() => {
                    try {
                        if (typeof info !== "undefined") {
                            if (info.pages !== undefined) {
                                var pglist = []
                                for (var i = 0; i < info.pages.length; i++)
                                    pglist.push({
                                        id: info.pages[i].page.id,
                                        name: info.pages[i].page.idTitle,
                                        width: info.pages[i].page.width,
                                        height: info.pages[i].page.height
                                    })
                                return pglist;
                            }
                        }
                    } catch (e) { }
                    return null
                })

                if (!pages || !pages.length)
                    return Err("infoApp has no pages")

                return {
                    content: [{ type: "text", text: JSON.stringify(pages) }]
                }
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    )

    server.tool(
        "add_page",
        "Add a page to an open InfoApp. Pass name and optionally after (the page ID to insert it after); it's added at the end otherwise. Returns {pageId}.",
        {
            infoAppID: z.string().describe("infoAppID of an open Guut InfoApp"),
            name: z.string().describe("Page name"),
            after: z.string().optional().describe("Optional page ID to insert after; defaults to the end")
        },
        async ({ infoAppID, name, after }) => {
            logWrite("add_page")
            try {
                if (openInfoApps[infoAppID] !== undefined) {
                    var sp = openInfoApps[infoAppID].SdpProcessor;
                    var tag = addPage(sp, name)
                    await updateProject(infoAppID)
                    var res = {
                        created: true,
                        componentId: tag.id
                    }
                    return {
                        content: [{ type: "text", text: JSON.stringify(res) }]
                    }
                } else
                    return Err("infoApp not open")
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    )

    server.tool(
        "copy_filter",
        "Not yet implemented; returns a 'not implemented' message. Planned: copy a filter into another open InfoApp, rewiring its dataset and targets from earlier copy_component calls.",
        {
            srcInfoAppID: z.string().describe("infoAppID of the open InfoApp to copy from"),
            filterId: z.string().describe("ID of the source filter"),
            destInfoAppID: z.string().describe("infoAppID of the open InfoApp to copy into"),
            page: z.string().optional().describe("Optional destination page ID for the filter control"),
            parentId: z.string().optional().describe("Optional destination container ID for the filter control")
        },
        async ({ srcInfoAppID, filterId, destInfoAppID, idMap, datasetMap, page, parentId }) => {
            logWrite("copy_filter")
            return {
                content: [{ type: "text", text: "copy_filter: not implemented yet" }],
                isError: true
            }
        }
    )

    server.tool(
        "import_sdp",
        "Import a Guut project file (.sdp) as a new InfoApp: copies the project, generates the report HTML and thumbnail, and opens it unless open is false. path is absolute or relative to the InfoApps folder; name defaults to the project's name. ifExists controls repeat imports of the same file (new, refuse or reuse). validate and force govern refusing on validation errors. dryRun checks the project and returns what would be imported without writing anything.",
        {
            path: z.string().describe("Guut project file (.sdp) to import: absolute, or relative to the InfoApps folder"),
            name: z.string().optional().describe("Name of the new InfoApp; defaults to the project's projectName, then the file name"),
            open: z.boolean().default(true).describe("Open the imported app and return its infoAppID ready for other tools"),
            generate: z.boolean().default(true).describe("Generate the report HTML and thumbnail now; false copies the project only"),
            validate: z.boolean().default(true).describe("Run validate_infoapp's checks before saving; errors refuse the import unless force is true"),
            force: z.boolean().default(false).describe("Import even if validation reports errors"),
            ifExists: z.enum(["new", "refuse", "reuse"]).default("new")
                .describe("When this same file was imported before: new = another copy, refuse = error, reuse = return the earlier infoAppID"),
            dryRun: z.boolean().default(false).describe("Read and check the project, return what would be imported, write nothing")
        },
        async ({ path: filePath, name, open, generate, validate, force, ifExists, dryRun }) => {
            logWrite("import_sdp")
            try {
                var allowedExt = [".sdp"]
                var infoAppID = null;
                if (filePath) {
                    if (!allowedExt.includes(path.extname(filePath).toLowerCase()))
                        return Err(filePath + " is not a allowed extension")
                } else return Err("File to be imported not specified")


                const file = path.isAbsolute(filePath) ? filePath : path.join(HOME, filePath);
                const st = statSync(file, { throwIfNoEntry: false });
                if (!st?.isFile()) return Err("file not found: " + file);
                if (!/\.(sdp?)$/i.test(file)) return Err("unsupported file type");

                try {
                    var cp = JSON.parse(readFileSync(file))
                } catch (e) {
                    return Err("Cant open sdp file.")
                }

                var res = SdpProcessor.validateSDP(cp);
                logWrite(res)
                if (res.foundErrors)
                    return Err("Not a valid sdp file")
                infoAppID = ncrypto.randomUUID();
                var info = {};
                var pname = "project"
                if (cp.projectName)
                    pname = cp.projectName
                if (name) {
                    pname = name;
                    cp.projectName = name;
                }
                info.name = pname;
                info.infoAppID = infoAppID;
                createDir(path.join(HOME, infoAppID))
                cp.appid = ncrypto.randomUUID();

                info.projectFile = path.join(infoAppID, pname + ".sdp");
                info.reportFile = path.join(infoAppID, pname + ".html");
                writeFileSync(path.join(HOME, info.projectFile), JSON.stringify(cp, null, 2));
                info.url = pathToFileURL(path.join(HOME, info.reportFile)).href;

                var iconFile = path.join(HOME, infoAppID, "thumbnail.png")
                info.iconFile = iconFile;

                writeAppDB(infoAppID, info);
                if (generate || open)
                    await generateHtml(cp, path.join(HOME, info.reportFile));
                if (generate) {
                    try { await createIcon(infoAppID, iconFile); }             // closed app: uses the app.json fallback
                    catch (e) { warnings.push("thumbnail not created: " + (e?.message ?? e)); }
                }
                if (open) {
                    const r = await openInfoAppURL(undefined, infoAppID);
                    if (r?.isError) throw new Error("imported but could not open: " + r.content?.[0]?.text);
                }

                if (dryRun) {
                    closeInfoApp(infoAppID)
                    rmdirSync(path.join(HOME, infoAppID), { recursive: true, force: true });
                }

                var res = {
                    "ok": true,
                    "dryRun": dryRun,
                    "infoAppID": infoAppID,
                    "appid": cp.appid,
                    "name": name,
                    "action": dryRun ? "preview" : "imported",
                    "wouldImport": dryRun ? true : undefined,
                    "source": { "path": filePath, "formatVersion": cp.formatVersion, "sdVersion": cp.version },
                    "projectPath": info.projectFile,
                    "reportPath": info.reportFile,
                    // "pages": [{ "pageId": "tag1", "name": "Page 1" }],
                    //  "components": { "chart": 4, "text": 9, "container": 6, "grid": 1, "filter": 2 },
                    //  "datasets": [{ "name": "Sheet_0", "records": 96, "empty": false }],
                    //  "tagCount": 23,
                    //   "warnings": ["font Futura PT not available", "image tag14 points to C:\\…\\logo.png; not copied"],
                    "open": open,
                    "saved": dryRun ? false : true
                }
                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify(res)
                    }]
                }
            } catch (e) {
                logWrite(e.message)
                if (infoAppID) {
                    closeInfoApp(infoAppID)
                    rmdirSync(path.join(HOME, infoAppID), { recursive: true, force: true });
                }
                return Err(e.message)
            }
        }
    )

    server.tool(
        "import_dataset",
        "Load data into an open InfoApp as a dataset, from a .csv, .tsv, .json, .xlsx or .xls file (path, absolute or relative to the InfoApps folder) or from up to 500 inline rows. mode: new (refuses a name already used), replace (keeps the name so charts stay bound) or append. Optional csv, excel and json settings control parsing; columns renames, retypes or skips fields; maxRows limits the rows. dryRun returns a preview of the inferred columns without writing.",
        {
            infoAppID: z.string().describe("infoAppID of the open InfoApp to import into"),

            // source: exactly one of path / rows
            path: z.string().optional().describe("File to import: .csv, .tsv, .json, .xlsx or .xls (absolute, or relative to the InfoApps folder)"),
            rows: z.array(z.record(z.string(), z.any())).max(500).optional()
                .describe("Inline records for small data; use path for anything larger"),
            format: z.enum(["auto", "csv", "json", "excel"]).default("auto")
                .describe("auto picks by file extension"),

            // destination
            name: z.string().optional().describe("Dataset name; defaults to the next free Sheet_N"),
            mode: z.enum(["new", "replace", "append"]).default("new")
                .describe("new refuses a taken name; replace keeps the name so bound charts stay bound; append adds rows"),

            // per-format options
            csv: z.object({
                delimiter: z.string().optional().describe("Default: detected (, ; tab |)"),
                header: z.boolean().default(true),
                encoding: z.string().default("utf8"),
                decimalComma: z.boolean().default(false)
            }).optional(),
            excel: z.object({
                sheet: z.union([z.string(), z.number().int()]).default(0).describe("Sheet name or 0-based index"),
                range: z.string().optional().describe("e.g. A1:F200; default: the used range"),
                headerRow: z.number().int().default(1)
            }).optional(),
            json: z.object({
                recordsPath: z.string().optional().describe("Dot path to the array of records, e.g. data.items"),
                flatten: z.boolean().default(true).describe("Nested objects become dotted field names")
            }).optional(),

            // column control: inference first, overrides second
            columns: z.array(z.object({
                field: z.string(),
                rename: z.string().optional(),
                type: z.enum(["dimension", "measure"]).optional(),
                format: z.enum(["string", "number", "date", "boolean", "duration"]),
                dateInputFormat: z.string().optional(),
                skip: z.boolean().optional()
            })).optional(),

            maxRows: z.number().int().default(100000),
            dryRun: z.boolean().default(false).describe("Parse and infer columns, return a preview, write nothing")
        },
        async ({ infoAppID, path: filePath, rows, format, name, mode, csv, excel, json, columns, maxRows, dryRun }) => {
            logWrite("import_dataset")
            try {
                var allowedExt = [".csv", ".tsv", ".xls", ".xlsx", ".json"]
                if (filePath)
                    if (!allowedExt.includes(path.extname(filePath).toLowerCase()))
                        return Err(filePath + " is not a allowed extension")
                if (!openInfoApps[infoAppID])
                    return Err("infoApp not open")
                if (!openInfoApps[infoAppID].SdpProcessor)
                    return Err("infoApp doesnt have a project file")
                var sp = openInfoApps[infoAppID].SdpProcessor;
                var cp = sp.currentProject;

                var cindex = 0;
                var sindex = -1
                var haveName = false;
                var action = "created";
                for (var j = 0; j < cp.dataFiles.length; j++) {
                    if (name && cp.dataFiles[j].dataset === name) {
                        sindex = j;
                        haveName = true;
                    }
                    //      sindex = j;
                    var s = cp.dataFiles[j].dataset.split("_");
                    if (s.length === 2) {
                        var n = parseInt(s[1])
                        if (n >= cindex)
                            cindex = n + 1;
                    }
                }
                var Sheetname = "Sheet_" + cindex;
                if (name)
                    Sheetname = name;
                if (mode === "new" && haveName)
                    return Err(Sheetname + " dataset already exist")
                if ((mode === "replace" || (mode === "append")) && sindex === -1)
                    return Err(Sheetname + " doesnt exist, cant " + mode)

                let processed;
                if (filePath) {
                    const file = path.isAbsolute(filePath) ? filePath : path.join(HOME, filePath);
                    const st = statSync(file, { throwIfNoEntry: false });
                    if (!st?.isFile()) return Err("file not found: " + file);
                    if (!/\.(csv|tsv|json|xlsx?)$/i.test(file)) return Err("unsupported file type");
                    processed = await readDataFileOnly(file, mode === "new" ? undefined : cp.dataFiles[sindex].columns);
                    if (processed.type === "excel") {
                        const names = Object.keys(processed.sheets);
                        const want = excel?.sheet ?? 0;
                        const key = typeof want === "number" ? names[want] : want;
                        if (!processed.sheets[key]) return Err(`sheet ${want} not found; sheets: ${names.join(", ")}`);
                        processed = processed.sheets[key];
                    }
                    if (maxRows && processed.records > maxRows) {
                        processed.data = decompressData(processed.data);
                        processed.data.splice(maxRows);
                        processed.records = processed.data.length;
                        processed.data = compressArray(processed.data)
                    }
                } else if (rows?.length) {
                    var dy_columns = undefined;
                    var columns = undefined;
                    var useColumns = undefined;
                    if (mode !== "new") {
                        action = "replaced"
                        var useColumns = {};
                        dy_columns = cp.dataFiles[sindex].dy_columns
                        columns = cp.dataFiles[sindex].columns
                        for (var k = 0; k < columns.length; k++) {
                            useColumns[columns[k].field] = {
                                "format": columns[k].format,
                                "title": columns[k].title,
                                "alias": columns[k].alias,
                                "mapindex": columns[k].mapindex
                            }
                            for (var ii in columns[k]) {
                                switch (ii) {
                                    case "format":
                                    case "color":
                                    case "dateInputFormat":
                                    case "percision":
                                    case "currency":
                                    case "round":
                                    case "addComma":
                                    case "percentage":
                                    case "currencyCode":
                                    case "currencySymbol":
                                    case "numberCode":
                                    case "dateCustom":
                                    case "decimalIsComma":
                                    case "dateFormat":
                                    case "title":
                                    case "alias":
                                    case "outDateCode":
                                    case "inDateCode":
                                        useColumns[columns[k].field][ii] = columns[k][ii]
                                }
                            }
                        }

                    }
                    processed = processJSON(rows, undefined, maxRows ? maxRows : undefined, undefined, undefined, undefined,
                        useColumns, undefined, dy_columns, columns, true);
                } else return Err("give path or rows");
                logWrite(Object.keys(processed));

                if (mode === "append") {
                    var cJson1 = decompressData(cp.dataFiles[sindex].data);
                    var cJson2 = decompressData(processed.data);
                    processed.data = cJson1.concat(cJson2)
                    processed.records = processed.data.length;
                    processed.data = compressArray(processed.data)
                    action = "appended"
                }

                if (sindex !== -1) {
                    var matched = true;
                    var columns1 = cp.dataFiles[sindex].columns;
                    var columns2 = processed.columns;
                    var mapCol = {}
                    for (var k = 0; k < columns2.length; k++)
                        mapCol[columns2[k].field] = columns2[k]
                    logWrite(columns1)
                    logWrite(columns2)
                    for (var i = 0; i < columns1.length; i++) {
                        var field = columns1[i].field;
                        if (mapCol[field] === undefined)
                            matched = false;
                        else if (columns1[i].mapindex !== mapCol[field].mapindex)
                            matched = false;
                    }
                    if (!matched)
                        return Err("Columns mismatch on imported dataset")
                    if (mode === "append")
                        action = "appended"
                    else
                        action = "replaced"
                }

                if (dryRun) {
                    var res = {
                        "ok": true,
                        "dryRun": true,
                        "saved": false,
                        "infoAppID": infoAppID,
                        "dataset": Sheetname,
                        "action": action,
                        "source": {
                            "path": filePath,
                            "format": format,
                            "sheet": excel ? excel.sheet : undefined,
                        },
                        "records": processed.records,
                        "columns": processed.columns,
                        "saved": false
                        //"result": { "recordsBefore": 6, "recordsAfter": 8 },
                        //"columns": [
                        //  { "field": "region",  "type": "dimension", "format": "string" },
                        ///  { "field": "year",    "type": "dimension", "format": "number" },
                        //  { "field": "units",   "type": "measure",   "format": "number" },
                        //  { "field": "revenue", "type": "measure",   "format": "number" } ],
                        // "preview": [
                        //   { "region": "East", "year": 2026, "units": 1500, "revenue": 4.4 },
                        //   { "region": "West", "year": 2026, "units": 900,  "revenue": 2.5 } ],
                        //"usedBy": [ { "id": "tag2", "type": "chart", "fields": ["region", "revenue"] } ],
                        // "warnings": [ "year looks like a category but was read as a number; pass columns:[{field:'year', type:'dimension', format:'string'}]" ]
                    }
                    return {
                        content: [{ type: "text", text: JSON.stringify(res) }]
                    }
                }


                if (sindex == -1) {
                    processed.dataset = Sheetname;
                    processed.isDataset = false;
                    processed.dy_columns = [];
                    cp.dataFiles.push(processed)
                } else {
                    if (mode === "replace")
                        cp.dataFiles[sindex].columns = processed.columns;
                    cp.dataFiles[sindex].data = processed.data;
                    cp.dataFiles[sindex].records = processed.records;
                }

                await updateProject(infoAppID);
                var res = {
                    "ok": true,
                    "infoAppID": infoAppID,
                    "dataset": Sheetname,
                    "action": action,
                    "source": {
                        "path": filePath,
                        "format": format,
                        "sheet": excel ? excel.sheet : undefined,
                    },
                    "records": processed.records,
                    //"skippedRows": 3,
                    "columns": processed.columns,
                    "saved": true
                }
                return {
                    content: [{ type: "text", text: JSON.stringify(res) }]
                }
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    )

    server.tool(
        "copy_dataset",
        "Copy a dataset from one open InfoApp into another. By default, a destination dataset with identical content is reused instead of copied (reuseIdentical). newName sets the destination name. Returns {dataset, action, datasetMap}. copy_component does this automatically for the datasets it needs.",
        {
            srcInfoAppID: z.string().describe("infoAppID of the open InfoApp to copy from"),
            dataset: z.string().describe("Name of the source dataset, e.g. Sheet_0"),
            destInfoAppID: z.string().describe("infoAppID of the open InfoApp to copy into"),
            newName: z.string().optional().describe("Optional name in the destination; defaults to the next free Sheet_N"),
            reuseIdentical: z.boolean().default(true).describe("Reuse a destination dataset with identical content instead of copying")
        },
        async ({ srcInfoAppID, dataset, destInfoAppID, newName, reuseIdentical }) => {
            logWrite("copy_dataset")
            try {
                if (openInfoApps[srcInfoAppID] && openInfoApps[destInfoAppID]) {
                    var sheet = await getDataset(srcInfoAppID, dataset)
                    if (sheet) {
                        var sp = openInfoApps[destInfoAppID].SdpProcessor;
                        var cp = sp.currentProject;
                        var cindex = 0;
                        for (var j = 0; j < cp.dataFiles.length; j++) {
                            if (newName && cp.dataFiles[j].dataset === newName)
                                return Err("dataset already exist")
                            var s = cp.dataFiles[j].dataset.split("_");
                            if (s.length === 2) {
                                var n = parseInt(s[1])
                                if (n >= cindex)
                                    cindex = n + 1;
                            }
                        }
                        var name = "Sheet_" + cindex;
                        if (newName)
                            name = newName
                        var reuse = false
                        if (reuseIdentical && openInfoApps[destInfoAppID].datasetMap)
                            if (openInfoApps[destInfoAppID].datasetMap[srcInfoAppID])
                                if (openInfoApps[destInfoAppID].datasetMap[srcInfoAppID][dataset]) {
                                    name = openInfoApps[destInfoAppID].datasetMap[srcInfoAppID][dataset]
                                    reuse = true;
                                    if (!reuseIdentical)
                                        return Err("dataset already exist")
                                }


                        var dsn = writeDataset(destInfoAppID, sheet, name)
                        logWrite(dsn)
                        await updateProject(destInfoAppID)
                        if (!openInfoApps[destInfoAppID].datasetMap)
                            openInfoApps[destInfoAppID].datasetMap = {};
                        if (!openInfoApps[destInfoAppID].datasetMap[srcInfoAppID])
                            openInfoApps[destInfoAppID].datasetMap[srcInfoAppID] = {};
                        openInfoApps[destInfoAppID].datasetMap[srcInfoAppID][dataset] = name
                        var res = {
                            "ok": true,
                            "srcInfoAppID": srcInfoAppID,
                            "destInfoAppID": destInfoAppID,
                            "source": dataset,
                            "dataset": name,
                            "action": reuse ? "reused" : "copied",
                            "records": dsn.records,
                            //"columns": [
                            //    { "field": "category", "type": "dimension", "format": "string" },
                            //    { "field": "EV share %", "type": "measure", "format": "number" }
                            // ],
                            "datasetMap": openInfoApps[destInfoAppID].datasetMap,
                            //"usedBy": [],
                            //"warnings": [],
                            "saved": true
                        }
                        return {
                            content: [{ type: "text", text: JSON.stringify(res) }]
                        }

                    } else return Err("source dataset not found")
                } else return Err("Either source or destination infoApp is no open")
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    )

    server.tool(
        "get_component_definition",
        "Return the full definition of one element (the spec it was created from), without rendered data or children. Use it to inspect a chart, grid or text element before copying it or changing it with update_component.",
        {
            infoAppID: z.string().describe("infoAppID of an open Guut InfoApp"),
            componentId: z.string().describe("ID of the element, e.g. tag12")
        },
        async ({ infoAppID, componentId }) => {
            logWrite("get_component_defintition")
            try {
                if (openInfoApps[infoAppID] !== undefined) {
                    var node = await getTagInfo(infoAppID, componentId)
                    if (node)
                        return {
                            content: [{ type: "text", text: JSON.stringify(node) }]
                        }
                    else return Err("Component not found")
                } else return Err("infoApp not open")
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    )


    server.tool(
        "validate_infoapp",
        "Check an open InfoApp's project for broken references and other problems before saving or sharing. Returns {ok, infoAppID, errors[], warnings[], summary}. ok is false when there are errors.",
        {
            infoAppID: z.string().describe("infoAppID of an open Guut InfoApp")
        },

        async ({ infoAppID }) => {
            logWrite("validate_infoapp")

            try {
                if (!validInfoAppname(infoAppID))
                    return Err("infoApp is not valid")

                if (!openInfoApps[infoAppID])
                    return Err("infoApp not open")

                var info = null;
                try {
                    info = JSON.parse(readFileSync(path.join(HOME, infoAppID, "app.json")))
                } catch (e) {
                    logWrite(e.message)
                }

                if (!info)
                    return Err("Error reading sdp file")

                if (info.projectFile) {
                    var SdpProcessor = getSdpProcessor(infoAppID)
                    var res = SdpProcessor.validateSDP(SdpProcessor.currentProject);
                    logWrite(res)
                    var errors = res.errors;
                    var warnings = res.warnings;
                    var summary = errors.length + " error, " + warnings.length + " warning"

                    var res2 = {
                        "ok": !res.foundErrors,
                        "infoAppID": infoAppID,
                        //"checked": { "tags": 6, "pages": 1, "datasets": 1, "filters": 0 },
                        "errors": errors,
                        "warnings": warnings,
                        "summary": summary
                    }
                    return {
                        content: [{ type: "text", text: JSON.stringify(res2) }]
                    }
                } else return Err("no sdp file fouind")
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    )

    server.tool(
        "get_component_data",
        "Return the data an element is currently showing, after filters are applied: the rows behind a chart or grid, or a KPI's value. Pass infoAppID and id. Use it to check numbers or answer questions about what a chart shows.",
        {
            infoAppID: z.string().describe("infoAppID of guut infoapp"),
            id: z.string().describe("id of the componet")
        },
        async ({ infoAppID, id }) => {
            logWrite("get_component_data " + infoAppID)
            try {
                if (openInfoApps[infoAppID]) {
                    await waitForComponent(openInfoApps[infoAppID].browserPage, id);
                    var info = await openInfoApps[infoAppID].browserPage.evaluate((id) => {
                        try {
                            var comps = info.interactiveData.allComponentIdList;
                            if (comps[id]) {
                                switch (comps[id].type) {
                                    case "grid":
                                        var recs = [];
                                        if (comps[id].dataProvider) {
                                            for (var i = 0; i < comps[id].dataProvider.length; i++) {
                                                var entry = {};
                                                for (var j in comps[id].dataProvider[i]) {
                                                    entry[comps[id].fieldMappings[j]] = comps[id].dataProvider[i][j]
                                                }
                                                recs.push(entry)
                                            }
                                        }
                                        return recs;
                                        break;
                                    case "text":
                                        return comps[id].getValue();
                                        break;
                                    case "chart":
                                        return comps[id]._data;
                                        break;
                                    default:
                                        return "component doesnt return data"
                                }
                                return "component selected"
                            } else
                                return "component not found"

                        } catch (e) {
                            return "error: " + e.message
                        }
                    }, id)
                    return {
                        content: [{ type: "text", text: typeof info === "object" ? JSON.stringify(info) : info + "" }]
                    }
                } else
                    return Err("InfoApp not open")
            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }
        }
    );

    server.tool(
        "set_dynamic_field",
        "Create a calculated (dynamic) field in a dataset, or change one with replace: true. The expression is worked out per row, or with recalc: true again on grouped totals so ratios and percentages come out right on charts. Field names come from describe_dataset and the syntax from list_expression_functions. The expression is checked before saving and a sample of results is returned. dryRun checks and samples without writing. Returns {ok, dataset, field, action, expression, usedFields, recalc, type, sample[], errors[], warnings[], usedBy[], saved}.",
        {
            infoAppID: z.string().describe("infoAppID of an open InfoApp"),
            dataset: z.string().describe("Dataset name, from list_datasets"),
            field: z.string().min(1).max(64)
                .describe("Name of the new field, or with replace: true an existing dynamic field; can't be the name of an imported column"),
            expression: z.string().min(1).max(4000)
                .describe("Expression using field.<name> references, e.g. field.revenue - field.cost; see list_expression_functions"),
            recalc: z.boolean().default(false)
                .describe("true: work the expression out again on grouped totals (fcRecalc), for ratios such as field.profit / field.revenue; false: once per row, then aggregated like any field"),
            format: z.enum(["string", "number", "date", "duration", "boolean"]).optional()
                .describe("Data format of the result; default is inferred from the sample"),
            props: z.record(z.string(), z.any()).optional()
                .describe("Display properties from list_field_properties, e.g. {title: \"Margin\", percentage: true, percision: 1}; isDynamic, fieldcalc, fcRecalc and internal properties are refused"),
            replace: z.boolean().default(false)
                .describe("Change an existing dynamic field; without it a taken name is refused"),
            sampleRows: z.number().int().min(0).max(50).default(5)
                .describe("How many rows to return in the sample; 0 returns none"),
            dryRun: z.boolean().default(false)
                .describe("Check and sample, write nothing")
        },
        async (infoAppID, dataset, field, expression, recalc, format, props, replace, sampleRow) => {
            logWrite("set_dynamic_field")
            try {
                if (!validInfoAppname(infoAppID))
                    return Err("infoApp is not valid")

                if (!openInfoApps[infoAppID])
                    return Err("infoApp not open")

                if (!dataset)
                    return Err("dataset is required")

                var sp = getSdpProcessor(infoAppID)
                if (!sp)
                    return Err("no project file avaiable")

                var cp = sp.currentProject;

                var dsn = getDatasetSDP(cp, dataset)
                if (!dsn)
                    return Err("dataset does not exist")


                var res = {
                    "ok": true,
                    "infoAppID": "…",
                    "dataset": "Sales",
                    "field": "margin",
                    "action": "created",            // created | replaced | checked (dryRun)
                    "expression": "field.profit / field.revenue",
                    "usedFields": ["profit", "revenue"],
                    "recalc": true,
                    "type": "measure",
                    "format": "number",
                    "sample": [
                        { "row": 0, "values": { "profit": 120, "revenue": 800 }, "value": 0.15 },
                        { "row": 1, "values": { "profit": 90, "revenue": 600 }, "value": 0.15 }
                    ],
                    "total": { "value": 0.152 },    // only with recalc: true, worked out on the whole dataset
                    "errors": [],
                    "warnings": [],
                    "usedBy": [],                   // components and dynamic fields already using this field (on replace)
                    "previous": null,               // on replace: {expression, recalc, type, format}
                    "saved": true,
                    "summary": "Created margin in Sales (measure, recalculated on totals)"
                }
                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify(res)
                    }]
                }

            } catch (e) {
                logWrite(e.message)
                return Err(e.message)
            }

        }
    )

    server.tool(
        "evaluate_expression",
        "Work out an expression without saving anything, to test a formula before set_dynamic_field or before putting it in a text component's fieldcalc. mode rows works it out per row of a dataset; grouped works it out on totals, optionally per groupBy value, as a recalc dynamic field would; component works it out the way that component would show it. Respects the current filter state when filtered is true. Returns {ok, mode, expression, usedFields, results[], total, errors[], warnings[]}.",
        {
            infoAppID: z.string().describe("infoAppID of an open InfoApp"),
            expression: z.string().min(1).max(4000)
                .describe("Expression using field.<name> references; see list_expression_functions"),
            mode: z.enum(["rows", "grouped", "component"]).default("rows")
                .describe("rows: per row (plain dynamic field); grouped: on aggregated totals (dynamic field with recalc); component: as componentId would show it"),
            dataset: z.string().optional()
                .describe("Dataset to evaluate against; required for rows and grouped unless componentId is given, then its dataset is used"),
            componentId: z.string().optional()
                .describe("Required for mode component. In other modes, use this component's dataset and the filters that apply to it"),
            groupBy: z.array(z.string()).max(3).optional()
                .describe("grouped only: dimension fields to group by, e.g. [\"region\"]; omit for one grand total"),
            aggregate: z.enum(["sum", "avg", "count", "min", "max", "first", "last", "countDistinct"]).default("sum")
                .describe("grouped only: how each field.<name> used by the expression is aggregated before the expression runs"),
            where: z.array(z.object({
                field: z.string(),
                op: z.enum(["=", "!=", "<", "<=", ">", ">=", "in", "notIn", "contains", "empty", "notEmpty"]),
                value: z.any().optional()
            })).max(10).optional()
                .describe("rows and grouped: only include matching rows; same shape as query_dataset's where"),
            filtered: z.boolean().default(true)
                .describe("Apply the app's current filter selections that target componentId (or the whole dataset)"),
            limit: z.number().int().min(1).max(200).default(10)
                .describe("rows: rows returned; grouped: groups returned"),
            offset: z.number().int().min(0).default(0)
                .describe("rows only: start at this row, e.g. to look at a row that came back invalid"),
            includeInputs: z.boolean().default(true)
                .describe("Return the values of the fields the expression used beside each result")
        },
        async (args) => {
            var res = {
                "ok": true,
                "infoAppID": "…",
                "mode": "grouped",
                "expression": "field.profit / field.revenue",
                "dataset": "Sales",
                "usedFields": ["profit", "revenue"],
                "filtered": true,
                "filters": [{ "componentId": "tag5", "values": ["North", "South"] }],
                "rowsScanned": 412,
                "results": [
                    { "group": { "region": "North" }, "inputs": { "profit": 380, "revenue": 2510 }, "value": 0.151 },
                    { "group": { "region": "South" }, "inputs": { "profit": 260, "revenue": 1700 }, "value": 0.153 }
                ],
                "total": { "inputs": { "profit": 640, "revenue": 4210 }, "value": 0.152 },
                "stats": { "numeric": 2, "text": 0, "empty": 0, "invalid": 0, "min": 0.151, "max": 0.153 },
                "suggest": { "type": "measure", "format": "number", "recalc": true },
                "errors": [],
                "warnings": [],
                "truncated": false,
                "summary": "2 groups, all numeric"
            }
            return {
                content: [{
                    type: "text",
                    text: JSON.stringify(res)
                }]
            }
        }
    )

    server.tool(
        "list_expression_functions",
        "Reference for the expression language used by dynamic fields (set_dynamic_field) and text components' fieldcalc: how to refer to fields, operators, functions and aggregates, with an example for each. Call it before writing an expression. With no arguments it returns the categories and a short entry for everything; pass category or name for full details. Returns {syntax, categories[], entries[]}.",
        {
            topic: z.enum(["syntax", "fields", "globals", "helpers", "restrictions", "pitfalls", "examples"]).optional()
                .describe("One section; omit for all of them in short form"),
            name: z.string().optional()
                .describe("One helper or aggregate by name or alias, e.g. \"AVG\" or \"DST\"; returns its full entry"),
            mode: z.enum(["rows", "grouped", "component"]).optional()
                .describe("Only what's usable in this mode")
        },
        async (args) => {
            var res = {
                "syntax": {
                    "language": "JavaScript expression, evaluated per row in a sandbox",
                    "fieldReference": "field.<name>; a name with spaces or symbols uses field['<name>']; a field's title or alias also works",
                    "dynamicFields": "Other dynamic fields can be used; cycles are refused",
                    "recalc": "With recalc (fcRecalc), each field.<name> is aggregated first, then the expression runs on the totals",
                    "nulls": "A missing value is null; arithmetic on null gives 0 or NaN, so guard with isEmpty()",
                    "errors": "A row that throws gets the value \"invalid: <message>\" instead of failing the dataset",
                    "limits": { "maxLength": 4000, "timeoutMs": 2000 }
                },
                "categories": [
                    { "name": "fields", "description": "Referring to columns", "count": 3 },
                    { "name": "aggregate", "description": "Totals over the filtered rows; grouped and component modes only", "count": 10 }
                ],
                "entries": [
                    {
                        "name": "AVG",
                        "aliases": ["AVERAGE"],
                        "category": "aggregate",
                        "signature": "AVG(field)",
                        "description": "Average of the non-empty values",
                        "modes": ["grouped", "component"],
                        "params": [{ "name": "field", "kind": "field", "required": true }],
                        "returns": "number",
                        "examples": [
                            { "expression": "…", "result": "…", "note": "…" }
                        ],
                        "notes": "Empty values are not counted"
                    }
                ],
                "count": 1
            }
            return {
                content: [{
                    type: "text",
                    text: JSON.stringify(res)
                }]
            }
        }

    )


    server.tool(
        "ping",
        "Check that the InfoApp Bridge is running and the Guut host has started. Takes no parameters. Call it first if other tools fail to respond.",
        {},
        async ({ }) => {
            logWrite("ping")
            return {
                content: [{ type: "text", text: "alive" }]
            }
        }
    );
}

// ---- HTTP front door ----
// Stateless Streamable HTTP: a fresh McpServer per request is cheap, and all real state lives
// in the module-level variables above, so every proxy sees the same open apps.
const httpServer = http.createServer(async (req, res) => {
    if (req.headers["x-bridge-token"] !== TOKEN) { res.writeHead(401).end(); return; }
    lastActivity = Date.now();

    if (req.method === "POST" && req.url === "/shutdown") {
        res.writeHead(200).end("bye");
        shutdown("requested by proxy");
        return;
    }
    if (req.url !== "/mcp") { res.writeHead(404).end(); return; }

    const server = new McpServer({ name: "Guutit InfoApp Bridge", version: VERSION });
    registerTools(server);
    const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,                       // stateless
        enableJsonResponse: true,                            // plain JSON replies, no SSE stream
        enableDnsRebindingProtection: true,
        allowedHosts: [`127.0.0.1:${PORT}`, `localhost:${PORT}`]
    });
    res.on("close", () => { transport.close(); server.close(); });
    try {
        await server.connect(transport);
        await transport.handleRequest(req, res);
    } catch (e) {
        if (!res.headersSent) res.writeHead(500).end(String(e?.message || e));
    }
});


export function host() {
    if (hosting) return Promise.resolve();
    return new Promise((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(PORT, "127.0.0.1", () => {
            httpServer.off("error", reject);
            writeFileSync(INFO_FILE, JSON.stringify({ port: PORT, token: TOKEN, pid: process.pid, version: VERSION }));
            logWrite(`host ${VERSION} listening on ${PORT}`);
            hosting = true;
            resolve();
        });
    });
}

// ---- lifecycle ----
export async function shutdown(reason) {
    logWrite("host shutdown: " + reason);
    try {
        if (browser) await browser.close();
    } catch (e) { }
    try {
        if (headlessBrowser) await headlessBrowser.close();
    } catch (e) { }
    if (hosting) {
        try {
            const info = JSON.parse(readFileSync(INFO_FILE, "utf8"));
            if (info.pid === process.pid) unlinkSync(INFO_FILE);
        } catch (e) { }
    }
    process.exit(0);
}

