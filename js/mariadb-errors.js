/*
 * mariadb-errors.js: plain-English explanations of MariaDB's most common errors.
 *
 *   explainMariaDbError(code, detail) -> a beginner-friendly sentence, or null
 *
 * code    MariaDB's error number (e.g. 1054)
 * detail  MariaDB's own message, used to pick out names and values
 *
 * The page shows the explanation first and MariaDB's own message below it in
 * small print, so students also learn to read the real messages.
 */

/** The first 'quoted' piece of MariaDB's message, if any. */
function quoted(detail, index = 0) {
  const parts = [...String(detail || '').matchAll(/'([^']*)'/g)].map((m) => m[1]);
  return parts[index] ?? null;
}

/** The first `back-quoted` name in MariaDB's message, if any. */
function backQuoted(detail, index = 0) {
  const parts = [...String(detail || '').matchAll(/`([^`]*)`/g)].map((m) => m[1]);
  return parts[index] ?? null;
}

const EXPLAIN = {
  // Unknown column 'citty' in 'field list'
  1054: (d) => {
    const name = quoted(d) || 'that column';
    return `MariaDB can't find a column named ${name}. Check its spelling against the Columns pane, ` +
      'and check the table name or alias in front of it (for example c.name).';
  },

  // Table 'shop.custmers' doesn't exist
  1146: (d) => {
    const full = quoted(d) || '';
    const name = full.includes('.') ? full.split('.').pop() : full || 'that table';
    return `There is no table named ${name} in this schema. Check its spelling against the table list on the left.`;
  },

  // Column 'id' in field list is ambiguous
  1052: (d) => {
    const name = quoted(d) || 'that column';
    return `More than one table in your statement has a column called ${name}. ` +
      `Put the table name or alias in front of it (for example c.${name}) so MariaDB knows which one you mean.`;
  },

  // You have an error in your SQL syntax; ... near 'FORM customers' at line 1
  1064: (d) => {
    const near = quoted(d, 0);
    const line = (String(d || '').match(/at line (\d+)/) || [])[1];
    const where = line ? ` on line ${line}` : '';
    return near
      ? `MariaDB couldn't read your statement just before "${near}"${where}. Look there for a misspelled keyword, a missing comma, or a missing quote.`
      : `MariaDB couldn't read your statement${where}. Look for a misspelled keyword, a missing comma, or a missing quote.`;
  },

  // Column count doesn't match value count at row 1
  1136: () =>
    'The number of values does not match the number of columns. Each column in your list ' +
    '(or every column of the table, if you gave no list) needs exactly one value.',

  // Column 'name' cannot be null
  1048: (d) => `${quoted(d) || 'That column'} must have a value. It can't be left empty (NULL).`,

  // Field 'name' doesn't have a default value
  1364: (d) => {
    const name = quoted(d) || 'A column';
    return `${name} needs a value, and it has no default. Add ${name} to your column list and give it a value.`;
  },

  // Duplicate entry '5' for key 'PRIMARY'
  1062: (d) => {
    const value = quoted(d, 0);
    const key = quoted(d, 1);
    const what = key === 'PRIMARY' ? 'the primary key' : key ? `the unique key ${key}` : 'a unique column';
    return `A row with ${value !== null ? `the value ${value}` : 'that value'} already exists, and ${what} doesn't allow duplicates. Use a different value.`;
  },

  // Cannot add or update a child row: a foreign key constraint fails (... FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`))
  1452: (d) => {
    const names = [...String(d || '').matchAll(/FOREIGN KEY \(`([^`]+)`\) REFERENCES `([^`]+)` \(`([^`]+)`\)/g)][0];
    return names
      ? `The value you gave for ${names[1]} must match an existing ${names[3]} in the ${names[2]} table, and there is no such row there.`
      : 'A value you gave must match an existing row in another table (a foreign key), and there is no such row there.';
  },

  // Cannot delete or update a parent row: a foreign key constraint fails
  1451: () =>
    'Rows in another table point to this row (through a foreign key), so it cannot be changed or deleted while they exist.',

  // Incorrect integer value: 'abc' for column `shop`.`orders`.`qty` at row 1
  1366: (d) => {
    const value = quoted(d);
    const parts = [...String(d || '').matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    const column = parts.length ? parts[parts.length - 1] : quoted(d, 1) || 'that column';
    return `${value !== null ? `'${value}'` : 'That value'} is the wrong kind of value for ${column}. ` +
      'Check the column\'s data type in the Columns pane (for example, int needs a whole number).';
  },

  // Incorrect date value: '2024-13-01' for column ...
  1292: (d) => {
    const value = quoted(d);
    return `${value !== null ? `'${value}'` : 'That value'} is not a valid value here. ` +
      "Dates are written in quotes as 'YYYY-MM-DD', for example '2024-03-15'.";
  },

  // Data too long for column 'name' at row 1
  1406: (d) => {
    const name = quoted(d) || 'that column';
    return `The text you gave for ${name} is too long. Check its size in the Columns pane: for example, varchar(50) allows at most 50 characters.`;
  },

  // Data truncated for column 'status' at row 1
  1265: (d) => {
    const name = quoted(d) || 'that column';
    return `The value you gave for ${name} doesn't fit that column. Check its data type in the Columns pane; ` +
      'for an enum column, the value must be one of the allowed choices.';
  },

  // Every derived table must have its own alias
  1248: () =>
    'A SELECT in parentheses after FROM or JOIN is used as a table, so it needs a nickname. ' +
    'Add AS and a name right after the closing parenthesis: (SELECT …) AS nickname',

  // Operand should contain 1 column(s)
  1241: () => 'The subquery used here must return exactly one column.',

  // Subquery returns more than 1 row
  1242: () =>
    'Your subquery returns more than one row, but only one is allowed here. ' +
    'Use IN instead of =, or change the subquery so it returns a single row.',

  // Invalid use of group function
  1111: () =>
    'COUNT, SUM, AVG, MIN and MAX cannot be used in WHERE. To filter on them, put the condition in HAVING (after GROUP BY).',

  // Unknown table 'x' in MULTI DELETE / field list
  1109: (d) => {
    const name = quoted(d) || backQuoted(d) || 'that table';
    return `${name} is not one of the tables in your statement. Check the table names and aliases after FROM and JOIN.`;
  },
};

export function explainMariaDbError(code, detail) {
  const explain = EXPLAIN[Number(code)];
  return explain ? explain(detail) : null;
}
