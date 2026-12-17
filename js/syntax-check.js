/*
 * syntax-check.js: turns a SQL statement into plain-English syntax feedback.
 *
 *   checkStatement(text, parse, { knownNames, tableNames, columns, settings })
 *
 *   text        the statement in the editor
 *   parse       parseSql from js/vendor/sqltutor-editor.js (the MariaDB parser)
 *   knownNames  column names known in the chosen schema; never reported as misspelled keywords
 *   tableNames  all table names in the chosen schema
 *   columns     { lowercase table name: [column names] } for the tables loaded so far;
 *               a table that is missing here is simply not checked
 *   settings    the student's Practice choices:
 *               { joinStyle: 'on' | 'using' | 'both', insertStyle: 'columns' | 'nocolumns', requireWhere: true }
 *
 * Returns one of:
 *   { status: 'empty' }
 *   { status: 'ok', tables: ['customers', ...], hint: null | { message, line, from, to } }
 *   { status: 'problem', message, line, from, to }        SQL that can't be read
 *   { status: 'rule', message, line, from, to, tables }   valid SQL that breaks a class rule
 *
 * Checks against the schema (MariaDB would reject these too):
 *   unknown table, unknown column, ambiguous column, wrong number of INSERT values.
 *
 * Class rules (stricter than MariaDB, which accepts all of these):
 *   1. Every alias (nickname) of a table or a column is written with AS.
 *   2. A SELECT that names a column or uses * has FROM and a table (also inside
 *      parentheses). SELECT NOW(); or SELECT 2+3; reads no table, so needs no FROM.
 *   3. Every statement ends with a semicolon ;
 *   4. Tables are joined with JOIN / INNER JOIN / LEFT [OUTER] JOIN / RIGHT [OUTER] JOIN
 *      and a join condition: no comma joins, CROSS JOIN, NATURAL JOIN, or JOIN without ON/USING.
 *   5. The join condition uses the style chosen in the Join toggle (ON or USING; BOTH allows either).
 *   6. INSERT uses the style chosen in the INSERT toggle (with or without a column list).
 *   7. UPDATE and DELETE have WHERE (the "WHERE required" checkbox).
 * Order: SQL errors, then schema checks, then class rules, one problem at a time.
 *
 * from / to are character positions in text, used to underline the spot.
 *
 * SQL-Tutor first runs its own simple checks (quotes, parentheses, one
 * statement, the first keyword) because they give clearer messages for
 * beginners; then it asks the parser. The parser imitates MariaDB's rules
 * but is not MariaDB itself, so MariaDB always has the final word.
 */

const ALLOWED_STATEMENTS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];

// Keywords a misspelled word is compared against.
const KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
  'JOIN', 'INNER', 'LEFT', 'RIGHT', 'OUTER', 'ON', 'USING', 'AS',
  'GROUP', 'ORDER', 'BY', 'HAVING', 'LIMIT', 'AND', 'OR', 'NOT', 'NULL', 'IS', 'IN',
  'LIKE', 'BETWEEN', 'DISTINCT', 'ASC', 'DESC', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX',
];

// What usually comes next, for a statement that stops too early.
const WHAT_COMES_NEXT = {
  SELECT: 'the columns to show (or *)',
  FROM: 'a table name',
  JOIN: 'a table name',
  INTO: 'a table name',
  UPDATE: 'a table name',
  DELETE: 'FROM and a table name',
  WHERE: 'a condition, such as price > 10',
  ON: 'a join condition, such as o.customer_id = c.customer_id',
  USING: 'a column name in parentheses, such as (customer_id)',
  SET: 'column = value',
  VALUES: "values in parentheses, such as (1, 'Ann')",
  BY: 'a column name',
  AND: 'another condition',
  OR: 'another condition',
  NOT: 'a condition',
  AS: 'a name for the alias',
  LIMIT: 'a number',
  HAVING: 'a condition',
  LIKE: "a pattern in quotes, such as 'A%'",
  IN: 'a list of values in parentheses',
  BETWEEN: 'a value, AND, and another value',
};

/* ---------- helpers ---------- */

function lineOf(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text[i] === '\n') line++;
  return line;
}

function problem(text, message, from, to) {
  const line = lineOf(text, from);
  return { status: 'problem', message: `Line ${line}: ${message}`, line, from, to: Math.max(to, from + 1) };
}

/** Edit distance, counting a swap of two neighbouring letters as one edit. */
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}

/**
 * If word looks like a misspelled keyword, return that keyword.
 * strict: only very close matches of longer words (used when the statement parsed fine).
 */
function misspelledKeyword(word, known, { strict = false, candidates = KEYWORDS } = {}) {
  const upper = word.toUpperCase();
  if (upper.length < (strict ? 4 : 3)) return null;
  if (KEYWORDS.includes(upper) || known.has(word.toLowerCase())) return null;
  let best = null;
  let bestDistance = Infinity;
  for (const kw of candidates) {
    if (strict && kw.length < 4) continue;
    if (upper === kw + 'S') continue; // "orders" is not a misspelling of ORDER
    const limit = strict || kw.length <= 4 ? 1 : 2;
    const dist = distance(upper, kw);
    if (dist <= limit && dist < bestDistance) {
      best = kw;
      bestDistance = dist;
    }
  }
  return best;
}

/**
 * Walk through the text once: find unclosed quotes, unbalanced parentheses,
 * more than one statement, and the words outside quotes and comments.
 */
function scan(text) {
  const words = [];
  const strings = []; // text in '…' or "…" (not words; the AS rule uses them)
  const parens = [];
  let semicolon = -1;
  let i = 0;
  while (i < text.length) {
    const c = text[i];

    // comments: -- (followed by a space or end of line), #, /* ... */
    if ((c === '-' && text[i + 1] === '-' && (i + 2 >= text.length || /\s/.test(text[i + 2]))) || c === '#') {
      const nl = text.indexOf('\n', i);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) {
        return { problem: problem(text, 'a comment starts with /* but never ends. Add */ to close it.', i, i + 2) };
      }
      i = end + 2;
      continue;
    }

    if (semicolon !== -1 && !/\s/.test(c)) {
      return {
        problem: problem(
          text,
          'SQL-Tutor checks and runs one statement at a time, but there is more SQL after the ; here. ' +
            'Keep one statement in the editor, or run them one by one.',
          semicolon,
          semicolon + 1
        ),
      };
    }

    // quoted text 'like this', "like this", or `names like this`
    if (c === "'" || c === '"' || c === '`') {
      const start = i;
      i++;
      let closed = false;
      while (i < text.length) {
        if (c !== '`' && text[i] === '\\') { i += 2; continue; }
        if (text[i] === c) {
          if (text[i + 1] === c) { i += 2; continue; } // doubled quote inside the text
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        const what = c === '`' ? 'a name' : 'a text value';
        return { problem: problem(text, `${what} starts with ${c} but never ends. Add the closing ${c}.`, start, start + 1) };
      }
      if (c === '`') words.push({ text: text.slice(start + 1, i), from: start, to: i + 1, quoted: true, depth: parens.length });
      // Text in '…' or "…" is not a word, but the AS rule needs it: it can be a nickname (select 1 "a number").
      else strings.push({ text: text.slice(start + 1, i), from: start, to: i + 1 });
      i++;
      continue;
    }

    if (c === '(') { parens.push(i); i++; continue; }
    if (c === ')') {
      if (parens.length === 0) {
        return { problem: problem(text, 'there is a ) with no matching ( before it.', i, i + 1) };
      }
      parens.pop();
      i++;
      continue;
    }
    if (c === ';') { semicolon = i; i++; continue; }

    if (/[A-Za-z_$]/.test(c)) {
      const start = i;
      while (i < text.length && /[A-Za-z0-9_$]/.test(text[i])) i++;
      words.push({ text: text.slice(start, i), from: start, to: i, quoted: false, depth: parens.length });
      continue;
    }
    i++;
  }

  if (parens.length) {
    const open = parens[parens.length - 1];
    return { problem: problem(text, 'there is a ( with no matching ). Add the closing ).', open, open + 1) };
  }
  return { words, semicolon, strings };
}

/** The last character before position that isn't a space. */
function charBefore(text, position) {
  for (let i = position - 1; i >= 0; i--) if (!/\s/.test(text[i])) return text[i];
  return '';
}

function tablesFromList(tableList) {
  const names = [];
  for (const entry of tableList || []) {
    const name = String(entry).split('::').pop();
    if (name && name !== 'null' && !names.includes(name)) names.push(name);
  }
  return names;
}

/* ---------- the check ---------- */

const DEFAULT_SETTINGS = { joinStyle: 'on', insertStyle: 'columns', requireWhere: true };

/** Curly quotes copied from Word, Google Docs, slides or websites instead of straight quotes. */
function curlyQuotes(text) {
  const m = /[\u2018\u2019\u201A\u201C\u201D\u201E]/.exec(text);
  if (!m) return null;
  const isDouble = /[\u201C\u201D\u201E]/.test(m[0]);
  const close = text.slice(m.index + 1).search(/[\u2018\u2019\u201A\u201C\u201D\u201E]/);
  const shown = close === -1 ? text.slice(m.index, m.index + 12) : text.slice(m.index, m.index + close + 2);
  const inner = shown.replace(/[\u2018\u2019\u201A\u201C\u201D\u201E]/g, '');
  const straight = isDouble ? `"${inner}"` : `'${inner}'`;
  return problem(
    text,
    `${shown} uses curly quotes (often copied from Word, a document or a website). SQL needs straight quotes: ${straight}`,
    m.index,
    m.index + Math.max(shown.length, 1)
  );
}

/** Find a column followed straight by a value with no = (or other comparison) between them. */
function missingComparison(text, words, offset) {
  const c = text[offset];
  let value = null;
  if (c === "'" || c === '"') {
    const end = text.indexOf(c, offset + 1);
    value = end === -1 ? null : text.slice(offset, end + 1);
  } else if (/[0-9]/.test(c || '')) {
    value = (/^[0-9.]+/.exec(text.slice(offset)) || [])[0] || null;
  }
  if (!value) return null;

  // The word just before the value must be a name (not a keyword), with only spaces between.
  const prevIndex = words.findLastIndex((w) => w.to <= offset);
  const prev = prevIndex === -1 ? null : words[prevIndex];
  if (!prev || /\S/.test(text.slice(prev.to, offset))) return null;
  if (!prev.quoted && KEYWORDS.includes(prev.text.toUpperCase())) return null;

  // Which clause are we in? The nearest SET / WHERE / ON / HAVING / AND / OR / VALUES before it.
  let clause = null;
  for (let i = prevIndex - 1; i >= 0; i--) {
    const u = words[i].quoted ? '' : words[i].text.toUpperCase();
    if (['SET', 'WHERE', 'ON', 'HAVING', 'AND', 'OR', 'VALUES', 'SELECT', 'FROM'].includes(u)) {
      clause = u;
      break;
    }
  }
  const column = text.slice(prev.from, prev.to);
  if (clause === 'SET') {
    return problem(
      text,
      `you forgot the = sign between the column name ${column} and the value ${value}. Write: ${column} = ${value}`,
      prev.from,
      offset + value.length
    );
  }
  if (['WHERE', 'ON', 'HAVING', 'AND', 'OR'].includes(clause)) {
    return problem(
      text,
      `between ${column} and ${value} you need a comparison, such as the = sign. Write: ${column} = ${value}`,
      prev.from,
      offset + value.length
    );
  }
  return null;
}

export function checkStatement(text, parse, { knownNames = [], tableNames = [], columns = {}, settings = {} } = {}) {
  const curly = curlyQuotes(text);
  if (curly) return curly;

  const known = new Set([...knownNames, ...tableNames].map((n) => String(n).toLowerCase()));
  const tables = new Set(tableNames.map((n) => String(n).toLowerCase()));
  const options = { ...DEFAULT_SETTINGS, ...settings };

  const scanned = scan(text);
  if (scanned.problem) return scanned.problem;
  const words = scanned.words;
  if (words.length === 0) return { status: 'empty' };

  // The statement must start with SELECT, INSERT, UPDATE or DELETE.
  const first = words[0];
  const firstUpper = first.text.toUpperCase();
  if (!ALLOWED_STATEMENTS.includes(firstUpper)) {
    const guess = misspelledKeyword(first.text, known, { candidates: ALLOWED_STATEMENTS });
    return guess
      ? problem(text, `SQL-Tutor doesn't recognize ${first.text}. Did you mean ${guess}?`, first.from, first.to)
      : problem(
          text,
          `SQL-Tutor only practices SELECT, INSERT, UPDATE and DELETE statements. Your statement starts with ${first.text}.`,
          first.from,
          first.to
        );
  }

  // NATURAL JOIN is valid in MariaDB but the parser can't read it, so check it first.
  for (let i = 0; i < words.length; i++) {
    if (!words[i].quoted && words[i].text.toUpperCase() === 'NATURAL') {
      const onForm = 'JOIN … ON table1.column_name = table2.column_name';
      const usingForm = 'JOIN … USING (column_name)';
      const joinStyleText = { using: usingForm, both: `${onForm} or ${usingForm}` }[options.joinStyle] || onForm;
      return {
        ...rule(
          text,
          `NATURAL JOIN hides the join condition, so it is not used in this class. Write ${joinStyleText} so the condition is visible.`,
          words[i].from,
          words[i].to
        ),
        status: 'rule',
        tables: [],
      };
    }
  }

  // Subquery nicknames: required after FROM/JOIN, not allowed in WHERE/HAVING/ON/SET.
  const nicknameProblem = subqueryNicknames(text, words, scanned.strings);
  if (nicknameProblem) return nicknameProblem;

  const result = parse(text);

  if (result.ok) {
    const foundTables = tablesFromList(result.tableList);
    const ctx = { text, words, strings: scanned.strings, tables, tableNames, columns: lowerKeys(columns), options, known };
    const wrong = schemaChecks(result.ast, ctx);
    if (wrong) return { ...wrong, status: 'problem', tables: foundTables };
    const broken = classRules(text, words, scanned.semicolon, result.ast, ctx);
    if (broken) return { ...broken, status: 'rule', tables: foundTables };

    // The statement can be read. One more look: a misspelled keyword can
    // still be read as a nickname (alias), e.g. SELECT name FORM customers.
    let hint = null;
    for (const w of words) {
      if (w.quoted) continue;
      const guess = misspelledKeyword(w.text, known, { strict: true });
      if (guess) {
        hint = {
          message:
            `Line ${lineOf(text, w.from)}: you wrote ${w.text}. Did you mean ${guess}? ` +
            `MariaDB may accept ${w.text} as a nickname (alias), which is probably not what you want.`,
          line: lineOf(text, w.from),
          from: w.from,
          to: w.to,
        };
        break;
      }
    }
    return { status: 'ok', tables: foundTables, hint };
  }

  // The parser could not read the statement. If a JOIN is unfinished, say that
  // first; the problem the parser found comes second.
  const parseProblem = explainParseError(text, words, first, result, known);
  const unfinished = unfinishedJoin(text, words, tables, options);
  if (unfinished && parseProblem.status === 'problem') {
    const second = parseProblem.message.replace(/^Line (\d+): /, (_, n) => `Also, on line ${n}: `);
    return { ...unfinished, message: `${unfinished.message} ${second}` };
  }
  return parseProblem;
}

/** Pairs of matching parentheses ({ open, close } positions), skipping quoted text. */
function parenPairs(text, words, strings) {
  const skips = [...strings, ...words.filter((w) => w.quoted)];
  const pairs = [];
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const skip = skips.find((q) => q.from === i);
    if (skip) { i = skip.to - 1; continue; }
    if (text[i] === '(') stack.push(i);
    else if (text[i] === ')' && stack.length) pairs.push({ open: stack.pop(), close: i, depth: stack.length });
  }
  return pairs;
}

/**
 * A subquery (a SELECT in parentheses) used as a table after FROM or JOIN must
 * have a nickname (MariaDB error 1248). A subquery in WHERE, HAVING, ON or SET is a
 * value, so it can't have one. Both are SQL errors, as MariaDB would report them.
 */
function subqueryNicknames(text, words, strings = []) {
  const upper = (w) => (w && !w.quoted ? w.text.toUpperCase() : '');
  const blank = (from, to) => /^\s*$/.test(text.slice(from, to));
  for (const { open, close, depth } of parenPairs(text, words, strings)) {
    const firstInside = words.find((w) => w.from > open);
    if (!firstInside || upper(firstInside) !== 'SELECT' || !blank(open + 1, firstInside.from)) continue;

    const before = words.filter((w) => w.to <= open).pop();
    const after = words.find((w) => w.from > close);
    const afterIsNext = after && blank(close + 1, after.from);
    const stringAfter = strings.find((q) => q.from > close && blank(close + 1, q.from));

    // Used as a table: FROM (SELECT …) or JOIN (SELECT …)
    if (before && blank(before.to, open) && ['FROM', 'JOIN'].includes(upper(before))) {
      const hasNickname = stringAfter || (afterIsNext && (upper(after) === 'AS' || !KEYWORDS.includes(upper(after))));
      if (!hasNickname) {
        return problem(
          text,
          `the SELECT in parentheses after ${upper(before)} is used as a table, so MariaDB requires a nickname for it. ` +
            'Right after the closing parenthesis, write AS and a name: (SELECT …) AS nickname',
          close,
          close + 1
        );
      }
      continue;
    }

    // Used as a value: WHERE price > (SELECT …) can't be followed by AS nickname.
    if (afterIsNext && upper(after) === 'AS') {
      const clause = words
        .filter((w) => w.to <= open && w.depth === depth && ['SELECT', 'WHERE', 'HAVING', 'ON', 'SET', 'VALUES'].includes(upper(w)))
        .pop();
      const where = upper(clause);
      if (['WHERE', 'HAVING', 'ON', 'SET'].includes(where)) {
        // The nickname right after AS: a word, or text in quotes.
        const quotedName = strings.find((q) => q.from > after.to && blank(after.to, q.from));
        const wordName = words.find((w) => w.from > after.to && blank(after.to, w.from));
        const endAt = quotedName ? quotedName.to : wordName ? wordName.to : after.to;
        return problem(
          text,
          `a subquery in ${where} gives a value, not a column or a table, so it can't have a nickname. ` +
            `Remove ${text.slice(after.from, endAt)}.`,
          after.from,
          endAt
        );
      }
    }
  }
  return null;
}

/** Turn the parser's error into a plain-English problem. */
function explainParseError(text, words, first, result, known) {
  const err = result.error || {};
  const offset = err.location && err.location.start ? err.location.start.offset : null;
  const trimmedEnd = text.replace(/[\s;]+$/, '').length;
  const last = words[words.length - 1];

  if (offset === null) {
    // The parser also checks that an INSERT gives one value per listed column.
    const countMatch = /column count doesn't match value count at row (\d+)/i.exec(err.message || '');
    if (countMatch) {
      const values = words.find((w) => !w.quoted && w.text.toUpperCase() === 'VALUES') || first;
      return problem(
        text,
        `the number of values doesn't match the number of columns${countMatch[1] !== '1' ? ` in row ${countMatch[1]} of your VALUES` : ''}. ` +
          'Each column in your list needs exactly one value.',
        values.from,
        values.to
      );
    }
    return problem(text, 'something in this statement is not valid SQL.', first.from, first.to);
  }

  // Stopped too early: nothing (or only a semicolon) after the error.
  if (offset >= trimmedEnd || err.found === null) {
    const lastChar = text.slice(0, trimmedEnd).slice(-1);
    if (lastChar === ',') {
      return problem(text, 'your statement ends with a comma. Remove it, or add what comes after it.', trimmedEnd - 1, trimmedEnd);
    }
    const guess = misspelledKeyword(last.text, known);
    if (guess) {
      return problem(text, `SQL-Tutor doesn't recognize ${last.text}. Did you mean ${guess}?`, last.from, last.to);
    }
    const next = WHAT_COMES_NEXT[last.text.toUpperCase()];
    return problem(
      text,
      next
        ? `your statement ends too early. After ${last.text.toUpperCase()}, SQL-Tutor expected ${next}.`
        : `your statement ends too early. Something is missing after ${last.text}.`,
      last.from,
      last.to
    );
  }

  // The word where the parser got stuck, and the word before it.
  const atIndex = words.findIndex((w) => w.to > offset);
  const at = atIndex === -1 ? null : words[atIndex];
  const before = atIndex > 0 ? words[atIndex - 1] : null;

  // A column name followed straight by a value, with no = in between:
  // SET brand_type "PREMIUM"   or   WHERE brand_type 'PREMIUM'
  const missingEquals = missingComparison(text, words, offset);
  if (missingEquals) return missingEquals;

  for (const w of [at, before]) {
    if (!w || w.quoted) continue;
    const guess = misspelledKeyword(w.text, known);
    if (guess) {
      return problem(text, `SQL-Tutor doesn't recognize ${w.text}. Did you mean ${guess}?`, w.from, w.to);
    }
  }

  // An extra comma before a keyword, e.g. SELECT name, FROM customers
  // (the parser may get stuck on FROM or on the word after it).
  for (const w of [at, before]) {
    if (w && !w.quoted && KEYWORDS.includes(w.text.toUpperCase()) && charBefore(text, w.from) === ',') {
      return problem(text, `there is an extra comma just before ${w.text}. Remove that comma.`, w.from, w.to);
    }
  }

  if (at && at.from <= offset + 1) {
    const atUpper = at.text.toUpperCase();
    if (before && !before.quoted && !KEYWORDS.includes(atUpper) && !KEYWORDS.includes(before.text.toUpperCase())) {
      return problem(text, `something looks wrong near ${at.text}. Is a comma missing between ${before.text} and ${at.text}?`, at.from, at.to);
    }
    return problem(text, `something looks wrong near ${at.text}.`, at.from, at.to);
  }

  const shown = text.slice(offset, offset + 1);
  return problem(text, `something looks wrong near ${shown}.`, offset, offset + 1);
}

/* ---------- class rules ---------- */

function rule(text, message, from, to) {
  const line = lineOf(text, from);
  return { message: `Line ${line}: ${message}`, line, from, to: Math.max(to, from + 1) };
}

/** Visit every object in the parser's statement tree. */
function walk(node, visit, parentKey = null) {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit, parentKey);
  } else if (node && typeof node === 'object') {
    visit(node, parentKey);
    for (const [key, value] of Object.entries(node)) walk(value, visit, key);
  }
}

/** Every SELECT in the statement, outer ones before the ones inside them. */
function selectsInOrder(ast) {
  const found = [];
  walk(ast, (node) => {
    if (node.type === 'select') found.push(node);
  });
  return found;
}

/**
 * Does this SELECT itself ask for column data: a column name or *? A SELECT
 * inside it is looked at separately, and ORDER BY may use the SELECT's own
 * column nicknames.
 */
function readsColumns(select) {
  const nicknames = new Set(
    (Array.isArray(select.columns) ? select.columns : [])
      .filter((c) => c && typeof c.as === 'string')
      .map((c) => c.as.toLowerCase())
  );
  const found = (node, mayUseNickname) => {
    if (Array.isArray(node)) return node.some((item) => found(item, mayUseNickname));
    if (!node || typeof node !== 'object' || node.type === 'select') return false;
    if (node.type === 'star') return true; // COUNT(*)
    if (node.type === 'column_ref') {
      return !(mayUseNickname && typeof node.column === 'string' && nicknames.has(node.column.toLowerCase()));
    }
    return Object.values(node).some((value) => found(value, mayUseNickname));
  };
  return (
    found([select.columns, select.where], false) ||
    found([select.groupby, select.having, select.orderby], true)
  );
}

/** Nicknames (aliases) in the statement: [{ alias, kind: 'table' | 'column', table }]. */
function aliasesIn(ast) {
  const found = [];
  walk(ast, (node, parentKey) => {
    if (typeof node.as !== 'string' || node.as === '') return;
    if ('table' in node && typeof node.table === 'string') {
      found.push({ alias: node.as, kind: 'table', table: node.table });
    } else if ('table' in node || parentKey === 'from') {
      found.push({ alias: node.as, kind: 'table', table: null }); // e.g. FROM (SELECT ...) x
    } else if ('expr' in node) {
      found.push({ alias: node.as, kind: 'column', table: null });
    }
  });
  return found;
}

/**
 * Rule 1 for a nickname written in quotes ("a number" or 'a number'): it also needs AS.
 * The nickname is the last quoted text with that name (the value being named comes first).
 */
function quotedAliasWithoutAs(text, words, strings = [], alias, kind) {
  const s = [...strings].reverse().find((q) => q.text === alias);
  if (!s) return null;
  const before = words.filter((w) => w.to <= s.from).pop();
  const onlySpaceBetween = before && /^\s*$/.test(text.slice(before.to, s.from));
  if (onlySpaceBetween && !before.quoted && before.text.toUpperCase() === 'AS') return null;
  const nickname = text.slice(s.from, s.to);
  const what = expressionBefore(text, words, strings, s.from);
  const noun = kind === 'table' ? 'table' : 'column';
  return rule(text, `in this class we write AS before a ${noun} nickname: ${what} AS ${nickname}`, s.from, s.to);
}

/**
 * The student's own text that a nickname at `position` names, e.g. "2+3" in
 * select 2+3 "a number". Goes back to the comma, SELECT or ( before it; "…" if long.
 */
function expressionBefore(text, words, strings, position) {
  // Where a keyword like SELECT or FROM ends (only counted outside the parentheses being skipped).
  const stopEnds = new Set(
    words.filter((w) => w.to <= position && !w.quoted && /^(SELECT|DISTINCT|FROM|JOIN|UPDATE)$/i.test(w.text)).map((w) => w.to)
  );
  let depth = 0;
  let j = position - 1;
  for (; j >= 0; j--) {
    if (depth === 0 && stopEnds.has(j + 1)) break;
    const inString = strings.find((q) => q.from <= j && j < q.to);
    if (inString) { j = inString.from; continue; }
    const c = text[j];
    if (c === ')') depth++;
    else if (c === '(') { if (depth === 0) break; depth--; }
    else if (c === ',' && depth === 0) break;
  }
  const expr = text.slice(j + 1, position).trim();
  return expr && expr.length <= 30 ? expr : '…';
}

function classRules(text, words, semicolon, ast, ctx) {
  const { known, tables, options } = ctx;
  const upper = (w) => (w.quoted ? '' : w.text.toUpperCase());
  const nextChar = (position) => {
    for (let i = position; i < text.length; i++) if (!/\s/.test(text[i])) return text[i];
    return '';
  };

  // Rule 2: a SELECT that reads column data has FROM (at the same level of parentheses).
  // selectsInOrder() lists the SELECTs in the same order as the SELECT words.
  const selects = selectsInOrder(ast);
  let selectNumber = -1;
  for (let i = 0; i < words.length; i++) {
    if (upper(words[i]) !== 'SELECT') continue;
    selectNumber++;
    const depth = words[i].depth;
    let hasFrom = false;
    const sameLevel = [];
    for (let j = i + 1; j < words.length; j++) {
      if (words[j].depth < depth) break; // left the parentheses this SELECT is in
      if (words[j].depth > depth) continue;
      const u = upper(words[j]);
      if (u === 'FROM') { hasFrom = true; break; }
      if (u === 'SELECT' || u === 'UNION') break;
      sameLevel.push(words[j]);
    }
    // No FROM is fine when no column is asked for, e.g. SELECT NOW(); or SELECT 'Hi';
    if (!hasFrom && (!selects[selectNumber] || readsColumns(selects[selectNumber]))) {
      const typo = sameLevel.find((w) => !w.quoted && misspelledKeyword(w.text, known) === 'FROM');
      if (typo) {
        return rule(text, `you wrote ${typo.text}. Did you mean FROM?`, typo.from, typo.to);
      }
      return rule(
        text,
        depth > 0
          ? 'the SELECT inside parentheses here names a column or uses *, so it also needs FROM and a table name.'
          : 'a SELECT that names a column or uses * needs FROM and a table name, for example: SELECT * FROM customers;',
        words[i].from,
        words[i].to
      );
    }
  }

  // Rule 1: every alias is written with AS.
  for (const { alias, kind, table } of aliasesIn(ast)) {
    const lower = alias.toLowerCase();
    const defs = words
      .map((w, index) => ({ w, index }))
      .filter(({ w }) => w.text.toLowerCase() === lower && nextChar(w.to) !== '.');
    if (defs.length === 0) {
      // Not a plain word: maybe a nickname in quotes, e.g. select 1 "a number"
      const quotedProblem = quotedAliasWithoutAs(text, words, ctx.strings, alias, kind);
      if (quotedProblem) return quotedProblem;
      continue;
    }
    if (defs.some(({ index }) => index > 0 && upper(words[index - 1]) === 'AS')) continue;

    const { w } = defs[0];
    // The student's own text that the nickname names (e.g. "name" in "name city", "1" in "select 1 a_number").
    const beforeText = expressionBefore(text, words, ctx.strings, w.from);
    const guess = misspelledKeyword(w.text, known);

    if (guess) {
      return rule(
        text,
        `you wrote ${w.text}. Did you mean ${guess}? Without a comma or keyword, MariaDB reads ${w.text} as a nickname (alias).`,
        w.from,
        w.to
      );
    }
    if (kind === 'table' && tables.has(lower)) {
      const t = table || beforeText;
      return rule(
        text,
        `MariaDB will read ${w.text} as a nickname for ${t}, not as a second table. ` +
          `In this class a nickname needs AS (${t} AS ${w.text}). ` +
          `If you meant to use both tables, join them: ${t} JOIN ${w.text} ON …`,
        w.from,
        w.to
      );
    }
    if (kind === 'table') {
      const t = table || beforeText;
      return rule(text, `in this class we write AS before a table nickname: ${t} AS ${w.text}`, w.from, w.to);
    }
    if (known.has(lower)) {
      return rule(
        text,
        `in this class we write AS before a column nickname: ${beforeText} AS ${w.text}. ` +
          `If you meant two columns, put a comma between them: ${beforeText}, ${w.text}`,
        w.from,
        w.to
      );
    }
    return rule(text, `in this class we write AS before a column nickname: ${beforeText} AS ${w.text}`, w.from, w.to);
  }

  // Rules 4 and 5: joins.
  const joinProblem = joinRules(ast, ctx);
  if (joinProblem) return joinProblem;

  // Rules 6 and 7: INSERT style, WHERE in UPDATE and DELETE.
  const statementProblem = statementRules(ast, ctx);
  if (statementProblem) return statementProblem;

  // Rule 3: the statement ends with a semicolon.
  if (semicolon === -1) {
    const end = text.trimEnd().length;
    return rule(text, 'in this class every SQL command must end with a semicolon (;). Add ; at the end.', Math.max(end - 1, 0), end);
  }

  return null;
}

/* ---------- helpers for the parser's statement tree ---------- */

function lowerKeys(map) {
  const out = {};
  for (const [k, v] of Object.entries(map || {})) out[k.toLowerCase()] = v;
  return out;
}

function statementsOf(ast) {
  return Array.isArray(ast) ? ast : ast ? [ast] : [];
}

/** The column name of a column reference (the parser uses a string or { expr: { value } }). */
function columnName(ref) {
  if (typeof ref.column === 'string') return ref.column;
  if (ref.column && ref.column.expr && ref.column.expr.value !== undefined) return String(ref.column.expr.value);
  return null;
}

/** Every SELECT in the statement tree, including subqueries. */
function allSelects(ast) {
  const found = [];
  walk(ast, (node) => {
    if (node.type === 'select') found.push(node);
  });
  return found;
}

/** Find a word in the statement (optionally right after "qualifier."), for underlining. */
function locate(ctx, name, { qualifier = null, after = 0 } = {}) {
  const lower = String(name).toLowerCase();
  const { words, text } = ctx;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.from < after || w.text.toLowerCase() !== lower) continue;
    if (qualifier) {
      const prev = words[i - 1];
      if (!prev || prev.text.toLowerCase() !== qualifier.toLowerCase() || charBefore(text, w.from) !== '.') continue;
    }
    return { from: w.from, to: w.to };
  }
  return { from: 0, to: Math.min(text.length, 1) };
}

/** The closest name in a list, if it is close enough to be a likely typo. */
function closest(name, candidates) {
  const lower = String(name).toLowerCase();
  let best = null;
  let bestDistance = Infinity;
  for (const c of candidates) {
    const d = distance(lower, String(c).toLowerCase());
    const limit = lower.length <= 4 ? 1 : 2;
    if (d <= limit && d < bestDistance) {
      best = c;
      bestDistance = d;
    }
  }
  return best;
}

function listNames(names) {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/* ---------- checks against the schema ---------- */

function schemaChecks(ast, ctx) {
  const statements = statementsOf(ast);
  const schemaKnown = ctx.tableNames.length > 0;

  // Unknown tables.
  if (schemaKnown) {
    const seen = new Set();
    walk(ast, (node) => {
      if (typeof node.table === 'string' && !('column' in node)) seen.add(node.table);
    });
    for (const name of seen) {
      if (!ctx.tables.has(name.toLowerCase())) {
        const guess = closest(name, ctx.tableNames);
        const at = locate(ctx, name);
        return rule(
          ctx.text,
          `there is no table named ${name} in this schema.${guess ? ` Did you mean ${guess}?` : ' Check the table list on the left.'}`,
          at.from,
          at.to
        );
      }
    }
  }

  // Column aliases defined anywhere (they may be used in ORDER BY, GROUP BY, HAVING).
  const columnAliases = new Set();
  walk(ast, (node) => {
    if (typeof node.as === 'string' && 'expr' in node && !('table' in node)) columnAliases.add(node.as.toLowerCase());
  });

  for (const statement of statements) {
    const problem = checkStatementColumns(statement, ctx, columnAliases);
    if (problem) return problem;
  }
  return null;
}

/** Build a scope: the tables a SELECT / UPDATE / DELETE can see, with their columns. */
function scopeOf(entries, ctx) {
  const scope = { entries: [], using: new Set(), unknown: false };
  for (const e of entries || []) {
    if (!e) continue;
    if (Array.isArray(e.using)) {
      for (const u of e.using) {
        const name = typeof u === 'string' ? u : u && u.value !== undefined ? u.value : null;
        if (name) scope.using.add(String(name).toLowerCase());
      }
    }
    if (typeof e.table === 'string') {
      const cols = ctx.columns[e.table.toLowerCase()];
      if (!cols) scope.unknown = true; // columns not loaded yet: don't guess
      scope.entries.push({
        table: e.table,
        qualifier: e.as || e.table,
        cols: cols || null,
        lowerCols: cols ? new Set(cols.map((c) => c.toLowerCase())) : null,
      });
    } else {
      scope.unknown = true; // a subquery used as a table: its columns are not known here
      if (e.as) scope.entries.push({ table: null, qualifier: e.as, cols: null, lowerCols: null });
    }
  }
  return scope;
}

/** Column references directly in node (not inside subqueries), and the subqueries found. */
function refsIn(node, refs, subqueries) {
  if (Array.isArray(node)) {
    node.forEach((n) => refsIn(n, refs, subqueries));
    return;
  }
  if (!node || typeof node !== 'object') return;
  if (node.ast && typeof node.ast === 'object' && node.ast.type) {
    subqueries.push(node.ast);
    return;
  }
  if (node.type === 'column_ref') {
    refs.push(node);
    return;
  }
  for (const value of Object.values(node)) refsIn(value, refs, subqueries);
}

function checkStatementColumns(statement, ctx, columnAliases, outer = []) {
  if (!statement || typeof statement !== 'object') return null;
  const type = statement.type;

  if (type === 'select') {
    const scope = scopeOf(statement.from, ctx);
    const refs = [];
    const subqueries = [];
    refsIn({ ...statement, _next: undefined }, refs, subqueries);
    const problem = checkRefs(refs, [scope, ...outer], ctx, columnAliases);
    if (problem) return problem;
    for (const sub of subqueries) {
      const p = checkStatementColumns(sub, ctx, columnAliases, [scope, ...outer]);
      if (p) return p;
    }
    return statement._next ? checkStatementColumns(statement._next, ctx, columnAliases, outer) : null;
  }

  if (type === 'insert') {
    const entry = (statement.table || [])[0];
    const table = entry && entry.table;
    const cols = table ? ctx.columns[table.toLowerCase()] : null;
    if (table && cols && Array.isArray(statement.columns)) {
      const lowerCols = new Set(cols.map((c) => c.toLowerCase()));
      for (const c of statement.columns) {
        const name = typeof c === 'string' ? c : columnName(c) || (c && c.value) || null;
        if (name && !lowerCols.has(String(name).toLowerCase())) {
          const guess = closest(name, cols);
          const at = locate(ctx, name);
          return rule(ctx.text, `${table} has no column named ${name}.${guess ? ` Did you mean ${guess}?` : ''}`, at.from, at.to);
        }
      }
    }
    // The number of values in each row must match the columns.
    if (table && statement.values && statement.values.type === 'values') {
      const expected = Array.isArray(statement.columns) ? statement.columns.length : cols ? cols.length : null;
      for (const row of statement.values.values || []) {
        const given = Array.isArray(row.value) ? row.value.length : null;
        if (expected !== null && given !== null && given !== expected) {
          const at = locate(ctx, 'VALUES');
          return rule(
            ctx.text,
            Array.isArray(statement.columns)
              ? `you listed ${expected} column${expected === 1 ? '' : 's'} but gave ${given} value${given === 1 ? '' : 's'}. Each column in the list needs exactly one value.`
              : `${table} has ${expected} columns, so without a column list you must give ${expected} values, one for every column (you gave ${given}).`,
            at.from,
            at.to
          );
        }
      }
    }
    // INSERT ... SELECT
    const subqueries = [];
    refsIn(statement.values, [], subqueries);
    for (const sel of allSelects(statement.values)) subqueries.push(sel);
    for (const sub of new Set(subqueries)) {
      const p = checkStatementColumns(sub, ctx, columnAliases, []);
      if (p) return p;
    }
    return null;
  }

  if (type === 'update' || type === 'delete') {
    const scope = scopeOf(type === 'update' ? statement.table : statement.from, ctx);
    // SET column = ...
    if (type === 'update') {
      for (const item of statement.set || []) {
        const fakeRef = { type: 'column_ref', table: item.table || null, column: item.column };
        const p = checkRefs([fakeRef], [scope], ctx, columnAliases);
        if (p) return p;
      }
    }
    const refs = [];
    const subqueries = [];
    refsIn([statement.where, (statement.set || []).map((s) => s.value), statement.orderby], refs, subqueries);
    const problem = checkRefs(refs, [scope], ctx, columnAliases);
    if (problem) return problem;
    for (const sub of subqueries) {
      const p = checkStatementColumns(sub, ctx, columnAliases, [scope]);
      if (p) return p;
    }
  }
  return null;
}

function checkRefs(refs, scopes, ctx, columnAliases) {
  const [scope] = scopes;
  // No tables here (e.g. a SELECT without FROM): the FROM class rule reports that instead.
  if (!scope || scope.entries.length === 0) return null;
  for (const ref of refs) {
    const name = columnName(ref);
    if (!name || name === '*') continue;
    const lower = name.toLowerCase();
    const qualifier = typeof ref.table === 'string' && ref.table ? ref.table : null;

    if (qualifier) {
      let entry = null;
      for (const sc of scopes) {
        entry = sc.entries.find((e) => e.qualifier.toLowerCase() === qualifier.toLowerCase());
        if (entry) break;
      }
      if (!entry) {
        if (scope.unknown && scope.entries.length === 0) continue;
        const names = scope.entries.map((e) => e.qualifier);
        const at = locate(ctx, qualifier);
        return rule(
          ctx.text,
          `${qualifier} is not a table name or alias in this part of your statement` +
            (names.length ? ` (you can use ${listNames(names)}).` : '.') +
            ` Check the part before the dot in ${qualifier}.${name}.`,
          at.from,
          at.to
        );
      }
      if (!entry.lowerCols) continue; // columns unknown
      if (!entry.lowerCols.has(lower)) {
        const guess = closest(name, entry.cols);
        const at = locate(ctx, name, { qualifier });
        return rule(ctx.text, `${entry.table} has no column named ${name}.${guess ? ` Did you mean ${qualifier}.${guess}?` : ''}`, at.from, at.to);
      }
      continue;
    }

    // No table in front of the column.
    if (scope.unknown) continue;
    const owners = scope.entries.filter((e) => e.lowerCols && e.lowerCols.has(lower));
    if (owners.length === 1) continue;

    if (owners.length === 0) {
      const inOuter = scopes.slice(1).some((sc) => sc.unknown || sc.entries.some((e) => e.lowerCols && e.lowerCols.has(lower)));
      if (inOuter || columnAliases.has(lower)) continue;
      const allCols = scope.entries.flatMap((e) => e.cols || []);
      const guess = closest(name, allCols);
      const tableList = scope.entries.map((e) => e.table);
      const at = locate(ctx, name);
      return rule(
        ctx.text,
        (tableList.length === 1
          ? `${tableList[0]} has no column named ${name}.`
          : `none of the tables here (${listNames(tableList)}) has a column named ${name}.`) +
          (guess ? ` Did you mean ${guess}?` : ' Check the Columns pane for the exact name.'),
        at.from,
        at.to
      );
    }

    // In more than one table: ambiguous, unless the join merged it with USING.
    if (scope.using.has(lower)) continue;
    const at = locate(ctx, name);
    const options = owners.map((e) => `${e.qualifier}.${name}`);
    const tablesWith = owners.map((e) => e.table);
    return rule(
      ctx.text,
      `${owners.length === 2 ? 'both' : 'all of'} ${listNames(tablesWith)} have a column called ${name}. ` +
        `Write ${options.join(' or ')} so MariaDB knows which one you mean.`,
      at.from,
      at.to
    );
  }
  return null;
}

/* ---------- class rules: joins ---------- */

function joinRules(ast, ctx) {
  const { options } = ctx;
  const usingStyle = options.joinStyle === 'using';
  // Join hints remind the syntax but never name the real linking columns:
  // "column_name" is a placeholder the student replaces.
  const conditionFor = (left, right) => {
    const on = `ON ${left}.column_name = ${right}.column_name`;
    if (options.joinStyle === 'both') return `${on} (or USING (column_name))`;
    return usingStyle ? 'USING (column_name)' : on;
  };

  for (const select of allSelects(ast)) {
    const from = Array.isArray(select.from) ? select.from : [];
    for (let i = 1; i < from.length; i++) {
      const e = from[i];
      const prev = from[i - 1];
      const name = e.as || e.table || 'this table';
      const prevName = prev.as || prev.table || 'the table before it';
      const at = locate(ctx, e.table || e.as || '');

      if (!e.join) {
        return rule(
          ctx.text,
          `in this class tables are joined with JOIN, not with a comma. Write: ${prev.table || prevName}${prev.as ? ` AS ${prev.as}` : ''} JOIN ${e.table || name}${e.as ? ` AS ${e.as}` : ''} ${conditionFor(prevName, name)}`,
          at.from,
          at.to
        );
      }
      const join = String(e.join).toUpperCase();
      if (join === 'CROSS JOIN') {
        const w = locate(ctx, 'CROSS');
        return rule(
          ctx.text,
          `CROSS JOIN pairs every row of one table with every row of the other, so it is not used in this class. Write JOIN with a join condition: ${prevName} JOIN ${name} ${conditionFor(prevName, name)}`,
          w.from,
          w.to
        );
      }
      if (!['INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'JOIN'].includes(join)) {
        return rule(ctx.text, `${join} is not used in this class. Use JOIN (or INNER JOIN), LEFT JOIN or RIGHT JOIN.`, at.from, at.to);
      }

      const hasOn = e.on !== undefined && e.on !== null;
      const hasUsing = Array.isArray(e.using) && e.using.length > 0;
      if (!hasOn && !hasUsing) {
        return rule(
          ctx.text,
          `this JOIN has no join condition, so MariaDB would pair every row of ${prevName} with every row of ${name}. ` +
            `Add ${conditionFor(prevName, name)} after ${name}.`,
          at.from,
          at.to
        );
      }

      // Rule 5: the style chosen in the Join toggle. BOTH accepts either style.
      if (options.joinStyle === 'on' && hasUsing) {
        const cols = e.using.map((u) => (typeof u === 'string' ? u : u.value));
        const onText = cols.map((c) => `${prevName}.${c} = ${name}.${c}`).join(' AND ');
        const w = locate(ctx, 'USING', { after: at.from });
        return rule(
          ctx.text,
          `you're practicing JOIN … ON (see the Join toggle). Instead of USING (${cols.join(', ')}), write: ON ${onText}`,
          w.from,
          w.to
        );
      }
      if (usingStyle && hasOn) {
        const pairs = [];
        let sameNames = true;
        walk(e.on, (node) => {
          if (node.type === 'binary_expr' && node.operator === '=' && node.left && node.right &&
              node.left.type === 'column_ref' && node.right.type === 'column_ref') {
            const l = columnName(node.left);
            const r = columnName(node.right);
            pairs.push({ l, r, text: `${node.left.table ? node.left.table + '.' : ''}${l} = ${node.right.table ? node.right.table + '.' : ''}${r}` });
            if (String(l).toLowerCase() !== String(r).toLowerCase()) sameNames = false;
          }
        });
        const w = locate(ctx, 'ON', { after: at.from });
        if (pairs.length && sameNames) {
          return rule(
            ctx.text,
            `you're practicing JOIN … USING (see the Join toggle). Instead of ON ${pairs.map((p) => p.text).join(' AND ')}, write: USING (${pairs.map((p) => p.l).join(', ')})`,
            w.from,
            w.to
          );
        }
        const diff = pairs.find((p) => String(p.l).toLowerCase() !== String(p.r).toLowerCase());
        return rule(
          ctx.text,
          `you're practicing JOIN … USING (see the Join toggle), but ` +
            (diff
              ? `this join compares columns with different names (${diff.text}). `
              : 'this join condition cannot be written with USING. ') +
            'USING only works when both tables have a column with the same name. Switch the Join toggle to ON for this join.',
          w.from,
          w.to
        );
      }
    }
  }
  return null;
}

/* ---------- class rules: INSERT style, WHERE in UPDATE and DELETE ---------- */

function statementRules(ast, ctx) {
  const { options } = ctx;
  for (const statement of statementsOf(ast)) {
    const type = statement.type;

    if (type === 'insert') {
      const table = ((statement.table || [])[0] || {}).table || 'the table';
      const listed = Array.isArray(statement.columns) && statement.columns.length > 0;
      const at = locate(ctx, table);
      if (options.insertStyle === 'columns' && !listed) {
        const cols = ctx.columns[String(table).toLowerCase()];
        const shown = cols ? cols.slice(0, 6).join(', ') + (cols.length > 6 ? ', …' : '') : 'column1, column2, …';
        return rule(
          ctx.text,
          `you're practicing INSERT with a column list (see the INSERT toggle). Name the columns after the table: INSERT INTO ${table} (${shown}) VALUES (…);`,
          at.from,
          at.to
        );
      }
      if (options.insertStyle === 'nocolumns' && listed) {
        const names = statement.columns.map((c) => (typeof c === 'string' ? c : columnName(c) || c.value));
        return rule(
          ctx.text,
          `you're practicing INSERT without a column list (see the INSERT toggle). Remove (${names.join(', ')}) and give a value for every column of ${table}, in the table's order.`,
          at.from,
          at.to
        );
      }
    }

    if ((type === 'update' || type === 'delete') && options.requireWhere && !statement.where) {
      const w = ctx.words[0];
      const verb = type === 'update' ? 'update' : 'delete';
      return rule(
        ctx.text,
        `at the moment, you must use WHERE to choose which row(s) to ${verb}. The way it is written now, it would ${verb} ALL rows.`,
        w.from,
        w.to
      );
    }
  }
  return null;
}

/* ---------- unfinished JOIN (used when the parser can't read the statement) ---------- */

const JOIN_WORDS = ['JOIN', 'INNER', 'LEFT', 'RIGHT', 'OUTER', 'CROSS', 'NATURAL'];

/**
 * A JOIN whose table is not followed by ON or USING, e.g.
 *   FROM lgbrand JOIN lgproduct WHERE ...
 * Returns a problem pointing at the joined table, or null.
 */
function unfinishedJoin(text, words, tables, options) {
  const upper = (w) => (w && !w.quoted ? w.text.toUpperCase() : '');
  for (let i = 0; i < words.length; i++) {
    if (upper(words[i]) !== 'JOIN') continue;
    if (['CROSS', 'NATURAL'].includes(upper(words[i - 1]))) continue; // reported by other rules
    const table = words[i + 1];
    if (!table || table.depth !== words[i].depth || KEYWORDS.includes(upper(table))) continue;

    // Skip an alias: "lgproduct AS p" or "lgproduct p".
    let k = i + 2;
    let alias = null;
    if (upper(words[k]) === 'AS') {
      alias = words[k + 1] ? words[k + 1].text : null;
      k += 2;
    } else if (words[k] && words[k].depth === words[i].depth && !KEYWORDS.includes(upper(words[k])) && !JOIN_WORDS.includes(upper(words[k]))) {
      alias = words[k].text;
      k += 1;
    }
    const next = words[k];
    if (next && ['ON', 'USING'].includes(upper(next))) continue;

    // The table before the JOIN (for the example), with its alias if it has one.
    let prevName = 'the first table';
    for (let j = i - 1; j >= 0; j--) {
      if (tables.has(words[j].text.toLowerCase())) {
        prevName = upper(words[j + 1]) === 'AS' && words[j + 2] ? words[j + 2].text : words[j].text;
        break;
      }
      if (upper(words[j]) === 'FROM') {
        prevName = words[j + 1] ? words[j + 1].text : prevName;
        break;
      }
    }
    const joinName = alias || table.text;
    const on = `ON ${prevName}.column_name = ${joinName}.column_name, to say which columns link the two tables`;
    const condition = {
      using: 'USING (column_name), naming the column the two tables share',
      both: `${on} (or USING (column_name) if both tables share the column's name)`,
    }[options.joinStyle] || on;
    const place = `${alias ? `${table.text} AS ${alias}` : table.text}${next ? ` (before ${next.text.toUpperCase()})` : ''}`;
    return problem(
      text,
      `the JOIN with ${table.text} isn't finished yet. Right after ${place}, add ${condition}.`,
      table.from,
      table.to
    );
  }
  return null;
}
