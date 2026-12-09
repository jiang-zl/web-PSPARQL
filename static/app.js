"use strict";

const $ = id => document.getElementById(id);
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}
function button(text, action, kind="outline") {
  const node = el("button", "button " + kind, text);
  node.type = "button";
  node.onclick = action;
  return node;
}
const names = {lubm100m: "LUBM1000", yago2: "YAGO2"};
const label = id => Object.prototype.hasOwnProperty.call(names,id) ? names[id] : id;
const state = {resources: null, libraries: {}, current: "", workspaces: new Map(), online: false,
  scope: "", panel: "results", saved: null, historyRequest: 0, resourcesRequest: 0, graph: null,
  selectedRemoval: null, removing: false, importedGraph: null, pauseTarget: null, sessionAction: false};
const phases = {ready:"Ready", queued:"Queued", loading:"Loading", encoding:"Preparing Graph", validating:"Checking Files",
  switching:"Updating", recovering:"Recovering", failed:"Unavailable", removed:"Removed", removing:"Removing", paused:"Suspended"};
const busy = phase => phase && !["ready", "failed", "removed", "paused"].includes(phase);
const key = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8,"0")).join("");
const countText = n => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const helpByCode = {
  CONNECTION_ERROR: "The connection dropped. Try the same action again to check whether it completed.",
  UPSTREAM_UNAVAILABLE: "The database engine could not be reached. Try again in a moment.",
  ENGINE_UNAVAILABLE: "The engine for this database is not ready. Wait for it to recover, or ask the demo operator if it stays unavailable.",
  ENGINE_RESTARTED: "The database engine restarted. Wait until the database is ready, then try again.",
  DB_NOT_READY: "Wait until the database shows Ready. If it is suspended, select Resume.",
  DB_BUSY: "The database is busy. Wait for the current query or update to finish, then try again.",
  LOAD_IN_PROGRESS: "This database is already being loaded. Wait for that load to finish.",
  VERSION_MISMATCH: "The database version changed. Refresh the status before trying again.",
  QUEUE_FULL: "The server is handling too many queries. Try again in a moment.",
  DATABASE_CAPACITY: "All database slots are in use. Suspend an idle database in Compute, then try again.",
  GRAPH_QUOTA: "The graph exceeds available storage. Open Manage storage or choose a smaller graph.",
  HDFS_ERROR: "The engine could not access HDFS. Check the file path and permissions, or ask the demo operator.",
  INVALID_RDF: "The graph is not valid N-Triples. Check the .nt file and try again.",
  INVALID_SNAPSHOT: "The database snapshot could not be read. Check that the path points to its manifest.json file.",
  LOAD_FAILED: "The engine could not load the graph. Check the source file and try again.",
  UPLOAD_NOT_FOUND: "The uploaded copy expired. Select the .nt file and upload it again.",
  UPLOAD_IN_USE: "That upload is already being used. Wait for the current load or select the file again.",
  QUERY_FAILED: "The engine could not finish this query. Try again or ask the demo operator if it keeps failing.",
  PARSER_UNAVAILABLE: "The query parser is temporarily unavailable. Try again in a moment.",
  UNSUPPORTED_QUERY: "This query uses a SPARQL feature the engine does not support. Try a SELECT WHERE query like the examples.",
  RESULT_DECODE_FAILED: "The engine could not read the result values. Run the query again.",
  RESULT_INCOMPLETE: "The result is incomplete. Run the query again.",
  RESULT_UNAVAILABLE: "This result is no longer available. Run the query again to get a new result.",
};
function normalError(err) {
  return (Object.hasOwn(helpByCode, err?.code) && helpByCode[err.code]) || err?.message || "Try again or ask the demo operator.";
}
const pageSize = 25;
const compact = matchMedia("(max-width: 740px)");
const terminal = new Set(["ready", "failed"]);
const transient = new Set(["CONNECTION_ERROR", "UPSTREAM_UNAVAILABLE"]);

function loadLocal(suffix, fallback) {
  try { return JSON.parse(localStorage.getItem(state.scope + suffix)) ?? fallback; }
  catch { return fallback; }
}
function saveLocal(suffix, value) {
  try { localStorage.setItem(state.scope + suffix, JSON.stringify(value)); return true; }
  catch { return false; }
}
function fmtSize(bytes) {
  if (!Number.isFinite(bytes)) return "Size pending";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const unit = bytes === 0 ? 0 : Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return (bytes / 1024 ** unit).toLocaleString("en", {maximumFractionDigits: 1}) + " " + units[unit];
}
function fmtTime(ms) {
  return !Number.isFinite(ms) ? "—" : ms < 1000 ? Number(ms.toFixed(2)) + " ms" : (ms / 1000).toFixed(2) + " s";
}
function dateTime(seconds) {
  return new Intl.DateTimeFormat("en", {dateStyle:"medium", timeStyle:"short"}).format(new Date(seconds * 1000));
}
function execution(config) {
  if (!config) return "";
  const threads = new Set(config.placement.map(item => item.threads));
  const value = [...threads][0];
  const text = threads.size > 1 ? "Thread counts vary by node" : value + (value === 1 ? " thread per node" : " threads per node");
  return config.nodes + (config.nodes === 1 ? " node" : " nodes") + " · " + text;
}
function available(db) {
  return state.online && db?.status === "ready";
}
function selected() { return state.resources?.databases.find(db => db.database === state.current); }
function work(name=state.current) {
  if (!state.workspaces.has(name)) {
    const library = /^yago/i.test(name) ? "yago" : "lubm";
    const saved = loadLocal(":queries:" + name, []);
    const files = Array.isArray(saved) ? saved : [];
    const first = /^(lubm|yago)/i.test(name) ? state.libraries[library]?.[0] : null;
    state.workspaces.set(name, {library, files, file:first?.file || "Untitled query", text:first?.text || "",
      original:first?.text || "", run:null, pending:null, recent:new Map(), page:0, view:"table", retry:null});
  }
  return state.workspaces.get(name);
}
function notice(text) {
  $("service-message").textContent = text || "";
  $("service-message").hidden = !text;
}
async function api(path, body, idem, signal) {
  let response, data;
  try {
    response = await fetch("/api/" + path, body ? {method:"POST",
      headers:{"Content-Type":"application/json", "Idempotency-Key":idem || key()}, body:JSON.stringify(body)} : {cache:"no-store", signal});
    data = await response.json();
  } catch {
    throw Object.assign(new Error("The connection was interrupted. Retry the request to recover its result."),
                        {code:"CONNECTION_ERROR"});
  }
  if (!response.ok) throw Object.assign(new Error(data.error?.message || "The request failed."),
                                       {code:data.error?.code || "HTTP_" + response.status, status:response.status});
  return data;
}

function loadAction(db, job) {
  if (job.load_id && state.graph?.job?.load_id === job.load_id) return state.graph.mode;
  if (job.load_id && state.workspaces.get(db.database)?.resumeLoadId === job.load_id) return "resume";
  return db.active_version && db.active_version === job.version ? "configure" : "import";
}

function loadFailure(db, job, action) {
  if (action === "import" && db?.active_version && job.version && db.active_version !== job.version) {
    return ["Using Previous Version", db.active_version];
  }
  const title = action === "configure" ? "Config Failed" : action === "resume" ? "Resume Failed" : "Database Not Loaded";
  return [title, normalError(job.error)];
}

function loadProgress(job, action) {
  if (action === "configure") return ["Applying Config", "Current queries finish first. The existing graph is then loaded on the selected nodes."];
  if (action === "resume") return ["Resuming Database", "Loading the saved graph into memory. The database will be ready to query when this finishes."];
  if (job.status === "queued") return ["Database Load Queued", "Waiting for the server to start the load."];
  if (job.status === "encoding") return ["Preparing Graph", "Converting the RDF file into the engine’s graph format."];
  if (job.status === "validating") return ["Checking Files", "Checking the database files before loading the graph."];
  return ["Loading Database", "Preparing the graph on the selected nodes."];
}

function renderControls() {
  const db = selected(), valid = Boolean(state.resources);
  $("open-import").disabled = $("open-storage").disabled = !state.online || !valid;
  $("database").disabled = !state.resources?.databases.length;
  $("add-files").disabled = $("new-query").disabled = !db;
  const badge = $("db-status");
  const job = db?.load, loading = busy(job?.status);
  const phase = state.online ? (db?.status !== "ready" && loading && db?.status !== "switching" ? job.status : db?.status) : null;
  const action = job ? loadAction(db, job) : null;
  badge.textContent = !state.online ? "Status Unknown" : loading && action === "resume" ? "Resuming"
    : phase ? phases[phase] || "Updating" : "Select a database";
  badge.dataset.kind = phase === "ready" ? "good" : phase === "failed" ? "bad" : busy(phase) ? "wait" : "";
  $("db-key").textContent = db?.database || "";
  const resumeError = db && state.workspaces.get(db.database)?.resumeError;
  const feedback = state.online && db ? (loading ? loadProgress(job, action)
    : resumeError && db.status === "paused" && resumeError.previousLoad === db.last_load_id
    ? ["Resume Failed", resumeError.message]
    : job?.status === "failed" ? loadFailure(db, job, action) : []) : [];
  const update = feedback.join("\n");
  if ($("load-notice").textContent !== update) $("load-notice").textContent = update;
  $("load-notice").hidden = !update;
  const cluster = state.resources?.cluster;
  $("open-config").textContent = db?.status === "paused" ? "Resume" : "Configure";
  $("open-config").title = db?.status === "paused" ? "Load the saved graph and make this database queryable"
    : "Change the nodes and threads used by this database";
  $("open-config").disabled = !state.online || !["ready","paused"].includes(db?.status) || loading || !cluster?.max_nodes || state.sessionAction;
  $("pause-graph").hidden = !db?.can_pause;
  $("pause-graph").disabled = !state.online || state.sessionAction;
  const nodes = cluster?.max_nodes || 0;
  const known = state.online && (db?.execution || ["paused", "removed"].includes(db?.status));
  const allocated = known ? Math.min(nodes, db.execution?.nodes || 0) : 0;
  $("node-share").textContent = known && nodes ? allocated + "/" + nodes : "—";
  $("node-grid").replaceChildren(...Array.from({length:nodes}, (_, i) => el("span", i < allocated ? "active" : "")));
  $("compute-status").textContent = !state.online ? "Compute status is unavailable while disconnected."
    : execution(db?.execution) || (loading ? "The node allocation will appear when the database is ready."
    : db?.status === "paused" ? "Data is saved. Select Resume to query again."
    : db?.status === "recovering" ? "Restoring the saved graph."
    : "Select a ready database to see its node allocation.");
  $("compute-status").title = db?.execution?.placement.map(item => item.host + " · " + item.threads + " threads").join("\n") || "";
  const resident = state.resources?.resident;
  $("resident-status").textContent = resident ? resident.used + " / " + resident.limit + " database slots in use" : "";
  const store = state.resources?.storage;
  const used = store ? store.used_bytes * 100 / store.limit_bytes : 0;
  $("storage-meter").value = used;
  $("storage-meter").classList.toggle("attention", used > 85);
  $("storage-caption").textContent = store
    ? fmtSize(store.used_bytes) + " / " + fmtSize(store.limit_bytes) + (store.unmeasured_snapshots ? " measured" : " used")
    : "Capacity unavailable";
  $("editor-target").textContent = db ? "Database · " + label(db.database) : "";
  $("sparql").disabled = !db;
  $("next-step").hidden = !(db && available(db) && db.database === state.importedGraph);
  renderRunButton();
}

async function refresh() {
  const id = ++state.resourcesRequest;
  try {
    const data = await api("resources/");
    if (id !== state.resourcesRequest) return;
    state.resources = data;
    state.online = true;
    notice("");
    const options = data.databases.map(db => db.database);
    if (!options.includes(state.current)) {
      const saved = loadLocal(":selected", "");
      const preferred = data.databases.find(db => db.database === "lubm100m" && db.status === "ready");
      choose(options.includes(saved) ? saved : preferred?.database || data.databases.find(db => db.status === "ready")?.database || options[0] || "");
    }
    const signature = options.join();
    if ($("database").dataset.options !== signature) {
      $("database").replaceChildren(...options.map(name => new Option(label(name), name)));
      if (!options.length) $("database").append(new Option("No databases loaded", ""));
      $("database").dataset.options = signature;
    }
    $("database").value = state.current;
  } catch (error) {
    if (id !== state.resourcesRequest) return;
    state.online = false;
    notice(error.status === 404 ? "This demo cannot read the database status. Ask the demo operator to check the server version." : normalError(error));
  }
  $("api-light").dataset.state = state.online ? "online" : "offline";
  const indicator = $("api-state");
  const message = state.online ? "Database Engine Connected" : "Database Engine Unavailable";
  if (indicator.textContent !== message) indicator.textContent = message;
  if (syncResult()) renderResults();
  renderControls();
  if ($("storage-dialog").open && !state.removing) renderStorage();
  const job = state.graph?.job;
  const last = state.resources?.databases.find(db => db.database === state.graph?.name)?.load;
  if (job && last && job.load_id === last.load_id && !terminal.has(job.status)) applyJob(last);
}

const token = /<[^<>\s]*>|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#[^\n]*|[?$][\p{L}\p{N}_\p{M}]+|\b(?:PREFIX|BASE|SELECT|DISTINCT|WHERE|AS|COUNT|LIMIT|OFFSET|a)\b|[A-Za-z_][\w-]*:[\w.-]*/giu;
function syncEditor() {
  const input = $("sparql"), mirror = $("highlight");
  mirror.style.width = input.clientWidth + "px";
  mirror.style.height = input.clientHeight + "px";
  mirror.scrollTop = input.scrollTop;
  mirror.scrollLeft = input.scrollLeft;
  $("numbers").style.transform = "translateY(" + (-input.scrollTop) + "px)";
}
function updateCursor() {
  const before = $("sparql").value.slice(0, $("sparql").selectionStart);
  $("cursor").textContent = "Ln " + before.split("\n").length + ", Col " + (before.length - before.lastIndexOf("\n"));
}
function paint() {
  const text = $("sparql").value, out = document.createDocumentFragment();
  let pos = 0;
  for (const match of text.matchAll(token)) {
    const word = match[0], char = word[0];
    const kind = char === "#" ? "comment" : char === "?" || char === "$" ? "var"
      : ["<", "'", '"'].includes(char) ? "iri" : word.includes(":") ? "term" : "keyword";
    out.append(text.slice(pos, match.index), el("span", "syn-" + kind, word));
    pos = match.index + word.length;
  }
  out.append(text.slice(pos), "\u200b");
  $("highlight").replaceChildren(out);
  $("numbers").textContent = Array.from({length:text.split("\n").length}, (_, i) => i+1).join("\n");
  syncEditor();
  updateCursor();
}
function edit(file, text) {
  Object.assign(work(), {file, text, original:text});
  state.importedGraph = null;
  state.saved = null;
  state.panel = "results";
  showDraft();
  renderControls();
  $("sparql").focus();
}
function renderLibrary() {
  const w = work();
  for (const b of document.querySelectorAll("[data-library]")) b.setAttribute("aria-pressed", String(b.dataset.library === w.library));
  const items = w.library === "files" ? w.files : state.libraries[w.library] || [];
  const list = $("presets");
  list.replaceChildren(...items.map(item => {
    const b = button("", () => {
      edit(item.file, item.text);
      if (compact.matches) $("library-panel").open = false;
    }, "preset");
    b.className = "preset";
    b.disabled = !selected();
    b.title = "Open " + item.file + " in the editor";
    b.setAttribute("aria-current", w.file === item.file && w.original === item.text ? "true" : "false");
    const copy = el("span");
    copy.append(el("span", "preset-name", item.file));
    if (item.title) copy.append(el("span", "preset-desc", item.title));
    const icon = el("span", "ico document");
    icon.setAttribute("aria-hidden", "true");
    b.append(icon, copy);
    return b;
  }));
  if (!items.length) list.append(el("p","library-empty", w.library === "files"
    ? "Add .rq or .sparql files to save them in this browser for this database." : "No example queries are available."));
}
function showDraft() {
  const w = work();
  $("draft-file").textContent = w.file;
  $("edited").hidden = w.text === w.original;
  $("sparql").value = w.text;
  $("sparql").setSelectionRange(0, 0);
  $("sparql").scrollTop = $("sparql").scrollLeft = 0;
  paint();
  renderLibrary();
  syncResult();
  renderRunButton();
  renderResults();
}
function choose(name) {
  if (name !== state.current) {
    const previous = state.workspaces.get(state.current);
    if (previous?.run?.controller) {
      previous.run.controller.abort();
      previous.run = null;
    }
  }
  state.current = name;
  if (name) saveLocal(":selected", name);
  state.saved = null;
  state.panel = "results";
  $("file-message").hidden = true;
  $("database").value = name;
  showDraft();
  renderControls();
}
async function addQueries(event) {
  const files = [...event.target.files], name = state.current, w = work();
  event.target.value = "";
  if (!name || !files.length) return;
  const imports = await Promise.all(files.map(async file => {
    if (!/\.(rq|sparql)$/i.test(file.name) || file.size > 1 << 20) return null;
    try {
      const text = await file.text();
      return text.trim() ? {file:file.name, text} : null;
    } catch { return null; }
  }));
  const valid = imports.filter(Boolean);
  const collection = new Map(w.files.map(item => [item.file, item]));
  for (const item of valid) collection.set(item.file, item);
  w.files = [...collection.values()];
  const persisted = saveLocal(":queries:" + name, w.files);
  if (name !== state.current) return;
  const skipped = imports.length - valid.length;
  const message = skipped ? " " + skipped + " skipped. Use non-empty .rq or .sparql files up to 1 MiB." : "";
  $("file-message").textContent = (valid.length ? valid.length + (valid.length === 1 ? " query file added." : " query files added.") : "No query files added.")
    + message + (valid.length && !persisted ? " These files are available only in this tab." : "");
  $("file-message").hidden = false;
  if (!valid.length) return;
  w.library = "files";
  $("library-panel").open = true;
  edit(valid[0].file, valid[0].text);
}

function queryBlocked(db) {
  if (!state.online) return "Waiting for the database engine connection.";
  if (!db) return "Load or select a database to run a query.";
  if (db.status === "paused") return "Select Resume in Compute to query this database.";
  if (db.status === "failed" || db.status === "removed") return "Load this database again or select a ready database.";
  if (db.status !== "ready") return "Wait until this database shows Ready.";
  return "";
}

function renderRunButton() {
  const w = work(), running = Boolean(w.pending && w.run === w.pending);
  const hint = w.pending ? running ? "" : "A query is already running on this database."
    : queryBlocked(selected()) || (!w.text.trim() ? "Enter a SELECT WHERE query or choose an example." : "");
  $("run").disabled = !available(selected()) || !w.text.trim() || Boolean(w.pending);
  $("run").title = hint || "Run the query shown in the editor";
  $("run-hint").textContent = hint;
  $("run-hint").hidden = !hint;
  $("run").classList.toggle("busy", running);
  $("run-text").textContent = running ? "Running…" : "Run query";
}
function showEmpty(parent, title, detail, kind="idle") {
  const box = el("div", "placeholder");
  box.dataset.kind = kind;
  const icon = el("span", "empty-icon");
  icon.setAttribute("aria-hidden","true");
  box.append(icon, el("h3", "", title), el("p", "", detail));
  parent.replaceChildren(box);
}
function table(rows, columns, start) {
  const wrap = el("div","table-wrap"), table = el("table");
  table.setAttribute("aria-label","Matching records");
  const header = table.createTHead().insertRow();
  for (const field of ["#", ...(columns.length ? columns : ["Binding"])]) {
    const th = el("th","",field);
    th.scope = "col";
    header.append(th);
  }
  const tbody = table.createTBody();
  for (const [i, item] of rows.entries()) {
    const row = tbody.insertRow();
    row.insertCell().textContent = start + i + 1;
    if (!columns.length) row.insertCell().textContent = "{}";
    for (const col of columns) {
      const cell = row.insertCell();
      cell.textContent = item[col] === null ? "Unbound" : item[col];
      if (item[col] === null) cell.className = "unbound";
    }
  }
  wrap.append(table);
  return wrap;
}
function resultKey(db, w) {
  return db?.active_version && w.text.trim()
    ? ":result:" + JSON.stringify([db.database, db.active_version, w.file, w.text])
    : null;
}
function queryTitle(w) {
  return w.file === "Untitled query" ? "Custom query" : w.file;
}
function validateBindings(data, database, version) {
  if (data.status !== "succeeded" || data.database !== database || data.version !== version ||
      !Array.isArray(data.results) || !Array.isArray(data.variables) ||
      String(data.results.length) !== data.match_count || typeof data.query_id !== "string")
    throw Error("PSParQL returned an incomplete or inconsistent result.");
}
function syncResult() {
  const db = selected(), w = work(), selection = resultKey(db, w);
  if (w.run?.selection === selection) return false;
  const previous = w.run;
  previous?.controller?.abort();
  w.run = w.pending?.selection === selection ? w.pending : null;
  w.page = 0;
  if (previous) $("result-status").textContent = "";
  const id = selection && (w.recent.get(selection) || loadLocal(selection, null));
  if (!w.run && state.online && typeof id === "string" && id) {
    const result = {phase:"loading", selection, title:queryTitle(w), controller:new AbortController()};
    w.run = result;
    restoreResult(w, result, id, db);
  }
  return Boolean(previous || w.run);
}
async function restoreResult(w, result, id, db) {
  const {signal} = result.controller;
  try {
    const data = await api("query/?query_id=" + encodeURIComponent(id), undefined, undefined, signal);
    if (w.run !== result) return;
    validateBindings(data, db.database, db.active_version);
    if (data.query_id !== id) throw Error("PSParQL returned the wrong saved result.");
    Object.assign(result, {phase:"done", data});
  } catch (error) {
    if (signal.aborted || w.run !== result) return;
    if (error.status === 404) {
      w.recent.delete(result.selection);
      if (loadLocal(result.selection, null) === id) saveLocal(result.selection, null);
      w.run = null;
    } else Object.assign(result, {phase:"failed", errorTitle:"Saved Result Unavailable", error:normalError(error)});
  } finally {
    delete result.controller;
  }
  if (db.database === state.current) renderResults();
}
function renderResults() {
  const w = work(), result = state.saved || w.run, data = result?.data, inHistory = state.panel === "history";
  $("history-toggle").setAttribute("aria-pressed", String(inHistory));
  $("history-panel").hidden = !inHistory;
  $("results-panel").hidden = inHistory;
  $("download").hidden = inHistory || !data?.query_id;
  if (inHistory) return;
  $("matches").textContent = data ? countText(data.match_count) : "—";
  $("duration").textContent = fmtTime(data?.timing_ms?.execute);
  $("result-source").textContent = result ? [result.title, execution(data?.execution)].filter(Boolean).join("\n") : "";
  $("result-source").title = data?.execution?.placement.map(item => item.host + " · " + item.threads + " threads").join("\n") || "";
  $("table-view").disabled = $("json-view").disabled = !data?.results;
  $("table-view").setAttribute("aria-pressed", String(w.view === "table"));
  $("json-view").setAttribute("aria-pressed", String(w.view === "json"));
  $("pagination").hidden = true;
  if (data?.query_id) {
    $("download").href = "/api/query/?query_id=" + encodeURIComponent(data.query_id);
    $("download").download = data.query_id + ".json";
  }
  const target = $("result-content");
  if (!result) return showEmpty(target, "No Results Yet", "Run this query to see its matching rows.");
  if (result.phase === "loading" || result.phase === "running") {
    if (result.openingError) return showEmpty(target, "Opening Query Error", "Reading the error recorded for this query.", "busy");
    if (result.phase === "loading") return showEmpty(target, "Opening Saved Result", "Reading the result without rerunning the query.", "busy");
    return showEmpty(target, "Running Query", "Results will appear when the query finishes.", "busy");
  }
  if (result.error) return showEmpty(target, result.errorTitle, result.error, "error");
  const total = data.results?.length;
  if (total === undefined) return showEmpty(target, "Count-only query", "This run saved the match count.");
  if (!total) return showEmpty(target, "No matches", "The query completed with zero matching records.");
  const pages = Math.ceil(total / pageSize);
  w.page = Math.min(pages - 1, Math.max(0, w.page));
  const start = w.page * pageSize, slice = data.results.slice(start, start + pageSize);
  target.replaceChildren(w.view === "json" ? el("pre","json-rows",JSON.stringify(slice, null, 2)) : table(slice, data.variables, start));
  $("pagination").hidden = false;
  $("range").textContent = countText(start + 1) + "–" + countText(start + slice.length) + " of " + countText(total);
  $("page").textContent = (w.page + 1) + " / " + pages;
  $("prev").disabled = w.page === 0;
  $("next").disabled = w.page === pages - 1;
}
async function runQuery() {
  const db = selected(), w = work();
  const selection = resultKey(db, w);
  if (!available(db) || w.pending || !selection) return;
  const title = queryTitle(w);
  const body = {database:db.database, version:db.active_version, sparql:w.text, result_mode:"bindings",
    label:title.replace(/[\u0000-\u001f]/g," ").slice(0,160).trim() || "SPARQL query"};
  const intent = JSON.stringify(body), idem = w.retry?.intent === intent ? w.retry.idem : key();
  const run = {phase:"running", title, selection};
  w.run?.controller?.abort();
  w.run = w.pending = run;
  w.page = 0;
  state.saved = null;
  state.panel = "results";
  renderRunButton();
  renderResults();
  try {
    const data = await api("query/", body, idem);
    validateBindings(data, body.database, body.version);
    w.recent.set(selection, data.query_id);
    saveLocal(selection, data.query_id);
    Object.assign(run, {phase:"done", data});
    w.retry = null;
  } catch (error) {
    const errorTitle = error.code === "INVALID_SPARQL" ? "Query Syntax Error" : "Query Execute Failed";
    Object.assign(run, {phase:"failed", errorTitle, error:normalError(error)});
    w.retry = transient.has(error.code) ? {intent, idem} : null;
    if ([404,409,503].includes(error.status)) refresh();
  }
  w.pending = null;
  if (db.database === state.current) {
    renderRunButton();
    if (w.run === run) {
      renderResults();
      $("result-status").textContent = run.error ? run.errorTitle + ". " + run.error : "Query completed. " + run.data.match_count + " matches.";
    }
  }
}
async function history() {
  const request = ++state.historyRequest, target = $("history-list");
  showEmpty(target, "Loading Query History", "Reading recent queries from the server.", "busy");
  try {
    const data = await api("history/");
    if (request !== state.historyRequest) return;
    if (!data.queries.length) return showEmpty(target, "No recent queries", "Completed queries will appear here.");
    target.replaceChildren(...data.queries.map(item => {
      const row = el("div","history-row"), detail = el("div");
      detail.append(el("strong","",item.label || "SPARQL query"), el("p","",[
        label(item.database), dateTime(item.completed_at), execution(item.execution)].filter(Boolean).join(" · ")));
      const failed = item.status === "failed";
      const metric = failed ? "Query Execute Failed" : countText(item.match_count) + " matches";
      const view = failed ? "View error" : "View result";
      row.append(detail, el("span","history-number",metric), button(view, () => openHistory(item)));
      row.lastElementChild.setAttribute("aria-label", view + " for " + (item.label || "SPARQL query") + " on " + label(item.database));
      return row;
    }));
  } catch (error) {
    if (request === state.historyRequest) showEmpty(target, "History unavailable", normalError(error), "error");
  }
}
async function openHistory(item) {
  const failed = item.status === "failed";
  const result = {phase:"loading", openingError:failed,
    title:[failed ? "Saved query error" : "Saved result", label(item.database), item.label || "SPARQL query"].join(" · ")};
  state.saved = result;
  state.panel = "results";
  work().page = 0;
  renderResults();
  try {
    const data = await api("query/?query_id=" + encodeURIComponent(item.query_id));
    if (data.status === "failed") Object.assign(result, {phase:"failed", errorTitle:"Query Execute Failed", error:normalError(data.error)});
    else if (data.status === "succeeded") Object.assign(result, {phase:"done", data});
    else throw new Error("This query has no saved result.");
  } catch (error) {
    Object.assign(result, {phase:"failed", errorTitle:failed ? "Query Error Details Unavailable" : "Saved Result Unavailable", error:normalError(error)});
  }
  if (state.saved === result) renderResults();
}

const formError = text => { $("form-error").textContent = text; $("form-error").hidden = !text; };
function sourceMode(source) {
  state.graph.source = source;
  $("hdfs-fields").hidden = source !== "hdfs";
  $("upload-fields").hidden = source !== "upload";
  for (const b of document.querySelectorAll("[data-source]"))
    b.setAttribute("aria-pressed", String(b.dataset.source === source));
  formError("");
}
function graphStep(step) {
  const g = state.graph;
  g.step = step;
  for (const name of ["source", "compute", "progress"]) $(name + "-step").hidden = name !== step;
  for (const li of $("steps").children) {
    if (li.dataset.step === step) li.setAttribute("aria-current", "step");
    else li.removeAttribute("aria-current");
  }
  $("steps").hidden = g.mode === "configure";
  $("back-step").hidden = step === "progress";
  $("back-step").textContent = step === "compute" && g.mode === "import" ? "Back" : "Cancel";
  $("submit-step").textContent = step === "source" ? "Choose compute settings" : step === "compute"
    ? (g.mode === "import" ? "Load database" : "Apply config") : "Continue in background";
  $("close-graph").title = step === "progress" ? "Close this window. The operation continues on the server." : "Close database setup";
  formError("");
}
function setupCompute(old) {
  const cluster = state.resources.cluster;
  const n = Math.max(1, Math.min(cluster.max_nodes, old?.nodes || cluster.default_nodes));
  const counts = $("node-count");
  counts.replaceChildren(...Array.from({length:cluster.max_nodes}, (_,i) =>
    new Option(String(i+1) + (i === 0 ? " node" : " nodes"), String(i+1))));
  counts.value = n;
  const first = old?.placement[0]?.threads ?? cluster.default_threads_per_node ?? cluster.default_threads ?? 1;
  $("thread-count").value = Math.min(first, cluster.max_threads_per_node);
  $("thread-count").max = cluster.max_threads_per_node;
  const overrides = state.graph.overrides;
  old?.placement.slice(0,n).forEach((item,i) => {
    if (item.threads !== first && item.threads <= cluster.max_threads_per_node)
      overrides[cluster.hosts[i]] = item.threads;
  });
  $("advanced").open = Object.keys(overrides).length > 0;
  computePreview();
}
function computePreview() {
  const cluster = state.resources.cluster, g = state.graph;
  const hosts = cluster.hosts.slice(0, Number($("node-count").value));
  $("node-preview").replaceChildren(...hosts.map((host,i) => el("span","",i === 0 ? host + " · coordinator" : host)));
  $("node-overrides").replaceChildren(...hosts.map(host => {
    const field = el("div"), caption = el("label","",host), input = el("input");
    caption.append(input);
    input.type = "number";
    input.min = "1";
    input.max = cluster.max_threads_per_node;
    input.placeholder = $("thread-count").value;
    input.value = g.overrides[host] ?? "";
    input.setAttribute("aria-label", "Compute threads on " + host);
    input.oninput = () => {
      if (input.value) g.overrides[host] = input.value;
      else delete g.overrides[host];
    };
    field.append(caption);
    return field;
  }));
}
function configValue() {
  const cluster = state.resources.cluster, nodes = Number($("node-count").value), threads = Number($("thread-count").value);
  const overrides = Object.fromEntries(cluster.hosts.slice(0,nodes).filter(host => host in state.graph.overrides)
    .map(host => [host, Number(state.graph.overrides[host])]));
  if (!Number.isInteger(nodes) || nodes < 1 || nodes > cluster.max_nodes ||
      [threads, ...Object.values(overrides)].some(n => !Number.isInteger(n) || n < 1 || n > cluster.max_threads_per_node)) {
    throw new Error("Use 1–" + cluster.max_nodes + " nodes and 1–" + cluster.max_threads_per_node + " threads per node.");
  }
  return {nodes, threads_per_node:threads, overrides};
}
function showGraph(mode) {
  const dialog = $("graph-dialog"), db = selected();
  state.graph = {mode, name:mode === "configure" ? db.database : "", version:db?.active_version,
    overrides:Object.create(null), job:null, submitting:false, upload:null, retry:null};
  $("graph-form").reset();
  $("graph-filename").textContent = "Choose one .nt file";
  $("file-limit").textContent = fmtSize(state.resources.upload_limit_bytes) + " maximum";
  $("dialog-title").textContent = mode === "configure" ? "Configure " + label(db.database) : "Load Your Graph-Database";
  $("compute-note").textContent = mode === "configure"
    ? "These settings apply to this shared database. Current queries finish first, then the same graph is loaded on the selected nodes."
    : "Choose the nodes and threads that will run queries. The master node is included in the node count.";
  sourceMode("hdfs");
  setupCompute(mode === "configure" ? db.execution : null);
  graphStep(mode === "configure" ? "compute" : "source");
  dialog.showModal();
  $(mode === "configure" ? "node-count" : "graph-name").focus();
}
function sourceValue() {
  const g = state.graph, name = $("graph-name").value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(name))
    throw Error("Use a database name of up to 96 letters, digits, underscores or hyphens, starting with a letter or digit.");
  g.name = name;
  if (g.source === "hdfs") {
    const uri = $("graph-uri").value.trim();
    if (!/^hdfs:\/\/[^/?#]*\/[^?#\s]+$/i.test(uri)) throw Error("Enter an HDFS URI such as hdfs:///raw_data/graph.nt.");
    return {format:$("graph-format").value, uri};
  }
  const file = $("graph-file").files[0];
  if (!file || !file.size || !/\.nt$/i.test(file.name)) throw Error("Choose one non-empty .nt file.");
  if (file.size > state.resources.upload_limit_bytes) throw Error("This server accepts files up to " + fmtSize(state.resources.upload_limit_bytes) + ".");
  return file;
}
function showJob(title, note, phase) {
  if ($("job-title").textContent !== title) $("job-title").textContent = title;
  if ($("job-description").textContent !== note) $("job-description").textContent = note;
  $("job-light").dataset.state = phase;
}
function upload(file) {
  const progress = $("job-progress");
  progress.hidden = false;
  progress.max = file.size;
  progress.value = 0;
  showJob("Uploading " + file.name, fmtSize(file.size), "uploading");
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/uploads/");
    xhr.setRequestHeader("Content-Type","application/octet-stream");
    xhr.responseType = "json";
    xhr.upload.onprogress = event => { progress.value = event.loaded; };
    xhr.onload = () => xhr.status === 201 && xhr.response?.upload_id ? resolve(xhr.response.upload_id)
      : reject(Object.assign(new Error(xhr.response?.error?.message || "Unable to stage this file."),
                             {code:xhr.response?.error?.code}));
    xhr.onerror = () => reject(Object.assign(new Error("Upload interrupted. Retry to send the file again."), {code:"CONNECTION_ERROR"}));
    xhr.send(file);
  }).finally(() => { progress.hidden = true; });
}
function applyJob(job) {
  const g = state.graph;
  g.job = job;
  if (job.status === "ready") {
    showJob(g.mode === "import" ? "Database Ready" : "Config Applied",
      g.mode === "import" ? "Open the query editor to choose an example, add query files, or write a query."
        : "New queries will use the updated node and thread settings.", "ready");
    $("submit-step").textContent = g.mode === "import" ? "Open query editor" : "Done";
    if (g.mode === "import") {
      state.importedGraph = g.name;
      if ($("graph-dialog").open && state.resources?.databases.some(db => db.database === g.name)) choose(g.name);
    }
  } else if (job.status === "failed") {
    const db = state.online ? state.resources?.databases.find(db => db.database === g.name) : null;
    const [title, note] = loadFailure(db, job, g.mode);
    showJob(title, note, title === "Using Previous Version" ? "retained" : "failed");
    $("submit-step").textContent = "Done";
  } else {
    const [title, note] = loadProgress(job, g.mode);
    showJob(title, label(g.name) + "\n" + note, job.status);
  }
}
async function submitGraph(event) {
  event.preventDefault();
  const g = state.graph;
  if (g.submitting) return;
  if (g.step === "progress") {
    $("graph-dialog").close();
    if (g.mode === "import" && g.job?.status === "ready") {
      choose(g.name);
      $("library-panel").open = true;
      $("sparql").focus();
    }
    return;
  }
  let failureTitle = "";
  try {
    if (g.step === "source") {
      sourceValue();
      const resident = state.resources.resident;
      const active = state.resources.databases.find(db => db.database === g.name);
      if ((!active?.active_version || active.status === "paused") && resident.used >= resident.limit)
        throw Object.assign(Error(), {code:"DATABASE_CAPACITY"});
      graphStep("compute");
      $("compute-note").textContent = active?.active_version
        ? "You are loading a new version of " + label(g.name) + ".\nCurrent version: " + active.active_version + "\nThe version changes only if the new graph is ready."
        : "Choose the nodes and threads that will run queries. The master node is included in the node count.";
      $("node-count").focus();
      return;
    }
    const spec = configValue();
    let body;
    if (g.mode === "configure") {
      body = {database:g.name, version:g.version, execution:spec};
    } else {
      let source = sourceValue();
      if (source instanceof File) {
        failureTitle = "Upload Failed";
        g.submitting = true;
        graphStep("progress");
        setGraphBusy(true);
        if (g.upload?.file !== source) g.upload = {file:source, id:await upload(source)};
        source = {format:"ntriples", upload_id:g.upload.id};
      }
      body = {database:g.name, source, execution:spec};
    }
    g.submitting = true;
    graphStep("progress");
    setGraphBusy(true);
    failureTitle = g.mode === "configure" ? "Config Failed" : "Could Not Start Database Load";
    showJob(g.mode === "configure" ? "Sending Config" : "Starting Database Load", "Waiting for the server to accept the request.", "queued");
    const intent = JSON.stringify(body);
    const idem = g.retry?.intent === intent ? g.retry.idem : key();
    g.retry = {intent, idem};
    const result = await api(g.mode === "configure" ? "configure/" : "load_db/", body, idem);
    if (result.status === "failed") await refresh();
    applyJob(result);
    if (result.status !== "failed") await refresh();
    if (selected()?.database !== g.name && state.resources?.databases.some(db => db.database === g.name)) choose(g.name);
  } catch (error) {
    graphStep(g.step === "source" ? "source" : "compute");
    if (["UPLOAD_NOT_FOUND", "UPLOAD_IN_USE"].includes(error.code)) g.upload = null;
    formError((failureTitle ? failureTitle + ". " : "") + normalError(error));
  } finally {
    g.submitting = false;
    setGraphBusy(false);
  }
}
function setGraphBusy(value) {
  $("close-graph").disabled = $("submit-step").disabled = $("back-step").disabled = value;
}

function renderStorage() {
  const report = state.resources;
  if (!report) return;
  const storage = report.storage;
  const summary = [fmtSize(storage.used_bytes) + " used of " + fmtSize(storage.limit_bytes) + " for saved databases",
                   fmtSize(storage.free_staging_bytes) + " free for temporary files"];
  if (storage.unmeasured_snapshots) summary.push("Some database sizes are not known yet.");
  if (storage.pending_cleanup) summary.push("Removal is in progress. Space is reclaimed after cleanup.");
  $("storage-summary").replaceChildren(...summary.map(s => el("span","",s)));
  const graphs = report.databases.filter(db => db.active_version);
  const rows = graphs.map(db => {
    const row = el("div","storage-row"), detail = el("div");
    detail.append(el("strong","",label(db.database)),
                  el("p","",[fmtSize(db.size_bytes), db.last_used ? "Last query " + dateTime(db.last_used) : "No recorded query"].join(" · ")));
    const reason = db.pinned ? "Protected" : db.removable ? "Review removal" : "In use";
    const review = button(reason, () => {
      state.selectedRemoval = db;
      $("remove-question").textContent = "Remove " + label(db.database) + " from this demo? You will need to load it again to run queries. Original HDFS files are kept.";
      $("confirm-remove").hidden = false;
      $("cancel-remove").focus();
    });
    review.disabled = !state.online || !db.removable;
    review.setAttribute("aria-label", reason + " " + db.database);
    review.title = db.pinned ? "This database is protected and cannot be removed here."
      : db.removable ? "Review what will be removed before confirming."
      : "Wait for this database to finish its current operation.";
    row.append(detail,review);
    return row;
  });
  const list = $("storage-list");
  // Keep keyboard focus on the graph management control during background polling.
  const focus = list.contains(document.activeElement) ? document.activeElement.getAttribute("aria-label") : null;
  list.replaceChildren(...rows);
  if (!rows.length) list.append(el("p","field-note","No loaded databases to remove."));
  if (focus) [...list.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === focus)?.focus();
}
async function removeGraph() {
  const db = state.selectedRemoval;
  if (!db || state.removing) return;
  state.removing = true;
  $("remove").disabled = true;
  $("storage-message").textContent = "";
  try {
    await api("remove_graph/", {database:db.database, version:db.active_version, last_used:db.last_used});
    $("storage-message").textContent = "Removal started. Space is available after snapshot cleanup.";
    $("confirm-remove").hidden = true;
    state.selectedRemoval = null;
  } catch (err) {
    $("storage-message").textContent = "Remove Failed. " + normalError(err);
    $("confirm-remove").hidden = true;
    state.selectedRemoval = null;
  } finally {
    state.removing = false;
    $("remove").disabled = false;
    refresh();
  }
}

async function changeSession(pause) {
  const db = pause ? state.pauseTarget : selected();
  if (!db || state.sessionAction) return;
  const w = work(db.database);
  if (!pause) w.resumeError = null;
  state.sessionAction = true;
  $("confirm-pause").disabled = true;
  renderControls();
  try {
    const job = await api(pause ? "pause/" : "configure/", {database:db.database, version:db.active_version});
    if (pause) $("pause-dialog").close();
    else w.resumeLoadId = job.load_id;
    await refresh();
  } catch (error) {
    if (pause) {
      $("pause-error").textContent = "Suspend Failed. " + normalError(error);
      $("pause-error").hidden = false;
    } else {
      w.resumeError = {previousLoad:db.last_load_id, message:normalError(error)};
    }
  } finally {
    state.sessionAction = false;
    $("confirm-pause").disabled = false;
    renderControls();
  }
}

$("database").onchange = () => choose($("database").value);
$("refresh").onclick = refresh;
for (const b of document.querySelectorAll("[data-library]")) b.onclick = () => { work().library = b.dataset.library; renderLibrary(); };
const openFiles = () => $("query-files").click();
$("add-files").onclick = $("next-files").onclick = openFiles;
$("query-files").onchange = addQueries;
$("new-query").onclick = () => edit("Untitled query","");
$("close-next-step").onclick = () => { state.importedGraph = null; renderControls(); };
$("sparql").oninput = () => {
  const w = work();
  w.text = $("sparql").value;
  $("edited").hidden = w.text === w.original;
  const saved = state.saved;
  state.saved = null;
  if (syncResult() || saved) renderResults();
  paint();
  renderRunButton();
};
$("sparql").onscroll = syncEditor;
for (const event of ["keyup","click","select"]) $("sparql").addEventListener(event,updateCursor);
new ResizeObserver(syncEditor).observe($("sparql"));
$("sparql").onkeydown = event => {
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !event.isComposing) {
    event.preventDefault();
    runQuery();
  }
};
if (/Mac|iPhone|iPad/.test(navigator.platform)) $("shortcut").textContent = "⌘ ↵";
$("run").onclick = runQuery;
for (const view of ["table","json"]) $(view + "-view").onclick = () => { work().view = view; renderResults(); };
$("prev").onclick = () => { work().page--; renderResults(); };
$("next").onclick = () => { work().page++; renderResults(); };
$("history-toggle").onclick = () => {
  state.panel = state.panel === "history" ? "results" : "history";
  renderResults();
  if (state.panel === "history") history();
};
$("refresh-history").onclick = history;
$("open-import").onclick = () => showGraph("import");
$("open-config").onclick = () => selected()?.status === "paused" ? changeSession(false) : showGraph("configure");
$("pause-graph").onclick = () => {
  state.pauseTarget = selected();
  $("pause-error").hidden = true;
  $("pause-message").textContent = "Suspend " + label(state.pauseTarget.database) +
    " to free its compute resources. Its data stays saved, but queries cannot run until someone selects Resume.";
  $("pause-dialog").showModal();
  $("cancel-pause").focus();
};
for (const id of ["close-pause","cancel-pause"]) $(id).onclick = () => $("pause-dialog").close();
$("confirm-pause").onclick = () => changeSession(true);
for (const b of document.querySelectorAll("[data-source]")) b.onclick = () => sourceMode(b.dataset.source);
$("graph-form").noValidate = true;
$("graph-form").onsubmit = submitGraph;
$("graph-file").onchange = () => {
  $("graph-filename").textContent = $("graph-file").files[0]?.name || "Choose one .nt file";
  formError("");
};
$("node-count").onchange = $("thread-count").onchange = computePreview;
$("close-graph").onclick = () => $("graph-dialog").close();
$("graph-dialog").oncancel = event => { if (state.graph?.submitting) event.preventDefault(); };
$("back-step").onclick = () => {
  if (state.graph.step === "compute" && state.graph.mode === "import") graphStep("source");
  else $("graph-dialog").close();
};
$("open-storage").onclick = () => { renderStorage(); $("storage-dialog").showModal(); };
$("close-storage").onclick = () => $("storage-dialog").close();
$("cancel-remove").onclick = () => { $("confirm-remove").hidden = true; state.selectedRemoval = null; };
$("remove").onclick = removeGraph;
$("library-panel").open = !compact.matches;
compact.onchange = () => { $("library-panel").open = !compact.matches; };

async function start() {
  try {
    const response = await fetch("/workbench.json");
    if (!response.ok) throw Error("Could not read the workbench configuration.");
    const config = await response.json();
    state.libraries = config.libraries;
    state.scope = "web-psparql:" + config.endpoint;
    state.current = loadLocal(":selected", "");
    showDraft();
    await refresh();
    if (state.current) showDraft();
    async function poll() {
      if (!document.hidden) await refresh();
      setTimeout(poll, state.resources?.databases.some(d => busy(d.load?.status) || d.status === "recovering") ? 2000 : 7000);
    }
    setTimeout(poll,2000);
  } catch {
    $("api-state").textContent = "Workbench Unavailable";
    $("api-light").dataset.state = "offline";
    $("refresh").onclick = () => window.location.reload();
    notice("The workbench could not start. Reload the page to try again.");
    showEmpty($("result-content"), "Workbench Unavailable", "Reload the page to reconnect.", "error");
  }
}
start();
