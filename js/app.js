/*
 * app.js: connects the page to the database adapter.
 *
 * Phase 1: connection form, schema dropdown, Run button.
 * Phase 2: table checkboxes, Columns pane (PK and FK tags), 3-row previews,
 *          tables found in the statement, and INSERT / UPDATE / DELETE
 *          previews. SQL-Tutor never changes the database; students use
 *          MySQL Workbench for that.
 * Phase 3: a real SQL editor (CodeMirror) and plain-English syntax feedback
 *          when typing pauses. If the check finds a problem, Run asks first.
 * Phase 4: checks against the schema (unknown / ambiguous names), join and
 *          INSERT / WHERE class rules with Practice toggles, plain-English
 *          MariaDB errors, and tables from the statement added to the panes.
 * SELECT results are shown in the Feedback pane.
 */
import { createMariaDbAdapter, DbError } from './db-adapter.js';
import { createSqlEditor, parseSql } from './vendor/sqltutor-editor.js';
import { checkStatement } from './syntax-check.js';
import { explainMariaDbError } from './mariadb-errors.js';
import { setUpIntroTopics } from './intro-topics.js';
import { pasteAllowed } from './accommodations.js';

/* ===== INSTRUCTOR SETTING =====
 * false: students can't paste (or drag) text into the SQL editor; they type their SQL.
 *        Text copied inside the editor itself can still be pasted back.
 * true:  everyone may paste.
 * Later, individual students can be allowed to paste (see js/accommodations.js).
 */
const PASTE_ALLOWED = false;

/* ===== INSTRUCTOR SETTING =====
 * true:  the Host, Port, User and Password fields are shown but can't be changed.
 * false: students can edit them (for example, a student whose MariaDB uses port 3307).
 * The values used are the ones written in index.html.
 */
const CONNECTION_LOCKED = false;

/* ===== INSTRUCTOR SETTING =====
 * true:  the "WHERE required" checkbox is shown checked and can't be changed,
 *        so every UPDATE and DELETE must have WHERE.
 * false: students can turn the WHERE rule off.
 */
const WHERE_RULE_LOCKED = true;

/* ===== INSTRUCTOR SETTING =====
 * When SQL-Tutor is opened from the web (GitHub Pages), it reaches MariaDB through
 * this file on the student's own computer: a copy of api/db.php named
 * sql-tutor-db.php in XAMPP's htdocs folder. Opened from XAMPP itself
 * (http://localhost/...), SQL-Tutor uses api/db.php next to the page instead.
 */
const HOSTED_DB_URL = 'http://localhost/sql-tutor-db.php';

// The browser remembers each student's Practice choices under this name.
const SETTINGS_KEY = 'sql-tutor-practice-settings';
// ...and which of columns 1-3 are collapsed, and how wide columns 2 and 3 are.
const SIDEBAR_KEY = 'sql-tutor-sidebar-collapsed';
const TABLES_KEY = 'sql-tutor-tables-collapsed';
const LESSONS_KEY = 'sql-tutor-lessons-collapsed';
const SPLIT_KEY = 'sql-tutor-tables-share';
// ...and the last topic tab used in "Learning SQL by Examples".
const LESSON_TAB_KEY = 'sql-tutor-lesson-tab';

// Opened from the web (e.g. GitHub Pages) rather than from XAMPP on this computer?
const IS_HOSTED =
  location.protocol !== 'file:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const db = IS_HOSTED ? createMariaDbAdapter(HOSTED_DB_URL, { hosted: true }) : createMariaDbAdapter();

const PREVIEW_ROWS = 3;
const PAUSE_MS = 1000; // how long typing must pause before SQL-Tutor looks at the statement
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const RUN_KEYS = IS_MAC ? 'Cmd+Enter' : 'Ctrl+Enter';

const $ = (id) => document.getElementById(id);

const ui = {
  form: $('connection-form'),
  host: $('conn-host'),
  port: $('conn-port'),
  user: $('conn-user'),
  password: $('conn-password'),
  connectButton: $('connect-button'),
  status: $('conn-status'),
  schema: $('schema-select'),
  tableList: $('table-list'),
  columnsRow: $('columns-row'),
  previewList: $('preview-list'),
  previewSource: $('preview-source'),
  tablesContent: $('tables-content'),
  columnsPane: $('columns-pane'),
  splitter: $('splitter'),
  tablesColumn: $('tables-column'),
  lessonsColumn: $('lessons-column'),
  previewPane: $('preview-pane'),
  app: document.querySelector('.app'),
  sidebarToggle: $('sidebar-toggle'),
  statusDot: $('sidebar-status-dot'),
  joinStyle: [...document.querySelectorAll('input[name="join-style"]')],
  insertStyle: [...document.querySelectorAll('input[name="insert-style"]')],
  requireWhere: $('require-where'),
};

const state = {
  connected: false,
  schema: '',
  tables: [],   // [{ name, type }] in the chosen schema
  checked: [],  // table names the student checked, in the order they checked them
  detected: [], // table names found in the statement in the editor
  shownKey: null, // which tables (and tags) the Columns and Preview panes currently show
  paneRequest: 0,
  knownColumns: new Set(), // column names in the schema seen so far (never called "misspelled")
  columnCache: {},         // { lowercase table name: [column names] }, used by the checks
  settings: { joinStyle: 'on', insertStyle: 'columns', requireWhere: true },
};

/*
 * The "workbench" is the SQL editor with its Run button and its Feedback pane
 * (column 4). One set of class rules applies to everything typed there.
 */
function createWorkbench({ editorHost, runButton, feedback }) {
  const wb = { runButton, feedback, pauseTimer: null, runCount: 0 };
  wb.editor = createSqlEditor(editorHost, {
    onChange: () => handleEditorInput(wb),
    onRun: () => handleRun(wb),
    placeholderText: `Type a SELECT, INSERT, UPDATE or DELETE statement here, ending with ; and press ${RUN_KEYS} to run it.`,
    isPasteAllowed: () => pasteAllowed(PASTE_ALLOWED),
    onPasteBlocked: () => handlePasteBlocked(wb),
  });
  runButton.addEventListener('click', () => handleRun(wb));
  runButton.title = `${RUN_KEYS} also runs the statement`;
  return wb;
}

const workbench = createWorkbench({
  editorHost: $('editor'),
  runButton: $('run-button'),
  feedback: $('feedback'),
});

/* ---------- small helpers ---------- */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function sameList(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);
}

function setStatus(text, kind) {
  ui.status.textContent = text;
  ui.status.className = `status status-${kind}`;
  // The dot in the minimized left pane shows the same status.
  ui.statusDot.className = `status-dot status-dot-${kind}`;
  ui.statusDot.title = text;
}

/* ---------- feedback pane ---------- */

function clearFeedback(fb) {
  fb.replaceChildren();
}

/** The student tried to paste: say why it is off. The next typing pause replaces this message. */
function handlePasteBlocked(wb) {
  clearFeedback(wb.feedback);
  showMessage(
    wb.feedback,
    'info',
    'Pasting is turned off in SQL-Tutor. Please type your SQL: typing it yourself is how the syntax sticks.',
    'If you need to paste because of an accommodation, please ask your instructor.',
  );
}

/** kind: "info" | "success" | "warning" | "error" */
function showMessage(fb, kind, text, detail = null) {
  const box = el('div', `message message-${kind}`);
  box.append(el('p', 'message-text', text));
  if (detail) box.append(el('p', 'message-detail', detail));
  fb.append(box);
  return box;
}

function showError(fb, err) {
  if (err instanceof DbError) {
    // When MariaDB rejected a statement, explain its error in plain English,
    // with MariaDB's own message in small print underneath.
    const explained = err.code ? explainMariaDbError(err.code, err.detail) : null;
    showMessage(fb, 'error', explained || err.message, err.detail);
  } else {
    showMessage(fb, 'error', 'Something unexpected went wrong.', String(err));
  }
}

function renderRowsTable(columns, rows) {
  const table = el('table', 'data');
  const headRow = el('tr');
  columns.forEach((name) => headRow.append(el('th', null, name)));
  const thead = el('thead');
  thead.append(headRow);
  table.append(thead);

  const body = el('tbody');
  rows.forEach((row) => {
    const tr = el('tr');
    row.forEach((value) => {
      tr.append(value === null ? el('td', 'null', 'NULL') : el('td', null, String(value)));
    });
    body.append(tr);
  });
  table.append(body);

  const wrapper = el('div', 'table-scroll');
  wrapper.append(table);
  return wrapper;
}

/** A caption, a table of rows, and "showing X of Y" when not all rows are shown. */
function showRows(fb, caption, columns, rows, total) {
  fb.append(el('p', 'result-caption', caption));
  fb.append(renderRowsTable(columns, rows));
  if (total > rows.length) {
    fb.append(el('p', 'result-caption', `Showing the first ${rows.length} of ${total}.`));
  }
}

/* ---------- connecting ---------- */

/**
 * Hosted only: has the browser let this page reach this computer?
 * "prompt" (will ask), "granted", "denied" (the student clicked Block), or "unknown".
 */
async function localAccessPermission() {
  if (!IS_HOSTED || !navigator.permissions) return 'unknown';
  for (const name of ['loopback-network', 'local-network-access', 'local-network']) {
    try {
      return (await navigator.permissions.query({ name })).state;
    } catch {
      // this browser doesn't know that name; try the next one
    }
  }
  return 'unknown';
}

/** A link to the setup page (opens in a new tab). */
function setupLink(text = 'Setup help') {
  const link = el('a', 'setup-link', text);
  link.href = 'setup.html';
  link.target = '_blank';
  link.rel = 'noopener';
  return link;
}

/**
 * Hosted only: is the student's sql-tutor-db.php the same file this site publishes?
 * Compares the fingerprint the student's copy reported with one of the site's copy.
 * When it can't tell (e.g. no internet), it says yes rather than worry the student.
 */
async function dbFileIsCurrent(studentHash) {
  try {
    const response = await fetch('sql-tutor-db.php', { cache: 'no-cache' });
    if (!response.ok) return true;
    const digest = await crypto.subtle.digest('SHA-256', await response.arrayBuffer());
    const siteHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return siteHash === studentHash;
  } catch {
    return true;
  }
}

/** Before the browser's permission prompt: what it is and which button to click. */
function showAllowNote(fb) {
  return showMessage(
    fb,
    'info',
    `Your browser will now ask whether ${location.hostname} may "access other apps and services on ` +
      'this device". This lets SQL-Tutor reach MariaDB in XAMPP on your laptop, and nothing else. ' +
      'Click the button labeled Allow (on the left in Chrome and Firefox, on the right in Edge). ' +
      'In Firefox, first tick "Remember my choice for this site".'
  );
}

/** The student clicked Block: how to undo it. */
function showBlockedHelp(fb) {
  const box = showMessage(
    fb,
    'error',
    'Your browser is blocking SQL-Tutor from reaching XAMPP on this computer, so it cannot connect. ' +
      'To allow it:'
  );
  const steps = el('ol', 'message-steps');
  [
    'Click the icon at the left of the address bar: sliders in Chrome and Firefox, a lock in Edge.',
    'Chrome: under "Apps on device", click "Reset permissions". Edge: under "Apps on device", ' +
      'click "Reset to default". Firefox: next to "Access this device", click the ×.',
    'Reload this page and click Connect again. When the browser asks, click the button labeled Allow.',
  ].forEach((step) => steps.append(el('li', null, step)));
  box.append(steps);
  box.append(setupLink('Setup help (with pictures)'));
}

async function handleConnect(event) {
  const fb = workbench.feedback;
  event.preventDefault();
  ui.connectButton.disabled = true;
  setStatus('Connecting…', 'busy');
  clearFeedback(fb);

  let allowNote = null;
  const permission = await localAccessPermission();
  if (permission === 'denied') {
    setStatus('Not connected', 'off');
    resetSchemaSelect('Connect first');
    showBlockedHelp(fb);
    ui.connectButton.disabled = false;
    return;
  }
  if (permission === 'prompt') allowNote = showAllowNote(fb);

  try {
    const { serverVersion, fileHash } = await db.connect({
      host: ui.host.value.trim(),
      port: Number(ui.port.value) || 3306,
      user: ui.user.value.trim(),
      password: ui.password.value,
    });
    state.connected = true;
    setStatus(`Connected (MariaDB ${serverVersion.split('-')[0]})`, 'on');
    await loadSchemas();
    if (IS_HOSTED && !(await dbFileIsCurrent(fileHash))) {
      const box = showMessage(
        fb,
        'warning',
        'Your sql-tutor-db.php is out of date: SQL-Tutor has been updated since you downloaded it. ' +
          "Download the new one, replace the old one in XAMPP's htdocs folder, and reload this page."
      );
      box.append(setupLink('Setup help: download sql-tutor-db.php'));
    }
  } catch (err) {
    state.connected = false;
    setStatus('Not connected', 'off');
    resetSchemaSelect('Connect first');
    // Clicked Block on the browser's prompt just now? Explain that, not "Apache is stopped".
    if (err.unreachable && (await localAccessPermission()) === 'denied') {
      showBlockedHelp(fb);
    } else {
      showError(fb, err);
      if (IS_HOSTED && err.unreachable) fb.lastElementChild?.append(setupLink());
    }
  } finally {
    allowNote?.remove(); // the prompt has been answered
    ui.connectButton.disabled = false;
  }
}

function resetSchemaSelect(placeholder) {
  ui.schema.replaceChildren(new Option(placeholder, ''));
  ui.schema.disabled = true;
  setSchema('');
}

async function loadSchemas() {
  const fb = workbench.feedback;
  const schemas = await db.listSchemas();
  if (schemas.length === 0) {
    resetSchemaSelect('No schemas found');
    showMessage(fb, 'warning', 'Connected, but there are no course schemas in MariaDB yet.');
    return;
  }
  ui.schema.replaceChildren(new Option('Choose a schema…', ''), ...schemas.map((s) => new Option(s, s)));
  ui.schema.disabled = false;
  setSchema('');
  showMessage(fb, 'success', 'Connected. Now choose a schema on the left.');
}

/* ---------- schema and tables ---------- */

function setSchema(schema) {
  state.schema = schema;
  state.tables = [];
  state.checked = [];
  state.detected = [];
  state.columnCache = {};
  state.knownColumns = new Set();
  renderTableList();
  refreshPanes({ force: true });
}

async function handleSchemaChange() {
  const fb = workbench.feedback;
  clearFeedback(fb);
  setSchema(ui.schema.value);
  if (!state.schema) return;

  try {
    state.tables = await db.listTables(state.schema);
  } catch (err) {
    showError(fb, err);
    return;
  }
  renderTableList();
  state.detected = detectTables(workbench.editor.getValue());
  refreshPanes({ force: true });
  showMessage(fb, 
    'info',
    `You are working in the schema "${state.schema}". Check the tables you want to see, ` +
      'or just start typing. SQL-Tutor will find the tables named in your statement.'
  );
}

function renderTableList() {
  if (!state.schema) {
    ui.tableList.replaceChildren(el('p', 'placeholder', 'Choose a schema to see its tables.'));
    return;
  }
  if (state.tables.length === 0) {
    ui.tableList.replaceChildren(el('p', 'placeholder', 'This schema has no tables.'));
    return;
  }
  const items = state.tables.map(({ name, type }) => {
    const label = el('label', 'table-option');
    const box = el('input');
    box.type = 'checkbox';
    box.value = name;
    box.checked = state.checked.includes(name);
    box.addEventListener('change', () => handleTableToggle(name, box.checked));
    label.append(box, el('span', null, name));
    if (type === 'view') label.append(el('span', 'tag', 'view'));
    return label;
  });
  ui.tableList.replaceChildren(...items);
}

function handleTableToggle(name, isChecked) {
  state.checked = state.checked.filter((n) => n !== name);
  if (isChecked) {
    state.checked.push(name);
    // Checking a table opens "Columns & Preview" if it is collapsed (and that is
    // remembered, just like clicking ▶).
    if (ui.app.classList.contains('tables-collapsed')) setTablesCollapsed(false);
  }
  refreshPanes();
}

/**
 * Find the schema's table names mentioned in a statement, in the order they appear.
 * Comments and quoted strings are ignored.
 */
function detectTables(sql) {
  // Used while the statement can't be read yet (half-typed); otherwise the parser's list is used.
  if (!state.tables.length) return [];
  const byLowerName = new Map(state.tables.map((t) => [t.name.toLowerCase(), t.name]));
  const text = sql
    .replace(/--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"/g, ' ');
  const found = [];
  for (const m of text.matchAll(/`((?:[^`]|``)+)`|([A-Za-z0-9_$]+)/g)) {
    const word = (m[1] !== undefined ? m[1].replace(/``/g, '`') : m[2]).toLowerCase();
    const name = byLowerName.get(word);
    if (name && !found.includes(name)) found.push(name);
  }
  return found;
}

function handleEditorInput(wb) {
  clearTimeout(wb.pauseTimer);
  wb.pauseTimer = setTimeout(() => checkEditor(wb), PAUSE_MS);
}

/* ---------- feedback on the statement ---------- */

function knownNames() {
  return [...state.knownColumns];
}

/**
 * Check the statement in the editor and show the result in the Feedback pane
 * (replacing what was there) and as an underline in the editor.
 * Also updates which tables were found in the statement. Returns the check result.
 */
function checkEditor(wb) {
  clearTimeout(wb.pauseTimer);
  const fb = wb.feedback;
  const editor = wb.editor;
  const text = editor.getValue();
  const check = checkStatement(text, parseSql, {
    knownNames: knownNames(),
    tableNames: state.tables.map((t) => t.name),
    columns: state.columnCache,
    settings: state.settings,
  });

  clearFeedback(fb);
  if (check.status === 'problem') {
    showMessage(fb, 'warning', check.message);
    editor.showProblem(check, 'error');
  } else if (check.status === 'rule') {
    showMessage(fb, 'warning', check.message);
    editor.showProblem(check, 'warning');
  } else if (check.status === 'ok' && check.hint) {
    showMessage(fb, 'warning', check.hint.message);
    editor.showProblem(check.hint, 'warning');
  } else if (check.status === 'ok') {
    showMessage(fb, 'success', `✓ Your statement looks correct. Press Run (${RUN_KEYS}) to try it.`);
    editor.showProblem(null);
  } else {
    editor.showProblem(null);
  }

  // The tables in the statement: the parser's list when it could read it,
  // otherwise any table names found in the text.
  if (state.schema) {
    const byLowerName = new Map(state.tables.map((t) => [t.name.toLowerCase(), t.name]));
    const fromParser = check.status === 'ok' || check.status === 'rule'
      ? check.tables.map((n) => byLowerName.get(n.toLowerCase())).filter(Boolean)
      : [];
    const found = fromParser.length ? [...new Set(fromParser)] : detectTables(text);
    state.detected = found;
    refreshPanes();

    // The checks need the columns of every table in the statement. If some
    // are not loaded yet, load them and check again (unless the student has
    // typed or run something in the meantime).
    const runsBefore = wb.runCount;
    loadColumns(found).then((loaded) => {
      if (loaded && editor.getValue() === text && wb.runCount === runsBefore) checkEditor(wb);
    });
  }
  return check;
}

/** Load the column names of these tables into the cache. Returns true if any were new. */
async function loadColumns(names) {
  const missing = names.filter((n) => !(n.toLowerCase() in state.columnCache));
  if (!missing.length || !state.schema) return false;
  try {
    const columns = await db.getColumns(state.schema, missing);
    for (const name of missing) {
      const cols = (columns[name] || []).map((c) => c.name);
      state.columnCache[name.toLowerCase()] = cols;
      cols.forEach((c) => state.knownColumns.add(c));
    }
    return true;
  } catch {
    return false; // the checks simply skip tables whose columns are unknown
  }
}

/* ---------- Columns and Preview panes ---------- */

/**
 * The tables in the Columns and Preview panes: the checked tables (in the order
 * they were checked), then any other table the statement uses. Those extra
 * tables get a "from your statement" tag; the checkboxes are never changed.
 */
function tablesToShow() {
  const extras = state.detected.filter((n) => !state.checked.includes(n));
  return { names: [...state.checked, ...extras], extras: new Set(extras) };
}

/**
 * Redraw the Columns and Preview panes. Skips the work when the same tables
 * (with the same tags) are already shown, unless force is true.
 */
async function refreshPanes({ force = false } = {}) {
  const fb = workbench.feedback;
  const { names, extras } = tablesToShow();

  ui.previewSource.textContent =
    names.length === 0
      ? ''
      : extras.size === 0
        ? '· tables you checked'
        : state.checked.length === 0
          ? '· tables from your statement'
          : '· tables you checked, plus tables from your statement';

  const key = names.map((n) => (extras.has(n) ? `+${n}` : n)).join('|');
  if (!force && key === state.shownKey) return;
  state.shownKey = key;
  const request = ++state.paneRequest;

  if (names.length === 0) {
    const hint = state.schema
      ? 'Check tables on the left, or type a statement that names a table.'
      : 'Connect and choose a schema to get started.';
    ui.columnsRow.replaceChildren(el('p', 'placeholder', hint));
    ui.previewList.replaceChildren(el('p', 'placeholder', hint));
    return;
  }

  try {
    const [columns, previews] = await Promise.all([
      db.getColumns(state.schema, names),
      Promise.all(names.map((n) => db.previewRows(state.schema, n, PREVIEW_ROWS).catch((error) => ({ error })))),
    ]);
    if (request !== state.paneRequest) return; // a newer refresh has started
    renderColumns(names, columns, extras);
    renderPreviews(names, previews, extras);
  } catch (err) {
    if (request !== state.paneRequest) return;
    state.shownKey = null;
    showError(fb, err);
  }
}

function statementTag() {
  const tag = el('span', 'tag tag-statement', 'from your statement');
  tag.title = 'This table is in your statement but not checked on the left.';
  return tag;
}

function renderColumns(names, columns, extras = new Set()) {
  const blocks = names.map((name) => {
    // Remember the columns for the checks too.
    state.columnCache[name.toLowerCase()] = (columns[name] || []).map((c) => c.name);

    const table = el('table', 'data column-block');
    const thead = el('thead');
    const titleRow = el('tr');
    const title = el('th', 'table-name', name);
    if (extras.has(name)) title.append(statementTag());
    title.colSpan = 2;
    titleRow.append(title);
    const labelRow = el('tr');
    labelRow.append(el('th', null, 'Column name'), el('th', null, 'Data type'));
    thead.append(titleRow, labelRow);
    table.append(thead);

    const body = el('tbody');
    for (const col of columns[name] || []) {
      state.knownColumns.add(col.name);
      const tr = el('tr');
      const nameCell = el('td', null, col.name);
      if (col.key === 'PRI') nameCell.append(el('span', 'tag tag-pk', 'PK'));
      if (col.fk && col.fk.length) {
        const fk = el('span', 'tag tag-fk', 'FK');
        fk.title = col.fk.map((target) => `Foreign key → ${target}`).join('\n');
        nameCell.append(fk);
      }
      tr.append(nameCell, el('td', 'col-type', col.type));
      body.append(tr);
    }
    table.append(body);
    return table;
  });
  ui.columnsRow.replaceChildren(...blocks);
}

function renderPreviews(names, previews, extras = new Set()) {
  const blocks = names.map((name, i) => {
    const p = previews[i];
    const block = el('div', 'preview-table');
    const heading = el('h3', null, name);
    if (extras.has(name)) heading.append(statementTag());
    block.append(heading);

    if (p.error) {
      block.append(el('p', 'preview-note error-text', p.error.message));
      return block;
    }
    heading.append(el('span', 'hint', ` · first ${Math.min(PREVIEW_ROWS, p.totalRows)} of ${plural(p.totalRows, 'row')}`));
    if (p.rows.length === 0) {
      block.append(el('p', 'placeholder', 'This table has no rows.'));
    } else {
      block.append(renderRowsTable(p.columns, p.rows));
    }
    if (p.orderedBy.length === 0) {
      block.append(el('p', 'preview-note', 'This table has no primary key, so which rows count as "first" can change.'));
    }
    return block;
  });
  ui.previewList.replaceChildren(...blocks);
}

/* ---------- running a statement ---------- */

function handleRun(wb) {
  if (wb.runButton.disabled) return; // a statement is already running
  const fb = wb.feedback;

  const sql = wb.editor.getValue().trim();
  const check = checkEditor(wb); // fresh feedback for what is in the editor now

  if (!state.connected) {
    showMessage(fb, 'warning', 'Connect to MariaDB first, using the Connect button on the left.');
    return;
  }
  if (!state.schema) {
    showMessage(fb, 'warning', 'Choose a schema on the left before running a statement.');
    return;
  }
  if (!sql) {
    showMessage(fb, 'warning', 'The editor is empty. Type a statement first.');
    return;
  }

  if (check.status === 'problem' || check.status === 'rule') {
    askRunAnyway(wb, sql, check);
  } else {
    runStatement(wb, sql, { flagged: null });
  }
}

/** The check found a problem or a broken class rule: ask before running. */
function askRunAnyway(wb, sql, check) {
  const fb = wb.feedback;
  const question = check.status === 'rule'
    ? 'Your statement breaks a class rule (see above). Run it anyway?'
    : 'SQL-Tutor found a problem in your statement (see above). Run it anyway?';
  const box = showMessage(fb, 'warning', question);
  const buttons = el('div', 'message-buttons');
  const runAnyway = el('button', 'primary', 'Run anyway');
  const cancel = el('button', null, 'Cancel');
  runAnyway.type = 'button';
  cancel.type = 'button';
  runAnyway.addEventListener('click', () => runStatement(wb, sql, { flagged: check }));
  cancel.addEventListener('click', () => {
    box.remove();
    wb.editor.focus();
  });
  buttons.append(runAnyway, cancel);
  box.append(buttons);
  runAnyway.focus();
}

/** flagged: the check result when the student chose "Run anyway", otherwise null. */
async function runStatement(wb, sql, { flagged }) {
  const fb = wb.feedback;
  clearFeedback(fb);
  if (flagged) showMessage(fb, 'warning', flagged.message); // keep the reason visible above the results
  state.detected = state.detected.length ? state.detected : detectTables(sql);
  refreshPanes();

  wb.runButton.disabled = true;
  wb.runCount++;
  const running = showMessage(fb, 'info', 'Running…');

  try {
    const result = await db.runStatement(state.schema, sql);
    running.remove();

    if (result.kind === 'rows') {
      showSelectResult(fb, result);
    } else if (result.kind === 'deletePreview') {
      showDeletePreview(fb, result);
    } else if (result.kind === 'updatePreview') {
      showUpdatePreview(fb, result);
    } else if (result.kind === 'insertPreview') {
      showInsertPreview(fb, result);
    }
    if (flagged && flagged.status === 'rule') {
      showMessage(fb, 
        'warning',
        'MariaDB accepted this statement, but it breaks a class rule (see above). Fix it before you hand it in.'
      );
    } else if (flagged) {
      showMessage(fb, 
        'info',
        "MariaDB accepted this statement, so SQL-Tutor's checker was wrong this time. You can ignore its warning."
      );
    }
  } catch (err) {
    running.remove();
    showError(fb, err);
  } finally {
    wb.runButton.disabled = false;
  }
}

/**
 * SELECT results: only the first few rows are shown (RESULT_ROWS_SHOWN in
 * api/db.php), with the total count and a pointer to MySQL Workbench.
 */
function showSelectResult(fb, result) {
  const shown = result.rows.length;
  const total = typeof result.totalRows === 'number' ? result.totalRows : shown;
  const totalText = result.totalCapped ? `at least ${total.toLocaleString()} rows` : plural(total, 'row');

  if (total === 0) {
    showMessage(fb, 'success', 'Your statement ran. It returned no rows.');
    showMessage(fb, 'info', 'For your homework, run your statement in MySQL Workbench.');
    return;
  }
  if (total > shown) {
    showMessage(fb, 'success', `Your statement ran. It returned ${totalText}. Here are the first ${shown}:`);
    fb.append(renderRowsTable(result.columns, result.rows));
    const all = result.totalCapped ? 'all the rows' : `all ${plural(total, 'row')}`;
    showMessage(fb, 'info', `To see ${all} (and for your homework), run your statement in MySQL Workbench.`);
    return;
  }
  showMessage(fb, 'success', `Your statement ran. It returned ${totalText}:`);
  fb.append(renderRowsTable(result.columns, result.rows));
  showMessage(fb, 'info', 'For your homework, run your statement in MySQL Workbench.');
}

function showInsertPreview(fb, result) {
  showMessage(fb, 'warning', 'Nothing was added. SQL-Tutor never saves an INSERT. It only shows you what your INSERT would do.');

  if (result.wouldAdd !== null && result.wouldAdd !== undefined) {
    const n = result.wouldAdd;
    showMessage(fb, 'info', `If you ran it in MySQL Workbench, it would add ${plural(n, 'row')} to ${result.table}.`);
    if (result.changes && result.changes.rows.length) {
      const c = result.changes;
      showRows(fb, c.total === 1 ? 'The new row would look like this:' : 'The new rows would look like this:', c.columns, c.rows, c.total);
      if (result.autoNumbered) {
        showMessage(fb, 'info', `${result.table} numbers its rows automatically, so the number you get in MySQL Workbench may be different.`);
      }
    }
  }

  if (result.note) showMessage(fb, 'info', result.note);
  showMessage(fb, 'info', 'To really add rows, run your statement in MySQL Workbench.');
}

function showUpdatePreview(fb, result) {
  showMessage(fb, 'warning', 'Nothing was changed. SQL-Tutor never saves an UPDATE. It only shows you what your UPDATE would do.');

  if (result.matchedRows === 0) {
    showMessage(fb, 'info', `No rows in ${result.table} match your statement, so it would change nothing.`);
  } else {
    if (result.noWhere) {
      showMessage(fb, 
        'error',
        `Your UPDATE has no WHERE, so it would change EVERY row in ${result.table} (${plural(result.matchedRows, 'row')}). ` +
          'Usually you add WHERE to choose which rows to change.'
      );
    }
    let text = `If you ran it in MySQL Workbench, it would apply to ${plural(result.matchedRows, 'row')} in ${result.table}.`;
    const changed = result.wouldChange;
    if (changed !== null && changed !== undefined && changed < result.matchedRows) {
      text +=
        ` Only ${changed} would actually change, because the ` +
        `${result.matchedRows - changed === 1 ? 'other row already has' : 'others already have'} those values.`;
    }
    showMessage(fb, 'info', text);

    showRows(fb, result.after ? 'Right now these rows look like this:' : 'These rows look like this right now:',
      result.columns, result.before, result.matchedRows);
    if (result.after) {
      showRows(fb, 'After your UPDATE they would look like this:', result.columns, result.after, result.matchedRows);
    }
  }

  if (result.note) showMessage(fb, 'info', result.note);
  showMessage(fb, 'info', 'To really change rows, run your statement in MySQL Workbench.');
}

function showDeletePreview(fb, result) {
  showMessage(fb, 'warning', 'Nothing was deleted. SQL-Tutor never deletes rows. It only shows you what your DELETE would do.');

  if (result.count === 0) {
    showMessage(fb, 'info', `No rows in ${result.table} match your statement, so it would delete nothing.`);
  } else {
    if (result.noWhere) {
      showMessage(fb, 
        'error',
        `Your DELETE has no WHERE, so it would delete EVERY row in ${result.table} (${plural(result.count, 'row')}). ` +
          'Usually you add WHERE to choose which rows to delete.'
      );
    }
    showRows(fb, 
      `If you ran it in MySQL Workbench, it would delete ${plural(result.count, 'row')} from ${result.table}:`,
      result.columns,
      result.rows,
      result.count
    );
  }

  showMessage(fb, 'info', 'To really delete rows, run your statement in MySQL Workbench.');
}

/* ---------- wiring ---------- */

ui.form.addEventListener('submit', handleConnect);
ui.schema.addEventListener('change', handleSchemaChange);

// Lock (or unlock) the connection fields.
[ui.host, ui.port, ui.user, ui.password].forEach((field) => {
  field.disabled = CONNECTION_LOCKED;
});

/* ---------- Practice settings (join style, INSERT style, WHERE required) ---------- */

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    if (['on', 'using', 'both'].includes(saved.joinStyle)) state.settings.joinStyle = saved.joinStyle;
    if (saved.insertStyle === 'columns' || saved.insertStyle === 'nocolumns') state.settings.insertStyle = saved.insertStyle;
    if (!WHERE_RULE_LOCKED && typeof saved.requireWhere === 'boolean') state.settings.requireWhere = saved.requireWhere;
  } catch {
    // The browser may not allow saving; the defaults are used.
  }
  if (WHERE_RULE_LOCKED) state.settings.requireWhere = true;

  ui.joinStyle.forEach((r) => { r.checked = r.value === state.settings.joinStyle; });
  ui.insertStyle.forEach((r) => { r.checked = r.value === state.settings.insertStyle; });
  ui.requireWhere.checked = state.settings.requireWhere;
  ui.requireWhere.disabled = WHERE_RULE_LOCKED;
  if (WHERE_RULE_LOCKED) ui.requireWhere.parentElement.title = 'Your instructor has made WHERE required.';
}

function saveSettings() {
  state.settings.joinStyle = (ui.joinStyle.find((r) => r.checked) || {}).value || 'on';
  state.settings.insertStyle = (ui.insertStyle.find((r) => r.checked) || {}).value || 'columns';
  state.settings.requireWhere = WHERE_RULE_LOCKED ? true : ui.requireWhere.checked;
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
  } catch {
    // Not saved; the choice still applies until the page is reloaded.
  }
  if (workbench.editor.getValue().trim()) checkEditor(workbench); // re-check with the new choice
}

[...ui.joinStyle, ...ui.insertStyle, ui.requireWhere].forEach((input) => input.addEventListener('change', saveSettings));
loadSettings();
showMessage(workbench.feedback, 'info', 'Connect and choose a schema on the left to get started.');
setUpIntroTopics($('intro-topics'), $('topics-start-over'));

/* ---------- topic tabs ---------- */
// 1: INTRO / 2: JOIN / 3: AGGREGATING in column 3. The last one used is
// remembered by the browser (1: INTRO the first time).

/** Make a row of tab buttons switch their panels. Returns the select function. */
function setUpTabs(tabs, { storageKey = null } = {}) {
  function select(tab, { focus = false, save = true } = {}) {
    for (const t of tabs) {
      const selected = t === tab;
      t.classList.toggle('active', selected);
      t.setAttribute('aria-selected', String(selected));
      t.tabIndex = selected ? 0 : -1;
      document.getElementById(t.getAttribute('aria-controls')).hidden = !selected;
    }
    if (focus) tab.focus();
    if (storageKey && save) {
      try {
        localStorage.setItem(storageKey, tab.id);
      } catch {
        // Not remembered; the choice still applies until the page is reloaded.
      }
    }
  }

  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => select(tab));
    // Arrow keys move between tabs (Home / End jump to the first / last).
    tab.addEventListener('keydown', (event) => {
      const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      select(tabs[(next + tabs.length) % tabs.length], { focus: true });
    });
  });

  if (storageKey) {
    try {
      const saved = tabs.find((t) => t.id === localStorage.getItem(storageKey));
      if (saved) select(saved, { save: false });
    } catch {
      // The browser may not allow reading; the first tab stays selected.
    }
  }
  return select;
}

setUpTabs([...document.querySelectorAll('.subtab-bar [role="tab"]')], { storageKey: LESSON_TAB_KEY });

/* ---------- minimizing the left pane ---------- */

function setSidebarCollapsed(collapsed, { save = true } = {}) {
  ui.app.classList.toggle('sidebar-collapsed', collapsed);
  const label = collapsed ? 'Show side panel' : 'Hide side panel';
  // ◀ minimizes, ▶ reopens; &#xFE0E; keeps them plain triangles (not emoji) on every computer.
  ui.sidebarToggle.innerHTML = collapsed ? '&#9654;&#xFE0E;' : '&#9664;&#xFE0E;';
  ui.sidebarToggle.title = label;
  ui.sidebarToggle.setAttribute('aria-label', label);
  ui.sidebarToggle.setAttribute('aria-expanded', String(!collapsed));
  if (save) {
    try {
      localStorage.setItem(SIDEBAR_KEY, collapsed ? '1' : '0');
    } catch {
      // Not remembered; it still works until the page is reloaded.
    }
  }
}

ui.sidebarToggle.addEventListener('click', () => {
  setSidebarCollapsed(!ui.app.classList.contains('sidebar-collapsed'));
});

try {
  setSidebarCollapsed(localStorage.getItem(SIDEBAR_KEY) === '1', { save: false });
} catch {
  setSidebarCollapsed(false, { save: false });
}

/* ---------- collapsing columns 2 and 3 ---------- */

/** Make a column's ◀ / ▶ button collapse it, and remember the choice. Returns that function. */
function setUpColumn({ key, title, storageKey }) {
  const toggle = $(`${key}-toggle`);
  function set(collapsed, { save = true } = {}) {
    ui.app.classList.toggle(`${key}-collapsed`, collapsed);
    const label = `${collapsed ? 'Show' : 'Hide'} ${title}`;
    toggle.innerHTML = collapsed ? '&#9654;&#xFE0E;' : '&#9664;&#xFE0E;';
    toggle.title = label;
    toggle.setAttribute('aria-label', label);
    toggle.setAttribute('aria-expanded', String(!collapsed));
    if (save) remember(storageKey, collapsed ? '1' : '0');
  }
  toggle.addEventListener('click', () => set(!ui.app.classList.contains(`${key}-collapsed`)));
  set(recall(storageKey) === '1', { save: false });
  return set;
}

function remember(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Not remembered; it still works until the page is reloaded.
  }
}

function recall(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

const setTablesCollapsed = setUpColumn({ key: 'tables', title: 'Columns & Preview', storageKey: TABLES_KEY });
setUpColumn({ key: 'lessons', title: 'Learning SQL by Examples', storageKey: LESSONS_KEY });

/* ---------- dragging the splitter between columns 2 and 3 ---------- */

/** share: the part of their combined width that "Columns & Preview" gets (0 to 1). */
function setTablesShare(share, { save = true } = {}) {
  const value = Math.min(0.75, Math.max(0.25, share));
  ui.app.style.setProperty('--tables-share', value.toFixed(3));
  ui.splitter.setAttribute('aria-valuenow', String(Math.round(value * 100)));
  if (save) remember(SPLIT_KEY, value.toFixed(3));
}

function tablesShare() {
  return Number(ui.app.style.getPropertyValue('--tables-share')) || 0.5;
}

ui.splitter.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  const left = ui.tablesColumn.getBoundingClientRect().left;
  const total = ui.lessonsColumn.getBoundingClientRect().right - left;
  const move = (e) => setTablesShare((e.clientX - left) / total, { save: false });
  const stop = () => {
    ui.splitter.removeEventListener('pointermove', move);
    ui.splitter.classList.remove('dragging');
    ui.app.classList.remove('resizing');
    remember(SPLIT_KEY, tablesShare().toFixed(3));
  };
  ui.splitter.setPointerCapture(event.pointerId);
  ui.splitter.classList.add('dragging');
  ui.app.classList.add('resizing');
  ui.splitter.addEventListener('pointermove', move);
  ui.splitter.addEventListener('lostpointercapture', stop, { once: true });
});
ui.splitter.addEventListener('dblclick', () => setTablesShare(0.5));
ui.splitter.addEventListener('keydown', (event) => {
  const step = { ArrowLeft: -0.05, ArrowRight: 0.05 }[event.key];
  if (step === undefined) return;
  event.preventDefault();
  setTablesShare(tablesShare() + step);
});
setTablesShare(Number(recall(SPLIT_KEY)) || 0.5, { save: false });

// When the Columns or Preview pane is collapsed, the other one gets the space.
// (Not remembered: both panes start open every time.)
ui.columnsPane.addEventListener('toggle', () => {
  ui.tablesContent.classList.toggle('columns-collapsed', !ui.columnsPane.open);
});
ui.previewPane.addEventListener('toggle', () => {
  ui.tablesContent.classList.toggle('preview-collapsed', !ui.previewPane.open);
});

renderTableList();
refreshPanes({ force: true });
