const test = require("node:test");
const assert = require("node:assert/strict");
const Notes = require("../page/model.js");

const note = (id, title, body = "", rev = 1) => ({ id, project: "inbox", title, body, rev });

test("searches normalized words in title and body", () => {
  const a = note("1", "Café design", "Run the fixture");
  assert.deepEqual(Notes.find([a, note("2", "Fixture")], "CAFE\u0301 fixture"), [a]);
});

test("finds unique links, unresolved links, and incoming links", () => {
  const a = note("1", "Roadmap", "[[ Launch ]] [[launch]] [[Missing]]");
  const b = note("2", "Launch", "[[ROADMAP]]");
  assert.deepEqual(Notes.related(a, [a, b]), {
    links: [{ title: "Launch", note: b }, { title: "Missing", note: undefined }],
    backlinks: [b],
  });
});

test("validates names and caps a body", () => {
  assert.throws(() => Notes.named("   ", "Title"), /Title/);
  assert.throws(() => Notes.named("[[name]]", "Title"), /Title/);
  assert.throws(() => Notes.validateChange([], note("1", "Valid", "x".repeat(100001)), null), /too long/);
});

test("checks duplicate names and rejects stale revisions rather than overwriting", () => {
  const a = note("1", "Café", "saved");
  assert.throws(() => Notes.validateChange([a], note("2", " CAFE\u0301 "), null), /already used/);
  assert.throws(() => Notes.validateChange([a], note("1", "Café", "stale"), null), /changed/);
  assert.throws(() => Notes.validateChange([], a, 1), /changed/);
  assert.deepEqual(Notes.validateChange([a], { ...a, title: " Updated " }, 1), note("1", "Updated", "saved", 2));
});
