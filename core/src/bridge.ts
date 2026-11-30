// SPDX-FileCopyrightText: 2026 Benoit Mercier
// SPDX-License-Identifier: GPL-3.0-or-later

// The core side of the contract in docs/BRIDGE.md: JSON messages with the shell.
// Platform-neutral: the shell's `send` function and the view are passed in.

import { MapError } from './errors.ts';
import { linkAsTyped, MindMap, type BranchSummary, type Direction, type HiddenKind, type Note, type ViewNode } from './map.ts';
import { isSafeHtml, safeNoteContent, tidyTaskBoxes, toggleTask, type NoteFormat } from './note.ts';
import { MapSession } from './session.ts';

export const PROTOCOL_VERSION = 1;
export const CORE_VERSION = '1.0.4';

/**
 * A draft is sent this long after the first change not yet sent; later changes
 * do not postpone it. So drafts are at most one per period, and never later.
 */
export const DRAFT_DELAY_MS = 1000;

export type BridgeErrorCode =
  | 'PARSE_ERROR'
  | 'NOT_A_MAP'
  | 'UNSUPPORTED_ENCODING'
  | 'NO_MAP_LOADED'
  | 'PROTOCOL_VERSION'
  | 'OUTDATED_COMMAND'
  | 'MAP_MODIFIED'
  | 'INTERNAL';

export type WarningCode = 'FORMAT_TOO_OLD' | 'FORMAT_TOO_NEW' | 'DUPLICATE_IDS';

/** Editing commands from the shell's menu; each names its target node. */
export type Command = 'editText' | 'addChild' | 'addSibling' | 'deleteNode';

/** What the shell needs to know about the selected node to enable its commands. */
export interface SelectedNode {
  id: string;
  /** Revision of the map this report describes; `deleteNode` sends it back. */
  revision: number;
  root: boolean;
  textEditable: boolean;
  /** The node's link as written, whatever its kind (null: none); `setLink` changes it. */
  link: string | null;
  /** The link as offered for editing: without the https:// that `setLink` adds back. */
  linkAsTyped: string | null;
  /** The first web address in the node's text (null: none), to offer as its link. */
  textLink: string | null;
  /** Whether the node has a note; `openNote` shows it, or a new one. */
  note: boolean;
  /** Content of this node that is not displayed, by kind (what its dot stands for). */
  hidden: Partial<Record<HiddenKind, number>>;
  branch: BranchSummary;
}

/** A key of the map for one of the shell's commands (see shortcutOf); `direction` for moveNode only. */
export type Shortcut = {
  command: 'addChild' | 'addSibling' | 'deleteNode' | 'moveNode' | 'undo' | 'redo' | 'save'
    | 'zoomIn' | 'zoomOut' | 'editLink' | 'followLink' | 'openNote';
  direction?: Direction;
};

/** The note shown over the map, as told to the shell (noteChanged). */
export interface ShownNote {
  id: string;
  /** The node's text, as displayed. */
  title: string;
  /**
   * Its format: `html` or `markdown` (also a node without a note, as a new one is written), or
   * `text` (other plain text: LaTeX…). The shell shows the formats that apply (formatNote).
   */
  format: 'markdown' | 'html' | 'text';
  /**
   * Whether it can be edited now (editNote), in an editable map: a Markdown note, or none
   * yet; an HTML note shown whole (isSafeHtml).
   */
  editable: boolean;
  /** Whether it is being edited (Markdown in a text area, HTML in place); else it is read. */
  editing: boolean;
  /** Whether the node has a note in the map (deleteNote removes it); not while a new one is only typed. */
  hasNote: boolean;
  /** The nodes before and after it in the map's pre-order (MindMap.nodeKeys); null at either end. */
  previous: string | null;
  next: string | null;
}

/** Shown for a node without a note: an empty Markdown note, written only once something is typed. */
const NO_NOTE: Note = { text: '', markdown: true };

/** Messages from the shell. */
export type ShellMessage = { v: number; requestId?: string } & (
  | {
      type: 'load';
      name: string;
      data: string;
      readOnly?: boolean;
      restoredDraft?: boolean;
      locale?: string;
      onlyIfUnmodified?: boolean;
    }
  | { type: 'flushDraft' }
  | { type: 'save' }
  | { type: 'saved'; saveId: number }
  | { type: 'setReadOnly'; readOnly: boolean }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'center' }
  | { type: 'setLink'; id: string; link: string | null }
  | { type: 'moveNode'; id: string; direction: Direction }
  | { type: 'zoomIn' }
  | { type: 'zoomOut' }
  | { type: 'openNote'; id: string }
  | { type: 'editNote'; editing: boolean }
  | { type: 'formatNote'; format: NoteFormat }
  | { type: 'closeNote' }
  | { type: 'deleteNote'; id: string }
  | { type: Command; id: string; revision?: number }
);

/** Messages to the shell (`v` is added when sending). */
export type CoreMessage =
  | { type: 'ready'; coreVersion: string }
  | {
      type: 'loaded';
      requestId?: string;
      nodeCount: number;
      readOnlyNodes: number;
      readOnly: boolean;
      mapVersion: string;
      title: string;
      hiddenContent: HiddenKind[];
      warnings: { code: WarningCode }[];
    }
  | { type: 'titleChanged'; title: string }
  | { type: 'saveData'; requestId?: string; saveId: number; data: string }
  | { type: 'dirtyChanged'; dirty: boolean }
  | { type: 'draftData'; revision: number; data: string | null }
  | { type: 'historyChanged'; canUndo: boolean; canRedo: boolean }
  | { type: 'selectionChanged'; node: SelectedNode | null }
  | { type: 'openLink'; url: string }
  | { type: 'noteChanged'; note: ShownNote | null }
  | ({ type: 'shortcut' } & Shortcut)
  | { type: 'error'; requestId?: string; code: BridgeErrorCode; message: string };

/** What the bridge needs from the display (the jsMind adapter, or a fake in tests). */
export interface View {
  /**
   * Displays the map. `keepViewState` is true when the same map is shown again
   * (undo, redo): selection and scroll position are then kept (folding comes
   * from the map itself).
   */
  show(root: ViewNode, readOnly: boolean, keepViewState: boolean): void;
  setReadOnly(readOnly: boolean): void;
  /** Runs a menu command on an existing node (never called when the map is read-only). */
  command(name: Command, key: string): void;
  /** Scrolls so that this node, or the root when null, is in the middle of the view. */
  center(key: string | null): void;
  /** Selects this node, or its nearest ancestor shown when it is folded away, and centers it. */
  reveal(key: string): void;
  /** Zooms in or out by one step, around the middle of the view. */
  zoom(direction: 'in' | 'out'): void;
  /** Whether a text is being typed, not validated yet: the map does not hold it. */
  editing(): boolean;
  /** Shows a note over the map, read or `editing` (Markdown in a text area, HTML in place), or closes it (null). */
  showNote(note: Note | null, editing: boolean): void;
  /** The text of the note being edited; null when none is, or an HTML one. */
  noteText(): string | null;
  /** The content of the HTML note being edited, as the page holds it; null when none is. */
  noteHtml(): Element | null;
  /** Applies a Markdown format to the selection of the note being edited. */
  formatNote(format: NoteFormat): void;
  /** Undoes or redoes a change of the note being edited, in its editor's own history. */
  undoNote(direction: 'undo' | 'redo'): void;
  /** What the note being edited can undo and redo; the view calls noteInput when this may change. */
  noteHistory(): { canUndo: boolean; canRedo: boolean };
}

class BridgeError extends Error {
  readonly code: BridgeErrorCode;

  constructor(code: BridgeErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export class Bridge {
  private readonly send: (json: string) => void;
  private readonly view: View;
  private session: MapSession | null = null;
  private shellReadOnly = false;
  /** The user's language, for the texts Freeplane provides itself (e.g. a new map's root). */
  private locale = 'en';
  /** Revision held by the content of each save not yet confirmed, by saveId. */
  private readonly pendingSaves = new Map<number, number>();
  /** Save identities come from the core, never reused, even across maps. */
  private lastSaveId = 0;
  private reported = { dirty: false, canUndo: false, canRedo: false };
  private reportedTitle: string | null = null; // the root's text, last told to the shell
  /** Revision of the last draft sent (not necessarily written: the shell owns that); null when none. */
  private draftRevision: number | null = null;
  private draftTimer: ReturnType<typeof setTimeout> | null = null;
  /** Key of the node selected in the view, and what was last reported about it. */
  private selectedKey: string | null = null;
  private reportedSelection = 'null'; // as JSON, to compare with the next report
  /** Key of the node whose note is shown over the map (null when none is), and whether it is edited. */
  private noteKey: string | null = null;
  private noteEditing = false;

  constructor(send: (json: string) => void, view: View) {
    this.send = send;
    this.view = view;
  }

  /** Tells the shell that the core is ready to receive messages. */
  start(): void {
    this.post({ type: 'ready', coreVersion: CORE_VERSION });
  }

  /** Entry point for the shell (window.MindCore.receive). */
  receive(json: string): void {
    let message: ShellMessage | undefined;
    try {
      message = JSON.parse(json) as ShellMessage;
      if (message.v !== PROTOCOL_VERSION) {
        throw new BridgeError('PROTOCOL_VERSION', `Unsupported protocol version: ${message.v}`);
      }
      this.handle(message);
    } catch (error) {
      this.post({ type: 'error', requestId: message?.requestId, ...describe(error) });
    }
    this.reportState();
  }

  /** The whole map is read-only, because of the file or at the shell's request. */
  get readOnly(): boolean {
    return !!this.session && (this.session.map.readOnly || this.shellReadOnly);
  }

  /** The root's text, as displayed: shells show it with the file's name. */
  private title(): string | null {
    return this.session ? this.session.map.text(this.session.map.rootKey, this.locale) : null;
  }

  /** What the view displays for the open map, in the user's language. */
  projection(): ViewNode | null {
    return this.session ? this.session.map.toView(this.locale) : null;
  }

  /** The open map, for the view adapter; null before the first successful load. */
  get current(): MapSession | null {
    return this.session;
  }

  /** A web link touched in the view (http or https, see webLink): the shell opens it. */
  openLink(url: string): void {
    this.post({ type: 'openLink', url });
  }

  /**
   * Shows the note of any node over the map, read, and tells the shell: on a node without a
   * note, an empty one. The node is selected and centered, so that the map shows it once the
   * note is closed. A note being edited, of this node or another, is written first.
   */
  openNote(key: string): void {
    if (!this.session?.map.has(key)) return;
    this.stopEditingNote();
    this.noteKey = key;
    this.showNote(false);
    this.view.reveal(key);
  }

  /** Shows the note before or after the one shown, in the map's pre-order (PageUp, PageDown). */
  stepNote(offset: -1 | 1): void {
    const target = this.shownNote()?.[offset < 0 ? 'previous' : 'next'];
    if (target) this.openNote(target);
  }

  /** Switches the note shown between read and edited (F2), as the shell's pencil and eye do. */
  toggleNoteEditing(): void {
    this.editNote(!this.noteEditing);
  }

  /**
   * Escape: a note edited is read again, keeping what was typed (as the eye does); a note read
   * is closed. Unlike a node's text, whose Escape gives up what was typed.
   */
  escapeNote(): void {
    if (this.noteEditing) this.editNote(false);
    else this.closeNote();
  }

  /** Shows the note shown again, read or edited, and tells the shell. */
  private showNote(editing: boolean): void {
    const key = this.noteKey as string;
    this.noteEditing = editing;
    this.view.showNote((this.session as MapSession).map.note(key) ?? NO_NOTE, editing);
    this.post({ type: 'noteChanged', note: this.shownNote() });
    this.reportState();
  }

  /** What the shell is told about the note shown; null when none is. */
  private shownNote(): ShownNote | null {
    const key = this.noteKey;
    const map = this.session?.map;
    if (key === null || !map?.has(key)) return null;
    const keys = map.nodeKeys();
    const index = keys.indexOf(key);
    const note = map.note(key);
    return {
      id: key,
      title: map.text(key, this.locale),
      format: !note || ('markdown' in note && note.markdown) ? 'markdown' : 'html' in note ? 'html' : 'text',
      editable: this.noteEditable(key),
      editing: this.noteEditing,
      hasNote: map.note(key) !== null,
      previous: keys[index - 1] ?? null,
      next: keys[index + 1] ?? null,
    };
  }

  /**
   * In an editable map, a Markdown note, or none yet, can be edited, and an HTML note that
   * the page shows whole (isSafeHtml), in a `<body>` as setHtmlNote needs; any other is only read.
   */
  private noteEditable(key: string): boolean {
    const note = (this.session as MapSession).map.note(key);
    if (this.readOnly) return false;
    if (!note) return true;
    return 'html' in note ? note.html.tagName.toLowerCase() === 'body' && isSafeHtml(note.html) : note.markdown;
  }

  /** Starts or stops editing the note shown (the shell's pencil and eye); ignored when nothing changes. */
  private editNote(editing: boolean): void {
    const key = this.noteKey;
    if (key === null || editing === this.noteEditing || (editing && !this.noteEditable(key))) return;
    this.stopEditingNote();
    this.showNote(editing);
  }

  /**
   * Checks or unchecks the `index`-th task of the Markdown note read (taskStates), as one edit
   * undone like the others; false when it cannot: a note only read, edited, or the task not found.
   */
  toggleNoteTask(index: number): boolean {
    const key = this.noteKey;
    if (key === null || this.noteEditing || !this.noteEditable(key)) return false;
    const note = (this.session as MapSession).map.note(key);
    const text = note && 'text' in note ? toggleTask(note.text, index) : null;
    if (text === null) return false;
    this.edit((map) => map.setNote(key, text));
    return true;
  }

  /**
   * Writes the note being edited into the map, as an edit undone like the others: a Markdown
   * one with its task boxes tidied, an HTML one as safeNoteContent makes it.
   */
  private commitNote(): void {
    const key = this.noteKey;
    if (key === null || !this.noteEditing || this.readOnly || !this.session?.map.has(key)) return;
    const text = this.view.noteText();
    const html = this.view.noteHtml();
    if (text !== null) this.edit((map) => map.setNote(key, tidyTaskBoxes(text)));
    else if (html) this.edit((map) => map.setHtmlNote(key, safeNoteContent(html)));
  }

  /**
   * Stops editing the note, if it is edited, keeping what was typed; the map is drawn again,
   * since its node may have got or lost its note icon.
   */
  private stopEditingNote(): void {
    if (!this.noteEditing) return;
    this.commitNote();
    this.noteEditing = false;
    if (this.session) this.view.show(this.session.map.toView(this.locale), this.readOnly, true);
  }

  /**
   * Closes the note shown over the map, if any, keeping what was typed (the shell's back,
   * Ctrl+< and Ctrl+>, Escape once the note is read); the map shows its node again.
   */
  closeNote(): void {
    const key = this.noteKey;
    if (key === null) return;
    this.stopEditingNote();
    this.noteKey = null;
    this.view.showNote(null, false);
    if (this.session?.map.has(key)) this.view.reveal(key);
    this.post({ type: 'noteChanged', note: null });
    this.reportState();
  }

  /**
   * Removes the note of a node, whatever its kind, as one edit undone like the others; what is
   * being typed in it is dropped. Shown, it closes (back to the map, where undo can bring it
   * back). Ignored on a node with no note in the map: a new note being typed is kept, as
   * nothing could bring it back.
   */
  private deleteNote(key: string): void {
    const session = this.session;
    if (!session) throw new BridgeError('NO_MAP_LOADED', 'No map loaded');
    if (this.readOnly) return;
    if (!session.map.has(key)) throw new BridgeError('OUTDATED_COMMAND', `Unknown node: ${key}`);
    if (!session.map.note(key)) return;
    const shown = key === this.noteKey;
    if (shown) this.noteEditing = false;
    this.edit((map) => map.removeNote(key));
    this.view.show(session.map.toView(this.locale), this.readOnly, true); // without its note icon
    if (shown) this.closeNote();
  }

  /** The note being edited changed, typed or undone: the shell learns what it can undo. */
  noteInput(): void {
    this.reportState();
  }

  /** A key pressed on the map, outside a text being edited: the shell runs the command, if it can. */
  shortcut(shortcut: Shortcut): void {
    this.post({ type: 'shortcut', ...shortcut });
  }

  /** Records the node selected in the view (null: none); the shell is told what it can do with it. */
  select(key: string | null): void {
    this.selectedKey = key;
    this.reportState();
  }

  /** Applies an edit coming from the view, then reports the new state to the shell. */
  edit<T>(operation: (map: MindMap) => T): T {
    const session = this.session;
    if (!session) throw new MapError('UNKNOWN_NODE', 'No map loaded');
    if (this.readOnly) throw new MapError('READ_ONLY_MAP', 'The map is read-only');
    const result = session.edit(operation);
    this.reportState();
    return result;
  }

  private handle(message: ShellMessage): void {
    switch (message.type) {
      case 'load':
        if (message.onlyIfUnmodified) return this.loadIfUnmodified(message);
        return this.load(message.requestId, message.data, !!message.readOnly, !!message.restoredDraft, message.locale);
      case 'flushDraft':
        // Always answered: the core cannot know whether the last draft reached the disk.
        this.commitNote(); // a note being typed is in the map, and so in the draft
        if (this.session) this.sendDraft();
        return;
      case 'save':
        return this.save(message.requestId);
      case 'saved':
        return this.saved(message.saveId);
      case 'setReadOnly': {
        // A note being typed is kept, then read, before the map is locked.
        const editing = this.noteEditing;
        if (message.readOnly) this.stopEditingNote();
        this.shellReadOnly = !!message.readOnly;
        if (this.session) this.view.setReadOnly(this.readOnly);
        // The shell learns whether the note shown can be edited now.
        if (this.noteKey !== null) {
          if (editing !== this.noteEditing) this.showNote(false);
          else this.post({ type: 'noteChanged', note: this.shownNote() });
        }
        return;
      }
      case 'undo':
      case 'redo':
        return this.history(message.type);
      case 'center':
        // Not an edit: also available on a read-only map.
        if (this.session) this.view.center(this.selection()?.id ?? null);
        return;
      case 'setLink':
        return this.setLink(message.id, message.link);
      case 'moveNode':
        return this.moveNode(message.id, message.direction);
      case 'zoomIn':
      case 'zoomOut':
        // Not an edit: also available on a read-only map.
        if (this.session) this.view.zoom(message.type === 'zoomIn' ? 'in' : 'out');
        return;
      case 'openNote':
        if (!this.session) throw new BridgeError('NO_MAP_LOADED', 'No map loaded');
        if (!this.session.map.has(message.id)) throw new BridgeError('OUTDATED_COMMAND', `Unknown node: ${message.id}`);
        return this.openNote(message.id);
      case 'editNote':
        return this.editNote(!!message.editing);
      case 'formatNote':
        if (this.noteEditing) this.view.formatNote(message.format);
        return;
      case 'closeNote':
        return this.closeNote();
      case 'deleteNote':
        return this.deleteNote(message.id);
      case 'editText':
      case 'addChild':
      case 'addSibling':
      case 'deleteNode':
        return this.command(message.type, message.id, message.revision);
      default:
        throw new BridgeError('INTERNAL', `Unknown message type: ${(message as { type: string }).type}`);
    }
  }

  /**
   * Replaces the map only if nothing would be lost: not modified, and no text being typed.
   * Decided in a later task: jsMind reports a validated text a moment later (setTimeout 0),
   * and the map is modified only then; reports already on their way come first.
   */
  private loadIfUnmodified(message: ShellMessage & { type: 'load' }): void {
    setTimeout(() => {
      try {
        this.commitNote(); // a note being typed counts as a change
        if (this.session?.dirty || this.view.editing()) {
          throw new BridgeError('MAP_MODIFIED', 'The open map is modified or a text is being edited');
        }
        this.load(message.requestId, message.data, !!message.readOnly, !!message.restoredDraft, message.locale);
      } catch (error) {
        this.post({ type: 'error', requestId: message.requestId, ...describe(error) });
      }
      this.reportState();
    }, 0);
  }

  private load(
    requestId: string | undefined,
    data: string,
    readOnly: boolean,
    restoredDraft: boolean,
    locale: string | undefined,
  ): void {
    // A failed load leaves the open map and its pending saves untouched.
    // Revisions continue from the previous map: a revision then designates one map
    // and one state, so a deletion confirmed on a map cannot apply to its reloaded
    // version, even with the same IDs.
    const text = decode(data);
    new MindMap(text); // the file is checked before anything changes (PARSE_ERROR, NOT_A_MAP)
    this.closeNote(); // kept in the previous map, which it belongs to: maybe a revision more
    const firstRevision = this.session ? this.session.lastCreatedRevision + 1 : 0;
    const session = new MapSession(text, firstRevision);
    this.session = session;
    this.shellReadOnly = readOnly;
    this.locale = locale ?? 'en';
    // Confirmations of saves and drafts from the previous map no longer apply to anything.
    this.pendingSaves.clear();
    this.cancelDraftTimer();
    this.draftRevision = null;
    if (restoredDraft) {
      session.markUnsaved(); // the map differs from the file
      this.draftRevision = session.revision; // and the shell already holds this draft
    }
    const map = session.map;
    const warnings: { code: WarningCode }[] = [];
    if (map.formatStatus === 'too-old') warnings.push({ code: 'FORMAT_TOO_OLD' });
    if (map.formatStatus === 'too-new') warnings.push({ code: 'FORMAT_TOO_NEW' });
    if (map.hasDuplicateIds) warnings.push({ code: 'DUPLICATE_IDS' });
    // The new map starts with no selection, even if it shares IDs with the previous one;
    // the view reports its own once the map is shown (its root, after `loaded`).
    this.selectedKey = null;
    this.view.show(map.toView(this.locale), this.readOnly, false);
    this.reportedTitle = map.text(map.rootKey, this.locale);
    this.post({
      type: 'loaded',
      requestId,
      nodeCount: map.nodeCount,
      readOnlyNodes: map.readOnlyNodeCount,
      readOnly: this.readOnly,
      mapVersion: map.mapVersion,
      title: this.reportedTitle,
      hiddenContent: map.hiddenContent(),
      warnings,
    });
  }

  private save(requestId: string | undefined): void {
    if (!this.session) throw new BridgeError('NO_MAP_LOADED', 'No map loaded');
    this.commitNote(); // a note being typed is saved too
    const data = encode(this.session.map.serialize());
    const saveId = ++this.lastSaveId;
    this.pendingSaves.set(saveId, this.session.revision);
    this.post({ type: 'saveData', requestId, saveId, data });
  }

  /** The file now holds the revision of that save; the map stays modified if it changed since. */
  private saved(saveId: number): void {
    const revision = this.pendingSaves.get(saveId);
    // Unknown, already confirmed, or from a previous map: nothing to record.
    if (revision === undefined || !this.session) return;
    this.pendingSaves.delete(saveId);
    this.session.markSaved(revision);
  }

  /**
   * A command names its target, so that a selection change cannot redirect it.
   * A deletion also names the revision its confirmation was based on: if the
   * map changed since, what the user confirmed may no longer be what would go.
   */
  private command(name: Command, key: string, revision: number | undefined): void {
    const session = this.session;
    if (!session) throw new BridgeError('NO_MAP_LOADED', 'No map loaded');
    if (this.readOnly) return;
    if (!session.map.has(key)) throw new BridgeError('OUTDATED_COMMAND', `Unknown node: ${key}`);
    if (name === 'deleteNode' && revision !== session.revision) {
      throw new BridgeError('OUTDATED_COMMAND', 'The map changed since the deletion was confirmed');
    }
    this.view.command(name, key);
  }

  /** The node's link as the user typed it, or none: an edit, undone like the others. */
  private setLink(key: string, link: string | null): void {
    const session = this.session;
    if (!session) throw new BridgeError('NO_MAP_LOADED', 'No map loaded');
    if (this.readOnly) return;
    if (!session.map.has(key)) throw new BridgeError('OUTDATED_COMMAND', `Unknown node: ${key}`);
    if (this.edit((map) => map.setLink(key, link))) {
      this.view.show(session.map.toView(this.locale), this.readOnly, true);
    }
  }

  /** Moves a node as Freeplane's Ctrl+arrows do (MindMap.moveInDirection): an edit, undone like the others. */
  private moveNode(key: string, direction: Direction): void {
    const session = this.session;
    if (!session) throw new BridgeError('NO_MAP_LOADED', 'No map loaded');
    if (this.readOnly) return;
    if (!session.map.has(key)) throw new BridgeError('OUTDATED_COMMAND', `Unknown node: ${key}`);
    if (this.edit((map) => map.moveInDirection(key, direction))) {
      this.view.show(session.map.toView(this.locale), this.readOnly, true);
    }
  }

  /**
   * Undoes or redoes in the note being edited, if one is, never in the map; a note read has
   * no history (the shell hides its buttons): the map's is used once the note is closed.
   */
  private history(direction: 'undo' | 'redo'): void {
    const session = this.session;
    if (!session || this.readOnly) return;
    if (this.noteKey !== null) {
      if (this.noteEditing) this.view.undoNote(direction);
      return;
    }
    if (direction === 'undo' ? session.undo() : session.redo()) {
      this.view.show(session.map.toView(this.locale), this.readOnly, true);
    }
  }

  /**
   * Sends dirtyChanged and historyChanged when, and only when, they change. The history is
   * the note's while one is edited, none while one is read, else the map's.
   */
  private reportState(): void {
    const session = this.session;
    const editable = !!session && !this.readOnly;
    const history = this.noteKey === null ? session : this.noteEditing ? this.view.noteHistory() : null;
    const now = {
      dirty: !!session && session.dirty,
      canUndo: editable && !!history?.canUndo,
      canRedo: editable && !!history?.canRedo,
    };
    if (now.dirty !== this.reported.dirty) this.post({ type: 'dirtyChanged', dirty: now.dirty });
    if (now.canUndo !== this.reported.canUndo || now.canRedo !== this.reported.canRedo) {
      this.post({ type: 'historyChanged', canUndo: now.canUndo, canRedo: now.canRedo });
    }
    this.reported = now;
    const title = this.title();
    if (title !== null && title !== this.reportedTitle) {
      this.reportedTitle = title;
      this.post({ type: 'titleChanged', title });
    }
    this.updateDraft();
    this.reportSelection();
    if (this.noteKey !== null && !session?.map.has(this.noteKey)) this.closeNote(); // its node is gone
  }

  /** Sends selectionChanged when what the shell knows about the selection changes. */
  private reportSelection(): void {
    const node = this.selection();
    const json = JSON.stringify(node);
    if (json === this.reportedSelection) return;
    this.reportedSelection = json;
    this.post({ type: 'selectionChanged', node });
  }

  private selection(): SelectedNode | null {
    const session = this.session;
    const key = this.selectedKey;
    if (!session || key === null || !session.map.has(key)) return null;
    const map = session.map;
    const link = map.link(key);
    return {
      id: key,
      revision: session.revision,
      root: key === map.rootKey,
      textEditable: !this.readOnly && !map.isReadOnly(key),
      link,
      linkAsTyped: link && linkAsTyped(link),
      textLink: map.textLink(key),
      note: map.note(key) !== null,
      hidden: map.nodeHidden(key),
      branch: map.branchSummary(key),
    };
  }

  // ---------- drafts (see "Drafts" in docs/BRIDGE.md) ----------

  /** After a change: schedules a draft, or deletes it when the map is no longer modified. */
  private updateDraft(): void {
    const session = this.session;
    if (!session) return;
    if (!session.dirty) {
      this.cancelDraftTimer(); // nothing to protect any more
      if (this.draftRevision !== null) this.sendDraft(); // tells the shell to delete it
      return;
    }
    // Already sent, or already scheduled: a scheduled draft will carry the latest state.
    if (session.revision === this.draftRevision || this.draftTimer) return;
    this.draftTimer = setTimeout(() => this.sendDraft(), DRAFT_DELAY_MS);
  }

  /** Sends the current state as a draft, or `null` (delete it) when the map is not modified. */
  private sendDraft(): void {
    this.cancelDraftTimer();
    const session = this.session as MapSession;
    const data = session.dirty ? encode(session.map.serialize()) : null;
    this.draftRevision = data === null ? null : session.revision;
    this.post({ type: 'draftData', revision: session.revision, data });
  }

  private cancelDraftTimer(): void {
    if (this.draftTimer) clearTimeout(this.draftTimer);
    this.draftTimer = null;
  }

  private post(message: CoreMessage): void {
    this.send(JSON.stringify({ v: PROTOCOL_VERSION, ...message }));
  }
}

function describe(error: unknown): { code: BridgeErrorCode; message: string } {
  if (error instanceof BridgeError) return { code: error.code, message: error.message };
  if (error instanceof MapError && (error.code === 'PARSE_ERROR' || error.code === 'NOT_A_MAP')) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof SyntaxError) return { code: 'INTERNAL', message: `Invalid JSON: ${error.message}` };
  return { code: 'INTERNAL', message: String(error) };
}

// ---------- bytes <-> text ----------

/**
 * Decodes the file's bytes. Only UTF-8 is supported, which is what Freeplane
 * writes; a byte order mark is kept so that it is written back.
 */
function decode(base64: string): string {
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    throw new BridgeError('PARSE_ERROR', 'The file data is not valid base64');
  }
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    throw new BridgeError('UNSUPPORTED_ENCODING', 'UTF-16 is not supported');
  }
  const declared = /^(?:\xef\xbb\xbf)?<\?xml[^>]*encoding\s*=\s*["']([^"']+)["']/.exec(binary.slice(0, 200));
  if (declared && !/^utf-?8$/i.test(declared[1])) {
    throw new BridgeError('UNSUPPORTED_ENCODING', `Unsupported encoding: ${declared[1]}`);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new BridgeError('UNSUPPORTED_ENCODING', 'The file is not valid UTF-8');
  }
}

function encode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
