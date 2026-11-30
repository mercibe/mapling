// SPDX-FileCopyrightText: 2026 Benoit Mercier
// SPDX-License-Identifier: GPL-3.0-or-later

// A Freeplane map. The parsed DOM is the only source of truth: operations change
// just the elements and attributes they touch, everything else stays as loaded.

import { MapError } from './errors.ts';
import { formatStatus, type FormatStatus } from './format.ts';
import { htmlToText } from './html-text.ts';
import { localizedText } from './localized-text.ts';
import { parseXml, serializeXml, type Envelope } from './xml.ts';

export type Side = 'left' | 'right';
export type Direction = 'up' | 'down' | 'left' | 'right';

/**
 * Kinds of content kept in the file but not displayed (formatting is not reported). A note is
 * shown on demand: it counts only in what deleting a branch would remove (branchSummary).
 */
export type HiddenKind = 'note' | 'details' | 'attribute' | 'link' | 'icon' | 'connector' | 'image';

/** All hidden kinds, in the order in which lists of kinds are given. */
const HIDDEN_KINDS: HiddenKind[] = ['note', 'details', 'attribute', 'link', 'icon', 'connector', 'image'];

function kinds(counts: Partial<Record<HiddenKind, number>>): HiddenKind[] {
  return HIDDEN_KINDS.filter((kind) => kind in counts);
}

/** The same counts, with kinds in the usual order. */
function ordered(counts: Partial<Record<HiddenKind, number>>): Partial<Record<HiddenKind, number>> {
  const result: Partial<Record<HiddenKind, number>> = {};
  for (const kind of kinds(counts)) result[kind] = counts[kind];
  return result;
}

/** What a branch holds, to confirm its deletion: descendant nodes and hidden content. */
export interface BranchSummary {
  descendants: number;
  hidden: Partial<Record<HiddenKind, number>>;
}

/** Projection of a node for the view (jsMind `node_tree` format). */
export interface ViewNode {
  id: string;
  topic: string;
  expanded: boolean;
  direction?: Side; // children of the root only
  readOnly?: boolean; // the text cannot be edited; the node can still be moved or deleted
  hidden?: HiddenKind[]; // content of this node that is not displayed
  link?: string; // a web address (LINK), shown as an icon that opens it
  note?: boolean; // the node has a note, shown as an icon that opens it
  children: ViewNode[];
}

/**
 * A note as displayed: HTML (its <body>, or the whole content), or plain text as written;
 * `markdown` when it is Markdown, the only kind Mapling edits (setNote).
 */
export type Note = { html: Element } | { text: string; markdown: boolean };

const MARKDOWN = 'plain/markdown';

/**
 * The web address a node links to, if any: only http and https are followed. Other links
 * (inside the map, to another map, mail) are kept and counted as hidden content; Freeplane
 * commands (execute:, menuitem:…) are never followed.
 */
export function webLink(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null; // not an absolute address (a relative path, #ID_…)
  }
}

// A host of dot-separated names (and maybe a port), then nothing or a path:
// "example.com", "example.com:8080/a"; not "a..b".
const ADDRESS_WITHOUT_SCHEME = /^[^\s/:?#.]+(\.[^\s/:?#.]+)+(:\d+)?([/?#]\S*)?$/;

/**
 * The link to write for a text the user typed: an address typed without a scheme gets
 * https://, since Freeplane reads a link without one as a file next to the map. A map's name
 * (*.mm, maybe with #ID_… of a node) stays such a file; the node's `current` link typed again
 * stays as it is; any other text is kept as typed, trimmed.
 */
export function typedLink(text: string, current: string | null = null): string {
  const value = text.trim();
  if (value === current) return value;
  return ADDRESS_WITHOUT_SCHEME.test(value) && !/\.mm(#.*)?$/i.test(value) ? `https://${value}` : value;
}

/** The link as the user would type it: without the https:// that typedLink would add back. */
export function linkAsTyped(link: string): string {
  const typed = link.slice('https://'.length);
  return link.startsWith('https://') && typedLink(typed) === link ? typed : link;
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

// Freeplane 1.12 values of POSITION; older formats (read-only) use left/right.
const POSITION = { left: 'top_or_left', right: 'bottom_or_right' } as const;

function childElements(el: Element, tagName: string): Element[] {
  const result: Element[] = [];
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === ELEMENT_NODE && (child as Element).tagName === tagName) {
      result.push(child as Element);
    }
  }
  return result;
}

function isWhitespace(n: Node | null): boolean {
  return !!n && n.nodeType === TEXT_NODE && /^\s*$/.test(n.nodeValue ?? '');
}

export class MindMap {
  readonly mapVersion: string;
  readonly formatStatus: FormatStatus;
  /** Two <node> elements share an ID: editing could hit the wrong node, so the map is read-only. */
  readonly hasDuplicateIds: boolean;
  private readonly doc: Document;
  private readonly envelope: Envelope;
  private readonly rootEl: Element;
  private readonly byKey = new Map<string, Element>();
  private readonly keyOf = new WeakMap<Element, string>();
  private syntheticCount = 0;
  private duplicateCount = 0;
  private idsAtLoad?: Set<string>;

  constructor(text: string) {
    const { doc, envelope } = parseXml(text);
    const rootEl = childElements(doc.documentElement, 'node')[0];
    if (doc.documentElement.tagName !== 'map' || !rootEl) {
      throw new MapError('NOT_A_MAP', 'No <map> element with a root <node>');
    }
    this.doc = doc;
    this.envelope = envelope;
    this.rootEl = rootEl;
    this.mapVersion = doc.documentElement.getAttribute('version') ?? '';
    this.formatStatus = formatStatus(this.mapVersion);
    this.indexSubtree(rootEl);
    this.hasDuplicateIds = this.duplicateCount > 0;
  }

  /** The whole map is read-only when its format version is not supported or its IDs are not unique. */
  get readOnly(): boolean {
    return this.formatStatus !== 'supported' || this.hasDuplicateIds;
  }

  get rootKey(): string {
    return this.key(this.rootEl);
  }

  get nodeCount(): number {
    return this.byKey.size;
  }

  get readOnlyNodeCount(): number {
    let count = 0;
    for (const el of this.byKey.values()) if (this.isReadOnlyElement(el)) count++;
    return count;
  }

  serialize(): string {
    return serializeXml(this.doc, this.envelope);
  }

  // ---------- reading ----------

  /** Whether a node with this key exists in the map. */
  has(key: string): boolean {
    return this.byKey.has(key);
  }

  /**
   * Text of a node, as displayed: rich (HTML) nodes as plain text, and texts that
   * Freeplane provides itself (LOCALIZED_TEXT) in the given language.
   */
  text(key: string, locale = 'en'): string {
    const el = this.element(key);
    const rich = this.richContent(el);
    if (rich) return htmlToText(rich);
    const text = el.getAttribute('TEXT');
    if (text !== null) return text;
    const localized = el.getAttribute('LOCALIZED_TEXT');
    return localized === null ? '' : localizedText(localized, locale);
  }

  /** A node is read-only when editing its text with a single-line editor would lose information. */
  isReadOnly(key: string): boolean {
    return this.readOnly || this.isReadOnlyElement(this.element(key));
  }

  parentKey(key: string): string | null {
    const parent = this.element(key).parentNode as Element;
    return parent === this.doc.documentElement ? null : this.key(parent);
  }

  childKeys(key: string): string[] {
    return childElements(this.element(key), 'node').map((el) => this.key(el));
  }

  /** Every node of the map in pre-order: the root, then each child's branch in document order. */
  nodeKeys(key: string = this.rootKey): string[] {
    return [key, ...this.childKeys(key).flatMap((child) => this.nodeKeys(child))];
  }

  /** Projection for the view; FOLDED gives the folding (written by setFolded). */
  toView(locale = 'en', key: string = this.rootKey): ViewNode {
    const el = this.element(key);
    const view: ViewNode = {
      id: key,
      topic: this.text(key, locale),
      expanded: el.getAttribute('FOLDED') !== 'true',
      children: this.childKeys(key).map((child) => this.toView(locale, child)),
    };
    if (this.parentKey(key) === this.rootKey) view.direction = this.side(el);
    if (this.isReadOnly(key)) view.readOnly = true;
    const link = webLink(el.getAttribute('LINK'));
    if (link) view.link = link;
    if (this.noteElement(el)) view.note = true;
    const hidden = kinds(this.hiddenCounts([el]));
    if (hidden.length > 0) view.hidden = hidden;
    return view;
  }

  /** Kinds of hidden content present anywhere in the map, for a notice when it opens. */
  hiddenContent(): HiddenKind[] {
    return kinds(this.hiddenCounts([...this.byKey.values()]));
  }

  /** Hidden content carried by the node itself (not its descendants), by kind. */
  nodeHidden(key: string): Partial<Record<HiddenKind, number>> {
    return ordered(this.hiddenCounts([this.element(key)]));
  }

  /**
   * What deleting this node would remove. Connectors count when they start in the
   * branch or point into it from elsewhere (they would be left dangling).
   */
  branchSummary(key: string): BranchSummary {
    const el = this.element(key);
    const branch = [el, ...Array.from(el.getElementsByTagName('node'))];
    const hidden = this.hiddenCounts(branch, true);
    const ids = new Set(branch.map((n) => n.getAttribute('ID')).filter((id) => id));
    let incoming = 0;
    for (const link of Array.from(this.rootEl.getElementsByTagName('arrowlink'))) {
      const fromBranch = branch.includes(link.parentNode as Element);
      if (!fromBranch && ids.has(link.getAttribute('DESTINATION'))) incoming++;
    }
    if (incoming > 0) hidden.connector = (hidden.connector ?? 0) + incoming;
    return { descendants: branch.length - 1, hidden: ordered(hidden) };
  }

  /**
   * The node's note, null when it has none. Read as Freeplane writes it (NodeTextBuilder):
   * HTML with no CONTENT-TYPE or "xml/html"; plain text in a <text> element with "plain/…"
   * (Markdown, "auto"…).
   */
  note(key: string): Note | null {
    const note = this.noteElement(this.element(key));
    if (!note) return null;
    const first = childElements(note, 'text')[0];
    const type = note.getAttribute('CONTENT-TYPE') ?? '';
    if (type.startsWith('plain/') || first) {
      return { text: (first ?? note).textContent ?? '', markdown: type === MARKDOWN };
    }
    return { html: Array.from(note.getElementsByTagName('body'))[0] ?? note };
  }

  /**
   * Sets the text of the node's Markdown note, as Freeplane does (MNoteController): a node
   * without a note gets one, written as Freeplane writes it, before the node's children; a
   * blank text removes the note. MODIFIED changes. Returns false when nothing changes. Only a
   * Markdown note can be set: an HTML one is not changed.
   */
  setNote(key: string, text: string, now = Date.now()): boolean {
    this.checkMapEditable();
    const el = this.element(key);
    const current = this.note(key);
    if (current && !('markdown' in current && current.markdown)) {
      throw new MapError('INVALID_OPERATION', 'Only a Markdown note can be set');
    }
    const value = text.replace(/\r\n?/g, '\n');
    const blank = value.trim() === '';
    if (current ? current.text === value : blank) return false;
    if (blank) return this.removeNote(key, now);
    this.ensureId(el);
    el.setAttribute('MODIFIED', String(now));
    const note = this.noteElement(el);
    const textEl = this.doc.createElement('text');
    textEl.appendChild(this.doc.createTextNode(value));
    if (note) {
      const old = childElements(note, 'text')[0];
      if (old) note.replaceChild(textEl, old);
      else {
        // Text written without <text> (read as the note's whole content): replaced whole.
        while (note.firstChild) note.removeChild(note.firstChild);
        note.appendChild(textEl);
      }
      return true;
    }
    // <richcontent TYPE="NOTE" CONTENT-TYPE="plain/markdown">\n<text>…</text></richcontent>
    const created = this.doc.createElement('richcontent');
    created.setAttribute('TYPE', 'NOTE');
    created.setAttribute('CONTENT-TYPE', MARKDOWN);
    created.appendChild(this.doc.createTextNode('\n'));
    created.appendChild(textEl);
    const firstChild = childElements(el, 'node')[0] ?? null;
    el.insertBefore(created, firstChild);
    el.insertBefore(this.doc.createTextNode('\n'), firstChild);
    return true;
  }

  /**
   * Sets the content of the node's HTML note: the children of its `<body>` become copies of
   * those of `content` (an element of any XML document, already safe: see safeNoteContent),
   * its `<head>` and the rest kept; a content without text removes the note, as Freeplane
   * does. MODIFIED changes. Returns false when nothing changes. Only an HTML note with a body
   * can be set.
   */
  setHtmlNote(key: string, content: Element, now = Date.now()): boolean {
    this.checkMapEditable();
    const el = this.element(key);
    const note = this.noteElement(el);
    const body = note && Array.from(note.getElementsByTagName('body'))[0];
    const current = this.note(key);
    if (!body || !current || !('html' in current)) {
      throw new MapError('INVALID_OPERATION', 'Only an HTML note with a body can be set');
    }
    const markup = (parent: Element) => Array.from(parent.childNodes, (n) => new XMLSerializer().serializeToString(n)).join('');
    if (markup(body) === markup(content)) return false;
    if ((content.textContent ?? '').trim() === '') return this.removeNote(key, now);
    this.ensureId(el);
    el.setAttribute('MODIFIED', String(now));
    while (body.firstChild) body.removeChild(body.firstChild);
    for (const child of Array.from(content.childNodes)) body.appendChild(this.doc.importNode(child, true));
    return true;
  }

  /** Removes the node's note, whatever its kind (HTML, Markdown…); MODIFIED changes. Returns false when it has none. */
  removeNote(key: string, now = Date.now()): boolean {
    this.checkMapEditable();
    const el = this.element(key);
    const note = this.noteElement(el);
    if (!note) return false;
    this.ensureId(el);
    el.setAttribute('MODIFIED', String(now));
    this.detach(note);
    return true;
  }

  // ---------- operations ----------

  /** Sets the plain text of a node. Returns false when the text is unchanged. */
  updateText(key: string, text: string, now = Date.now()): boolean {
    this.checkEditable(key);
    const el = this.element(key);
    if (el.getAttribute('TEXT') === text) return false;
    this.ensureId(el);
    if (el.hasAttribute('TEXT')) {
      el.setAttribute('TEXT', text);
    } else {
      // A text Freeplane provided (LOCALIZED_TEXT) becomes the user's own TEXT,
      // at the same place among the attributes, as Freeplane does when renaming it.
      this.setAttributeBefore(el, 'TEXT', text, 'LOCALIZED_TEXT');
      el.removeAttribute('LOCALIZED_TEXT');
    }
    el.setAttribute('MODIFIED', String(now));
    return true;
  }

  /** The node's link as written (LINK), whatever its kind; null when it has none. */
  link(key: string): string | null {
    const el = this.element(key);
    return el.hasAttribute('LINK') ? el.getAttribute('LINK') : null;
  }

  /** The first web address written in the node's text, as written; null when there is none. */
  textLink(key: string): string | null {
    return this.text(key).split(/\s+/).find((word) => webLink(word) !== null) ?? null;
  }

  /**
   * Sets the node's link (LINK) as typed (see typedLink), or removes it (null or blank). A new
   * link goes right after MODIFIED, where Freeplane 1.12 writes it. Returns false when unchanged.
   */
  setLink(key: string, link: string | null, now = Date.now()): boolean {
    this.checkMapEditable();
    const el = this.element(key);
    const value = link?.trim() ? typedLink(link, this.link(key)) : null;
    if (value === this.link(key)) return false;
    this.ensureId(el);
    el.setAttribute('MODIFIED', String(now));
    if (value === null) {
      el.removeAttribute('LINK');
    } else {
      const names = Array.from(el.attributes).map((a) => a.name);
      const next = names[names.indexOf('MODIFIED') + 1];
      if (next) this.setAttributeBefore(el, 'LINK', value, next);
      else el.setAttribute('LINK', value);
    }
    return true;
  }

  /** Adds a node under `parentKey` at `index` among its siblings, and returns its key. */
  addNode(parentKey: string, index: number, text: string, side: Side = 'right', now = Date.now()): string {
    this.checkMapEditable();
    const parent = this.element(parentKey);
    const el = this.doc.createElement('node');
    el.setAttribute('TEXT', text);
    if (parent === this.rootEl) el.setAttribute('POSITION', POSITION[side]);
    el.setAttribute('ID', this.newId());
    el.setAttribute('CREATED', String(now));
    el.setAttribute('MODIFIED', String(now));
    this.insertChild(parent, el, index);
    return this.indexSubtree(el);
  }

  /**
   * Folds or unfolds a node, written as Freeplane writes it: `FOLDED="true"` right after
   * the node's text attribute, removed once unfolded. Folding is not an edit of the node:
   * MODIFIED stays. The root is never folded.
   */
  setFolded(key: string, folded: boolean): void {
    this.checkMapEditable();
    const el = this.element(key);
    if (el === this.rootEl) throw new MapError('INVALID_OPERATION', 'The root cannot be folded');
    if (!folded) return el.removeAttribute('FOLDED');
    const after = Array.from(el.attributes).find((a) => a.name !== 'TEXT' && a.name !== 'LOCALIZED_TEXT');
    if (after) this.setAttributeBefore(el, 'FOLDED', 'true', after.name);
    else el.setAttribute('FOLDED', 'true');
  }

  /**
   * Moves a node as Freeplane's Ctrl+arrows do (read in Freeplane 1.12's code). Up and down:
   * before or after its sibling, from one end to the other; among the root's children, only
   * those on its side count. Toward the root (left on the right side, right on the left):
   * after its parent, as its sibling; a child of the root changes sides. Away from it: last
   * child of the sibling before it on its side, else after it, unfolded so that the node
   * stays in sight. Returns false when the node stays (the root, or no sibling to go to).
   */
  moveInDirection(key: string, direction: Direction): boolean {
    this.checkMapEditable();
    const parent = this.parentKey(key);
    if (parent === null) return false;
    const side = this.branchSide(key);
    const children = this.childKeys(parent);
    const siblings = parent === this.rootKey ? children.filter((k) => this.side(this.element(k)) === side) : children;
    const others = children.filter((k) => k !== key); // indexes count without the moved node
    const i = siblings.indexOf(key);
    if (direction === 'up' || direction === 'down') {
      if (siblings.length < 2) return false;
      const last = siblings.length - 1;
      const index =
        direction === 'up'
          ? i > 0 ? others.indexOf(siblings[i - 1]) : others.indexOf(siblings[last]) + 1
          : i < last ? others.indexOf(siblings[i + 1]) + 1 : others.indexOf(siblings[0]);
      this.moveNode(key, parent, index, side);
      return true;
    }
    const towardRoot = (direction === 'left') === (side === 'right');
    if (towardRoot) {
      if (parent === this.rootKey) {
        this.moveNode(key, parent, children.indexOf(key), side === 'right' ? 'left' : 'right');
      } else {
        const grandparent = this.parentKey(parent) as string;
        this.moveNode(key, grandparent, this.childKeys(grandparent).indexOf(parent) + 1, side);
      }
      return true;
    }
    const target = siblings[i - 1] ?? siblings[i + 1];
    if (!target) return false;
    this.element(target).removeAttribute('FOLDED');
    this.moveNode(key, target, this.childKeys(target).length, side);
    return true;
  }

  /** The side of the map a node (not the root) is on: that of its ancestor among the root's children. */
  private branchSide(key: string): Side {
    let el = this.element(key);
    while (el.parentNode !== this.rootEl) el = el.parentNode as Element;
    return this.side(el);
  }

  /**
   * The node to select once `key` is removed, as Freeplane does: its next sibling, else
   * the previous one, else its parent. Among the root's children, only those on the same
   * side count, so that the selection never jumps across the map. Removing the selected
   * node again and again thus clears a branch, then goes up to its parent.
   */
  nodeAfterRemoval(key: string): string {
    const parent = this.parentKey(key);
    if (parent === null) return key; // the root, which is never removed
    let siblings = this.childKeys(parent);
    if (parent === this.rootKey) {
      const side = this.side(this.element(key));
      siblings = siblings.filter((sibling) => this.side(this.element(sibling)) === side);
    }
    const index = siblings.indexOf(key);
    return siblings[index + 1] ?? siblings[index - 1] ?? parent;
  }

  /** Removes a node and its whole subtree. */
  removeNode(key: string): void {
    this.checkMapEditable();
    const el = this.element(key);
    if (el === this.rootEl) throw new MapError('INVALID_OPERATION', 'The root cannot be removed');
    this.detach(el);
    for (const n of [el, ...Array.from(el.getElementsByTagName('node'))]) {
      const k = this.keyOf.get(n);
      if (k) this.byKey.delete(k);
    }
  }

  /**
   * Moves a node under `parentKey`, at `index` among its new siblings (the moved
   * node excluded). `side` applies when the new parent is the root.
   */
  moveNode(key: string, parentKey: string, index: number, side: Side = 'right'): void {
    this.checkMapEditable();
    const el = this.element(key);
    const parent = this.element(parentKey);
    if (el === this.rootEl) throw new MapError('INVALID_OPERATION', 'The root cannot be moved');
    for (let p: Node | null = parent; p; p = p.parentNode) {
      if (p === el) throw new MapError('INVALID_OPERATION', 'A node cannot move into its own subtree');
    }
    this.ensureId(el);
    this.detach(el);
    this.insertChild(parent, el, index);
    if (parent === this.rootEl) {
      this.setAttributeBefore(el, 'POSITION', POSITION[side], 'ID');
    } else {
      el.removeAttribute('POSITION');
    }
  }

  // ---------- internals ----------

  private element(key: string): Element {
    const el = this.byKey.get(key);
    if (!el) throw new MapError('UNKNOWN_NODE', `Unknown node: ${key}`);
    return el;
  }

  private key(el: Element): string {
    const key = this.keyOf.get(el);
    if (!key) throw new MapError('UNKNOWN_NODE', 'Element is not an indexed node');
    return key;
  }

  /** Indexes a node and its descendants; returns the node's key. */
  private indexSubtree(el: Element): string {
    // Nodes without ID (old formats) or with a duplicate ID get an in-memory key;
    // the file is not changed.
    const id = el.getAttribute('ID');
    if (id && this.byKey.has(id)) this.duplicateCount++;
    const key = id && !this.byKey.has(id) ? id : this.syntheticKey();
    this.byKey.set(key, el);
    this.keyOf.set(el, key);
    for (const child of childElements(el, 'node')) this.indexSubtree(child);
    return key;
  }

  /**
   * Counts the hidden content carried by these nodes themselves (not their descendants); notes,
   * shown on demand, only `withNotes`.
   */
  private hiddenCounts(nodes: Element[], withNotes = false): Partial<Record<HiddenKind, number>> {
    const counts: Partial<Record<HiddenKind, number>> = {};
    const add = (kind: HiddenKind, n: number) => {
      if (n > 0) counts[kind] = (counts[kind] ?? 0) + n;
    };
    for (const el of nodes) {
      const rich = (type: string) => childElements(el, 'richcontent').filter((r) => r.getAttribute('TYPE') === type).length;
      if (withNotes) add('note', rich('NOTE'));
      add('details', rich('DETAILS'));
      add('attribute', childElements(el, 'attribute').length);
      add('link', el.hasAttribute('LINK') && !webLink(el.getAttribute('LINK')) ? 1 : 0); // web links are shown
      add('icon', childElements(el, 'icon').length);
      add('connector', childElements(el, 'arrowlink').length);
      add('image', childElements(el, 'hook').filter((h) => h.getAttribute('NAME') === 'ExternalObject').length);
      // Rich text is shown as plain text: its images and link targets are not visible.
      const richText = this.richContent(el);
      if (richText) {
        add('image', richText.getElementsByTagName('img').length);
        add('link', Array.from(richText.getElementsByTagName('a')).filter((a) => a.hasAttribute('href')).length);
      }
      // A note is shown without its images (Mapling cannot reach them), and its links only
      // to the web: the others (to another map, mail…) are not followed (see copySafeHtml).
      const note = this.noteElement(el);
      if (note) {
        add('image', note.getElementsByTagName('img').length);
        const notFollowed = (a: Element) => a.hasAttribute('href') && !webLink(a.getAttribute('href'));
        add('link', Array.from(note.getElementsByTagName('a')).filter(notFollowed).length);
      }
    }
    return counts;
  }

  private richContent(el: Element): Element | undefined {
    return childElements(el, 'richcontent').find((r) => r.getAttribute('TYPE') === 'NODE');
  }

  private noteElement(el: Element): Element | undefined {
    return childElements(el, 'richcontent').find((r) => r.getAttribute('TYPE') === 'NOTE');
  }

  private isReadOnlyElement(el: Element): boolean {
    const text = el.getAttribute('TEXT') ?? (el.hasAttribute('LOCALIZED_TEXT') ? '' : null);
    return text === null || !!this.richContent(el);
  }

  private side(el: Element): Side {
    const position = el.getAttribute('POSITION');
    return position === 'left' || position === POSITION.left ? 'left' : 'right';
  }

  /** An in-memory key that is not, and will not become, the ID of any element. */
  private syntheticKey(): string {
    this.idsAtLoad ??= this.allIds(); // later IDs come from newId(), which avoids keys in use
    let key: string;
    do {
      key = `_node_${++this.syntheticCount}`;
    } while (this.idsAtLoad.has(key));
    return key;
  }

  private checkMapEditable(): void {
    if (this.hasDuplicateIds) throw new MapError('READ_ONLY_MAP', 'Duplicate node IDs');
    if (this.readOnly) {
      throw new MapError('READ_ONLY_MAP', `Format version not editable: ${this.mapVersion}`);
    }
  }

  private checkEditable(key: string): void {
    this.checkMapEditable();
    if (this.isReadOnly(key)) throw new MapError('READ_ONLY_NODE', `Read-only node: ${key}`);
  }

  /** Gives a real ID to a modified node that has none, keeping its key valid. */
  private ensureId(el: Element): void {
    if (!el.getAttribute('ID')) el.setAttribute('ID', this.newId());
  }

  /** A new ID in Freeplane's format, unique among all IDs of the document (style nodes included). */
  private newId(): string {
    const used = this.allIds();
    let id: string;
    do {
      id = 'ID_' + Math.floor(Math.random() * 2147483647);
    } while (used.has(id) || this.byKey.has(id));
    return id;
  }

  /** IDs of all elements of the document, style nodes included. */
  private allIds(): Set<string> {
    const ids = new Set<string>();
    for (const el of Array.from(this.doc.getElementsByTagName('*'))) {
      const id = el.getAttribute('ID');
      if (id) ids.add(id);
    }
    return ids;
  }

  // Freeplane writes each <node> on its own line; insertions and removals keep that layout.

  private insertChild(parent: Element, el: Element, index: number): void {
    const siblings = childElements(parent, 'node');
    const before = siblings[index];
    if (before) {
      parent.insertBefore(el, before);
      parent.insertBefore(this.doc.createTextNode('\n'), before);
    } else if (siblings.length > 0) {
      const last = siblings[siblings.length - 1];
      const newline = this.doc.createTextNode('\n');
      parent.insertBefore(newline, last.nextSibling);
      parent.insertBefore(el, newline.nextSibling);
    } else {
      if (!/\n$/.test(parent.lastChild?.nodeValue ?? '')) {
        parent.appendChild(this.doc.createTextNode('\n'));
      }
      parent.appendChild(el);
      parent.appendChild(this.doc.createTextNode('\n'));
    }
  }

  private detach(el: Element): void {
    const parent = el.parentNode as Element;
    if (isWhitespace(el.nextSibling)) parent.removeChild(el.nextSibling as Node);
    parent.removeChild(el);
    // A node left with only whitespace is written back as an empty element, as Freeplane does.
    if (Array.from(parent.childNodes).every(isWhitespace)) {
      while (parent.firstChild) parent.removeChild(parent.firstChild);
    }
  }

  /** Sets an attribute, placing a new one before `beforeName` to follow Freeplane's attribute order. */
  private setAttributeBefore(el: Element, name: string, value: string, beforeName: string): void {
    if (el.hasAttribute(name) || !el.hasAttribute(beforeName)) {
      el.setAttribute(name, value);
      return;
    }
    const attrs = Array.from(el.attributes).map((a) => [a.name, a.value]);
    const at = attrs.findIndex(([n]) => n === beforeName);
    const moved = attrs.slice(at);
    for (const [n] of moved) el.removeAttribute(n);
    el.setAttribute(name, value);
    for (const [n, v] of moved) el.setAttribute(n, v);
  }
}
