# Project Notes

Keep local Markdown notebooks in a normal Ardia tab or beside the page you're working on. Create a notebook for each project, write and search notes, and link them with `[[Note title]]`. A linked note shows which other notes point to it. Links and title matching stay inside the current notebook.

## Try it in Ardia

On macOS with Ardia 0.2.50 or later, copy the entire `project-notes` folder to `~/.config/ardia/plugins/project-notes` (do not use the repository's settings-only install script). In **Settings → Plugins**, enable **Project Notes**. In the command bar, run **Open Project Notes** or **Open Project Notes Beside This Tab**.

Choose **New note**, enter a title and Markdown, then **Save note** before switching to another browser tab. In two open views, a stale save refuses to overwrite a more recent edit. Copy any unsaved text before choosing **Reload saved note**. Renaming a note doesn't rewrite other notes' link text.

Notebooks are selected inside the plugin; they don't automatically map to Ardia Spaces. Storage is on this device in Ardia's isolated plugin WebKit store. No plugin permissions, helper, shell, network access, telemetry, or account are required. Removing the plugin also removes its local store. Copy any notes you intend to keep before removing it.

## Scope

Project Notes is a local notebook. It doesn't include a terminal, file editor, Git panel, or sync.

Run the permission-free model tests with `node --test plugins/project-notes/test/model.test.cjs` from the repo root.
