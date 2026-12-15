/*
 * db-adapter.js
 *
 * The rest of SQL-Tutor talks to a database ONLY through the methods below.
 * Today they call api/db.php, which talks to MariaDB in XAMPP.
 * Later, a second adapter with the same methods can run a database inside
 * the browser (SQLite via sql.js, or Postgres via PGlite), and the editor,
 * feedback and preview panes will not need to change.
 *
 *   connect(settings)             -> { serverVersion, fileHash }  (fileHash: fingerprint of the PHP file)
 *   listSchemas()                 -> [ "schemaName", ... ]
 *   listTables(schema)            -> [ { name, type: "table" | "view" }, ... ]
 *   getColumns(schema, tables)    -> { tableName: [ { name, type, key, fk: ["table.column", ...] }, ... ], ... }
 *   previewRows(schema, table, n) -> { table, columns, rows, totalRows, orderedBy }
 *   checkStatement(schema, sql)   -> Phase 3
 *   runStatement(schema, sql)     -> one of:
 *       { kind: "rows", statement: "SELECT", columns, rows (first few only), totalRows, totalCapped }
 *       { kind: "insertPreview", statement: "INSERT", table, wouldAdd | null,
 *         changes: { table, columns, rows, total } | null, autoNumbered, note }
 *         (an INSERT is never saved)
 *       { kind: "updatePreview", statement: "UPDATE", table, matchedRows, wouldChange,
 *         noWhere, columns, before, after | null, note }   (an UPDATE is never saved)
 *       { kind: "deletePreview", statement: "DELETE", table, count, noWhere, columns, rows }
 *         (a DELETE is never executed)
 *
 * Every method throws a DbError with a plain-English message when something goes wrong.
 * A DbError with unreachable = true means the page could not reach the PHP file at all.
 *
 * Two ways SQL-Tutor can be opened:
 *   local:  from XAMPP (http://localhost/sql-tutor/) -> api/db.php next to the page
 *   hosted: from the web (GitHub Pages)              -> the student's own
 *           http://localhost/sql-tutor-db.php (a copy of api/db.php in htdocs)
 */

export class DbError extends Error {
  constructor(message, detail = null, code = null) {
    super(message);
    this.name = 'DbError';
    this.detail = detail; // the technical message, shown smaller under the plain one
    this.code = code;     // MariaDB's error number, when MariaDB rejected a statement
  }
}

export function createMariaDbAdapter(apiUrl = 'api/db.php', { hosted = false } = {}) {
  let connection = null;

  async function call(action, payload = {}) {
    let response;
    try {
      response = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, connection, ...payload }),
        // Hosted: tells newer browsers this request goes to this computer (they ask permission once).
        ...(hosted ? { targetAddressSpace: 'loopback' } : {}),
      });
    } catch (err) {
      const unreachable = new DbError(
        hosted
          ? 'SQL-Tutor could not reach XAMPP on this computer. Make sure Apache is started in the ' +
              'XAMPP Control Panel, and that sql-tutor-db.php is in the htdocs folder ' +
              `(opening ${apiUrl} should say "installed correctly").`
          : "The page could not reach SQL-Tutor's server. Make sure Apache is started in the XAMPP " +
              'Control Panel, and that you opened SQL-Tutor through http://localhost/ rather than by ' +
              'double-clicking the file.',
        String(err)
      );
      unreachable.unreachable = true;
      throw unreachable;
    }

    const text = await response.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new DbError(
        "SQL-Tutor's server sent back something unexpected. Make sure Apache is started in XAMPP.",
        text.slice(0, 300)
      );
    }

    if (!data.ok) {
      throw new DbError(data.error || 'Something went wrong.', data.detail || null, data.code || null);
    }
    delete data.ok;
    return data;
  }

  return {
    async connect(settings) {
      connection = settings;
      try {
        const data = await call('connect');
        return { serverVersion: data.serverVersion, fileHash: data.fileHash || null };
      } catch (err) {
        connection = null;
        throw err;
      }
    },

    async listSchemas() {
      return (await call('listSchemas')).schemas;
    },

    async listTables(schema) {
      return (await call('listTables', { schema })).tables;
    },

    async getColumns(schema, tables) {
      return (await call('getColumns', { schema, tables })).columns;
    },

    async previewRows(schema, table, limit = 3) {
      return call('previewRows', { schema, table, limit });
    },

    checkStatement(/* schema, sql */) {
      return Promise.reject(new DbError('This part of SQL-Tutor arrives in Phase 3.'));
    },

    async runStatement(schema, sql) {
      return call('run', { schema, sql });
    },
  };
}
