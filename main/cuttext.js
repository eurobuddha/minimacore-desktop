/*
 * cuttext.js — shorten a text for a message WITHOUT cutting through a word (0.18.385, review R8). An address, a coin ID, a hash or a
 * path cut in half cannot be copied or looked up, so the cut falls at a word boundary: a word that runs past `max` is kept whole when it
 * is 130 characters or fewer (every Minima identifier is), and left out whole when it is longer. A text that is one word is never cut.
 * A text that holds a path (a / or a \) is never cut at all: a path may hold spaces ("/Volumes/External Drive/…"), review N7.
 */
const KEEP_WHOLE = 130;
function cutAtWord(text, max) {
  const s = String(text);
  if (s.length <= max) return s;
  // a text holding a path (a / or a \) is printed whole (review N7): a path may hold spaces, so no word boundary is known to be its end
  if (/[\\/]/.test(s)) return s;
  if (/\s/.test(s[max]) || /\s/.test(s[max - 1])) return s.slice(0, max).trimEnd() + "…";   // the cut already falls between words
  const start = s.slice(0, max).search(/\S+$/), after = s.slice(max).search(/\s/), end = after < 0 ? s.length : max + after;
  if (end - start <= KEEP_WHOLE || start <= 0) return end >= s.length ? s : s.slice(0, end) + "…";
  return s.slice(0, start).trimEnd() + "…";
}
module.exports = { cutAtWord, KEEP_WHOLE };
