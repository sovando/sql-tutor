/*
 * intro-topics.js: the "Topics & examples" area of 1: INTRO.
 *
 * Topics are bars, in order. Only the first is unlocked at the start; the
 * others are locked (grayed out with a lock) and sit at the bottom.
 * The student finishes a topic with its "I'm done" button: that topic closes
 * and moves up with a check mark, and the next one unlocks and opens.
 * Any unlocked topic can be opened to re-read it, but only one is open at a time.
 * Progress is remembered by the browser; "Start over" locks everything again.
 *
 * To change the topics, edit INTRO_TOPICS below. Each topic's content is
 * HTML in "body". Example SQL lines go through sqlExamples(), which shows them
 * in a fixed-width font with the keywords SELECT and AS colored (and FROM, in lines that start with select).
 * A comment (from "--" to the end of the line) is shown in gray italics. Comments
 * go on their own line under the example, so they never get cut off.
 */

// Words shown in the keyword color in the examples (outside quotes and comments).
const EXAMPLE_KEYWORDS = ['select', 'as'];
// FROM is colored too, but only in an example line that starts with SELECT.
const SELECT_ONLY_KEYWORDS = ['from'];
// Placeholder words shown as gray "code chips" in the examples (the student replaces them).
const EXAMPLE_PLACEHOLDERS = ['table_name', 'col1', 'col2', 'col3'];

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** One example line as HTML: keywords colored, quoted text and "-- comments" left alone. */
function highlightLine(line) {
  const commentAt = line.indexOf('--');
  const code = commentAt >= 0 ? line.slice(0, commentAt) : line;
  const comment = commentAt >= 0 ? line.slice(commentAt) : '';
  const keywords = /^\s*select\b/i.test(code) ? [...EXAMPLE_KEYWORDS, ...SELECT_ONLY_KEYWORDS] : EXAMPLE_KEYWORDS;
  // Split into quoted text and everything else, so a keyword inside quotes stays plain.
  const html = code
    .split(/("[^"]*"|'[^']*')/)
    .map((part, i) => {
      if (i % 2 === 1) return escapeHtml(part); // quoted text
      return escapeHtml(part).replace(/[A-Za-z_][A-Za-z_0-9]*/g, (word) => {
        if (keywords.includes(word.toLowerCase())) return `<span class="sql-keyword">${word}</span>`;
        if (EXAMPLE_PLACEHOLDERS.includes(word)) return `<span class="placeholder-chip">${word}</span>`;
        return word;
      });
    })
    .join('');
  return html + (comment ? `<span class="sql-comment">${escapeHtml(comment)}</span>` : '');
}

/** A block of example SQL lines, for reading (students type them themselves). */
function sqlExamples(lines) {
  const lineHtml = (l) =>
    /^\s*--/.test(l)
      ? `<code class="comment-line">${highlightLine(l.trim())}</code>` // a comment under the example above it
      : `<code>${highlightLine(l)}</code>`;
  return `<pre class="sql-examples">${lines.map(lineHtml).join('')}</pre>`;
}

export const INTRO_TOPICS = [
  {
    id: 'select',
    title: 'SELECT',
    body: sqlExamples([
      'select "display a string";',
      'select 1;',
      'select 2+3;',
      'select curdate();',
      'select now();',
      'select round(3.123, 2);',
      '  -- return a number at the 2 decimal mark, rounding up or down as appropriate',
      'select round(3.567, 2);',
      '  -- return a number at the 2 decimal mark, rounding up or down as appropriate',
      'select round(3.123);',
      '  -- no decimal places specified, rounding up or down to a whole number',      
      'select round(3.567);',
      '  -- no decimal places specified, rounding up or down to a whole number',
      'select ceiling(3.123);',
      '  -- always rounds up, always rounds to a whole number',
      'select truncate(3.123, 2);',
      '  -- cuts off after 2 decimal places, never rounding up or down',
      'select format(3.123, 2);',
      '  -- shown as a text string, with commas for thousands',
      '  -- cannot be used in calculations since it is a string',      
      'select 1 as "a number";',
      'select 2+3 as "a number";',
      'select now() as "the current date and time";',
    ]),
  },
  {
    id: 'from',
    title: 'FROM',
    body:
      '<p>To run the examples below:</p>' +
      '<ol>' +
      '<li>First select a table in the CONNECT bar.</li>' +
      '<li>Wherever you see <code>table_name</code> below, replace it with the name of the table you selected.</li>' +
      '<li>Wherever you see <code>col1</code>, <code>col2</code> or <code>col3</code>, replace it with a column name found in the table you selected.</li>' +
      '</ol>' +
      sqlExamples([
        'select * from table_name;',
        'select col1 from table_name;',
        'select col1, col2, col3 from table_name;',
        'select "dataset 1", table_name.* from table_name;',
        'select "a string", 1, 1 as "a number", 2+3 as "2 plus 3", now(), col1, col2 from table_name;',
      ]),
  },
  { id: 'where', title: 'WHERE', body: '<p class="placeholder">Examples for WHERE are coming soon.</p>' },
  { id: 'group-by', title: 'GROUP BY', body: '<p class="placeholder">Examples for GROUP BY are coming soon.</p>' },
  { id: 'order-by', title: 'ORDER BY', body: '<p class="placeholder">Examples for ORDER BY are coming soon.</p>' },
];

// The browser remembers how many topics are completed under this name.
const PROGRESS_KEY = 'sql-tutor-intro-progress';

const LOCK_ICON =
  '<svg class="topic-icon" viewBox="0 0 16 16" aria-hidden="true">' +
  '<rect x="3" y="7" width="10" height="7" rx="1.5" fill="currentColor"/>' +
  '<path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';

function readProgress(max) {
  try {
    const n = Number.parseInt(localStorage.getItem(PROGRESS_KEY) || '0', 10);
    return Number.isFinite(n) ? Math.min(Math.max(n, 0), max) : 0;
  } catch {
    return 0; // the browser may not allow reading; start at the beginning
  }
}

function saveProgress(n) {
  try {
    localStorage.setItem(PROGRESS_KEY, String(n));
  } catch {
    // Not remembered; progress still counts until the page is reloaded.
  }
}

/**
 * Build the topic bars inside `list`, and show the "Start over" link in
 * `startOverLink` once at least one topic is completed.
 */
export function setUpIntroTopics(list, startOverLink, topics = INTRO_TOPICS) {
  let completed = readProgress(topics.length); // topics 0 .. completed-1 are done
  let openIndex = Math.min(completed, topics.length - 1); // the one open topic (or -1 for none)

  function render() {
    list.replaceChildren();
    topics.forEach((topic, i) => {
      const done = i < completed;
      const current = i === completed;
      const locked = i > completed;
      const open = i === openIndex && !locked;

      const section = document.createElement('section');
      section.className = 'topic' + (done ? ' done' : '') + (current ? ' current' : '') + (locked ? ' locked' : '') + (open ? ' open' : '');

      const bar = document.createElement('button');
      bar.type = 'button';
      bar.className = 'topic-bar';
      bar.id = `topic-bar-${topic.id}`;
      bar.setAttribute('aria-expanded', String(open));
      bar.setAttribute('aria-controls', `topic-body-${topic.id}`);
      const marker = locked ? LOCK_ICON : done ? '<span class="topic-icon topic-check" aria-hidden="true">✓</span>' : '<span class="topic-icon topic-arrow" aria-hidden="true">' + (open ? '▾' : '▸') + '</span>';
      bar.innerHTML = `${marker}<span class="topic-title">${i + 1}. ${topic.title}</span>`;
      if (locked) {
        bar.disabled = true;
        bar.title = 'Finish the topics above to unlock this one.';
        bar.setAttribute('aria-label', `${i + 1}. ${topic.title} (locked)`);
      } else {
        if (done) bar.setAttribute('aria-label', `${i + 1}. ${topic.title} (completed)`);
        // Opening one topic closes the one that was open.
        bar.addEventListener('click', () => {
          openIndex = openIndex === i ? -1 : i;
          render();
          document.getElementById(bar.id)?.focus();
        });
      }
      section.append(bar);

      if (open) {
        const body = document.createElement('div');
        body.className = 'topic-body';
        body.id = `topic-body-${topic.id}`;
        body.setAttribute('role', 'region');
        body.setAttribute('aria-labelledby', bar.id);
        body.innerHTML = topic.body;

        if (current) {
          const next = topics[i + 1];
          const doneButton = document.createElement('button');
          doneButton.type = 'button';
          doneButton.className = 'primary topic-done';
          doneButton.textContent = next ? `I'm done. Next topic: ${next.title} ▸` : "I'm done with the INTRO topics ✓";
          doneButton.addEventListener('click', () => {
            completed = i + 1;
            saveProgress(completed);
            openIndex = next ? i + 1 : -1;
            render();
            const target = next ? document.getElementById(`topic-bar-${next.id}`) : list.querySelector('.topic-bar');
            target?.focus();
          });
          body.append(doneButton);
        }
        section.append(body);
      }
      list.append(section);
    });

    if (completed === topics.length) {
      const note = document.createElement('p');
      note.className = 'topics-finished';
      note.textContent = 'You have completed all the INTRO topics. Click any topic to review it.';
      list.append(note);
    }

    startOverLink.hidden = completed === 0;
  }

  startOverLink.addEventListener('click', (event) => {
    event.preventDefault();
    if (!window.confirm('Start the INTRO topics over? Every topic after SELECT will be locked again.')) return;
    completed = 0;
    openIndex = 0;
    saveProgress(0);
    render();
  });

  render();
}
