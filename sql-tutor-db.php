<?php
/*
 * SQL-Tutor API: the only server-side code in SQL-Tutor.
 *
 * The browser sends a JSON request (POST) such as:
 *   { "action": "run", "connection": {host, port, user, password},
 *     "schema": "classicmodels", "sql": "SELECT * FROM customers" }
 * and this file answers with JSON:
 *   { "ok": true, ... }   or   { "ok": false, "error": "...", "detail": "..." }
 *
 * Actions: connect, listSchemas, listTables, getColumns, previewRows, run
 * (check arrives in Phase 3.)
 *
 * Students who open SQL-Tutor from the web (GitHub Pages) use a copy of this
 * file named sql-tutor-db.php in XAMPP's htdocs folder. It answers only the
 * pages listed in ALLOWED_ORIGINS, and only on this same computer.
 *
 * SQL-Tutor NEVER changes the database. INSERT and UPDATE are run inside a
 * transaction and immediately undone; DELETE is turned into a SELECT.
 * SQL-Tutor only shows what the statement would do, and tells the student
 * to use MySQL Workbench to really change data.
 */
declare(strict_types=1);

header('Content-Type: application/json; charset=utf-8');

// Schemas that beginners should never see or use.
const HIDDEN_SCHEMAS = ['information_schema', 'mysql', 'performance_schema', 'sys', 'phpmyadmin'];

// The only statements SQL-Tutor lets students practice.
const ALLOWED_STATEMENTS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];

/* ===== INSTRUCTOR SETTING =====
 * How many rows of a SELECT result are shown in the Feedback pane.
 * SQL-Tutor still counts all the rows, and tells the student to run the
 * statement in MySQL Workbench to see them all (and for homework).
 */
const RESULT_ROWS_SHOWN = 3;

// INSTRUCTOR SETTING: the web pages allowed to use this file. SQL-Tutor's GitHub Pages
// address, plus this computer itself (http://localhost or http://127.0.0.1, any port).
// Every other website is refused.
const ALLOWED_ORIGINS = ['https://sovando.github.io'];

// Counting the rows of a SELECT stops here, so a huge result can't slow SQL-Tutor down.
const MAX_ROWS_COUNTED = 100000;

// How many changed / would-be-deleted rows to show after INSERT, UPDATE, DELETE.
const CHANGED_ROWS_SHOWN = 10;

// An INSERT preview finds new rows by comparing key values before and after, for tables up to this size.
const MAX_ROWS_FOR_NEW_ROW_CHECK = 100000;

// Largest preview a page may ask for.
const MAX_PREVIEW_ROWS = 10;

// A table or column name: `back-quoted` or plain letters, digits, _ and $.
const IDENT = '(`(?:[^`]|``)+`|[A-Za-z0-9_$]+)';

/* ---------- helpers ---------- */

function respond(array $data, int $status = 200): void
{
    http_response_code($status);
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
    exit;
}

function fail(string $message, int $status = 400, ?string $detail = null, ?int $code = null): void
{
    respond(['ok' => false, 'error' => $message, 'detail' => $detail, 'code' => $code], $status);
}

/** Report a MariaDB error, including its error number so the page can explain it in plain English. */
function failSql(string $message, PDOException $e): void
{
    $code = isset($e->errorInfo[1]) ? (int)$e->errorInfo[1] : null;
    fail($message, 422, $e->errorInfo[2] ?? $e->getMessage(), $code);
}

function quoteIdentifier(string $name): string
{
    return '`' . str_replace('`', '``', $name) . '`';
}

function unquoteIdentifier(string $name): string
{
    if (strlen($name) >= 2 && $name[0] === '`' && substr($name, -1) === '`') {
        return str_replace('``', '`', substr($name, 1, -1));
    }
    return $name;
}

function isHiddenSchema(string $schema): bool
{
    return in_array(strtolower($schema), HIDDEN_SCHEMAS, true);
}

function requireSchema(array $input): string
{
    $schema = (string)($input['schema'] ?? '');
    if ($schema === '') {
        fail('Choose a schema on the left first.');
    }
    if (isHiddenSchema($schema)) {
        fail('That schema is a system schema and is not available in SQL-Tutor.', 403);
    }
    return $schema;
}

/**
 * Open a connection to MariaDB. Failures are turned into plain-English messages.
 */
function connect(array $conn, ?string $schema = null): PDO
{
    $host = trim((string)($conn['host'] ?? 'localhost'));
    // "localhost" makes PHP use a socket file instead of the network. On a Mac,
    // PHP may look for that file in the wrong place, so always use the network.
    if ($host === '' || strtolower($host) === 'localhost') {
        $host = '127.0.0.1';
    }
    $port     = (int)($conn['port'] ?? 3306) ?: 3306;
    $user     = (string)($conn['user'] ?? 'root');
    $password = (string)($conn['password'] ?? '');

    try {
        $pdo = new PDO(
            "mysql:host={$host};port={$port};charset=utf8mb4",
            $user,
            $password,
            [
                PDO::ATTR_ERRMODE                => PDO::ERRMODE_EXCEPTION,
                PDO::ATTR_TIMEOUT                => 5,
                PDO::MYSQL_ATTR_MULTI_STATEMENTS => false, // one statement at a time
            ]
        );
    } catch (PDOException $e) {
        $code = (int)$e->getCode();
        if ($code === 1045) {
            fail('MariaDB did not accept that user name and password. With XAMPP the usual user is root with a blank password.', 401, $e->getMessage());
        }
        if ($code === 2002 || $code === 2003 || $code === 2006) {
            fail('Could not reach MariaDB. Open the XAMPP Control Panel and make sure MySQL is started, then try again.', 503, $e->getMessage());
        }
        fail('Could not connect to MariaDB.', 500, $e->getMessage());
    }

    if ($schema !== null && $schema !== '') {
        if (isHiddenSchema($schema)) {
            fail('That schema is a system schema and is not available in SQL-Tutor.', 403);
        }
        try {
            $pdo->exec('USE ' . quoteIdentifier($schema));
        } catch (PDOException $e) {
            fail("The schema \"{$schema}\" was not found. Pick a schema from the list.", 404, $e->getMessage());
        }
    }

    return $pdo;
}

/** Remove leading spaces and comments. */
function stripLeading(string $sql): string
{
    $s = $sql;
    while (true) {
        $s = ltrim($s);
        if (str_starts_with($s, '--') || str_starts_with($s, '#')) {
            $newline = strpos($s, "\n");
            $s = $newline === false ? '' : substr($s, $newline + 1);
        } elseif (str_starts_with($s, '/*')) {
            $end = strpos($s, '*/');
            $s = $end === false ? '' : substr($s, $end + 2);
        } else {
            return $s;
        }
    }
}

/** Return the first keyword of a statement, skipping comments and opening parentheses. */
function firstKeyword(string $sql): string
{
    $s = stripLeading($sql);
    while (str_starts_with($s, '(')) {
        $s = stripLeading(substr($s, 1));
    }
    return preg_match('/^([A-Za-z]+)/', $s, $m) ? strtoupper($m[1]) : '';
}

/**
 * Find the first of $words (e.g. ['WHERE', 'ORDER']) that appears at the top
 * level of $sql: not inside quotes, comments or parentheses.
 * Returns ['word' => 'WHERE', 'pos' => 123] or null.
 */
function findTopLevel(string $sql, array $words, int $from = 0): ?array
{
    $len   = strlen($sql);
    $depth = 0;
    $i     = $from;
    while ($i < $len) {
        $c = $sql[$i];

        // quoted strings and `identifiers`
        if ($c === "'" || $c === '"' || $c === '`') {
            $i++;
            while ($i < $len) {
                if ($c !== '`' && $sql[$i] === '\\') { $i += 2; continue; }
                if ($sql[$i] === $c) {
                    if ($i + 1 < $len && $sql[$i + 1] === $c) { $i += 2; continue; } // doubled quote
                    break;
                }
                $i++;
            }
            $i++;
            continue;
        }
        // comments
        if ($c === '#' || ($c === '-' && substr($sql, $i, 2) === '--')) {
            $nl = strpos($sql, "\n", $i);
            $i = $nl === false ? $len : $nl + 1;
            continue;
        }
        if ($c === '/' && substr($sql, $i, 2) === '/*') {
            $end = strpos($sql, '*/', $i + 2);
            $i = $end === false ? $len : $end + 2;
            continue;
        }
        if ($c === '(') { $depth++; $i++; continue; }
        if ($c === ')') { $depth--; $i++; continue; }

        // a word at the top level
        if ($depth === 0 && ctype_alpha($c) && ($i === 0 || !preg_match('/[A-Za-z0-9_$]/', $sql[$i - 1]))) {
            $j = $i;
            while ($j < $len && preg_match('/[A-Za-z0-9_$]/', $sql[$j])) { $j++; }
            $word = strtoupper(substr($sql, $i, $j - $i));
            if (in_array($word, $words, true)) {
                return ['word' => $word, 'pos' => $i];
            }
            $i = $j;
            continue;
        }
        $i++;
    }
    return null;
}

/** Look up a table in the schema, ignoring upper/lower case. Returns its real name or null. */
function resolveTable(PDO $pdo, string $schema, string $name): ?string
{
    $stmt = $pdo->prepare(
        'SELECT TABLE_NAME FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = ? AND LOWER(TABLE_NAME) = LOWER(?)'
    );
    $stmt->execute([$schema, $name]);
    $found = $stmt->fetchColumn();
    return $found === false ? null : (string)$found;
}

/** The table's primary-key columns, in key order (empty if it has none). */
function primaryKey(PDO $pdo, string $schema, string $table): array
{
    $stmt = $pdo->prepare(
        "SELECT COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY'
          ORDER BY ORDINAL_POSITION"
    );
    $stmt->execute([$schema, $table]);
    return $stmt->fetchAll(PDO::FETCH_COLUMN);
}

/** The table's AUTO_INCREMENT column, or null. */
function autoIncrementColumn(PDO $pdo, string $schema, string $table): ?string
{
    $stmt = $pdo->prepare(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND EXTRA LIKE '%auto_increment%'"
    );
    $stmt->execute([$schema, $table]);
    $col = $stmt->fetchColumn();
    return $col === false ? null : (string)$col;
}

function orderByClause(array $columns): string
{
    return $columns ? ' ORDER BY ' . implode(', ', array_map('quoteIdentifier', $columns)) : '';
}

/**
 * Read a result set into column names and rows.
 * Rows are lists (not name => value) so two columns with the same name,
 * such as customers.id and orders.id, both survive.
 */
function readRows(PDOStatement $stmt, int $max): array
{
    $columns = [];
    for ($i = 0; $i < $stmt->columnCount(); $i++) {
        $meta = $stmt->getColumnMeta($i);
        $columns[] = $meta['name'] ?? 'column ' . ($i + 1);
    }
    $rows = [];
    $truncated = false;
    while (($row = $stmt->fetch(PDO::FETCH_NUM)) !== false) {
        if (count($rows) === $max) {
            $truncated = true;
            break;
        }
        $rows[] = $row;
    }
    return ['columns' => $columns, 'rows' => $rows, 'truncated' => $truncated];
}

/** Fetch rows of $table whose primary key is one of $keys (each key is a list of values). */
function rowsByKeys(PDO $pdo, string $table, array $pk, array $keys): array
{
    if (!$keys) {
        return readRows($pdo->query('SELECT * FROM ' . quoteIdentifier($table) . ' WHERE 1 = 0'), 0);
    }
    $cols = array_map('quoteIdentifier', $pk);
    $one  = count($pk) === 1 ? '?' : '(' . implode(', ', array_fill(0, count($pk), '?')) . ')';
    $left = count($pk) === 1 ? $cols[0] : '(' . implode(', ', $cols) . ')';
    $sql  = 'SELECT * FROM ' . quoteIdentifier($table)
          . " WHERE {$left} IN (" . implode(', ', array_fill(0, count($keys), $one)) . ')'
          . orderByClause($pk);
    $stmt = $pdo->prepare($sql);
    $stmt->execute(array_merge(...$keys));
    return readRows($stmt, CHANGED_ROWS_SHOWN);
}

/* ---------- DELETE: show what would be deleted, never delete ---------- */

function previewDelete(PDO $pdo, string $schema, string $sql): void
{
    $clean = stripLeading($sql);
    if (!preg_match('/^DELETE\s+(?:LOW_PRIORITY\s+)?(?:QUICK\s+)?(?:IGNORE\s+)?FROM\s+' . IDENT . '/i', $clean, $m, PREG_OFFSET_CAPTURE)) {
        fail('SQL-Tutor can only show DELETE statements written like this: DELETE FROM table_name WHERE condition. Nothing was deleted.');
    }
    $table = resolveTable($pdo, $schema, unquoteIdentifier($m[1][0]));
    if ($table === null) {
        fail("There is no table named \"" . unquoteIdentifier($m[1][0]) . "\" in the schema \"{$schema}\". Nothing was deleted.", 404);
    }

    // "DELETE FROM customers WHERE ..." -> "SELECT * FROM customers WHERE ..."
    $rest    = substr($clean, $m[1][1]);
    $noWhere = findTopLevel($rest, ['WHERE']) === null;
    $inner   = 'SELECT * FROM ' . $rest;
    $pk      = primaryKey($pdo, $schema, $table);

    // Read-only transaction: MariaDB itself refuses any change while this runs.
    $pdo->exec('START TRANSACTION READ ONLY');
    try {
        $count  = (int)$pdo->query("SELECT COUNT(*) FROM ({$inner}) AS sqltutor_rows")->fetchColumn();
        $sample = readRows(
            $pdo->query("SELECT * FROM ({$inner}) AS sqltutor_rows" . orderByClause($pk) . ' LIMIT ' . CHANGED_ROWS_SHOWN),
            CHANGED_ROWS_SHOWN
        );
    } catch (PDOException $e) {
        $pdo->exec('ROLLBACK');
        failSql('MariaDB could not understand this DELETE statement. Nothing was deleted.', $e);
    }
    $pdo->exec('ROLLBACK');

    respond([
        'ok'        => true,
        'statement' => 'DELETE',
        'kind'      => 'deletePreview',
        'table'     => $table,
        'count'     => $count,
        'noWhere'   => $noWhere,
        'columns'   => $sample['columns'],
        'rows'      => $sample['rows'],
    ]);
}

/* ---------- UPDATE: show what would change, never save it ---------- */

function tableEngine(PDO $pdo, string $schema, string $table): string
{
    $stmt = $pdo->prepare('SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?');
    $stmt->execute([$schema, $table]);
    return (string)$stmt->fetchColumn();
}

/**
 * An UPDATE is never saved. SQL-Tutor shows the rows it would change as they
 * are now and, when the table can undo changes (InnoDB), as they would look
 * afterwards: it runs the UPDATE inside a transaction and immediately rolls
 * it back. If anything goes wrong, closing the connection also rolls back.
 */
function previewUpdate(PDO $pdo, string $schema, string $sql): void
{
    $clean   = stripLeading($sql);
    $noWhere = findTopLevel($clean, ['WHERE']) === null;

    $set = findTopLevel($clean, ['SET']);
    if ($set === null) {
        fail('This UPDATE has no SET. An UPDATE looks like this: UPDATE table_name SET column = value WHERE condition. Nothing was changed.');
    }
    if (!preg_match(
        '/^UPDATE\s+(?:LOW_PRIORITY\s+)?(?:IGNORE\s+)?' . IDENT . '(?:\s+(?:AS\s+)?' . IDENT . ')?\s*$/i',
        substr($clean, 0, $set['pos']),
        $m
    )) {
        fail('SQL-Tutor can only show UPDATE statements that change one table, written like this: UPDATE table_name SET column = value WHERE condition. Nothing was changed.');
    }
    $table = resolveTable($pdo, $schema, unquoteIdentifier($m[1]));
    if ($table === null) {
        fail("There is no table named \"" . unquoteIdentifier($m[1]) . "\" in the schema \"{$schema}\". Nothing was changed.", 404);
    }

    $alias  = isset($m[2]) && $m[2] !== '' ? ' AS ' . quoteIdentifier(unquoteIdentifier($m[2])) : '';
    $tailAt = findTopLevel($clean, ['WHERE', 'ORDER', 'LIMIT'], $set['pos'] + 3);
    $tail   = $tailAt === null ? '' : substr($clean, $tailAt['pos']);
    $inner  = 'SELECT * FROM ' . quoteIdentifier($table) . $alias . ' ' . $tail;
    $pk     = primaryKey($pdo, $schema, $table);
    $engine = tableEngine($pdo, $schema, $table);
    $canUndo = strcasecmp($engine, 'InnoDB') === 0;

    // The rows the UPDATE would touch, as they are now.
    try {
        $matched = (int)$pdo->query("SELECT COUNT(*) FROM ({$inner}) AS sqltutor_rows")->fetchColumn();
        if ($pk) {
            $keys = $pdo->query(
                'SELECT ' . implode(', ', array_map('quoteIdentifier', $pk))
                . " FROM ({$inner}) AS sqltutor_rows" . orderByClause($pk) . ' LIMIT ' . CHANGED_ROWS_SHOWN
            )->fetchAll(PDO::FETCH_NUM);
            $before = rowsByKeys($pdo, $table, $pk, $keys);
        } else {
            $keys = [];
            $before = readRows($pdo->query("SELECT * FROM ({$inner}) AS sqltutor_rows LIMIT " . CHANGED_ROWS_SHOWN), CHANGED_ROWS_SHOWN);
        }
    } catch (PDOException $e) {
        failSql('MariaDB could not understand this UPDATE statement. Nothing was changed.', $e);
    }

    $wouldChange = null;
    $after = null;
    $note  = null;

    if (!$canUndo) {
        $note = "The table {$table} uses the {$engine} storage engine, which cannot undo changes, so SQL-Tutor did not try your UPDATE at all. The rows above are how they look now.";
    } else {
        $pdo->beginTransaction();
        try {
            $wouldChange = $pdo->exec($sql);
            if ($pk) {
                $after = rowsByKeys($pdo, $table, $pk, $keys);
            } else {
                $note = "The table {$table} has no primary key, so SQL-Tutor can't show how the rows would look afterwards.";
            }
        } catch (PDOException $e) {
            $pdo->rollBack();
            failSql('MariaDB could not run this UPDATE. Nothing was changed.', $e);
        }
        $pdo->rollBack(); // undo the UPDATE: nothing is saved
    }

    respond([
        'ok'          => true,
        'statement'   => 'UPDATE',
        'kind'        => 'updatePreview',
        'table'       => $table,
        'matchedRows' => $matched,
        'wouldChange' => $wouldChange,
        'noWhere'     => $noWhere,
        'columns'     => $before['columns'],
        'before'      => $before['rows'],
        'after'       => $after === null ? null : $after['rows'],
        'note'        => $note,
    ]);
}

/* ---------- INSERT: show the new row(s), never save them ---------- */

/** All primary-key values of a table, each as a list. */
function allKeys(PDO $pdo, string $table, array $pk): array
{
    return $pdo->query(
        'SELECT ' . implode(', ', array_map('quoteIdentifier', $pk)) . ' FROM ' . quoteIdentifier($table) . orderByClause($pk)
    )->fetchAll(PDO::FETCH_NUM);
}

/**
 * An INSERT is never saved. SQL-Tutor runs it inside a transaction, reads the
 * new rows (found by comparing key values before and after), and immediately
 * rolls it back. Tables that cannot undo changes are never touched.
 */
function previewInsert(PDO $pdo, string $schema, string $sql): void
{
    $clean = stripLeading($sql);
    if (findTopLevel($clean, ['DUPLICATE']) !== null) {
        fail('SQL-Tutor does not run INSERT ... ON DUPLICATE KEY UPDATE, because it can change rows that already exist. Nothing was added.');
    }
    if (!preg_match('/^INSERT\s+(?:(?:LOW_PRIORITY|DELAYED|HIGH_PRIORITY)\s+)?(?:IGNORE\s+)?(?:INTO\s+)?' . IDENT . '/i', $clean, $m)) {
        fail('SQL-Tutor can only show INSERT statements written like this: INSERT INTO table_name (column1, column2) VALUES (value1, value2). Nothing was added.');
    }
    $table = resolveTable($pdo, $schema, unquoteIdentifier($m[1]));
    if ($table === null) {
        fail("There is no table named \"" . unquoteIdentifier($m[1]) . "\" in the schema \"{$schema}\". Nothing was added.", 404);
    }

    $engine = tableEngine($pdo, $schema, $table);
    if (strcasecmp($engine, 'InnoDB') !== 0) {
        respond([
            'ok'        => true,
            'statement' => 'INSERT',
            'kind'      => 'insertPreview',
            'table'     => $table,
            'wouldAdd'  => null,
            'changes'   => null,
            'autoNumbered' => false,
            'note'      => "The table {$table} uses the {$engine} storage engine, which cannot undo changes, so SQL-Tutor did not try your INSERT at all.",
        ]);
    }

    $pk   = primaryKey($pdo, $schema, $table);
    $auto = autoIncrementColumn($pdo, $schema, $table);

    // Note every key value before the INSERT; the new keys afterwards are the new rows.
    $keysBefore = null;
    if ($pk) {
        $count = (int)$pdo->query('SELECT COUNT(*) FROM ' . quoteIdentifier($table))->fetchColumn();
        if ($count <= MAX_ROWS_FOR_NEW_ROW_CHECK) {
            $keysBefore = [];
            foreach (allKeys($pdo, $table, $pk) as $key) {
                $keysBefore[json_encode($key)] = true;
            }
        }
    }

    $changes = null;
    $note    = null;

    $pdo->beginTransaction();
    try {
        $added   = $pdo->exec($sql);
        $firstId = (int)$pdo->lastInsertId(); // must be read right after the INSERT

        $newKeys = null;
        if ($added > 0 && $keysBefore !== null) {
            $newKeys = array_values(array_filter(
                allKeys($pdo, $table, $pk),
                fn($key) => !isset($keysBefore[json_encode($key)])
            ));
        } elseif ($added > 0 && $pk && $firstId > 0 && $pk === [$auto]) {
            // Very large table: fall back to MariaDB's LAST_INSERT_ID().
            $newKeys = [];
            for ($id = $firstId; $id < $firstId + $added; $id++) {
                $newKeys[] = [$id];
            }
        }

        if ($newKeys) {
            $rows = rowsByKeys($pdo, $table, $pk, array_slice($newKeys, 0, CHANGED_ROWS_SHOWN));
            $changes = ['table' => $table, 'columns' => $rows['columns'], 'rows' => $rows['rows'], 'total' => count($newKeys)];
        } elseif ($added > 0 && !$pk) {
            $note = "The table {$table} has no primary key, so SQL-Tutor can't pick out the new row to show you.";
        } elseif ($added > 0) {
            $note = "The table {$table} is too large for SQL-Tutor to pick out the new row to show you.";
        }
    } catch (PDOException $e) {
        $pdo->rollBack();
        failSql('MariaDB could not run this INSERT. Nothing was added.', $e);
    }
    $pdo->rollBack(); // undo the INSERT: nothing is saved

    respond([
        'ok'           => true,
        'statement'    => 'INSERT',
        'kind'         => 'insertPreview',
        'table'        => $table,
        'wouldAdd'     => $added,
        'changes'      => $changes,
        'autoNumbered' => $auto !== null,
        'note'         => $note,
    ]);
}

/* ---------- request handling ---------- */

/** Is this web page allowed to use this file? (See ALLOWED_ORIGINS.) */
function isAllowedOrigin(string $origin): bool
{
    if (in_array($origin, ALLOWED_ORIGINS, true)) {
        return true;
    }
    $parts = parse_url($origin);
    return is_array($parts)
        && ($parts['scheme'] ?? '') === 'http'
        && in_array($parts['host'] ?? '', ['localhost', '127.0.0.1', '[::1]'], true);
}

$method = $_SERVER['REQUEST_METHOD'] ?? '';
$origin = $_SERVER['HTTP_ORIGIN'] ?? '';   // the web page that sent the request ('' when typed into the address bar)
$originAllowed = $origin === '' || isAllowedOrigin($origin);

// Let an allowed page on another address (GitHub Pages) read the answers (CORS).
if ($origin !== '' && $originAllowed) {
    header('Access-Control-Allow-Origin: ' . $origin);
    header('Vary: Origin');
    header('Access-Control-Allow-Methods: POST, OPTIONS');
    header('Access-Control-Allow-Headers: Content-Type');
    header('Access-Control-Allow-Private-Network: true'); // for browsers that still ask the older way
    header('Access-Control-Max-Age: 600');
}

// SQL-Tutor only answers requests made from this same computer.
$remote = $_SERVER['REMOTE_ADDR'] ?? '';
if (!in_array($remote, ['127.0.0.1', '::1'], true)) {
    fail('SQL-Tutor only accepts requests from this computer.', 403);
}

// The browser's "may I?" request (CORS preflight) before the real one.
if ($method === 'OPTIONS') {
    http_response_code($originAllowed ? 204 : 403);
    exit;
}

if (!$originAllowed) {
    fail('SQL-Tutor only answers its own pages. This page is not allowed: ' . $origin, 403);
}

// Opened directly in the browser: show that the file is in place.
if ($method === 'GET' && $origin === '') {
    header('Content-Type: text/plain; charset=utf-8');
    echo "SQL-Tutor's database file is installed correctly and Apache is running.\n";
    echo "Now open SQL-Tutor in your browser and click Connect.\n";
    exit;
}

if ($method !== 'POST') {
    fail('This address is used by the SQL-Tutor page. Open SQL-Tutor in your browser instead.', 405);
}

// SQL-Tutor always sends JSON. Requiring it makes browsers check with this file first
// (see OPTIONS above), so no other website can slip a request through.
if (stripos($_SERVER['CONTENT_TYPE'] ?? '', 'application/json') !== 0) {
    fail('SQL-Tutor only accepts requests from its own page.', 415);
}

$input = json_decode(file_get_contents('php://input') ?: '', true);
if (!is_array($input)) {
    fail('The request was not valid JSON.');
}

$action     = (string)($input['action'] ?? '');
$connection = is_array($input['connection'] ?? null) ? $input['connection'] : [];

switch ($action) {

    case 'connect':
        $pdo = connect($connection);
        respond([
            'ok'            => true,
            'serverVersion' => (string)$pdo->query('SELECT VERSION()')->fetchColumn(),
            // Fingerprint of this file. The hosted page compares it with the sql-tutor-db.php
            // it publishes, to tell students when their copy is out of date.
            'fileHash'      => hash_file('sha256', __FILE__),
        ]);

    case 'listSchemas':
        $pdo = connect($connection);
        $all = $pdo->query('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME')
                   ->fetchAll(PDO::FETCH_COLUMN);
        $visible = array_values(array_filter($all, fn($s) => !isHiddenSchema((string)$s)));
        respond(['ok' => true, 'schemas' => $visible]);

    case 'listTables':
        $schema = requireSchema($input);
        $pdo = connect($connection);
        $stmt = $pdo->prepare(
            'SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES
              WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME'
        );
        $stmt->execute([$schema]);
        $tables = array_map(
            fn($r) => ['name' => $r['TABLE_NAME'], 'type' => $r['TABLE_TYPE'] === 'VIEW' ? 'view' : 'table'],
            $stmt->fetchAll(PDO::FETCH_ASSOC)
        );
        respond(['ok' => true, 'tables' => $tables]);

    case 'getColumns':
        $schema = requireSchema($input);
        $tables = array_values(array_filter(array_map('strval', (array)($input['tables'] ?? []))));
        $result = [];
        if ($tables) {
            $pdo = connect($connection);
            $stmt = $pdo->prepare(
                'SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, COLUMN_KEY FROM information_schema.COLUMNS
                  WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (' . implode(',', array_fill(0, count($tables), '?')) . ')
                  ORDER BY TABLE_NAME, ORDINAL_POSITION'
            );
            $stmt->execute(array_merge([$schema], $tables));
            $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);

            // Foreign keys: which table.column each column points to.
            $fkStmt = $pdo->prepare(
                'SELECT TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
                   FROM information_schema.KEY_COLUMN_USAGE
                  WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL
                    AND TABLE_NAME IN (' . implode(',', array_fill(0, count($tables), '?')) . ')'
            );
            $fkStmt->execute(array_merge([$schema], $tables));
            $fks = [];
            foreach ($fkStmt->fetchAll(PDO::FETCH_ASSOC) as $f) {
                $prefix = $f['REFERENCED_TABLE_SCHEMA'] === $schema ? '' : $f['REFERENCED_TABLE_SCHEMA'] . '.';
                $fks[$f['TABLE_NAME']][$f['COLUMN_NAME']][] = $prefix . $f['REFERENCED_TABLE_NAME'] . '.' . $f['REFERENCED_COLUMN_NAME'];
            }

            foreach ($rows as $r) {
                $result[$r['TABLE_NAME']][] = [
                    'name' => $r['COLUMN_NAME'],
                    'type' => $r['COLUMN_TYPE'],
                    'key'  => $r['COLUMN_KEY'], // PRI, UNI, MUL or ''
                    'fk'   => $fks[$r['TABLE_NAME']][$r['COLUMN_NAME']] ?? [], // e.g. ["customers.customer_id"]
                ];
            }
        }
        respond(['ok' => true, 'columns' => (object)$result]);

    case 'previewRows':
        $schema = requireSchema($input);
        $limit  = max(1, min(MAX_PREVIEW_ROWS, (int)($input['limit'] ?? 3)));
        $pdo    = connect($connection, $schema);
        $table  = resolveTable($pdo, $schema, (string)($input['table'] ?? ''));
        if ($table === null) {
            fail("There is no table with that name in the schema \"{$schema}\".", 404);
        }
        $pk    = primaryKey($pdo, $schema, $table);
        $total = (int)$pdo->query('SELECT COUNT(*) FROM ' . quoteIdentifier($table))->fetchColumn();
        $rows  = readRows(
            $pdo->query('SELECT * FROM ' . quoteIdentifier($table) . orderByClause($pk) . " LIMIT {$limit}"),
            $limit
        );
        respond([
            'ok'        => true,
            'table'     => $table,
            'columns'   => $rows['columns'],
            'rows'      => $rows['rows'],
            'totalRows' => $total,
            'orderedBy' => $pk,
        ]);

    case 'run':
        $schema = requireSchema($input);
        $sql    = trim((string)($input['sql'] ?? ''));

        if ($sql === '') {
            fail('The editor is empty. Type a statement first.');
        }

        $keyword = firstKeyword($sql);
        if (!in_array($keyword, ALLOWED_STATEMENTS, true)) {
            $starts = $keyword === '' ? '' : " This statement starts with {$keyword}.";
            fail("SQL-Tutor only practices SELECT, INSERT, UPDATE and DELETE statements.{$starts}");
        }

        // A single semicolon at the very end is fine; drop it.
        $sql = rtrim(preg_replace('/;\s*$/', '', $sql));

        $pdo = connect($connection, $schema);

        if ($keyword === 'DELETE') {
            previewDelete($pdo, $schema, $sql);
        }
        if ($keyword === 'UPDATE') {
            previewUpdate($pdo, $schema, $sql);
        }
        if ($keyword === 'INSERT') {
            previewInsert($pdo, $schema, $sql);
        }

        // SELECT
        try {
            $stmt = $pdo->query($sql);
        } catch (PDOException $e) {
            // The page translates MariaDB's error number into plain English (js/mariadb-errors.js).
            failSql('MariaDB could not run this statement.', $e);
        }
        // Send only the first few rows, but count them all.
        $result = readRows($stmt, RESULT_ROWS_SHOWN);
        $total = count($result['rows']);
        if ($result['truncated']) {
            $total++; // the row that showed there were more
            while ($total < MAX_ROWS_COUNTED && $stmt->fetch(PDO::FETCH_NUM) !== false) {
                $total++;
            }
        }
        respond([
            'ok'          => true,
            'statement'   => 'SELECT',
            'kind'        => 'rows',
            'columns'     => $result['columns'],
            'rows'        => $result['rows'],
            'totalRows'   => $total,
            'totalCapped' => $total >= MAX_ROWS_COUNTED, // "at least" this many
        ]);

    default:
        fail("Unknown action \"{$action}\".");
}
