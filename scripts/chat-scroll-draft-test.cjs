/* Keets scroll and draft regression checks, run entirely in plain Node.
 * Run: node --test scripts/chat-scroll-draft-test.cjs
 */
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ROOT = path.join(__dirname, "..");
const source = fs.readFileSync(path.join(ROOT, "renderer/chat.js"), "utf8");
// Check the contract before loading an old renderer that assumes a window exists.
const helpers = /module\.exports\s*=/.test(source) ? require("../renderer/chat.js") : {};
function helper(name) {
  assert.equal(typeof helpers[name], "function", `renderer/chat.js must export ${name} for plain Node regression checks`);
  return helpers[name];
}
function storage() {
  const values = new Map();
  return {
    getItem: (key) => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key)
  };
}
const PKA = "0x" + "a1".repeat(32), PKB = "0x" + "b2".repeat(32);

test("CSS: long conversations overflow downward from a reachable scroll origin", () => {
  const css = fs.readFileSync(path.join(ROOT, "renderer/chat.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  function rule(selector) {
    const blocks = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    const match = blocks.find(([, selectors]) => selectors.trim() === selector);
    assert.ok(match, `${selector} rule exists`);
    return match[2];
  }
  const pane = rule(".chat-msgs");
  assert.doesNotMatch(pane, /justify-content\s*:\s*(?:flex-)?end\b/, "flex-end pushes long conversations above the scroll origin");
  assert.match(pane, /overflow-y\s*:\s*(?:auto|scroll)\b/, "messages remain a scroll container");
  for (const selector of [".chat-shell", ".chat-main", ".chat-msgs"]) {
    assert.match(rule(selector), /min-height\s*:\s*0\b/, `${selector} can shrink inside the available height`);
  }
  assert.match(rule(".chat-msgs__inner"), /margin-top\s*:\s*auto\b/, "short conversations stay at the bottom");
});

test("scroll: follow at the end, preserve the reader's position above it, force on opening", () => {
  const shouldAutoScroll = helper("shouldAutoScroll");
  const long = { scrollHeight: 4000, clientHeight: 600 };
  assert.equal(shouldAutoScroll({ ...long, scrollTop: 0 }), false, "at the first message");
  assert.equal(shouldAutoScroll({ ...long, scrollTop: 900 }), false, "partway up the history");
  assert.equal(shouldAutoScroll({ ...long, scrollTop: 3320 }), false, "exactly 80 pixels from the end");
  assert.equal(shouldAutoScroll({ ...long, scrollTop: 3321 }), true, "79 pixels from the end");
  assert.equal(shouldAutoScroll({ ...long, scrollTop: 3400 }), true, "at the newest message");
  assert.equal(shouldAutoScroll({ scrollTop: 0, scrollHeight: 600, clientHeight: 600 }), true, "short conversation");
  assert.equal(shouldAutoScroll({ ...long, scrollTop: 0 }, true), true, "opening goes to the newest message");
});

test("drafts: isolate conversations and restore text and selection through new store instances", () => {
  const create = helper("createDraftStore"), ls = storage();
  const drafts = create(ls, () => 100);
  drafts.save(PKA, "  hello there\n", 2, 7);
  drafts.save(PKB, "other", 1, 4);
  const reopened = create(ls);
  assert.deepEqual(reopened.load(PKA), { text: "  hello there\n", start: 2, end: 7, ts: 100 });
  assert.deepEqual(reopened.load(PKB), { text: "other", start: 1, end: 4, ts: 100 });
  assert.equal(reopened.load("unknown"), null);
  reopened.clear(PKA);
  assert.equal(reopened.load(PKA), null);
  assert.equal(reopened.load(PKB).text, "other", "clearing one leaves the other");
  reopened.save(PKB, "", 0, 0);
  assert.equal(ls.getItem("chatDrafts"), null, "emptying the final draft removes the storage key");
});

test("drafts: bound text and caret without splitting a surrogate pair", () => {
  const drafts = helper("createDraftStore")(storage(), () => 100);
  drafts.save(PKA, "x".repeat(40000), 40000, -5);
  assert.equal(drafts.load(PKA).text.length, 32768);
  assert.equal(drafts.load(PKA).start, 32768);
  assert.equal(drafts.load(PKA).end, 0);
  drafts.save(PKA, "x".repeat(32767) + "😀", 32769, 32769);
  assert.equal(drafts.load(PKA).text, "x".repeat(32767));
  assert.equal(drafts.load(PKA).start, 32767);
  drafts.save(PKA, "x".repeat(32766) + "😀", 32768, 32768);
  assert.equal(drafts.load(PKA).text.length, 32768, "a complete pair at the limit is kept");
});

test("drafts: keep the 30 most recently edited, including updates within the same millisecond", () => {
  const create = helper("createDraftStore"), ls = storage();
  let time = 0;
  const drafts = create(ls, () => ++time);
  for (let i = 0; i < 30; i++) drafts.save(`peer-${i}`, `draft ${i}`, 0, 0);
  drafts.save("peer-0", "edited", 2, 2);
  drafts.save("new", "newest", 0, 0);
  assert.equal(Object.keys(JSON.parse(ls.getItem("chatDrafts"))).length, 30);
  assert.equal(drafts.load("peer-1"), null, "oldest untouched draft was evicted");
  assert.equal(drafts.load("peer-0").text, "edited");
  const sameTime = create(ls, () => time);
  sameTime.save("same-ms", "kept", 0, 0);
  assert.equal(sameTime.load("same-ms").text, "kept", "a just-edited draft wins timestamp ties");
  assert.equal(Object.keys(JSON.parse(ls.getItem("chatDrafts"))).length, 30);
});

test("drafts: bounding and updates are pure and sanitize stored records", () => {
  const bound = helper("boundDrafts"), update = helper("updateDrafts");
  const input = Object.freeze({
    [PKA]: Object.freeze({ text: "hello", start: -1, end: 999, ts: "5" }),
    empty: { text: "" }, wrong: { text: 123 }, missing: null
  });
  assert.deepEqual(bound(input), { [PKA]: { text: "hello", start: 0, end: 5, ts: 5 } });
  assert.deepEqual(update(input, PKA, "", 0, 0, 6), {});
  assert.equal(input[PKA].text, "hello", "update does not mutate its input");
  const overflow = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [i, { text: "d", ts: i }]));
  const bounded = bound(overflow);
  assert.equal(Object.keys(bounded).length, 30);
  assert.equal(bounded[9], undefined);
  assert.equal(bounded[39].text, "d");
  for (const invalid of [null, [], "text", 42]) assert.deepEqual(bound(invalid), {});
});

test("drafts: corrupt or unavailable storage is tolerated", () => {
  const create = helper("createDraftStore"), ls = storage(), drafts = create(ls);
  for (const value of ["{not json", "null", "[]", '"text"', "42"]) {
    ls.setItem("chatDrafts", value);
    assert.equal(drafts.load(PKA), null, value);
  }
  drafts.save(PKA, "recovered", 0, 0);
  assert.equal(drafts.load(PKA).text, "recovered");
  const unavailable = create({
    getItem() { throw new Error("storage denied"); },
    setItem() { throw new Error("storage full"); },
    removeItem() { throw new Error("storage denied"); }
  });
  assert.equal(unavailable.load(PKA), null);
  assert.doesNotThrow(() => unavailable.save(PKA, "still in the composer", 0, 0));
  assert.doesNotThrow(() => unavailable.clear(PKA));
});
