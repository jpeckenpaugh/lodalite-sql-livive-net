"use strict";

(() => {
  const WASM_URL = "web/lodalite_sql.wasm";
  const DEFAULT_DB = "web/samples/happy_v0.db";

  const $ = (id) => document.getElementById(id);
  const wasmStatus = $("wasm-status");
  const dbStatus = $("db-status");
  const metaStatus = $("meta-status");
  const dbError = $("db-error");
  const outputCmd = $("result-cmd");
  const resultMeta = $("result-meta");
  const resultBody = $("result-body");
  const oracleStatus = $("oracle-status");
  const oracleSummary = $("oracle-summary");
  const oracleBody = $("oracle-body");
  const candidatesEl = $("candidates");
  const cmdInput = $("cmd");
  const historyList = $("history-list");
  const chipsEl = $("chips");
  const actionMenuEl = $("action-menu");
  const builderEl = $("builder");
  const builderCmdEl = $("builder-cmd");

  let wasm = null;
  let memory = null;
  let dbLoaded = false;
  let dbBytes = null;
  let dbLabel = "";
  let sqlJsDb = null;
  let sqlJsReady = false;

  const state = {
    history: [], // {cmd, text, obj, isErr}
    selected: -1,
    view: "table", // table | tree | json
    manualView: false,
    // engine-derived metadata
    manual: null,   // parsed a=manual
    schema: null,   // parsed a=schema
    // view-level sort stack: [{col, dir:'asc'|'desc'}]
    sortStack: [],
    // command builder draft
    builderCmd: "",
  };

  function setPill(el, text, cls) {
    el.textContent = text;
    el.className = "pill " + (cls || "");
    if (el.id === "oracle-status") el.className = "pill small-pill " + (cls || "");
  }

  function showError(msg) {
    dbError.hidden = !msg;
    dbError.textContent = msg || "";
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function readOutput() {
    const ptr = wasm.lodalite_output_ptr();
    const len = wasm.lodalite_output_len();
    const bytes = new Uint8Array(memory.buffer, ptr, len);
    return new TextDecoder("utf-8").decode(bytes);
  }

  function writeInput(str) {
    const enc = new TextEncoder().encode(str);
    const cap = wasm.lodalite_input_cap();
    const n = Math.min(enc.length, cap);
    const ptr = wasm.lodalite_input_ptr();
    const buf = new Uint8Array(memory.buffer, ptr, cap);
    buf.set(enc.subarray(0, n));
    return n;
  }

  function writeDb(bytes) {
    const cap = wasm.lodalite_db_cap();
    if (bytes.length > cap) {
      throw new Error(`DB too large for wasm buffer (${bytes.length} > ${cap} bytes)`);
    }
    const ptr = wasm.lodalite_db_ptr();
    const buf = new Uint8Array(memory.buffer, ptr, cap);
    buf.set(bytes);
    return bytes.length;
  }

  function syncLineToWasm() {
    const n = writeInput(cmdInput.value);
    wasm.lodalite_shell_set_line(n);
  }

  function showCandidates(candidates) {
    if (!candidates || candidates.length <= 1) {
      candidatesEl.hidden = true;
      candidatesEl.textContent = "";
      return;
    }
    candidatesEl.hidden = false;
    candidatesEl.textContent = "";
    candidates.forEach((c) => {
      const span = document.createElement("span");
      span.textContent = c;
      candidatesEl.appendChild(span);
    });
  }

  function hideCandidates() {
    candidatesEl.hidden = true;
    candidatesEl.textContent = "";
  }
  // ---------- engine metadata (Rust-derived) ----------
  function execSilent(cmd) {
    if (!dbLoaded) return { rc: -1, json: "", obj: null };
    const n = writeInput(cmd);
    const rc = wasm.lodalite_exec(n);
    const json = readOutput();
    let obj = null;
    try { obj = JSON.parse(json); } catch (_) {}
    return { rc, json, obj };
  }

  function refreshDbMeta() {
    state.manual = null;
    state.schema = null;
    if (!dbLoaded) { renderChips(); return; }
    const m = execSilent("a=manual");
    if (m.obj && m.obj.ok) state.manual = m.obj;
    const s = execSilent("a=schema");
    if (s.obj && s.obj.ok) state.schema = s.obj;
    // update meta pill from schema (engine-derived)
    if (state.schema && Array.isArray(state.schema.rows)) {
      const names = state.schema.rows.map((r) => r[0]).filter(Boolean);
      setPill(metaStatus, "tables: " + (names.join(", ") || "(none)"), "ok");
    } else {
      setPill(metaStatus, "tables: (loaded)", "ok");
    }
    renderChips();
  }

  function getTables() {
    // prefer manual (richer) then schema
    if (state.manual && Array.isArray(state.manual.tables)) {
      return state.manual.tables.map((t) => t.name).filter(Boolean);
    }
    if (state.schema && Array.isArray(state.schema.rows)) {
      return state.schema.rows.map((r) => r[0]).filter(Boolean);
    }
    return [];
  }

  function getTableDef(name) {
    if (!state.manual || !Array.isArray(state.manual.tables)) return null;
    return state.manual.tables.find((t) => t.name === name) || null;
  }

  function getFilterOps() {
    // engine-derived
    if (state.manual && state.manual.capabilities && Array.isArray(state.manual.capabilities.filter_ops)) {
      return state.manual.capabilities.filter_ops;
    }
    // fallback to engine hello manual shape? (not expected) - keep empty
    return [];
  }

  function getJoinTargetsForTable(tableName) {
    // engine-derived from manual FK metadata
    const targets = [];
    if (!state.manual || !Array.isArray(state.manual.tables)) return targets;
    state.manual.tables.forEach((t) => {
      if (!t || !Array.isArray(t.foreign_keys)) return;
      t.foreign_keys.forEach((fk) => {
        if (!fk) return;
        if (t.name === tableName && fk.to_table) {
          targets.push({ left: t.name, right: fk.to_table, from_col: fk.from_col, to_col: fk.to_col });
        }
        if (fk.to_table === tableName && t.name) {
          targets.push({ left: t.name, right: tableName, from_col: fk.from_col, to_col: fk.to_col });
        }
      });
    });
    // dedupe by left+right
    const seen = new Set();
    return targets.filter((j) => {
      const k = j.left + "+" + j.right;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  function renderChips() {
    chipsEl.textContent = "";
    const addChip = (cmd, label) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "chip";
      btn.setAttribute("data-cmd", cmd);
      btn.textContent = label || cmd;
      btn.addEventListener("click", () => {
        cmdInput.value = cmd;
        cmdInput.focus();
        runCurrent();
      });
      chipsEl.appendChild(btn);
    };

    addChip("a=hello", "a=hello");
    addChip("a=schema", "a=schema");

    const tables = getTables();
    const manualTables = (state.manual && Array.isArray(state.manual.tables)) ? state.manual.tables : [];

    // DB-aware sample selects (first 2-3 tables)
    const sampleTables = tables.slice(0, Math.min(3, tables.length));
    sampleTables.forEach((name) => {
      addChip(`t=${name},n=5`, `${name} n=5`);
    });

    // Join chips from engine-derived FK metadata
    const joinChips = [];
    manualTables.forEach((t) => {
      if (!t || !Array.isArray(t.foreign_keys)) return;
      t.foreign_keys.forEach((fk) => {
        if (fk && t.name && fk.to_table) {
          const cmd = `t=${t.name}+${fk.to_table},n=5`;
          if (!joinChips.includes(cmd)) joinChips.push(cmd);
        }
      });
    });
    joinChips.slice(0, 2).forEach((cmd) => {
      const label = cmd.replace(/^t=/, "").replace(/,n=5$/, " n=5").replace("+", "+");
      addChip(cmd, label);
    });

    // describe/rels for first table
    if (tables[0]) {
      addChip(`t=${tables[0]},a=describe`, `${tables[0]} desc`);
      // rels if there are any fks in DB
      const hasFk = manualTables.some((t) => t && Array.isArray(t.foreign_keys) && t.foreign_keys.length > 0);
      if (hasFk) addChip(`t=${tables[0]},a=rels`, `${tables[0]} rels`);
    }

    addChip("a=manual", "a=manual");

    if (tables.length === 0 && !state.manual) {
      const span = document.createElement("span");
      span.className = "muted small";
      span.textContent = " (load a DB for shortcuts)";
      chipsEl.appendChild(span);
    }
  }

  // ---------- view helpers ----------
  function isTableLike(obj) {
    return obj && Array.isArray(obj.columns) && Array.isArray(obj.rows);
  }

  function defaultViewFor(obj) {
    return isTableLike(obj) ? "table" : "tree";
  }

  function setView(view, manual) {
    state.view = view;
    state.manualView = !!manual;
    ["table", "tree", "json"].forEach((v) => {
      const btn = $("view-" + v);
      if (btn) btn.classList.toggle("active", v === view);
    });
    renderSelected();
  }

  function clearSort() {
    state.sortStack = [];
    renderSelected();
  }

  function toggleSort(col, additive) {
    const idx = state.sortStack.findIndex((s) => s.col === col);
    if (additive) {
      if (idx >= 0) {
        // toggle direction, or remove if desc already
        if (state.sortStack[idx].dir === "asc") state.sortStack[idx].dir = "desc";
        else state.sortStack.splice(idx, 1);
      } else {
        state.sortStack.push({ col, dir: "asc" });
      }
    } else {
      if (idx >= 0 && state.sortStack.length === 1) {
        state.sortStack[idx].dir = state.sortStack[idx].dir === "asc" ? "desc" : "asc";
        // third click clears
        if (state.sortStack[idx].dir === "asc" && idx === 0) {
          // was desc -> asc means cycled; allow clear on third click by tracking? keep simple: asc->desc->clear
        }
      } else {
        // replace stack with single
        if (idx === 0 && state.sortStack.length === 1 && state.sortStack[0].dir === "desc") {
          state.sortStack = [];
          renderSelected();
          return;
        }
        state.sortStack = [{ col, dir: "asc" }];
        // if it was already asc single, next makes desc (handled above)
      }
    }
    renderSelected();
  }

  function applySortToggle(col, additive) {
    const idx = state.sortStack.findIndex((s) => s.col === col);
    if (additive) {
      if (idx < 0) state.sortStack.push({ col, dir: "asc" });
      else if (state.sortStack[idx].dir === "asc") state.sortStack[idx].dir = "desc";
      else state.sortStack.splice(idx, 1);
    } else {
      if (idx === 0 && state.sortStack.length === 1) {
        if (state.sortStack[0].dir === "asc") state.sortStack[0].dir = "desc";
        else state.sortStack = [];
      } else {
        state.sortStack = [{ col, dir: "asc" }];
      }
    }
    renderSelected();
  }

  function sortRows(obj, disableSort) {
    const cols = obj.columns || [];
    const rows = (obj.rows || []).map((r, i) => ({ r, i })); // stable
    if (disableSort || state.sortStack.length === 0) return rows.map((x) => x.r);
    function cmpVal(a, b) {
      // nulls last
      const an = a === null || a === undefined;
      const bn = b === null || b === undefined;
      if (an && bn) return 0;
      if (an) return 1;
      if (bn) return -1;
      if (typeof a === "number" && typeof b === "number") return a === b ? 0 : (a < b ? -1 : 1);
      // numeric strings? keep as string compare unless both numbers
      const as = typeof a === "string" ? a : JSON.stringify(a);
      const bs = typeof b === "string" ? b : JSON.stringify(b);
      if (as === bs) return 0;
      return as < bs ? -1 : 1;
    }
    rows.sort((a, b) => {
      for (let s = 0; s < state.sortStack.length; s++) {
        const spec = state.sortStack[s];
        const ci = cols.indexOf(spec.col);
        if (ci < 0) continue;
        const av = Array.isArray(a.r) ? a.r[ci] : undefined;
        const bv = Array.isArray(b.r) ? b.r[ci] : undefined;
        let c = cmpVal(av, bv);
        if (spec.dir === "desc") c = -c;
        if (c !== 0) return c;
      }
      return a.i - b.i; // stable
    });
    return rows.map((x) => x.r);
  }

  function sortIndicator(col) {
    const idx = state.sortStack.findIndex((s) => s.col === col);
    if (idx < 0) return "";
    const dir = state.sortStack[idx].dir === "asc" ? "▲" : "▼";
    const n = state.sortStack.length > 1 ? String(idx + 1) : "";
    return '<span class="sort-ind">' + dir + n + "</span>";
  }

  function renderValueCell(v) {
    if (v === null || v === undefined) return '<span class="null">NULL</span>';
    if (typeof v === "number") return '<span class="num">' + escapeHtml(String(v)) + "</span>";
    if (typeof v === "string") return '<span class="str">' + escapeHtml(v) + "</span>";
    if (typeof v === "boolean") return '<span class="tree-bool">' + (v ? "true" : "false") + "</span>";
    return '<span class="str">' + escapeHtml(JSON.stringify(v)) + "</span>";
  }

  function renderTable(obj, ctx) {
    const cols = obj.columns || [];
    const noSort = !!(ctx && ctx.noSort);
    const rows = sortRows(obj, noSort);
    const action = (obj && obj.action) ? String(obj.action) : "";
    let html = '<div class="table-wrap"><table class="data"><thead><tr>';
    cols.forEach((c, ci) => {
      if (noSort) {
        html += '<th>' + escapeHtml(String(c)) + "</th>";
      } else {
        html += '<th class="sortable" data-col-idx="' + ci + '" data-col-name="' + escapeHtml(String(c)) + '" title="Click to sort (Shift+click to stack). Right-click for actions.">' +
          escapeHtml(String(c)) + sortIndicator(String(c)) + "</th>";
      }
    });
    html += "</tr></thead><tbody>";
    if (rows.length === 0) {
      html += '<tr><td colspan="' + Math.max(cols.length, 1) + '" class="muted">(0 rows)</td></tr>';
    } else {
      rows.forEach((row, ri) => {
        html += "<tr>";
        for (let i = 0; i < cols.length; i++) {
          const v = Array.isArray(row) ? row[i] : undefined;
          const isSchemaName = action === "schema" && String(cols[i]) === "name";
          const clickable = !noSort; // interactive in main result only
          const cls = (clickable ? "clickable" : "") + (isSchemaName ? " schema-name" : "");
          if (clickable) {
            html += '<td class="' + cls + '" data-col-idx="' + i + '" data-row-idx="' + ri + '" data-col-name="' + escapeHtml(String(cols[i])) + '">' +
              renderValueCell(v) + (isSchemaName ? ' <span class="muted" style="font-size:10px">↗</span>' : "") +
              "</td>";
          } else {
            html += "<td>" + renderValueCell(v) + "</td>";
          }
        }
        html += "</tr>";
      });
    }
    html += "</tbody></table></div>";
    return html;
  }

  function scalarSpan(v) {
    if (v === null) return '<span class="tree-null">null</span>';
    if (typeof v === "string") return '<span class="tree-string">"' + escapeHtml(v) + '"</span>';
    if (typeof v === "number") return '<span class="tree-number">' + escapeHtml(String(v)) + "</span>";
    if (typeof v === "boolean") return '<span class="tree-bool">' + (v ? "true" : "false") + "</span>";
    return '<span class="tree-string">' + escapeHtml(JSON.stringify(v)) + "</span>";
  }

  function renderTreeNode(value, key, depth) {
    const k = (key !== null && key !== undefined)
      ? '<span class="tree-key">' + escapeHtml(String(key)) + "</span>: "
      : "";
    if (value === null || typeof value !== "object") {
      return '<div class="tree-row">' + k + scalarSpan(value) + "</div>";
    }
    if (Array.isArray(value)) {
      if (value.length === 0) return '<div class="tree-row">' + k + '<span class="tree-brace">[]</span></div>';
      const open = depth < 1 ? " open" : "";
      let html = '<details class="tree-details"' + open + "><summary>" + k + '<span class="tree-brace">[</span> <span class="summary-preview">' + value.length + " items</span></summary>";
      value.forEach((item, i) => { html += renderTreeNode(item, i, depth + 1); });
      html += '<div class="tree-row"><span class="tree-brace">]</span></div></details>';
      return html;
    }
    const keys = Object.keys(value);
    if (keys.length === 0) return '<div class="tree-row">' + k + '<span class="tree-brace">{}</span></div>';
    const open = depth < 1 ? " open" : "";
    let html = '<details class="tree-details"' + open + "><summary>" + k + '<span class="tree-brace">{</span> <span class="summary-preview">' + keys.length + " keys</span></summary>";
    keys.forEach((kk) => { html += renderTreeNode(value[kk], kk, depth + 1); });
    html += '<div class="tree-row"><span class="tree-brace">}</span></div></details>';
    return html;
  }

  function renderTree(obj) {
    return '<div class="tree">' + renderTreeNode(obj, null, 0) + "</div>";
  }

  function renderJson(text) {
    return '<pre class="json-view">' + escapeHtml(text) + "</pre>";
  }

  function renderSelected() {
    const item = state.history[state.selected];
    if (!item) {
      outputCmd.textContent = "no command yet";
      resultMeta.textContent = "Run a command. Default view: Table for row results, Tree for object results.";
      resultBody.innerHTML = '<div class="empty">No result yet. Try <code>a=schema</code> or a DB-aware shortcut below.</div>';
      return;
    }
    outputCmd.textContent = item.cmd;
    const obj = item.obj;
    const tableLike = isTableLike(obj);
    const defaultView = obj ? defaultViewFor(obj) : "json";
    // Keep toggle state coherent: if user hasn't manually chosen, follow default for this result.
    if (!state.manualView) state.view = defaultView;
    ["table", "tree", "json"].forEach((v) => {
      const btn = $("view-" + v);
      if (btn) btn.classList.toggle("active", v === state.view);
    });

    const badges = [];
    if (obj && obj.ok === true) badges.push('<span class="match">ok</span>');
    if (obj && obj.ok === false) badges.push('<span class="mismatch">error</span>');
    if (obj && obj.action) badges.push("action=<code>" + escapeHtml(String(obj.action)) + "</code>");
    if (obj && obj.table) badges.push("table=<code>" + escapeHtml(String(obj.table)) + "</code>");
    if (tableLike) badges.push("rows=<code>" + escapeHtml(String((obj.rows || []).length)) + "</code>");
    badges.push("view=<code>" + escapeHtml(state.view) + "</code>" + (state.manualView ? " (manual)" : " (auto)"));
    if (state.sortStack.length > 0) {
      const s = state.sortStack.map((x, i) => escapeHtml(x.col) + (x.dir === "asc" ? "↑" : "↓") + (state.sortStack.length > 1 ? "<sub>" + (i + 1) + "</sub>" : "")).join(", ");
      badges.push('sort=<span class="sort-pill">' + s + '</span> <button type="button" class="ghost small sort-clear" id="sort-clear-btn">Clear sort</button>');
    }
    resultMeta.innerHTML = badges.join(" · ");
    const clearSortBtn = $("sort-clear-btn");
    if (clearSortBtn) clearSortBtn.addEventListener("click", (e) => { e.preventDefault(); clearSort(); });

    if (state.view === "table") {
      if (tableLike) {
        resultBody.innerHTML = renderTable(obj, item);
        wireTableInteractions(obj, item);
      } else {
        resultBody.innerHTML = '<div class="empty">Table view is available when the result has <code>columns</code> + <code>rows</code>. Showing Tree instead.</div>' + (obj ? renderTree(obj) : renderJson(item.text));
      }
      return;
    }
    if (state.view === "tree") {
      resultBody.innerHTML = obj ? renderTree(obj) : renderJson(item.text);
      return;
    }
    // json
    resultBody.innerHTML = renderJson(item.text);
  }

  function getDisplayedRows(obj) {
    if (!isTableLike(obj)) return [];
    return sortRows(obj);
  }

  function wireTableInteractions(obj, item) {
    const table = resultBody.querySelector("table.data");
    if (!table) return;
    const cols = obj.columns || [];
    const rows = getDisplayedRows(obj);

    // Header sorting + menu
    table.querySelectorAll("th[data-col-name]").forEach((th) => {
      th.addEventListener("click", (e) => {
        e.preventDefault();
        const col = th.getAttribute("data-col-name") || "";
        applySortToggle(col, !!e.shiftKey);
      });
      th.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        const col = th.getAttribute("data-col-name") || "";
        showHeaderMenu(e.clientX, e.clientY, col, obj, item);
      });
    });

    // Cell clicks
    table.querySelectorAll("td[data-col-name]").forEach((td) => {
      td.addEventListener("click", (e) => {
        const colName = td.getAttribute("data-col-name") || "";
        const rowIdx = Number(td.getAttribute("data-row-idx"));
        const colIdx = Number(td.getAttribute("data-col-idx"));
        const row = rows[rowIdx];
        const value = Array.isArray(row) ? row[colIdx] : undefined;
        handleCellClick({ e, obj, item, colName, colIdx, rowIdx, row, value, td });
      });
    });
  }

  function cellDisplayValue(v) {
    if (v === null || v === undefined) return "NULL";
    if (typeof v === "string") return v;
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    return JSON.stringify(v);
  }

  function sqlLiteralForValue(v) {
    // For building f= filters. The engine's filter parser takes raw value after op.
    // For strings, we pass as-is (no quotes in command form; it reads to end/token).
    // We must avoid commas (they delimit command fields). If comma present, we can't safely build a simple filter.
    if (v === null || v === undefined) return "null";
    if (typeof v === "number") return String(v);
    if (typeof v === "boolean") return v ? "1" : "0";
    if (typeof v === "string") return v;
    return JSON.stringify(v);
  }

  function canUseInFilterValue(v) {
    if (v === null || v === undefined) return { ok: true, reason: "" };
    if (typeof v === "number" || typeof v === "boolean") return { ok: true, reason: "" };
    if (typeof v === "string") {
      if (v.includes(",")) return { ok: false, reason: "value contains comma (command delimiter)" };
      if (v.includes("\n") || v.includes("\r")) return { ok: false, reason: "value contains newline" };
      return { ok: true, reason: "" };
    }
    return { ok: false, reason: "unsupported value type for filter builder" };
  }

  function parseTableColFromResult(obj, colName) {
    // For join results columns are "table.col". For single table they are "col".
    if (colName.includes(".")) {
      const i = colName.indexOf(".");
      return { table: colName.slice(0, i), col: colName.slice(i + 1) };
    }
    // single table: use obj.table if it's a plain table name
    const t = (obj && typeof obj.table === "string") ? obj.table : "";
    if (t && !t.includes("+")) return { table: t, col: colName };
    return { table: t, col: colName };
  }

  function openTable(tableName) {
    if (!tableName) return;
    runCommand(`t=${tableName},n=16`);
  }

  // ---------- command builder (small, uses engine metadata / check) ----------
  function parseSimpleCmd(cmd) {
    // minimal parser for builder UI only; engine remains authority for execution/validation.
    // We only decompose known key=value pairs to allow stacking edits.
    const out = { t: null, a: null, f: null, n: null, o: null, raw: cmd || "", extras: [] };
    if (!cmd || !cmd.trim()) return out;
    const parts = cmd.trim().split(",");
    parts.forEach((p) => {
      const m = p.match(/^([a-zA-Z_]+)=(.*)$/);
      if (!m) { out.extras.push(p); return; }
      const k = m[1];
      const v = m[2];
      if (k === "t") out.t = v;
      else if (k === "a") out.a = v;
      else if (k === "f") out.f = v;
      else if (k === "n") out.n = v;
      else if (k === "o") out.o = v;
      else out.extras.push(p);
    });
    return out;
  }

  function buildCmd(parts) {
    const segs = [];
    if (parts.t) segs.push("t=" + parts.t);
    if (parts.a && parts.a !== "select") segs.push("a=" + parts.a);
    if (parts.f) segs.push("f=" + parts.f);
    if (parts.n) segs.push("n=" + parts.n);
    if (parts.o) segs.push("o=" + parts.o);
    if (parts.extras && parts.extras.length) segs.push(...parts.extras);
    // special case: no t but action (e.g. a=schema)
    if (!parts.t && parts.a) return "a=" + parts.a;
    return segs.join(",") || "";
  }

  function setBuilder(cmd) {
    state.builderCmd = (cmd || "").trim();
    builderCmdEl.textContent = state.builderCmd;
    builderEl.hidden = !state.builderCmd;
  }

  function updateBuilder(patch) {
    const p = parseSimpleCmd(state.builderCmd || (patch.base || ""));
    if (Object.prototype.hasOwnProperty.call(patch, "t")) p.t = patch.t;
    if (Object.prototype.hasOwnProperty.call(patch, "a")) p.a = patch.a;
    if (Object.prototype.hasOwnProperty.call(patch, "f")) p.f = patch.f;
    if (Object.prototype.hasOwnProperty.call(patch, "n")) p.n = patch.n;
    if (Object.prototype.hasOwnProperty.call(patch, "o")) p.o = patch.o;
    // if setting a table and action was stale describe/rels/check/plan, keep? caller decides
    setBuilder(buildCmd(p));
  }

  function builderFromContext(obj) {
    // seed builder from the current result's table/action when useful
    if (!obj || !obj.ok) return "";
    const action = String(obj.action || "");
    const table = String(obj.table || "");
    if (action === "select" && table) return `t=${table}`;
    if ((action === "describe" || action === "rels") && table) return `t=${table},a=${action}`;
    if (action === "schema") return "a=schema";
    return "";
  }

  function hideActionMenu() {
    actionMenuEl.hidden = true;
    actionMenuEl.textContent = "";
    resultBody.querySelectorAll(".cell-active").forEach((el) => el.classList.remove("cell-active"));
  }

  function showActionMenu(x, y, title, sections) {
    actionMenuEl.textContent = "";
    const t = document.createElement("div");
    t.className = "menu-title";
    t.textContent = title;
    actionMenuEl.appendChild(t);

    let hasAny = false;
    sections.forEach((sec) => {
      if (!sec || !sec.items || sec.items.length === 0) return;
      hasAny = true;
      if (sec.label) {
        const sl = document.createElement("div");
        sl.className = "menu-section";
        sl.textContent = sec.label;
        actionMenuEl.appendChild(sl);
      }
      sec.items.forEach((item) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "menu-item";
        btn.textContent = item.label;
        if (item.hint) {
          const hint = document.createElement("span");
          hint.className = "menu-hint";
          hint.textContent = item.hint;
          btn.appendChild(hint);
        }
        if (item.disabled) {
          btn.disabled = true;
          btn.style.opacity = "0.5";
        }
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          hideActionMenu();
          if (item.onClick) item.onClick();
        });
        actionMenuEl.appendChild(btn);
      });
    });

    if (!hasAny) {
      const empty = document.createElement("div");
      empty.className = "menu-empty";
      empty.textContent = "No actions available.";
      actionMenuEl.appendChild(empty);
    }

    actionMenuEl.hidden = false;
    // position
    const pad = 8;
    actionMenuEl.style.left = "0px";
    actionMenuEl.style.top = "0px";
    const rect = actionMenuEl.getBoundingClientRect();
    let left = x;
    let top = y;
    if (left + rect.width > window.innerWidth - pad) left = Math.max(pad, window.innerWidth - rect.width - pad);
    if (top + rect.height > window.innerHeight - pad) top = Math.max(pad, window.innerHeight - rect.height - pad);
    actionMenuEl.style.left = left + "px";
    actionMenuEl.style.top = top + "px";
  }

  function addFilterToBuilder(baseCmd, table, col, op, value) {
    // engine command supports one f=; we set/replace it (stacking within a single command).
    const p = parseSimpleCmd(baseCmd);
    if (!p.t && table && !p.a) p.t = table;
    // when building from a select context, ensure action is select/default
    if (p.a === "describe" || p.a === "rels" || p.a === "schema") {
      // switch to select on that table for filtering
      p.a = "select";
    }
    p.f = `${table}.${col}${op}${value}`;
    setBuilder(buildCmd(p));
  }

  function showHeaderMenu(x, y, col, obj, item) {
    const sections = [];
    sections.push({
      label: "Sort (view-only)",
      items: [
        { label: "Sort ascending", hint: "replace stack", onClick: () => { state.sortStack = [{ col, dir: "asc" }]; renderSelected(); } },
        { label: "Sort descending", hint: "replace stack", onClick: () => { state.sortStack = [{ col, dir: "desc" }]; renderSelected(); } },
        { label: "Add to sort (asc)", hint: "stack", onClick: () => { const i = state.sortStack.findIndex(s=>s.col===col); if (i<0) state.sortStack.push({col,dir:"asc"}); else state.sortStack[i].dir="asc"; renderSelected(); } },
        { label: "Add to sort (desc)", hint: "stack", onClick: () => { const i = state.sortStack.findIndex(s=>s.col===col); if (i<0) state.sortStack.push({col,dir:"desc"}); else state.sortStack[i].dir="desc"; renderSelected(); } },
        { label: "Clear sort", onClick: () => clearSort() },
      ]
    });
    sections.push({
      label: "Copy",
      items: [
        { label: "Copy column name", onClick: () => copyText(col) },
      ]
    });
    showActionMenu(x, y, `Column: ${col}`, sections);
  }

  function copyText(text) {
    const s = String(text ?? "");
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(s).catch(() => fallbackCopy(s));
    } else {
      fallbackCopy(s);
    }
  }
  function fallbackCopy(s) {
    const ta = document.createElement("textarea");
    ta.value = s;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch (_) {}
    document.body.removeChild(ta);
  }

  function handleCellClick({ e, obj, item, colName, colIdx, rowIdx, row, value, td }) {
    const action = String((obj && obj.action) || "");
    const table = String((obj && obj.table) || "");
    // Schema table name: direct click opens table (requirement).
    if (action === "schema" && colName === "name" && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
      openTable(String(value));
      return;
    }
    // Otherwise show menu
    td.classList.add("cell-active");
    const sections = buildCellMenuSections({ obj, item, colName, colIdx, rowIdx, row, value });
    const title = `${colName} = ${cellDisplayValue(value)}`;
    showActionMenu(e.clientX + 4, e.clientY + 4, title, sections);
  }

  function buildCellMenuSections({ obj, item, colName, colIdx, rowIdx, row, value }) {
    const action = String((obj && obj.action) || "");
    const table = String((obj && obj.table) || "");
    const sections = [];
    const vstr = cellDisplayValue(value);
    const filterOps = getFilterOps(); // engine-derived

    // Common copy actions
    sections.push({
      label: "Copy",
      items: [
        { label: "Copy value", onClick: () => copyText(vstr) },
        { label: "Copy row (JSON)", onClick: () => copyText(JSON.stringify(row)) },
        { label: "Copy command", onClick: () => copyText(item.cmd || "") },
      ]
    });

    // Schema result: table navigation
    if (action === "schema") {
      // if clicked a name column (ctrl-click landed here) or any other cell, offer actions based on the row's name
      const nameIdx = (obj.columns || []).indexOf("name");
      const tableName = (nameIdx >= 0 && Array.isArray(row)) ? String(row[nameIdx]) : (colName === "name" ? String(value) : "");
      if (tableName) {
        sections.push({
          label: "Table (engine action)",
          items: [
            { label: `Open ${tableName}`, hint: `t=${tableName},n=16`, onClick: () => runCommand(`t=${tableName},n=16`) },
            { label: `Describe ${tableName}`, hint: "a=describe", onClick: () => runCommand(`t=${tableName},a=describe`) },
            { label: `Relations ${tableName}`, hint: "a=rels", onClick: () => runCommand(`t=${tableName},a=rels`) },
            { label: `Check ${tableName}`, hint: "a=check", onClick: () => runCommand(`t=${tableName},a=check`) },
          ]
        });
        // join targets from engine metadata
        const joins = getJoinTargetsForTable(tableName);
        if (joins.length > 0) {
          sections.push({
            label: "Join (from engine FK metadata)",
            items: joins.map((j) => ({
              label: `Join ${j.left}+${j.right}`,
              hint: `${j.from_col}→${j.to_col}`,
              onClick: () => { setBuilder(`t=${j.left}+${j.right},n=16`); runCommand(`t=${j.left}+${j.right},n=16`); }
            }))
          });
        }
        sections.push({
          label: "Builder",
          items: [
            { label: `Set builder: t=${tableName}`, onClick: () => setBuilder(`t=${tableName},n=16`) },
          ]
        });
      }
      return sections;
    }

    // Describe result: offer actions on the described column
    if (action === "describe" && table) {
      const nameIdx = (obj.columns || []).indexOf("name");
      const colNameValue = (nameIdx >= 0 && Array.isArray(row)) ? String(row[nameIdx]) : null;
      if (colNameValue) {
        const items = [
          { label: `Select ${table}`, hint: `t=${table}`, onClick: () => runCommand(`t=${table},n=16`) },
          { label: `Describe ${table}`, hint: "a=describe", onClick: () => runCommand(`t=${table},a=describe`) },
          { label: `Relations ${table}`, hint: "a=rels", onClick: () => runCommand(`t=${table},a=rels`) },
        ];
        sections.push({ label: "Table (engine action)", items });
        // Filter builder options for this column (engine filter ops)
        const fItems = buildFilterMenuItems(table, colNameValue, null, filterOps, `t=${table},n=16`);
        if (fItems.length) sections.push({ label: "Filter builder (engine ops)", items: fItems });
        sections.push({
          label: "Builder",
          items: [{ label: `Set builder: t=${table}`, onClick: () => setBuilder(`t=${table},n=16`) }]
        });
      }
      return sections;
    }

    // Rels result: navigation / join
    if (action === "rels") {
      const cols = obj.columns || [];
      const rowObj = {};
      cols.forEach((c, i) => { rowObj[c] = Array.isArray(row) ? row[i] : undefined; });
      const fromTable = rowObj.from_table ? String(rowObj.from_table) : null;
      const toTable = rowObj.to_table ? String(rowObj.to_table) : null;
      const navItems = [];
      if (fromTable) {
        navItems.push({ label: `Open ${fromTable}`, hint: "select", onClick: () => runCommand(`t=${fromTable},n=16`) });
        navItems.push({ label: `Describe ${fromTable}`, onClick: () => runCommand(`t=${fromTable},a=describe`) });
      }
      if (toTable) {
        navItems.push({ label: `Open ${toTable}`, hint: "select", onClick: () => runCommand(`t=${toTable},n=16`) });
        navItems.push({ label: `Describe ${toTable}`, onClick: () => runCommand(`t=${toTable},a=describe`) });
      }
      if (navItems.length) sections.push({ label: "Navigate (engine action)", items: navItems });
      if (fromTable && toTable) {
        const joinCmd = `t=${fromTable}+${toTable},n=16`;
        sections.push({ label: "Join (engine FK metadata)", items: [
          { label: `Join ${fromTable}+${toTable}`, hint: "FK", onClick: () => { setBuilder(joinCmd); runCommand(joinCmd); } },
          { label: `Check join`, hint: "a=check", onClick: () => runCommand(`t=${fromTable}+${toTable},a=check`) },
        ]});
      }
      return sections;
    }

    // Select / other table-like result
    if (table) {
      const tc = parseTableColFromResult(obj, colName);
      const targetTable = tc.table || table;
      const targetCol = tc.col || colName;
      // Actions on the table
      const tableItems = [];
      // If result table is a join (left+right), offer open each side
      if (table.includes("+")) {
        table.split("+").forEach((tname) => {
          const tn = tname.trim();
          if (!tn) return;
          tableItems.push({ label: `Open ${tn}`, hint: "select", onClick: () => runCommand(`t=${tn},n=16`) });
          tableItems.push({ label: `Describe ${tn}`, onClick: () => runCommand(`t=${tn},a=describe`) });
        });
      } else {
        tableItems.push({ label: `Open ${table}`, hint: "select", onClick: () => runCommand(`t=${table},n=16`) });
        tableItems.push({ label: `Describe ${table}`, onClick: () => runCommand(`t=${table},a=describe`) });
        tableItems.push({ label: `Relations ${table}`, onClick: () => runCommand(`t=${table},a=rels`) });
      }
      if (tableItems.length) sections.push({ label: "Table (engine action)", items: tableItems });

      // Filter options (engine filter ops). Only when we have a sensible target table/col.
      if (targetTable && targetCol && !targetTable.includes("+")) {
        // single-table context
        const base = `t=${targetTable},n=16`;
        const fItems = buildFilterMenuItems(targetTable, targetCol, value, filterOps, base);
        if (fItems.length) sections.push({ label: "Filter builder (engine ops)", items: fItems });
      } else if (targetTable && targetCol && targetTable.includes("+")) {
        // join context: use the qualified column's table
        const base = `t=${targetTable},n=16`;
        const colTable = colName.includes(".") ? colName.split(".")[0] : null;
        if (colTable) {
          const fItems = buildFilterMenuItems(colTable, targetCol, value, filterOps, base);
          if (fItems.length) sections.push({ label: "Filter builder (engine ops)", items: fItems });
        }
      }

      // Join options (engine FK metadata) - for single-table select
      if (!table.includes("+")) {
        const joins = getJoinTargetsForTable(table);
        if (joins.length > 0) {
          sections.push({
            label: "Join (from engine FK metadata)",
            items: joins.map((j) => ({
              label: `Join ${j.left}+${j.right}`,
              hint: `${j.from_col}→${j.to_col}`,
              onClick: () => { setBuilder(`t=${j.left}+${j.right},n=16`); runCommand(`t=${j.left}+${j.right},n=16`); }
            }))
          });
        }
      } else {
        // join result: offer joins from each side? (stacking exploration)
        const sides = table.split("+").map(s=>s.trim()).filter(Boolean);
        const seen = new Set();
        const jitems = [];
        sides.forEach((side) => {
          getJoinTargetsForTable(side).forEach((j) => {
            const k = j.left + "+" + j.right;
            if (seen.has(k)) return;
            seen.add(k);
            jitems.push({ label: `Join ${j.left}+${j.right}`, hint: `${j.from_col}→${j.to_col}`, onClick: () => { setBuilder(`t=${j.left}+${j.right},n=16`); runCommand(`t=${j.left}+${j.right},n=16`); } });
          });
        });
        if (jitems.length) sections.push({ label: "Related joins (engine FK metadata)", items: jitems });
      }

      // Builder
      sections.push({
        label: "Builder",
        items: [
          { label: `Set builder from result`, hint: table, onClick: () => setBuilder(builderFromContext(obj) || `t=${table}`) },
          { label: `Check (engine plan)`, onClick: () => runCommand(`t=${table},a=check`) },
        ]
      });
    }

    return sections;
  }

  function buildFilterMenuItems(tableName, colName, value, filterOps, baseCmd) {
    // Use engine-provided filter ops. Show only ops that make sense for the value.
    const items = [];
    const check = canUseInFilterValue(value);
    const val = sqlLiteralForValue(value);
    // Map engine op names to command op tokens (from manual)
    // manual gives op tokens like "~", "~~", "==", "<>", "<", ">"
    for (const opDef of filterOps) {
      const op = opDef.op;
      if (!op) continue;
      const isStrOp = (op === "~" || op === "~~");
      const isNull = value === null || value === undefined;
      // Skip string-only ops for non-strings (null/number/bool) unless null? engine says TEXT only
      if (isStrOp && typeof value !== "string") continue;
      // For null, == and <> make sense per manual ("NULL==NULL true")
      if (isNull && (op === "<" || op === ">")) continue;
      // numeric-ish comparisons for numbers
      if ((op === "<" || op === ">") && typeof value === "string") {
        // allow but it's lexicographic per manual; still valid
      }
      if (!check.ok) {
        items.push({ label: `Filter ${colName} ${op} …`, hint: check.reason, disabled: true });
        continue;
      }
      const label = `Filter ${colName} ${op} ${truncate(String(val), 24)}`;
      items.push({
        label,
        hint: opDef.name || "",
        onClick: () => {
          const base = state.builderCmd || baseCmd || `t=${tableName}`;
          addFilterToBuilder(base, tableName, colName, op, val);
          if (state.builderCmd) runCommand(state.builderCmd);
        }
      });
    }
    // If no filter ops from manual (shouldn't happen), provide nothing rather than inventing.
    return items;
  }

  function truncate(s, n) { return s.length > n ? s.slice(0, n - 1) + "…" : s; }
  // ---------- oracle (sql.js) ----------
  function sqlQuoteIdent(name) {
    return '"' + String(name).replace(/"/g, '""') + '"';
  }

  function normalizeCell(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === "number") {
      if (Object.is(v, -0)) return 0;
      // normalize float formatting differences by round-tripping
      return Number(v);
    }
    if (typeof v === "bigint") return Number(v);
    if (typeof v === "boolean") return v ? 1 : 0;
    if (v instanceof Uint8Array) {
      let hex = "x'";
      for (let i = 0; i < v.length; i++) hex += v[i].toString(16).padStart(2, "0");
      hex += "'";
      return hex;
    }
    if (typeof v === "object" && v && typeof v.valueOf === "function" && v.valueOf() !== v) {
      return normalizeCell(v.valueOf());
    }
    return String(v);
  }

  function normalizeRows(rows) {
    return (rows || []).map((row) => Array.isArray(row) ? row.map(normalizeCell) : [normalizeCell(row)]);
  }

  function sqlExecRows(db, sql) {
    const res = db.exec(sql);
    if (!res || res.length === 0) return { columns: [], rows: [] };
    const last = res[res.length - 1];
    return { columns: last.columns || [], rows: normalizeRows(last.values || []) };
  }

  function parseCmdInt(cmd, key, fallback) {
    const m = cmd.match(new RegExp("(?:^|,)" + key + "=([0-9]+)(?:,|$)"));
    if (!m) return fallback;
    const n = Number(m[1]);
    return Number.isFinite(n) ? n : fallback;
  }

  function parseFilter(cmd) {
    // Conservative parse for oracle mapping only. Supports: f=<table>.<col><op><value>
    // ops: ~~ (contains, case-insensitive), ~ (contains, case-sensitive), ==, <>, <, >
    const m = cmd.match(/(?:^|,)f=([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)(~~|==|<>|<=|>=|~|<|>)([^,]*)(?:,|$)/);
    if (!m) return null;
    return { table: m[1], col: m[2], op: m[3], value: m[4] };
  }

  function sqlStringLiteral(s) {
    return "'" + String(s).replace(/'/g, "''") + "'";
  }

  function filterToSql(f) {
    if (!f) return null;
    const lhs = sqlQuoteIdent(f.table) + "." + sqlQuoteIdent(f.col);
    const v = f.value;
    if (f.op === "~~") return "lower(" + lhs + ") LIKE '%' || lower(" + sqlStringLiteral(v) + ") || '%'";
    if (f.op === "~") return lhs + " LIKE '%' || " + sqlStringLiteral(v) + " || '%'";
    if (f.op === "==") return lhs + " = " + sqlStringLiteral(v);
    if (f.op === "<>") return lhs + " <> " + sqlStringLiteral(v);
    if (f.op === "<") return lhs + " < " + sqlStringLiteral(v);
    if (f.op === ">") return lhs + " > " + sqlStringLiteral(v);
    if (f.op === "<=") return lhs + " <= " + sqlStringLiteral(v);
    if (f.op === ">=") return lhs + " >= " + sqlStringLiteral(v);
    return null;
  }

  function tableColumnsFromOracle(table) {
    if (!sqlJsDb) return null;
    try {
      const rows = sqlExecRows(sqlJsDb, "PRAGMA table_info(" + sqlQuoteIdent(table) + ");").rows;
      // PRAGMA table_info columns: cid,name,type,notnull,dflt_value,pk
      const names = rows.map((r) => String(r[1]));
      return names.length ? names : null;
    } catch (_) {
      return null;
    }
  }

  function resolveJoinFromOracle(left, right) {
    // Conservative: find exactly one FK connecting the two tables.
    if (!sqlJsDb) return null;
    function fksOf(table) {
      try {
        const rows = sqlExecRows(sqlJsDb, "PRAGMA foreign_key_list(" + sqlQuoteIdent(table) + ");").rows;
        // columns: id,seq,table,from,to,on_update,on_delete,match
        return rows.map((r) => ({ fromTable: table, fromCol: String(r[3]), toTable: String(r[2]), toCol: String(r[4]) }));
      } catch (_) {
        return [];
      }
    }
    const candidates = [];
    // FK lives on left table and points to right table: left.fromCol = right.toCol
    fksOf(left).forEach((fk) => {
      if (fk.toTable === right) candidates.push({ leftCol: fk.fromCol, rightCol: fk.toCol, from: left, to: right });
    });
    // FK lives on right table and points to left table: left.toCol = right.fromCol
    fksOf(right).forEach((fk) => {
      if (fk.toTable === left) candidates.push({ leftCol: fk.toCol, rightCol: fk.fromCol, from: right, to: left });
    });
    if (candidates.length !== 1) return null;
    return candidates[0];
  }

  function classifyOracle(cmd, obj) {
    // Conservative demo-harness mapping. This does NOT drive engine dispatch.
    if (!obj || typeof obj !== "object") {
      return { kind: "na", reason: "No structured Rust result to compare." };
    }
    if (obj.ok !== true) {
      return { kind: "na", reason: "Rust result is an error; oracle mapping skipped." };
    }
    const action = String(obj.action || "");
    const table = String(obj.table || "");
    const hasFilter = /(^|,)f=/.test(cmd);
    const limit = parseCmdInt(cmd, "n", 16); // engine default MAX_ROWS=16
    const offset = parseCmdInt(cmd, "o", 0);

    if (action === "schema") {
      return {
        kind: "sql",
        sql: "SELECT name, type, rootpage FROM sqlite_schema\nWHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'\nORDER BY rowid;",
        compare: "projection",
        projectRust: (o) => {
          const cols = o.columns || [];
          const rows = o.rows || [];
          const ni = cols.indexOf("name");
          const ti = cols.indexOf("type");
          const ri = cols.indexOf("rootpage");
          return { columns: ["name", "type", "rootpage"], rows: rows.map((r) => [r[ni], r[ti], r[ri]]) };
        },
        note: "Compares name/type/rootpage projection (engine schema output also includes ncols/sql_present)."
      };
    }

    if (action === "select" && table && !table.includes("+")) {
      const filter = hasFilter ? parseFilter(cmd) : null;
      if (hasFilter && !filter) {
        return { kind: "na", reason: "Filter could not be parsed conservatively by demo oracle harness." };
      }
      const where = filter ? filterToSql(filter) : null;
      if (filter && !where) {
        return { kind: "na", reason: "Filter operator not mapped in demo oracle harness." };
      }
      let sql = "SELECT * FROM " + sqlQuoteIdent(table);
      if (where) sql += "\nWHERE " + where;
      sql += "\nORDER BY rowid LIMIT " + String(limit) + " OFFSET " + String(offset) + ";";
      return {
        kind: "sql",
        sql,
        compare: "table",
        note: "Mapped simple select (deterministic rowid order" + (where ? ", conservative filter mapping" : "") + ", limit/offset applied)."
      };
    }

    if (action === "select" && table && table.includes("+")) {
      const parts = table.split("+");
      if (parts.length !== 2) return { kind: "na", reason: "Only 2-table joins can be mapped." };
      const left = parts[0];
      const right = parts[1];
      let filter = hasFilter ? parseFilter(cmd) : null;
      // Convenience: remap the known demo shorthand filter (t=u+p,f=u.na~~ad) to resolved names.
      if (filter && table === "users+posts" && filter.table === "u" && filter.col === "na") {
        filter = { table: "users", col: "name", op: filter.op, value: filter.value };
      }
      // If the filter references shorthand table names not present in the resolved join, skip (conservative).
      if (hasFilter && filter && filter.table !== left && filter.table !== right) {
        return { kind: "na", reason: "Filter mapping not supported for this command in the demo oracle harness (execution was still done by Rust)." };
      }
      if (hasFilter && !filter) {
        return { kind: "na", reason: "Filter could not be parsed conservatively by demo oracle harness." };
      }
      const where = filter ? filterToSql(filter) : null;
      if (filter && !where) {
        return { kind: "na", reason: "Filter operator not mapped in demo oracle harness." };
      }
      const join = resolveJoinFromOracle(left, right);
      if (!join) {
        return { kind: "na", reason: "Join mapping unavailable (could not resolve a single FK between tables in oracle metadata)." };
      }
      const leftCols = tableColumnsFromOracle(left);
      const rightCols = tableColumnsFromOracle(right);
      if (!leftCols || !rightCols) {
        return { kind: "na", reason: "Join mapping unavailable (could not read table columns from oracle DB)." };
      }
      const selectCols = [];
      leftCols.forEach((c) => selectCols.push(sqlQuoteIdent(left) + "." + sqlQuoteIdent(c) + " AS " + sqlQuoteIdent(left + "." + c)));
      rightCols.forEach((c) => selectCols.push(sqlQuoteIdent(right) + "." + sqlQuoteIdent(c) + " AS " + sqlQuoteIdent(right + "." + c)));
      let sql = "SELECT\n  " + selectCols.join(",\n  ") + "\nFROM " + sqlQuoteIdent(left) +
        " INNER JOIN " + sqlQuoteIdent(right) +
        " ON " + sqlQuoteIdent(left) + "." + sqlQuoteIdent(join.leftCol) + " = " + sqlQuoteIdent(right) + "." + sqlQuoteIdent(join.rightCol);
      if (where) sql += "\nWHERE " + where;
      sql += "\nORDER BY " + sqlQuoteIdent(left) + ".rowid, " + sqlQuoteIdent(right) + ".rowid";
      sql += " LIMIT " + String(limit) + " OFFSET " + String(offset) + ";";
      return {
        kind: "sql",
        sql,
        compare: "table",
        note: "Mapped 2-table join via oracle FK metadata (conservative adapter; deterministic rowid order" + (where ? ", filter" : "") + ", limit/offset applied)."
      };
    }

    if (action === "describe" || action === "rels" || action === "manual" || action === "abi" ||
        action === "hello" || action === "help" || action === "check" || action === "plan" || action === "validate") {
      return { kind: "na", reason: "Action '" + action + "' has no direct SQL oracle equivalent (engine-specific metadata/plan response)." };
    }
    return { kind: "na", reason: "No oracle mapping for this command in the demo harness." };
  }

  function compareResults(rustObj, oracle, mapping) {
    if (mapping.compare === "projection") {
      const projected = mapping.projectRust(rustObj);
      const leftCols = projected.columns;
      const leftRows = normalizeRows(projected.rows);
      const rightCols = oracle.columns;
      const rightRows = oracle.rows;
      const colsOk = JSON.stringify(leftCols) === JSON.stringify(rightCols);
      const rowsOk = JSON.stringify(leftRows) === JSON.stringify(rightRows);
      return { ok: colsOk && rowsOk, leftCols, leftRows, rightCols, rightRows, colsOk, rowsOk };
    }
    // table compare
    const leftCols = rustObj.columns || [];
    const leftRows = normalizeRows(rustObj.rows || []);
    const rightCols = oracle.columns || [];
    const rightRows = oracle.rows || [];
    const colsOk = JSON.stringify(leftCols) === JSON.stringify(rightCols);
    const rowsOk = JSON.stringify(leftRows) === JSON.stringify(rightRows);
    return { ok: colsOk && rowsOk, leftCols, leftRows, rightCols, rightRows, colsOk, rowsOk };
  }

  function renderOracle(entry) {
    if (!entry) {
      oracleSummary.textContent = "Loads sql.js locally and compares supported command mappings.";
      oracleBody.innerHTML = '<div class="empty">Oracle comparison will appear after a command runs.</div>';
      setPill(oracleStatus, sqlJsReady ? "oracle: ready" : "oracle: loading", sqlJsReady ? "ok" : "warn");
      return;
    }
    if (!sqlJsReady || !sqlJsDb) {
      setPill(oracleStatus, "oracle: not ready", "warn");
      oracleSummary.innerHTML = '<span class="na">sql.js oracle not ready.</span> The Rust result is still shown above.';
      oracleBody.innerHTML = '<div class="empty">sql.js could not be loaded. You can still use the Rust wasm demo.</div>';
      return;
    }

    const mapping = classifyOracle(entry.cmd, entry.obj);
    if (mapping.kind !== "sql") {
      setPill(oracleStatus, "oracle: n/a", "warn");
      oracleSummary.innerHTML = '<span class="na">Not comparable.</span> ' + escapeHtml(mapping.reason);
      oracleBody.innerHTML = '<div class="oracle-block"><div class="oracle-label">Reason</div><div class="oracle-kv"><div>' + escapeHtml(mapping.reason) + '</div><div class="muted" style="margin-top:6px">The command was executed by the Rust engine (wasm). Oracle comparison is a separate demo harness.</div></div></div>';
      return;
    }

    try {
      const oracle = sqlExecRows(sqlJsDb, mapping.sql);
      const cmp = compareResults(entry.obj, oracle, mapping);
      setPill(oracleStatus, cmp.ok ? "oracle: match" : "oracle: mismatch", cmp.ok ? "ok" : "err");
      oracleSummary.innerHTML = (cmp.ok
        ? '<span class="match">MATCH</span>'
        : '<span class="mismatch">MISMATCH</span>') +
        ' · ' + escapeHtml(mapping.note);

      let html = '';
      html += '<div class="oracle-block"><div class="oracle-label">Oracle SQL (demo mapping)</div><pre class="oracle-sql">' + escapeHtml(mapping.sql) + '</pre></div>';
      html += '<div class="oracle-block"><div class="oracle-label">Comparison</div><div class="oracle-kv">';
      html += '<div>Columns: ' + (cmp.colsOk ? '<span class="match">match</span>' : '<span class="mismatch">mismatch</span>') + '</div>';
      html += '<div>Rows: ' + (cmp.rowsOk ? '<span class="match">match</span>' : '<span class="mismatch">mismatch</span>') + '</div>';
      html += '<div>Rust rows: <code>' + escapeHtml(String(cmp.leftRows.length)) + '</code> · Oracle rows: <code>' + escapeHtml(String(cmp.rightRows.length)) + '</code></div>';
      html += '</div></div>';

      // Show compact oracle result table for visibility.
      html += '<div class="oracle-block"><div class="oracle-label">Oracle result</div>';
      html += renderTable({ columns: cmp.rightCols, rows: cmp.rightRows }, null);
      html += '</div>';

      if (!cmp.ok) {
        html += '<div class="oracle-block"><div class="oracle-label">Rust projection used</div>';
        html += renderTable({ columns: cmp.leftCols, rows: cmp.leftRows }, { noSort: true });
        html += '</div>';
      }

      oracleBody.innerHTML = html;
    } catch (e) {
      setPill(oracleStatus, "oracle: error", "err");
      oracleSummary.innerHTML = '<span class="mismatch">Oracle error.</span> ' + escapeHtml(String(e.message || e));
      oracleBody.innerHTML = '<div class="oracle-block"><div class="oracle-label">SQL</div><pre class="oracle-sql">' + escapeHtml(mapping.sql) + '</pre></div>' +
        '<div class="oracle-block"><div class="oracle-label">Error</div><div class="oracle-kv mismatch">' + escapeHtml(String(e.message || e)) + '</div></div>';
    }
  }
  // ---------- history ----------
  function addHistory(item) {
    state.history.push(item);
    state.selected = state.history.length - 1;
    // reset to auto view for new result
    state.manualView = false;
    state.view = item.obj ? defaultViewFor(item.obj) : "json";
    state.sortStack = []; // view-level sort reset on new result
    renderHistory();
    renderSelected();
    renderOracle(item);
  }

  function selectHistory(idx) {
    if (idx < 0 || idx >= state.history.length) return;
    state.selected = idx;
    state.manualView = false;
    const item = state.history[idx];
    state.view = item.obj ? defaultViewFor(item.obj) : "json";
    state.sortStack = []; // view-level sort reset on selection change
    renderHistory();
    renderSelected();
    renderOracle(item);
  }

  function renderHistory() {
    historyList.textContent = "";
    state.history.forEach((item, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "hist-item" + (idx === state.selected ? " active" : "") + (item.isErr ? " err" : "");
      btn.textContent = item.cmd;
      btn.title = item.cmd;
      btn.addEventListener("click", () => {
        selectHistory(idx);
        cmdInput.value = item.cmd;
        cmdInput.focus();
      });
      historyList.appendChild(btn);
    });
    historyList.scrollLeft = historyList.scrollWidth;
  }

  // ---------- wasm / exec ----------
  async function initWasm() {
    setPill(wasmStatus, "wasm: loading…", "warn");
    const resp = await fetch(WASM_URL);
    if (!resp.ok) throw new Error(`failed to fetch wasm: ${resp.status}`);
    const bytes = await resp.arrayBuffer();
    const result = await WebAssembly.instantiate(bytes, {});
    wasm = result.instance.exports;
    memory = wasm.memory;
    if (!wasm.lodalite_db_ptr || !wasm.lodalite_exec || !wasm.lodalite_shell_tab) {
      throw new Error("wasm exports missing (build mismatch)");
    }
    setPill(wasmStatus, "wasm: ready", "ok");
  }

  function execCommand(cmd) {
    const trimmed = cmd.trim();
    if (!trimmed) return;
    hideCandidates();
    hideActionMenu();
    if (!dbLoaded) {
      addHistory({ cmd: trimmed, text: "No DB loaded. Load a database first.", obj: null, isErr: true });
      return;
    }

    // Keep Rust shell state in sync then clear it (line taken/submitted).
    syncLineToWasm();
    wasm.lodalite_shell_take_line();

    const n = writeInput(trimmed);
    const rc = wasm.lodalite_exec(n);
    const json = readOutput();
    let pretty = json;
    let obj = null;
    try { obj = JSON.parse(json); pretty = JSON.stringify(obj, null, 2); } catch (_) {}
    const isErr = (rc < 0) || (obj && obj.ok === false);
    addHistory({ cmd: trimmed, text: pretty, obj, isErr });
  }

  function runCommand(cmd) {
    cmdInput.value = cmd;
    runCurrent();
  }

  function runCurrent() {
    const cmd = cmdInput.value;
    const trimmed = cmd.trim();
    if (!trimmed) return;
    if (trimmed === "quit" || trimmed === "exit") {
      addHistory({ cmd: trimmed, text: "bye (browser demo — reload to restart)", obj: null, isErr: false });
      cmdInput.value = "";
      wasm.lodalite_shell_clear();
      return;
    }
    execCommand(trimmed);
    cmdInput.value = "";
    wasm.lodalite_shell_clear();
  }

  // ---------- DB loading ----------
  async function loadDbFromUrl(url, label) {
    showError("");
    setPill(dbStatus, "db: loading…", "warn");
    try {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`failed to fetch DB: ${resp.status}`);
      const bytes = new Uint8Array(await resp.arrayBuffer());
      await loadDbBytes(bytes, label || url);
    } catch (e) {
      dbLoaded = false;
      setPill(dbStatus, "db: error", "err");
      showError(String(e.message || e));
    }
  }

  async function loadDbBytes(bytes, label) {
    try {
      const n = writeDb(bytes);
      const rc = wasm.lodalite_load_db(n);
      if (rc < 0) {
        const msg = readOutput();
        throw new Error(msg);
      }
      dbLoaded = true;
      dbBytes = bytes;
      dbLabel = label;
      setPill(dbStatus, "db: loaded (" + bytes.length + " B)", "ok");
      // Fetch meta summary from Rust shell state.
      wasm.lodalite_shell_meta();
      const metaJson = readOutput();
      let meta = null;
      try { meta = JSON.parse(metaJson); } catch (_) {}
      if (meta && meta.tables) {
        setPill(metaStatus, "tables: " + meta.tables.join(", "), "ok");
      } else {
        setPill(metaStatus, "tables: (loaded)", "ok");
      }

      // Load same bytes into sql.js oracle.
      await loadOracleDb(bytes);

      // Refresh engine-derived metadata (manual/schema) for DB-aware chips and actions.
      refreshDbMeta();

      // Show engine hello on load.
      execCommand("a=hello");
      cmdInput.focus();
    } catch (e) {
      dbLoaded = false;
      setPill(dbStatus, "db: error", "err");
      showError(String(e.message || e));
    }
  }

  async function initOracle() {
    setPill(oracleStatus, "oracle: loading", "warn");
    try {
      const initFn = window.initSqlJs;
      if (typeof initFn !== "function") {
        // sql-wasm.js exposes initSqlJs globally
        throw new Error("sql.js not found (web/vendor/sql-wasm.js)");
      }
      const SQL = await initFn({
        locateFile: (file) => "web/vendor/" + file
      });
      window._SQL = SQL;
      sqlJsReady = true;
      setPill(oracleStatus, "oracle: ready", "ok");
      if (dbBytes) await loadOracleDb(dbBytes);
      // re-render current oracle panel
      renderOracle(state.history[state.selected]);
    } catch (e) {
      sqlJsReady = false;
      setPill(oracleStatus, "oracle: unavailable", "err");
      oracleSummary.innerHTML = '<span class="mismatch">sql.js unavailable.</span> ' + escapeHtml(String(e.message || e));
      oracleBody.innerHTML = '<div class="empty">Oracle comparison unavailable. The Rust wasm demo still works. (Expected local file: <code>web/vendor/sql-wasm.js</code> + <code>sql-wasm.wasm</code>)</div>';
    }
  }

  async function loadOracleDb(bytes) {
    if (!sqlJsReady || !window._SQL) return;
    try {
      if (sqlJsDb) { sqlJsDb.close(); sqlJsDb = null; }
      // sql.js expects a Uint8Array
      sqlJsDb = new window._SQL.Database(bytes);
      setPill(oracleStatus, "oracle: ready", "ok");
    } catch (e) {
      sqlJsDb = null;
      setPill(oracleStatus, "oracle: db error", "err");
      oracleSummary.innerHTML = '<span class="mismatch">sql.js could not open DB.</span> ' + escapeHtml(String(e.message || e));
    }
  }
  // ---------- input / completion (Rust shell logic) ----------
  function onTab(e) {
    e.preventDefault();
    if (!dbLoaded) return;
    // Sync current input to Rust shell, ask Rust for completion.
    syncLineToWasm();
    const n = wasm.lodalite_shell_tab();
    const json = readOutput();
    let r = null;
    try { r = JSON.parse(json); } catch (_) {}
    if (!r) return;
    // Rust decided the new line (replacement applied inside shell state).
    if (typeof r.line === "string") {
      cmdInput.value = r.line;
      cmdInput.selectionStart = cmdInput.selectionEnd = cmdInput.value.length;
    }
    showCandidates(r.candidates || []);
    if (n <= 1) {
      if (!r.candidates || r.candidates.length <= 1) hideCandidates();
    }
  }

  function wireUi() {
    $("run").addEventListener("click", runCurrent);
    $("btn-clear").addEventListener("click", () => {
      state.history = [];
      state.selected = -1;
      state.manualView = false;
      state.sortStack = [];
      renderHistory();
      renderSelected();
      renderOracle(null);
      hideCandidates();
      hideActionMenu();
    });

    $("db-load").addEventListener("click", () => {
      const sel = $("db-select");
      loadDbFromUrl(sel.value, sel.options[sel.selectedIndex].textContent);
    });
    $("db-pick").addEventListener("click", () => $("db-file").click());
    $("db-file").addEventListener("change", async (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      try {
        const bytes = new Uint8Array(await f.arrayBuffer());
        await loadDbBytes(bytes, f.name);
      } catch (err) {
        showError(String(err.message || err));
      }
    });

    cmdInput.addEventListener("keydown", (e) => {
      if (e.key === "Tab") {
        onTab(e);
      } else if (e.key === "Enter") {
        e.preventDefault();
        runCurrent();
      } else if (e.key === "Escape") {
        hideCandidates();
        hideActionMenu();
      }
    });
    cmdInput.addEventListener("input", () => {
      hideCandidates();
    });

    ["table", "tree", "json"].forEach((v) => {
      const btn = $("view-" + v);
      btn.addEventListener("click", () => setView(v, true));
    });

    $("about-toggle").addEventListener("click", () => {
      const p = $("about-panel");
      p.hidden = !p.hidden;
    });

    $("oracle-rerun").addEventListener("click", () => {
      const item = state.history[state.selected];
      if (item) renderOracle(item);
      else renderOracle(null);
    });

    // Builder
    $("builder-run").addEventListener("click", () => {
      if (state.builderCmd) runCommand(state.builderCmd);
    });
    $("builder-use").addEventListener("click", () => {
      if (state.builderCmd) {
        cmdInput.value = state.builderCmd;
        cmdInput.focus();
      }
    });
    $("builder-clear").addEventListener("click", () => setBuilder(""));

    // Action menu dismiss
    document.addEventListener("click", (e) => {
      if (actionMenuEl.hidden) return;
      if (actionMenuEl.contains(e.target)) return;
      hideActionMenu();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") hideActionMenu();
    });
    window.addEventListener("resize", () => hideActionMenu());
    document.addEventListener("scroll", () => hideActionMenu(), true);
  }

  async function main() {
    wireUi();
    setView("table", false);
    renderSelected();
    renderOracle(null);
    renderChips();

    try {
      await initWasm();
    } catch (e) {
      setPill(wasmStatus, "wasm: error", "err");
      showError("WASM failed to load: " + String(e.message || e) + ". Build web/lodalite_sql.wasm (see web/build.sh) and serve over HTTP.");
      return;
    }

    // Start sql.js loading (non-blocking for Rust demo) and load default DB.
    const sqlPromise = initOracle();
    await loadDbFromUrl(DEFAULT_DB, "happy_v0.db");
    await sqlPromise;
    // Refresh oracle for the selected result (hello) once sql.js is ready.
    renderOracle(state.history[state.selected]);
  }

  main();
})();
