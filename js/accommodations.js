/*
 * accommodations.js: the one place that answers "may this student do X?"
 *
 * Today there is no student identity (SQL-Tutor is anonymous), so no one has
 * an accommodation and the answer comes only from the instructor's setting
 * PASTE_ALLOWED at the top of app.js.
 *
 * Later, when students are recognized (an access code or a login), only
 * hasAccommodation() changes. The rest of the app keeps calling pasteAllowed().
 * See claude/course-setup-and-accounts.md in the project.
 */

/**
 * Does this student have the named accommodation? ("paste" is the only one so far.)
 * Not wired to anything yet, so it is false for everyone.
 */
function hasAccommodation(name) { // eslint-disable-line no-unused-vars
  return false;
}

/**
 * May the student paste into the SQL editor?
 * allowedForEveryone: the instructor's PASTE_ALLOWED setting in app.js.
 */
export function pasteAllowed(allowedForEveryone = false) {
  return allowedForEveryone === true || hasAccommodation('paste');
}
