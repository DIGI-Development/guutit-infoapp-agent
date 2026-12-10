# Guutit InfoApp plugin

Lets Claude build Guut InfoApps (interactive dashboards) end to end.

**What's inside**
- **Guutit InfoApp Bridge** (MCP server, `server/`): tools to create, open, clone and import InfoApps; import and profile data; add, style, copy and lay out charts, grids, KPIs and filters; set filters; validate; and render an app to an image.
- **build-guut-infoapp** (skill): the workflow Claude follows to go from data, HTML, a .sdp project or existing InfoApps to a validated, rendered, saved InfoApp.

**Requirements**
- Node.js 20+ on PATH (the server runs as `node server/proxy.js`).
- Google Chrome installed (used headlessly for rendering).
- InfoApps are stored in `~/infoApps`; the server log is `~/infoApps/trace.log`.

**Note:** if the Guutit InfoApp Bridge desktop extension is also installed, disable one of them; both expose the same tool names.

**Not yet implemented:** `link_filter`, `copy_filter`.
