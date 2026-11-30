# Mapling

Your Freeplane mind maps on your Android phone or tablet. Open a map (`.mm` file) from Google Drive or any storage, read it, make quick changes anywhere (on the bus before a meeting, away from your computer), and save it back without losing anything Freeplane wrote. Or start a new map in a few taps, and finish it later in Freeplane.

<p>
<img src="fastlane/metadata/android/en-US/images/phoneScreenshots/1.png" alt="A meeting map, a node selected" width="240">
<img src="fastlane/metadata/android/en-US/images/phoneScreenshots/2.png" alt="A simple map created in a few taps" width="240">
<img src="fastlane/metadata/android/en-US/images/phoneScreenshots/3.png" alt="The main menu" width="240">
</p>

## What it does

- Open a map from Google Drive, the phone's storage or any document provider.
- **Create a simple map in seconds**: New map, then add branches one tap at a time. It is an ordinary Freeplane map, ready to be enriched in Freeplane.
- Edit the text of a node, add, delete and move nodes; undo and redo. Zoom with two fingers, move a node by holding it, fold and unfold branches.
- Only what you edit changes: notes, icons, styles, links and everything else Freeplane wrote are kept exactly as they were. Mapling tells you when a map holds content it does not display, and asks before deleting a branch that holds some.
- **Saves by itself** a few seconds after your last change, and when you leave the app (you can turn this off in Preferences). Unsaved changes are also kept as a draft, even if Android closes the app.
- Before saving, Mapling checks that the map was not changed elsewhere (on your computer, for instance); if it was, it waits for you, and you can save a copy to keep both versions.
- Recent maps in one gesture; the map you left open is opened again.
- English and French.

Supported format: maps written by Freeplane 1.12. Older (FreeMind included) and newer formats open read-only.

## Install

- **Google Play**: coming soon (Android 8 or later).
- **APK**: coming with the first release.
- **Build it yourself**: see [android/README.md](android/README.md).

No account, no ads, no tracking, and no network access: the app asks for no permission at all. See the [privacy policy](PRIVACY.md).

## Try it in a browser

Online: <https://benoitmercier.me/mapling-web/>. Or run it locally:

```
npm install
npm run build
python3 -m http.server 8765    # or any static file server, from the repository root
```

Then open <http://localhost:8765/web/>, and open a `.mm` file (for instance from `fixtures/`).

- Select a node by clicking it, or with the arrows, PageUp and PageDown (first and last sibling); edit its text by double-clicking it (or F2, End, Home for the caret at the start), Enter to validate, Shift+Enter (or the ↵ button) for a new line; add, delete, undo and redo with the toolbar or Freeplane's keys (Enter for a sibling, Insert or Tab for a child, Delete, Ctrl+Z, Ctrl+Y, Ctrl+S; Ctrl+arrows move a node); drag a node onto another to move it.
- A small lock marks a text that can only be edited in Freeplane (rich text); a small dot marks content that is kept but not shown (icons, attributes, links to other maps…). Select the node to see what it holds.
- A small page before a node's text marks a note: touch it, or the Note button, to read the note over the whole map; the back arrow returns, Escape too (from editing, it goes back to reading first). Markdown notes are shown formatted, as in Freeplane; they, and new ones, are written in place, with a bar for bold, italic, headings, lists and tasks, whose checkboxes are ticked with a touch (Ctrl+B and Ctrl+I for bold and italic; Enter continues a list, Shift+Enter does not); a double tap on a note read edits it, as on a node; HTML notes, Freeplane's default, are edited in place too (bold, italic, headings, lists), unless they hold what Mapling does not show, such as images: those are only read. New notes are written in Markdown.
- A browser cannot write to the file you opened: *Download a copy* saves the result, and the map counts as saved only once you confirm the copy is where you want it. Until then, unsaved changes are kept as a draft in the browser.

## Principles

- The `.mm` file is the only source of truth: only what you edit changes; notes, icons, styles and everything else are kept as they are.
- No network access, no account, no tracking: the app opens and writes your documents through the system's document picker ([privacy policy](PRIVACY.md)).
- A small core shared by all platforms, with thin native shells around it.

## Documentation

- [Architecture](docs/ARCHITECTURE.md): how the core and its map view work.
- [Bridge contract](docs/BRIDGE.md): everything needed to write a new shell (Android, iOS, web).
- [Android app](android/README.md): building, installing, testing.
- [Contributing](CONTRIBUTING.md): workflow, license of contributions, file headers.

## Development

Requires Node 24 or later.

```
npm install     # dev dependencies only: typescript, @xmldom/xmldom
npm test        # tests: core (round trips on every test map in fixtures/) and web shell drafts
npm run check   # type check
npm run build   # compile the core to core/dist
npm run build:web  # build, then assemble the web shell in web/dist, ready to host anywhere
```

## License

GPL-3.0-or-later, with an additional permission for distribution through app stores: see [LICENSE](LICENSE) and [LICENSE-EXCEPTION.md](LICENSE-EXCEPTION.md).

Uses [jsMind](https://github.com/hizzgdev/jsmind) (BSD-3-Clause) and [marked](https://github.com/markedjs/marked) (MIT). The Android build uses the [Gradle](https://gradle.org) wrapper (`android/gradlew`, `android/gradle/wrapper/`, Apache-2.0). The Android app uses [AndroidX](https://developer.android.com/jetpack/androidx) and [Material Components](https://github.com/material-components/material-components-android) (Apache-2.0), and icons from [Material Symbols](https://github.com/google/material-design-icons) (Apache-2.0, see `android/LICENSE-material-symbols.txt`). Mapling is not affiliated with the Freeplane project.
