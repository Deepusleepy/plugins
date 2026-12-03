"use strict";

const Notes = (() => {
  const key = (value) => value.trim().normalize("NFC").toLowerCase();
  const find = (notes, query) => {
    const words = key(query).split(/\s+/).filter(Boolean);
    return notes.filter(({ title, body }) => {
      const haystack = key(title + "\n" + body);
      return words.every((word) => haystack.includes(word));
    }).sort((a, b) => a.title.localeCompare(b.title));
  };
  const named = (value, type) => {
    const normalized = value.trim().normalize("NFC");
    if (!normalized || normalized.length > 80 || /[\p{Cc}\[\]]/u.test(normalized)) {
      throw new Error(type + " needs 1–80 characters without brackets or control characters.");
    }
    return normalized;
  };
  const targets = (body) => {
    const links = new Map();
    for (const match of body.matchAll(/\[\[([^\[\]\n]+)\]\]/g)) {
      const title = match[1].trim();
      if (title && !links.has(key(title))) links.set(key(title), title);
    }
    return links;
  };
  const related = (note, notes) => {
    const outgoing = targets(note.body);
    const titles = new Map(notes.map((candidate) => [key(candidate.title), candidate]));
    return {
      links: Array.from(outgoing, ([id, title]) => ({ title, note: titles.get(id) })),
      backlinks: notes.filter((other) => other.id !== note.id && targets(other.body).has(key(note.title)))
        .sort((a, b) => a.title.localeCompare(b.title)),
    };
  };
  const validateChange = (notes, draft, expected) => {
    const current = notes.find((note) => note.id === draft.id);
    if ((current?.rev ?? null) !== expected) {
      throw new Error("This note changed in another tab. Copy your edits before reloading.");
    }
    const title = named(draft.title, "Title");
    if (draft.body.length > 100000) throw new Error("This note is too long.");
    if (notes.some((note) => note.id !== draft.id && key(note.title) === key(title))) {
      throw new Error("That title is already used in this notebook.");
    }
    return { ...draft, title, rev: (current?.rev ?? 0) + 1 };
  };
  return { key, find, named, targets, related, validateChange };
})();
if (typeof module !== "undefined") module.exports = Notes;
