"use strict";

(() => {
  const el = (id) => document.getElementById(id);
  const status = (message) => { el("status").textContent = message; };
  const editor = el("editor");
  const title = el("title");
  const body = el("body");
  let db;
  let notebooks = [];
  let project = "inbox";
  let notes = [];
  const selectionKey = "project-notes.last-notebook";
  let active = null;
  let busy = false;

  function id() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  function open() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open("ardia-project-notes", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("notebooks", { keyPath: "id" }).add({ id: "inbox", name: "Inbox" });
        request.result.createObjectStore("notes", { keyPath: "id" }).createIndex("project", "project");
      };
      request.onblocked = () => reject(new Error("Close other Project Notes tabs and reload."));
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
  }

  function transaction(name, mode, operation) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(name, mode);
      let value;
      let failure;
      const abort = (error) => { failure = error; tx.abort(); };
      tx.onabort = () => reject(failure || tx.error || new Error("Local storage operation failed."));
      tx.oncomplete = () => resolve(value);
      try { operation(tx.objectStore(name), (next) => { value = next; }, abort); }
      catch (error) { abort(error); }
    });
  }

  function readNotebooks() {
    return transaction("notebooks", "readonly", (store, done) => {
      const request = store.getAll();
      request.onsuccess = () => done(request.result.sort((a, b) => a.name.localeCompare(b.name)));
    });
  }

  function readNotes(notebook) {
    return transaction("notes", "readonly", (store, done) => {
      const request = store.index("project").getAll(notebook);
      request.onsuccess = () => done(request.result);
    });
  }

  function saveNote(draft, expected) {
    return transaction("notes", "readwrite", (store, done, abort) => {
      const request = store.index("project").getAll(draft.project);
      request.onsuccess = () => {
        try {
          const saved = Notes.validateChange(request.result, draft, expected);
          store.put(saved);
          done(saved);
        } catch (error) { abort(error); }
      };
    });
  }

  async function run(operation) {
    if (busy) return;
    busy = true;
    const controls = Array.from(document.querySelectorAll("input, select, textarea, button"));
    controls.forEach((control) => { control.disabled = true; });
    try { await operation(); }
    catch (error) { status(error?.message || "Could not open local storage."); }
    finally {
      busy = false;
      controls.forEach((control) => { control.disabled = false; });
      renderEditorState();
    }
  }

  function item(list, label, onClick, current = false) {
    const li = document.createElement("li");
    if (onClick) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      if (current) button.setAttribute("aria-current", "true");
      button.addEventListener("click", () => { if (!busy) onClick(); });
      li.append(button);
    } else li.textContent = label;
    list.append(li);
  }

  function dirty() { return active && (title.value !== active.title || body.value !== active.body); }

  function mayLeave() {
    if (!dirty()) return true;
    status("Save your edits first, or use Reload saved note to discard them.");
    return false;
  }

  function renderList() {
    const list = el("notes");
    list.replaceChildren();
    const matches = Notes.find(notes, el("search").value);
    if (!matches.length) item(list, notes.length ? "No matching notes." : "No saved notes yet.");
    for (const note of matches) item(list, note.title, () => {
      if (active?.id !== note.id && mayLeave()) select(note);
    }, active?.id === note.id);
  }

  function renderEditorState() {
    editor.hidden = !active;
    el("references").hidden = !active;
    el("delete").hidden = !active?.rev;
    el("reload").textContent = active?.rev ? "Reload saved note" : "Clear draft";
  }

  function renderLinks() {
    if (!active) return;
    const { links, backlinks } = Notes.related({ ...active, title: title.value, body: body.value }, notes);
    const outgoing = el("links");
    const incoming = el("backlinks");
    outgoing.replaceChildren();
    incoming.replaceChildren();
    const openNote = (note) => () => { if (active?.id !== note.id && mayLeave()) select(note); };
    if (!links.length) item(outgoing, "No note links.");
    if (!backlinks.length) item(incoming, "No backlinks.");
    for (const link of links) item(outgoing, link.note?.title ?? link.title + " (not found)", link.note && openNote(link.note));
    for (const note of backlinks) item(incoming, note.title, openNote(note));
  }

  function select(note, message = "") {
    active = note;
    title.value = note?.title ?? "";
    body.value = note?.body ?? "";
    el("confirm-delete").hidden = true;
    renderEditorState();
    renderList();
    renderLinks();
    status(message || "Save before switching tabs. Notes stay on this device.");
  }

  function renderNotebooks() {
    el("notebook").replaceChildren(...notebooks.map(({ id, name }) => new Option(name, id, false, id === project)));
  }

  async function changeNotebook(next) {
    const current = await readNotes(next);
    project = next;
    try { localStorage.setItem(selectionKey, next); } catch { /* Notes still use IndexedDB. */ }
    notes = current;
    renderNotebooks();
    el("search").value = "";
    select(null, "Select a note or start a new one.");
  }

  function newNote() {
    if (!mayLeave()) return;
    select({ id: id(), project, title: "", body: "", rev: null });
    title.focus();
  }

  el("notebook").addEventListener("change", (event) => {
    const next = event.target.value;
    event.target.value = project;
    if (mayLeave()) void run(() => changeNotebook(next));
  });
  el("add-notebook").addEventListener("submit", (event) => {
    event.preventDefault();
    if (!mayLeave()) return;
    const input = el("notebook-name");
    void run(async () => {
      const name = Notes.named(input.value, "Notebook name");
      const next = { id: id(), name };
      await transaction("notebooks", "readwrite", (store, done, abort) => {
        const request = store.getAll();
        request.onsuccess = () => {
          if (request.result.some((notebook) => Notes.key(notebook.name) === Notes.key(name))) {
            abort(new Error("A notebook already uses that name."));
          } else { store.add(next); done(); }
        };
      });
      notebooks = await readNotebooks();
      input.value = "";
      await changeNotebook(next.id);
    });
  });
  el("search").addEventListener("input", renderList);
  el("new-note").addEventListener("click", newNote);
  editor.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!active || busy) return;
    // run disables controls, so capture the draft before entering it.
    const draft = { ...active, title: title.value, body: body.value };
    void run(async () => {
      const saved = await saveNote(draft, draft.rev);
      active = saved;
      notes = await readNotes(project);
      select(saved, "Saved locally.");
    });
  });
  el("reload").addEventListener("click", () => {
    if (!active) return;
    void run(async () => {
      if (active.rev === null) { select(null, "Draft cleared."); return; }
      notes = await readNotes(project);
      select(notes.find((note) => note.id === active.id) ?? null, "Loaded the latest saved copy.");
    });
  });
  el("delete").addEventListener("click", () => {
    if (active && !mayLeave()) return;
    el("confirm-delete").hidden = false;
    el("cancel-delete").focus();
  });
  el("cancel-delete").addEventListener("click", () => {
    el("confirm-delete").hidden = true;
    el("delete").focus();
  });
  el("do-delete").addEventListener("click", () => {
    if (!active?.rev || !mayLeave()) return;
    const { id: noteId, rev } = active;
    void run(async () => {
      await transaction("notes", "readwrite", (store, done, abort) => {
        const request = store.get(noteId);
        request.onsuccess = () => {
          if (request.result?.rev !== rev) abort(new Error("This note has changed. Reload it before deleting."));
          else { store.delete(noteId); done(); }
        };
      });
      notes = await readNotes(project);
      select(null, "Note deleted.");
    });
  });

  window.addEventListener("beforeunload", (event) => { if (dirty()) event.preventDefault(); });
  void run(async () => {
    db = await open();
    notebooks = await readNotebooks();
    let previous;
    try { previous = localStorage.getItem(selectionKey); } catch { /* Start in Inbox. */ }
    await changeNotebook(notebooks.some((notebook) => notebook.id === previous) ? previous : project);
  }).then(() => {
    if (!db) for (const control of document.querySelectorAll("input, select, textarea, button")) control.disabled = true;
  });
})();
