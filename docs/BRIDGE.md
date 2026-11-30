# BRIDGE.md — Contract between the core and the shells

> Protocol version: **1**.
> This contract may still change until the first release; after that, any incompatible change increments the version.

## 1. Purpose

This document is **everything a developer needs to read to write a new shell** (Android, iOS, Web, desktop). They do not need to know jsMind or the `.mm` format.

Division of responsibilities:

| Core (`core/`, JS) | Shell (native) |
|---|---|
| Decode and encode the file (encoding, XML) | Pick and open a document |
| Display the map and handle interactions | Read and write the document's bytes |
| Apply changes to the DOM | Display the WebView and the native UI (menu, Save button) |
| Report the "modified" state | Detect write conflicts |

The shell never reads or parses the file's content.

## 2. Protocol principles

- **JSON messages**, in both directions, for everything that reads or changes the map. This works the same way with `addJavascriptInterface` or `WebMessagePort` (Android), `WKScriptMessageHandler` (iOS) and a plain function call (Web). The one exception is two pure functions the core also provides, `MindCore.webLink` and `MindCore.typedLink` (section 3): they read and change nothing, and only apply the core's rules for links to a text.
- **Everything is asynchronous.** A request from the shell carries a `requestId`; the core's response repeats the same `requestId`.
- **Bytes in base64.** File content travels as base64 of the raw bytes, never as a decoded string. The core decodes and encodes them: it supports UTF-8, which Freeplane writes, and keeps a byte order mark if there is one. A file declaring another encoding, in UTF-16 or with invalid UTF-8 is refused with `UNSUPPORTED_ENCODING`.
- Every message carries `"v": 1` (protocol version).
- **Additions keep the version.** New messages and new fields may be added without changing `v`: a shell ignores the messages and fields it does not know (`titleChanged` and `title` were added this way). Changing or removing one changes `v`.

## 3. Entry points

### Shell → core

The core exposes one global function for the messages:

```js
window.MindCore.receive(messageJson: string)
```

and, outside the messages, two pure functions, which read and change nothing:

```js
window.MindCore.webLink(text: string): string | null
window.MindCore.typedLink(text: string, current?: string | null): string
```

`webLink` returns the address the core shows as a link for this text (`http` or `https` only, normalized by the standard URL parser), or `null`. `typedLink` returns the link `setLink` writes for a text the user typed, `current` being the node's link (see `setLink`). A shell can thus tell beforehand, by the very same rules, whether a link the user types will be shown: `webLink(typedLink(text, link))`.

### Core → shell

The shell provides, **before the core is loaded**, a single global function:

```js
window.MindShell.send(messageJson: string)
```

Adaptation examples:

- Android (`addJavascriptInterface`): a Kotlin object exposed under the name `MindShell` with a method `@JavascriptInterface fun send(json: String)`. For the other direction: `webView.evaluateJavascript("MindCore.receive(" + jsonQuoted + ")", null)`.
- iOS: a small script injected at startup that defines `MindShell.send = (m) => webkit.messageHandlers.mindShell.postMessage(m)`.
- Web: `MindShell.send` is an ordinary JS function of the reference page.

## 4. Shell → core messages

### `load` — load a map

```json
{ "v": 1, "type": "load", "requestId": "r1",
  "name": "Project.mm", "data": "<base64 of the bytes>", "readOnly": false, "locale": "fr" }
```

Response: `loaded` or `error`.

`locale` (optional, e.g. `"fr"`, `"fr-CA"`) is the user's language. The core shows no interface text, but some map content is provided by Freeplane in the reader's language, such as the root of a new map ("New Mindmap", "Nouvelle carte"): the core displays it in this language, in English by default.

To restore a draft (see section 6), send the draft's bytes with `"restoredDraft": true`: the map is then considered modified from the start, since it differs from the file.

To show a version of the file made elsewhere in place of the open map, send `"onlyIfUnmodified": true`: the map is replaced only if nothing would be lost, otherwise the core answers `MAP_MODIFIED` and keeps it. The core decides a moment later, once the edits already on their way are applied: a text just validated counts as a change, and so does a text being typed, not validated yet (the map does not hold it).

### `save` — get the content to write

```json
{ "v": 1, "type": "save", "requestId": "r2" }
```

Response: `saveData` or `error`. The core does **not** consider the map saved at this point: it only records which revision of the map this content holds, under a `saveId` it creates (see section 6).

### `saved` — confirm a successful write

```json
{ "v": 1, "type": "saved", "saveId": 3 }
```

Send only after a successful write, with the `saveId` of the `saveData` whose bytes were written. The core returns to the "not modified" state and emits `dirtyChanged` **only if the map has not changed since that `save`**; otherwise it stays modified. A `saved` with an unknown or already confirmed `saveId`, or for a map that is no longer loaded, is ignored. If the write fails, the shell sends nothing: the map stays modified.

### `setReadOnly`

```json
{ "v": 1, "type": "setReadOnly", "readOnly": true }
```

Used for example after a detected conflict, to prevent further changes. `"readOnly": false` has no effect on a map that is read-only because of the file itself (format version or duplicate IDs, see `loaded`). A note being typed is written in the map first, so that nothing typed is lost, and is then read (`noteChanged`, `editing: false`); a note shown is reported again with its `editable` as the map now allows. Made editable again, the map leaves a note read until the shell sends `editNote`.

### `flushDraft`

```json
{ "v": 1, "type": "flushDraft" }
```

Asks for a draft of the current state right away, typically when the app goes to the background (`onPause` on Android). The core **always** answers with `draftData`, even if nothing changed since the last one: it cannot know whether that one reached the disk.

### `undo` / `redo`

```json
{ "v": 1, "type": "undo" }
{ "v": 1, "type": "redo" }
```

Undoes or redoes the last change, typically from the native menu. While a note is being edited (`noteChanged` with `editing: true`), it acts on the note's text in its editor only, without changing the map; while a note is only read, it is ignored (the shell hides its Undo and Redo: the map's history comes back once the note is closed); on the map, it acts on the map. Ignored when there is nothing to undo or redo (see `historyChanged`). Undoing the map back to the last saved state makes it unmodified again (`dirtyChanged`).

### `center`

```json
{ "v": 1, "type": "center" }
```

Scrolls the map so that the selected node, or the root when nothing is selected, is in the middle of the view (as far as the map extends). Useful on small screens. Not an edit: also available on a read-only map.

### `zoomIn` / `zoomOut`

```json
{ "v": 1, "type": "zoomIn" }
{ "v": 1, "type": "zoomOut" }
```

Zooms in or out by one step, around the middle of the view (Freeplane's Alt+Up and Alt+Down). Not an edit: also available on a read-only map.

### `openNote`

```json
{ "v": 1, "type": "openNote", "id": "ID_1964929139" }
```

Shows the note of node `id` over the map, read (see `noteChanged`), as touching its note icon does: any node, with or without a note, in any map; a node without a note shows an empty one. The node becomes the selected one and is centered, so that the map shows it once the note is closed (a node folded away cannot be selected: its nearest ancestor shown is). A note shown already, of this node or another, is replaced in one step; if it was being edited, what was typed is written first (see `editNote`). This is also how the shell goes to the previous or next node (`noteChanged`'s `previous` and `next`). Refused with `OUTDATED_COMMAND` when the node no longer exists. The shell offers it whenever a node is selected (`selectionChanged`).

### `editNote`

```json
{ "v": 1, "type": "editNote", "editing": true }
```

Starts or stops editing the note shown (the shell's pencil and eye; the core does the same on F2, see `noteChanged`). `true` edits it when it is `editable`: a Markdown note as plain text in a text area, an HTML note in place, formatted; focused either way (see `noteChanged`); ignored otherwise, or when no note is shown. `false` writes what was typed in the map, as one edit undone with `undo` (a task box typed with stray spaces at the start of a list item, `[ x]` or `[  ]`, is written `[x]` or `[ ]`, the only forms that show a checkbox), and shows the note read again. An HTML note is written as the page holds it, through the same filter as when it is shown, in its `<body>` only (its `<head>` and the rest are kept); unchanged, it is not written. A new note is created only once something is typed, as Freeplane writes it (`CONTENT-TYPE="plain/markdown"`, its text in `<text>`, before the node's children), and a note left blank is removed, as in Freeplane; `MODIFIED` changes. What is typed is also written before a draft (`flushDraft`) or a save (`save`), without leaving the editor. Each change is told by `noteChanged`.

### `formatNote`

```json
{ "v": 1, "type": "formatNote", "format": "bold" }
```

Applies a format to the selection of the note being edited, each button a toggle, as on GitHub. In Markdown: `bold` and `italic` surround it with `**` or `*`, or take away those around it (or selected with it), `***` being both (an empty selection gets the caret between the marks; a second press takes them away); `bulletList`, `numberedList` and `taskList` put `- `, `1. `, `2. `… or `- [ ] ` at the start of each line it touches, in place of the list mark it had, or take it away when all of them had that one already (a task, checked or not, counts as a task); `heading` puts `# ` at the start of each line, and on a line that is already a heading makes it one level deeper (`# ` gives `## `, up to `###### `, then no heading), its space kept. In HTML, the browser's editing does it: `bold` and `italic` as Freeplane writes them (`<span style="font-weight: bold;">`), the lists as `<ul>` and `<ol>`, `heading` makes the paragraph `<h1>`, then one level deeper, and `<h6>` a paragraph again; `taskList` does nothing (offer it only for `format: "markdown"`, see `noteChanged`). The editor's own undo takes it back. Ignored when no note is edited. The shell's buttons must not take the focus from the note's text, so that the keyboard stays open.

### `closeNote`

```json
{ "v": 1, "type": "closeNote" }
```

Closes the note shown over the map (see `noteChanged`), typically from the shell's back arrow or its system "back", in one step whether it is read or edited: what was typed is written first (see `editNote`). The map shows its node again, selected and centered. Ignored when no note is shown.

### `deleteNote`

```json
{ "v": 1, "type": "deleteNote", "id": "ID_1964929139" }
```

Removes the note of node `id`, whatever its kind (Markdown, HTML…), without asking: **the shell asks for confirmation first** (e.g. "Delete this note?"). What was being typed in it is dropped. `MODIFIED` changes. An edit like the others: undone with `undo`. Shown over the map, the note closes (`noteChanged` with `null`), returning to its node on the map where `undo` can bring it back. Ignored on a read-only map, and on a node with no note in the map (a new note being typed is kept); refused with `OUTDATED_COMMAND` when the node no longer exists. The shell offers it while a note is shown (`noteChanged`'s `hasNote`).

### `moveNode`

```json
{ "v": 1, "type": "moveNode", "id": "ID_1964929139", "direction": "up" }
```

Moves node `id` as Freeplane's Ctrl+arrows do (`direction`: `up`, `down`, `left` or `right`):

- `up` and `down`: before or after its sibling; from the first, it goes to the end, and from the last, to the start. Among the root's children, only those on its side count.
- Toward the root (`left` on the right side, `right` on the left side): it becomes the sibling of its parent, right after it. A child of the root changes sides.
- Away from the root: it becomes the last child of the sibling before it on its side, else of the one after it. That sibling is unfolded, so that the node stays in sight.

Nothing happens when the node cannot move (the root, or no sibling to go to). An edit like the others: undone with `undo`. Ignored on a read-only map; refused with `OUTDATED_COMMAND` when the node no longer exists.

### `setLink`

```json
{ "v": 1, "type": "setLink", "id": "ID_1964929139", "link": "https://www.freeplane.org/" }
{ "v": 1, "type": "setLink", "id": "ID_1964929139", "link": null }
```

Sets the link of node `id` as the user typed it, or removes it with `null` or a blank text. An address typed without a scheme (`example.com`, `www.example.com/page`) is written with `https://`, since Freeplane reads a link without one as a file next to the map; a map's name (`notes.mm`, `notes.mm#ID_123`) stays such a file. Any other text is kept as typed (not checked: a text that is not a web address is simply not shown as a link). The current link typed again is unchanged, even one without a scheme. A new link is written right after `MODIFIED`, as Freeplane 1.12 does, and `MODIFIED` changes. An edit like the others: undone with `undo`, and reported by `dirtyChanged` and `selectionChanged`. Ignored on a read-only map; refused with `OUTDATED_COMMAND` when the node no longer exists. The shell offers it from `selectionChanged`: its `link` to modify, or its `textLink` to start from.

### `editText` / `addChild` / `addSibling` / `deleteNode`

```json
{ "v": 1, "type": "addChild", "id": "ID_1964929139" }
{ "v": 1, "type": "deleteNode", "id": "ID_1964929139", "revision": 12, "requestId": "r7" }
```

Editing commands from the native menu. Each names its target node, `id`, taken from the latest `selectionChanged`: a selection change between the menu and the command cannot redirect it. They are ignored when the map is read-only. A command whose node no longer exists is refused with `OUTDATED_COMMAND`.

- `editText` opens the text editor on the selected node, if its text can be edited.
- `addChild` and `addSibling` add a node and open its editor at once. The node is created in the map only when its text is validated, with no text when its placeholder is validated untouched or emptied, as Freeplane allows; Escape removes it, and the map stays unmodified.
- `deleteNode` removes the node and its whole branch, without asking: **the shell asks for confirmation first** when `selectionChanged` reports hidden content in the branch, with a summary such as "Delete this node, 3 sub-nodes, 1 note and 2 icons?". Deleting can be undone.
- `deleteNode` also sends back the `revision` of the `selectionChanged` the decision was based on. If the map changed since (an undo may have put a note back into the branch, for instance), the deletion is refused with `OUTDATED_COMMAND`: the shell then uses the latest `selectionChanged` and asks again if needed. The check is deliberately strict: any change invalidates it.

## 5. Core → shell messages

### `ready` — core loaded, ready to receive

```json
{ "v": 1, "type": "ready", "coreVersion": "1.0.0" }
```

The shell sends no message before `ready`.

### `loaded`

```json
{ "v": 1, "type": "loaded", "requestId": "r1",
  "nodeCount": 412, "readOnlyNodes": 7, "readOnly": false,
  "mapVersion": "freeplane 1.12.15", "title": "Team meeting",
  "hiddenContent": ["details", "icon"], "warnings": [] }
```

- `readOnlyNodes`: number of nodes whose **text** cannot be edited (rich text, or no text at all). These nodes can still be moved, deleted, or given children.
- `readOnly`: whether the **whole map** is read-only: nothing can be changed, either because the shell asked for it in `load` or because of its format version (see below).
- `mapVersion`: the `version` attribute of `<map>`, as found in the file.
- `title`: the root's text as displayed (plain text, possibly on several lines; a text Freeplane provides, such as a new map's root, in the user's language). Shells show it with the file's name, so that the user sees both what the map is about and which file holds it. Kept up to date by `titleChanged`.
- `hiddenContent`: kinds of content present in the map but not displayed by Mapling, and kept intact. The shell tells the user once when opening the map (e.g. "This map contains details and icons that are not shown. They are kept."). Kinds, always in this order: `note`, `details`, `attribute`, `link`, `icon`, `connector`, `image`. A node's web link (http or https) is displayed (see `openLink`), so it is not counted; its other links are (inside the map, to another map, mail). A note is displayed on demand (see `noteChanged`), so it is not counted either; images inside it are, since a note is shown without them, and so are its links other than web ones, which cannot be followed from it. Images and link targets inside rich text count too, since rich text is shown as plain text. `note` appears only in `branch.hidden` (see `selectionChanged`). Formatting (fonts, colors, clouds, edge styles) is not reported.
- `warnings`: non-blocking notices, each an object with a stable `code`. The shell displays them translated from the `code`.

| Warning code | Meaning | Effect |
|---|---|---|
| `FORMAT_TOO_OLD` | Written by FreeMind or by a Freeplane version older than the supported range | Map opened read-only. Suggest opening and saving it with a recent Freeplane |
| `FORMAT_TOO_NEW` | Written by a Freeplane version newer than the supported range | Map opened read-only. Suggest checking for a Mapling update |
| `DUPLICATE_IDS` | Two nodes share the same `ID`, so edits could reach the wrong node | Map opened read-only. Suggest opening and saving it with Freeplane |

Example:

```json
{ "v": 1, "type": "loaded", "requestId": "r1",
  "nodeCount": 35, "readOnlyNodes": 0, "readOnly": true, "mapVersion": "0.9.0", "title": "Projects",
  "hiddenContent": [], "warnings": [ { "code": "FORMAT_TOO_OLD" } ] }
```

The core only modifies format versions it has been tested against, and only maps whose node IDs are unique. A read-only state caused by the file itself cannot be lifted by the shell.

### `saveData`

```json
{ "v": 1, "type": "saveData", "requestId": "r2", "saveId": 3, "data": "<base64 of the bytes>" }
```

`saveId` identifies this content. The core creates it and never reuses it, even across maps, so a confirmation can never apply to content it did not produce, whatever the shell's `requestId` values. The shell sends it back unchanged in `saved`.

### `dirtyChanged`

```json
{ "v": 1, "type": "dirtyChanged", "dirty": true }
```

Emitted on every state change. The shell uses it to enable "Save" and to warn before quitting.

### `titleChanged`

```json
{ "v": 1, "type": "titleChanged", "title": "Team meeting, Monday" }
```

Sent when the root's text changes after `loaded` (edited, undone, redone): the new value of `title`.

### `draftData`

```json
{ "v": 1, "type": "draftData", "revision": 7, "data": "<base64 of the bytes>" }
{ "v": 1, "type": "draftData", "revision": 8, "data": null }
```

The current state of the loaded map, to be kept as a local draft (see section 6). Sent one second after the first change not yet sent (later changes do not postpone it, so drafts keep coming during continuous editing, at most one per second), and at once on `flushDraft`. `data: null` means the map is no longer modified: delete the draft. A `draftData` always concerns the map currently loaded.

### `selectionChanged`

```json
{ "v": 1, "type": "selectionChanged", "node": {
    "id": "ID_1964929139", "revision": 12, "root": false, "textEditable": true,
    "link": null, "linkAsTyped": null, "textLink": "https://www.freeplane.org/", "note": false,
    "hidden": { "details": 1, "icon": 2 },
    "branch": { "descendants": 3, "hidden": { "note": 1, "details": 1, "icon": 2 } } } }
{ "v": 1, "type": "selectionChanged", "node": null }
```

Sent whenever what the shell knows about the selected node changes: another node is selected, the map changed (new `revision`), or the node was removed or became read-only. `node` is `null` when nothing is selected; every successfully loaded map starts with no selection, then its root is selected: a `selectionChanged` for the root follows `loaded`, unless the user selected a node meanwhile (a failed load keeps the current selection). The shell uses it to enable its commands:

| Field | Use |
|---|---|
| `id` | Target of the editing commands |
| `revision` | Revision of the map described here; sent back with `deleteNode` |
| `root` | The root cannot be deleted, and has no siblings: disable Delete and Add sibling |
| `textEditable` | Whether the text can be edited, by a double tap or `editText` (false for rich text, or a read-only map; a text on several lines is editable). In an editable map, false means the node shows a lock: explain it while it is selected (its text can only be edited in Freeplane; the node can still be moved or deleted) |
| `link` | The node's link as written, whatever its kind (`null`: none). Offer to modify or remove it (`setLink`) |
| `linkAsTyped` | The same link as offered for editing: without the `https://` that `setLink` adds back (`example.com` for `https://example.com`), else as written (`null`: none) |
| `textLink` | The first web address written in the node's text, as written (`null`: none). Offer it as the link to add |
| `note` | Whether the node has a note (`openNote` shows any node's note, even none yet) |
| `hidden` | Content of the node itself that is not displayed, by kind (as in `hiddenContent`: never `note`): what its dot stands for. Explain it while the node is selected (e.g. "1 details, 2 icons, kept") |
| `branch.descendants` | Number of nodes under the selected one, removed with it |
| `branch.hidden` | Content of the branch that is not displayed, by kind (same kinds as `hiddenContent`), including connectors from elsewhere pointing into the branch, and its notes: shown only on demand, they would go unseen. Ask for confirmation before `deleteNode` when it is not empty |

### `historyChanged`

```json
{ "v": 1, "type": "historyChanged", "canUndo": true, "canRedo": false }
```

Emitted whenever the possibility to undo or redo changes: in the note's text editor while a note is being edited (`noteChanged` with `editing: true`), none while a note is only read (both `false`), in the map otherwise. The shell uses it to enable its Undo and Redo commands. The map's history is cleared on every `load`.

### `openLink`

```json
{ "v": 1, "type": "openLink", "url": "https://www.freeplane.org/" }
```

The user touched the icon of a node's web link. The shell opens the address apart from the map: the system's browser on a phone, a new tab on the web. The core sends only `http` and `https` addresses; Freeplane commands (`execute:`, `menuitem:`…) are never sent. The shell may check the scheme again.

### `noteChanged`

```json
{ "v": 1, "type": "noteChanged", "note": {
    "id": "ID_1964929139", "title": "Budget", "format": "markdown", "editable": true, "editing": false,
    "hasNote": true, "previous": "ID_452131666", "next": "ID_173224275" } }
{ "v": 1, "type": "noteChanged", "note": null }
```

A note is now shown over the whole map, or closed (`null`). The user touched the note icon of a node, or the shell sent `openNote`; the core shows the note itself, read. Read, HTML is shown without what could run code, reach the network or leave the note's area (scripts, event attributes, images, links other than `http` and `https`, styles other than text, colors, sizes and boxes); Markdown is rendered as Freeplane renders it, then shown the same way; other plain text (LaTeX…) as written. In a Markdown note read and `editable`, touching a task's checkbox, or near it, checks or unchecks it, as on GitHub: `[ ]` becomes `[x]` in the text, or back, as one edit undone with `undo` once the note is closed; `MODIFIED` changes. No message comes for it but `dirtyChanged`; the note stays shown, read.

| Field | Meaning |
|---|---|
| `title` | The node's text as displayed (plain text, possibly on several lines, possibly empty) |
| `format` | `markdown`, `html` or `text` (other plain text: LaTeX…). A node without a note says `markdown`: a new note is written in Markdown. The shell offers the formats that apply (`formatNote`: no task list in HTML) |
| `editable` | Whether it can be edited (`editNote`), in an editable map: a Markdown note, or none yet; an HTML note that the core shows whole, nothing of it left out (no image, form control, comment, script, link other than a web one, or style other than those shown, see above). Any other note (an HTML one not shown whole, LaTeX…), or any note of a read-only map, is only read |
| `editing` | Whether it is being edited: a Markdown note as plain text, an HTML note in place, formatted; else it is read |
| `hasNote` | Whether the node has a note in the map (false on a node without one, even while a new note is being typed): offer to delete it (`deleteNote`) when the map is editable |
| `previous`, `next` | The nodes before and after it, every node of the map in pre-order (the root, then each child's branch in document order); `null` on the root and on the last node |

While a note is shown, the shell shows `title` in its title bar, with a way back (back arrow, system "back") that sends `closeNote`, while keeping Save, and Undo and Redo only while `editing` (they then act on the note's text alone; hidden while it is read); in its bottom bar, in place of the node's commands, it offers to delete the note (`deleteNote`, with confirmation, enabled when `hasNote` in an editable map), the previous and next nodes (`openNote`), and between them a pencil (`editNote` with `true`, enabled when `editable`) that becomes an eye while `editing` (`editNote` with `false`); it disables commands on the map's nodes that are covered by the note (such as `center`). While `editing`, it shows its format bar (`formatNote`) above the bottom bar, and its Undo and Redo buttons must not take the focus from the note's text. The core reads the note's own keys: Ctrl+< or Ctrl+> close it (keeping what was typed), Escape too once it is read (a note edited is read first, keeping what was typed, as the eye does; unlike a node's text, whose Escape gives up what was typed), F2 switches between reading and editing, as the pencil and eye do (told by `noteChanged`); a double tap on a note read edits it too, not on a link or near a task's checkbox (the caret goes where it was tapped: an HTML note keeps its scroll, a Markdown note's text area scrolls to it; in the editor, a double tap selects a word), while it is edited Ctrl+B and Ctrl+I make the selection bold or italic, as `formatNote` does (no key for the other formats), and Enter in a Markdown list starts its next item (Shift+Enter: a plain line break), Ctrl+Z, Ctrl+Y (or Ctrl+Shift+Z) and Ctrl+S go to the shell as `shortcut` (`undo`, `redo`, `save`; undo and redo do nothing while it is read), and while it is read, PageUp and PageDown show the previous and next node's note. The core also closes the note on its own (another map loaded; the note or its node removed): the shell follows `noteChanged` only.

### `shortcut`

```json
{ "v": 1, "type": "shortcut", "command": "moveNode", "direction": "up" }
```

A key of one of the shell's commands was pressed on the map, outside a text being edited. The keys are Freeplane's: Enter `addSibling`, Insert or Tab `addChild`, Delete `deleteNode`, Ctrl+arrows `moveNode` (with its `direction`), Ctrl+Z `undo`, Ctrl+Y or Ctrl+Shift+Z `redo`, Ctrl+S `save`, Alt+Up `zoomIn`, Alt+Down `zoomOut`, Ctrl+K `editLink`, Ctrl+Enter `followLink` (open the selected node's web link), Ctrl+< or Ctrl+> `openNote` (with or without Shift, which some keyboards need for > or <). Cmd counts as Ctrl. The shell runs the command as its own button or menu entry would, only when that one could be used now, and with the same rules (the confirmation of a deletion); otherwise it ignores the key. The core reads the keys so that every shell has the same ones, and so that they never act while a text is typed.

### `error`

```json
{ "v": 1, "type": "error", "requestId": "r1",
  "code": "PARSE_ERROR", "message": "…" }
```

`requestId` is absent for an error not tied to a request.

`code` is stable and is what the shell uses to display a translated message to the user. `message` is a technical detail in English, intended for logs.

| Code | Meaning |
|---|---|
| `PARSE_ERROR` | Unreadable file or invalid XML |
| `NOT_A_MAP` | Valid XML but not a map (`<map>` missing) |
| `UNSUPPORTED_ENCODING` | Unsupported encoding |
| `NO_MAP_LOADED` | `save` received with no map loaded |
| `PROTOCOL_VERSION` | Unsupported `v` version |
| `OUTDATED_COMMAND` | An editing command targets a node that no longer exists, or a deletion was confirmed before the map changed |
| `MAP_MODIFIED` | `load` with `onlyIfUnmodified` refused: the open map is modified, or a text is being typed. The shell lets the user choose (keep a copy, reload, continue) |
| `INTERNAL` | Unexpected core error |

## 6. Typical lifecycle

```
Shell                            Core
   │  (loads the WebView)          │
   │ ◄──────────── ready ──────────│
   │── load (r1) ─────────────────►│
   │ ◄─────────── loaded (r1) ─────│
   │          … the user edits …
   │ ◄──── dirtyChanged(true) ─────│
   │── save (r2) ─────────────────►│
   │ ◄────────── saveData (r2) ────│
   │  checks for conflict, writes   │
   │  the bytes                     │
   │── saved (saveId) ────────────►│
   │ ◄──── dirtyChanged(false) ────│
```

### Saves, concurrent edits and map changes

The user may keep editing while a save is being written, or open another map before it completes. The core therefore ties each `save` to the revision it holds:

- the core counts revisions: every change to the map creates a new one, and numbering continues across loaded maps, so a revision never designates two different maps (even a reloaded version of the same document);
- `save` records the current revision under a new `saveId`, returned in `saveData`;
- `saved` marks the map unmodified only if its revision is still the one recorded; any later change keeps it modified;
- every `load` starts a new session: confirmations of saves made in a previous session are ignored.

```
Shell                            Core
   │── save (r2) ─────────────────►│  revision 5 recorded as saveId 3
   │ ◄──── saveData (r2, saveId 3) │
   │  writing…    (user edits)     │  revision 6, still dirty
   │── saved (saveId 3) ──────────►│  5 ≠ 6: stays dirty, no dirtyChanged
```

### Drafts: recovering unsaved changes

A mobile system may kill a backgrounded app without notice, and a phone may crash or run out of battery. Unsaved changes are therefore kept in a local draft, without ever writing the document itself. What can be recovered is **the last draft actually written**: the window of loss is reduced to about a second plus the write time, not removed.

- The core sends `draftData` at most one second after any change, and on `flushDraft`.
- **The shell owns persistence.** It keeps only the latest `draftData` received, and a single writer persists it (write or delete) until it succeeds; a newer message replaces the pending one. So a failed write is retried with the latest state, and an older write can never recreate a deleted draft. No acknowledgement goes back to the core.
- Each write is atomic (temporary file, then rename) and stored in private storage with the document it belongs to, the time of the draft, and what the draft is based on: the document's content as last read or successfully saved. A fingerprint of that content is more reliable than a modification date, which some providers (Google Drive) only update once their upload ends, minutes later when offline.
- A restored draft keeps what it was based on, so that a change made elsewhere is still reported if it is restored again. After a successful save, the shell takes the bytes written as the new basis and sends `flushDraft`: a draft left by later changes is then rewritten on that basis, even if no further change follows.
- `draftData` with `data: null` means the map is unmodified again (saved, or changes undone): the draft is deleted.
- If drafts cannot be written for a while (e.g. storage full), the shell tells the user that unsaved changes are not protected.
- When a document with a draft is opened again, the shell offers to restore or discard it, and says so if the document changed since. Restoring is a `load` of the draft with `"restoredDraft": true`.

## 7. Shell obligations

- [ ] Define `window.MindShell.send` before the core is loaded.
- [ ] Wait for `ready` before sending any message.
- [ ] Pass the file's bytes **untransformed** (no decoding, no line-ending normalization).
- [ ] Before writing: check that the document still holds what the map is based on (its content as last read or saved, compared by fingerprint: modification dates are unreliable, see section 6). If it was changed elsewhere, do not write: let the user save a copy elsewhere (keeping both versions), overwrite, or cancel.
- [ ] Send `saved` only after a confirmed write, with the `saveId` of the `saveData` whose bytes were written.
- [ ] Remember which document each `save` belongs to, and write its bytes to that document only, even if another map was opened meanwhile.
- [ ] Write one save at a time per document, in request order, and send the `saved` confirmations in that order: the last confirmation must match what the file holds.
- [ ] Warn the user before quitting, closing the map or opening another one if `dirty` is true.
- [ ] Keep only the latest `draftData`; persist it with a single writer (atomic write, or delete on `data: null`), retrying until it succeeds; delete the draft when the user discards the changes.
- [ ] Tell the user when drafts cannot be written.
- [ ] Send `flushDraft` when the app goes to the background.
- [ ] When opening a document that has a draft, offer to restore or discard it, and warn if the document changed since the draft.
- [ ] Display error messages from the `code`, translated in the user's language; never show `message` as-is.
- [ ] Display `loaded` warnings from their `code`, translated; when `readOnly` is true, hide or disable editing and saving.
- [ ] Tell the user once, when a map opens, about its `hiddenContent` (kept but not displayed).
- [ ] Enable the Undo and Redo commands according to `historyChanged`, and the editing commands according to `selectionChanged`.
- [ ] While a node with a lock or a dot is selected, explain what the mark means (`textEditable`, `hidden`), without taking room otherwise. The core's stylesheet offers the same marks for that (`.mapling-lock-mark`, `.mapling-dot-mark`).
- [ ] Run a `shortcut` as the matching command, only when that command is enabled.
- [ ] While `noteChanged` reports a note, show its `title` with a way back that sends `closeNote`, offer in the bottom bar to delete the note (`deleteNote`, with confirmation), go to the previous and next nodes (`openNote`) and edit or read the note (`editNote`), and hide or disable the commands on the map's nodes; hide Undo and Redo while it is read; while it is `editing`, offer its formats (`formatNote`) above the bottom bar, with buttons (Undo and Redo included) that do not take the focus.
- [ ] Ask for confirmation before `deleteNode` when the selected branch holds hidden content, with a translated summary; send the node's `id` and the `revision` the confirmation was based on, and ask again on `OUTDATED_COMMAND`.
- [ ] Serve the core's resources locally; no network access.

## 8. Reference implementation

The web shell in [`web/`](../web/) implements this contract end to end, in a desktop browser: when in doubt, its behavior is the reference. It is plain JavaScript, with no build step:

| File | Role |
|---|---|
| `web/index.html` | The page: toolbar, messages, and the `#mapling` element the core draws in. It loads `shell.js` (which defines `window.MindShell`), then jsMind, then the core (`core/dist/main.js`). |
| `web/shell.js` | Opening a file, the messages of sections 4 and 5, enabling commands, confirmations, explanations of the marks, translations. |
| `web/drafts.js` | Draft storage, tested in Node (`web/test/drafts.test.js`). |
| `web/i18n/*.json` | The shell's texts, in English and French. |

What a browser cannot do, and how the web shell deals with it (a native shell does better):

- **Writing the opened file**: a page can only offer a download. The shell calls it *Download a copy*, and sends `saved` only when the user confirms the copy is saved: until then the map stays modified and its draft is kept.
- **Identifying a document**: a page gets a file's name, not its path. Drafts are tied to the name and to a SHA-256 fingerprint of the opened content; a draft made on another file with the same name is offered with a warning, and kept if declined.
- **Durable storage**: drafts are kept in `localStorage`, which the user or the browser may clear.
- **Conflicts**: there is no document to check, so section 7's obligation about them does not apply.
