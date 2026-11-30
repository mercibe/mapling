// SPDX-FileCopyrightText: 2026 Benoit Mercier
// SPDX-License-Identifier: GPL-3.0-or-later

// The HTML of a note, copied into the page to be shown: only what can neither run code
// nor reach the network. The note in the file is never changed.

import { marked } from '../vendor/marked-18.3.0/marked.esm.js';
import { webLink } from './map.ts';

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

// What a note may show: text formatting, lists, tables, web links, and disabled checkboxes
// (see copySafeHtml). Any other element gives its content only (an image, which Mapling
// cannot reach, gives nothing); these give nothing at all.
const KEPT = new Set([
  'a', 'b', 'big', 'blockquote', 'br', 'caption', 'center', 'code', 'dd', 'del', 'div', 'dl', 'dt', 'em',
  'font', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'li', 'ol', 'p', 'pre', 's', 'small', 'span',
  'strike', 'strong', 'sub', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'tt', 'u', 'ul',
]);
const DROPPED = new Set(['head', 'script', 'style', 'title']);
const ATTRIBUTES = new Set([
  'align', 'valign', 'colspan', 'rowspan', 'width', 'border', 'cellpadding', 'cellspacing',
  'color', 'face', 'size', 'start', 'type', 'style', 'href',
]);

// Styles a note may keep: text, colors, sizes and boxes, nothing that places an element
// elsewhere (position, transform…), so that it stays inside the note's panel.
const SIDES = ['', '-top', '-right', '-bottom', '-left'];
const STYLE_PROPERTIES = new Set([
  'color', 'background-color', 'font-family', 'font-size', 'font-style', 'font-weight',
  'text-align', 'text-decoration', 'vertical-align', 'width',
  ...SIDES.flatMap((side) => [`margin${side}`, `padding${side}`, `border${side}`,
    `border${side}-style`, `border${side}-width`, `border${side}-color`]),
]);
// Words, numbers with units, #colors, commas: no function (url(), var()…), escape, quote or comment.
const STYLE_VALUE = /^[\w\s#%.,-]+$/;

/**
 * The declarations of a style attribute that STYLE_PROPERTIES and STYLE_VALUE allow, an rgb()
 * color written #rrggbb; the attribute as it is written when all are kept unchanged, so that an
 * HTML note edited keeps its styles.
 */
function safeStyle(style: string): string {
  const kept: string[] = [];
  let changed = false;
  for (const declaration of style.split(';')) {
    if (declaration.trim() === '') continue;
    const colon = declaration.indexOf(':');
    const property = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration.slice(colon + 1).trim();
    const safe = hexColor(value) ?? value;
    const allowed = colon > 0 && STYLE_PROPERTIES.has(property) && STYLE_VALUE.test(safe);
    if (allowed) kept.push(`${property}: ${safe}`);
    if (!allowed || safe !== value) changed = true;
  }
  return changed ? kept.join('; ') : style.trim();
}

// A color as Chromium writes the styles of text it moves (Enter, then Backspace): rgb(0, 0, 192).
const RGB = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i;

/** An rgb() color written #rrggbb, as Freeplane writes its colors (no function passes the filter); else null. */
function hexColor(value: string): string | null {
  const rgb = RGB.exec(value);
  return rgb && `#${rgb.slice(1).map((n) => Math.min(Number(n), 255).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The HTML of a Markdown note, as Freeplane renders it: markedj with its defaults, which
 * marked's are too (GitHub's flavor with tables; a single line break stays in its paragraph).
 * Raw HTML in the text is kept: it is shown only through copySafeHtml.
 */
export function markdownHtml(text: string): string {
  return marked.parse(text, { async: false });
}

/**
 * Copies the HTML of a note into `target`, an element of the page, keeping only what KEPT
 * and ATTRIBUTES allow: a link keeps its address only if it is a web one (http, https), a
 * style only its safe declarations (safeStyle).
 */
export function copySafeHtml(source: Element, target: Element): void {
  const doc = target.ownerDocument as Document;
  for (const node of Array.from(source.childNodes)) {
    if (node.nodeType === TEXT_NODE) {
      target.appendChild(doc.createTextNode(node.nodeValue ?? ''));
      continue;
    }
    if (node.nodeType !== ELEMENT_NODE) continue;
    const el = node as Element;
    const name = el.tagName.toLowerCase();
    if (DROPPED.has(name)) continue;
    // Checkboxes (Markdown task lists, or HTML): only shown, disabled; any other form control gives nothing.
    if (name === 'input') {
      if (el.getAttribute('type')?.toLowerCase() === 'checkbox') {
        const box = doc.createElement('input');
        box.setAttribute('type', 'checkbox');
        box.setAttribute('disabled', '');
        if (el.hasAttribute('checked')) box.setAttribute('checked', '');
        target.appendChild(box);
      }
      continue;
    }
    if (!KEPT.has(name)) {
      copySafeHtml(el, target);
      continue;
    }
    const copy = doc.createElement(name);
    for (const { name: attribute, value } of Array.from(el.attributes)) {
      const key = attribute.toLowerCase();
      if (!ATTRIBUTES.has(key)) continue;
      if (key === 'href' && (name !== 'a' || !webLink(value))) continue;
      const kept = key === 'style' ? safeStyle(value) : value;
      if (kept || !value.trim()) copy.setAttribute(key, kept || value); // emptied by the filter: dropped
    }
    copySafeHtml(el, copy);
    target.appendChild(copy);
  }
}

/**
 * Whether copySafeHtml copies this HTML whole: only text and the elements, attributes and
 * style declarations it keeps, a link to a web address only; no comment, image or form
 * control. Only such an HTML note is edited: what is written back loses nothing else.
 */
export function isSafeHtml(source: Element): boolean {
  return Array.from(source.childNodes).every((node) => {
    if (node.nodeType === TEXT_NODE) return true;
    if (node.nodeType !== ELEMENT_NODE) return false;
    const el = node as Element;
    const name = el.tagName.toLowerCase();
    if (!KEPT.has(name)) return false;
    const attributesKept = Array.from(el.attributes).every(({ name: attribute, value }) => {
      const key = attribute.toLowerCase();
      if (key === 'href') return name === 'a' && !!webLink(value);
      return ATTRIBUTES.has(key) && (key !== 'style' || safeStyle(value) === value.trim());
    });
    return attributesKept && isSafeHtml(el);
  });
}

// Lists that Chromium's editor puts inside a paragraph (insertUnorderedList), which HTML forbids.
const BLOCKS_IN_PARAGRAPH = new Set(['ol', 'ul']);

/**
 * What is written in the map for an HTML note edited in the page: its content as copySafeHtml
 * copies it, into a `<body>` of an XML document; a paragraph holding a list gives its
 * content, as the editor meant it.
 */
export function safeNoteContent(edited: Element): Element {
  const body = new DOMParser().parseFromString('<body/>', 'text/xml').documentElement;
  copySafeHtml(edited, body);
  for (const p of Array.from(body.getElementsByTagName('p'))) {
    const blocks = Array.from(p.childNodes).some((n) => n.nodeType === ELEMENT_NODE && BLOCKS_IN_PARAGRAPH.has((n as Element).tagName));
    if (!blocks) continue;
    while (p.firstChild) p.parentNode?.insertBefore(p.firstChild, p);
    p.parentNode?.removeChild(p);
  }
  return body;
}

/** The formats of the Markdown bar (docs/BRIDGE.md, formatNote). */
export type NoteFormat = 'bold' | 'italic' | 'heading' | 'bulletList' | 'numberedList' | 'taskList';

/** A change of a text: [from, to) replaced by `insert`, then [start, end) selected. */
export interface TextChange {
  from: number;
  to: number;
  insert: string;
  start: number;
  end: number;
}

/**
 * Markdown for `format` on the selection [start, end) of `text`, each button a toggle as on
 * GitHub: bold and italic around the selection (toggleEmphasis); a heading at the start of each
 * line it touches, one level deeper each time (headingMark); a list mark too (toggleList).
 */
export function formatMarkdown(text: string, start: number, end: number, format: NoteFormat): TextChange {
  if (format === 'bold' || format === 'italic') return toggleEmphasis(text, start, end, format === 'bold' ? 2 : 1);
  const from = start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1;
  // `end` is excluded: a selection ending with a line break does not touch the next line.
  const lineEnd = text.indexOf('\n', end > start ? end - 1 : end);
  const to = lineEnd === -1 ? text.length : lineEnd;
  const lines = text.slice(from, to).split('\n');
  const changed = format === 'heading' ? lines.map((line) => headingMark(line) + line) : toggleList(lines, format);
  const insert = changed.join('\n');
  const selected = Math.max(from, start + changed[0].length - lines[0].length);
  return { from, to, insert, start: selected, end: Math.max(selected, end + insert.length - (to - from)) };
}

/** How many `*` (3 at most) are next to `at`, going backward (-1) or forward (+1), not past `limit`. */
function stars(text: string, at: number, step: -1 | 1, limit: number): number {
  let count = 0;
  while (count < 3 && at + step * count !== limit && text[step < 0 ? at - count - 1 : at + count] === '*') count++;
  return count;
}

/**
 * Bold (`size` 2) or italic (1) on or off the selection. The stars right around it tell what it
 * has, stars selected with the text counting too: 2 or 3 bold, 1 or 3 italic (`***` both).
 * Removed, the innermost go; added, they surround the selection (an empty one gets the caret
 * between them, and a second press takes them away).
 */
function toggleEmphasis(text: string, start: number, end: number, size: 1 | 2): TextChange {
  const edge = start < end ? Math.min(stars(text, start, 1, end), stars(text, end, -1, start), Math.floor((end - start) / 2)) : 0;
  const [s, e] = [start + edge, end - edge];
  const around = Math.min(stars(text, s, -1, 0), stars(text, e, 1, text.length));
  if (size === 2 ? around >= 2 : around % 2 === 1) {
    return { from: s - size, to: e + size, insert: text.slice(s, e), start: s - size, end: e - size };
  }
  const mark = '*'.repeat(size);
  return { from: s, to: e, insert: mark + text.slice(s, e) + mark, start: s + size, end: e + size };
}

/**
 * The lines with the list mark of `format` (`- `, `1. `…, `- [ ] `) in place of any they had,
 * their indent kept; without one when they all had it already, a task checked or not.
 */
function toggleList(lines: string[], format: NoteFormat): string[] {
  const items = lines.map((line) => LIST_ITEM.exec(line));
  const kind = (item: RegExpExecArray | null) => (!item ? null : item[6] ? 'taskList' : item[3] ? 'numberedList' : 'bulletList');
  const off = items.every((item) => kind(item) === format);
  const mark = (i: number) => (off ? '' : format === 'taskList' ? '- [ ] ' : format === 'numberedList' ? `${i + 1}. ` : '- ');
  return lines.map((line, i) => (items[i]?.[1] ?? '') + mark(i) + line.slice(items[i]?.[0].length ?? 0));
}

/**
 * What the heading button puts before a line: `# ` on a line that is no heading, one more `#`
 * on a heading (`## ` for `# `), nothing past level 6, the deepest in Markdown. The space stays,
 * so that the line is a heading at every step.
 */
function headingMark(line: string): string {
  const level = /^(#{1,6}) /.exec(line)?.[1].length ?? 0;
  return level === 0 ? '# ' : level < 6 ? '#' : '';
}

// A list item: indent, mark (-, *, + or a number with . or )), spaces, maybe a task box.
const LIST_ITEM = /^(\s*)([-*+]|(\d{1,9})([.)]))(\s+)(\[[ xX]\]\s+)?/;

/**
 * What Enter does after the caret, in a Markdown list, as in GitHub's editor: a new item of
 * the same list (the next number; a task unchecked); an item left empty ends the list, its
 * mark removed. Null elsewhere (a plain line break), or with a selection, or a caret within
 * the mark.
 */
export function continueList(text: string, start: number, end: number): TextChange | null {
  if (start !== end) return null;
  const lineStart = start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1;
  const lineEnd = text.indexOf('\n', start);
  const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd);
  const item = LIST_ITEM.exec(line);
  if (!item || start < lineStart + item[0].length) return null;
  const [mark, indent, bullet, number, delimiter, space, task] = item;
  if (line.slice(mark.length).trim() === '' && start === lineStart + line.length) {
    return { from: lineStart, to: start, insert: '', start: lineStart, end: lineStart };
  }
  const next = number === undefined ? bullet : `${Number(number) + 1}${delimiter}`;
  const insert = `\n${indent}${next}${space}${task ? '[ ] ' : ''}`;
  return { from: start, to: start, insert, start: start + insert.length, end: start + insert.length };
}

// A task box at the start of a list item, with stray spaces or none: `[ x]`, `[x ]`, `[  ]`, `[]`.
const LOOSE_TASK_BOX = /^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)\[[ \t]*([xX]?)[ \t]*\]/gm;

/**
 * The task boxes of a Markdown text as they must be written to show a checkbox (`[x]`, `[X]`
 * or `[ ]`, nothing else), from what is easily typed around the x. Only at the start of a
 * list item; any other text is unchanged.
 */
export function tidyTaskBoxes(text: string): string {
  return text.replace(LOOSE_TASK_BOX, (_box, item: string, x: string) => `${item}[${x || ' '}]`);
}

/** Whether each task of a Markdown text is checked, in the order marked shows their checkboxes. */
export function taskStates(text: string): boolean[] {
  const states: boolean[] = [];
  marked.walkTokens(marked.lexer(text), (token) => {
    if (token.type === 'list_item' && token.task) states.push(!!token.checked);
  });
  return states;
}

// A task box at the start of a list item, quoted or not: what is between its brackets is captured.
const TASK_BOX = /^([ \t>]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[)([ xX])\]/gm;

/**
 * The text with its `index`-th task (taskStates) checked or unchecked; null when it is not
 * found. Each box at the start of a line is tried: the right one is the box whose change flips
 * that task and no other (a box in a code block flips none).
 */
export function toggleTask(text: string, index: number): string | null {
  const states = taskStates(text);
  if (index < 0 || index >= states.length) return null;
  const expected = states.map((checked, i) => (i === index ? !checked : checked)).join();
  for (const box of text.matchAll(TASK_BOX)) {
    const at = (box.index as number) + box[1].length;
    const toggled = text.slice(0, at) + (box[2] === ' ' ? 'x' : ' ') + text.slice(at + 1);
    if (taskStates(toggled).join() === expected) return toggled;
  }
  return null;
}

/**
 * Where a point of a Markdown note read is in its text: the texts shown (its text nodes, in
 * order) are found one after the other in `source`, the Markdown between them skipped, and the
 * `offset`-th character of `texts[index]` is returned. A text written otherwise than shown
 * (`&amp;`, `\*`) is not found: the end of the last text found before it is returned.
 */
export function sourceOffset(source: string, texts: string[], index: number, offset: number): number {
  let cursor = 0;
  for (let i = 0; i <= index && i < texts.length; i++) {
    if (texts[i].trim() === '') continue;
    const at = source.indexOf(texts[i], cursor);
    if (at < 0) continue;
    if (i === index) return at + offset;
    cursor = at + texts[i].length;
  }
  return cursor;
}
