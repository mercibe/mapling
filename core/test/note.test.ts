// SPDX-FileCopyrightText: 2026 Benoit Mercier
// SPDX-License-Identifier: GPL-3.0-or-later

// Notes, shown on demand: read as Freeplane writes them (fixture10, saved by Freeplane
// 1.13.5), copied into the page as safe HTML, opened and closed through the bridge;
// Markdown notes edited, created and removed as Freeplane does.

import { fixture } from './setup.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Bridge, continueList, copySafeHtml, formatMarkdown, isSafeHtml, markdownHtml, safeNoteContent, sourceOffset, taskStates, tidyTaskBoxes, toggleTask, MindMap, type Note, type ViewNode } from '../src/index.ts';

const notes = fixture('fixture10-notes.mm');
const HTML = 'ID_174053484'; // node1: HTML, no CONTENT-TYPE
const XML_HTML = 'ID_173224275'; // children 2: CONTENT-TYPE="xml/html"
const MARKDOWN = 'ID_1048198066'; // CONTENT-TYPE="plain/markdown"
const NO_NOTE = 'ID_823833465'; // right node
const ROOT = 'ID_452131666'; // fixture10, without a note
const LEFT = 'ID_1768884868'; // left node, the last one: HTML note
const html11 = fixture('fixture11-HTMLNotes.mm');
const SIMPLE_TEXT = 'ID_823833465'; // fixture11: long paragraphs, then the note of "bold, italic, lists, link"
const WITH_NOTE = new Set([HTML, XML_HTML, MARKDOWN, LEFT]);
// fixture10 with an image in the HTML note of node1: not shown whole, so only read.
// fixture10 with the HTML note of node1 written without <html> and <body>: setHtmlNote needs a body.
const WITHOUT_BODY = notes.replace(/(ID="ID_174053484"[^>]*><richcontent TYPE="NOTE">)[\s\S]*?(<\/richcontent>)/, '$1<p>hi</p>$2');
const WITH_IMAGE = notes.replace(/(ID="ID_174053484"[\s\S]*?<body>)/, '$1<img src="x.png"/>');

function html(note: Note | null): Element {
  assert.ok(note && 'html' in note, 'an HTML note');
  return note.html;
}

test('a note is read as Freeplane writes it: HTML, or plain text in <text>', () => {
  const map = new MindMap(notes);
  assert.equal(html(map.note(HTML)).tagName, 'body');
  assert.match(html(map.note(XML_HTML)).textContent ?? '', /Plain text \?/);
  assert.deepEqual(map.note(MARKDOWN), {
    text: '# Main title\n## Subtitle\n**bold** text in Mardown\n\na < b & c > "d"', markdown: true,
  });
  assert.equal(map.note(NO_NOTE), null);
});

test('a node with a note shows its icon, and the note is no longer hidden content', () => {
  const map = new MindMap(notes);
  const byId = new Map<string, ViewNode>();
  const index = (node: ViewNode): void => {
    byId.set(node.id, node);
    node.children.forEach(index);
  };
  index(map.toView());
  assert.equal(byId.get(HTML)?.note, true);
  assert.equal(byId.get(MARKDOWN)?.note, true);
  assert.equal(byId.get(NO_NOTE)?.note, undefined);
  assert.ok(!map.hiddenContent().includes('note'));
  assert.deepEqual(map.nodeHidden(MARKDOWN), {});
  assert.deepEqual(map.branchSummary(MARKDOWN).hidden, { note: 1 }, 'still told before a deletion');
});

/** The safe copy of a note's HTML, as markup. */
function safe(body: string): string {
  const source = new DOMParser().parseFromString(`<body>${body}</body>`, 'text/xml').documentElement;
  const target = new DOMParser().parseFromString('<div/>', 'text/xml').documentElement;
  copySafeHtml(source, target);
  return new XMLSerializer().serializeToString(target);
}

/**
 * A Markdown note as the view shows it: rendered, read as HTML (<br>, <hr>… have no end tag),
 * then copied safely. xmldom adds no <body> of its own, as a browser does: it is written here.
 */
function rendered(markdown: string): string {
  const html = `<body>${markdownHtml(markdown)}</body>`;
  const source = new DOMParser().parseFromString(html, 'text/html').getElementsByTagName('body')[0];
  const target = new DOMParser().parseFromString('<div/>', 'text/xml').documentElement;
  copySafeHtml(source, target);
  return new XMLSerializer().serializeToString(target);
}

test('a note keeps its formatting, lists, tables and web links', () => {
  assert.equal(
    safe('<p style="text-align: center"><span style="font-weight: bold;">b</span> <a href="https://example.org">x</a></p>' +
      '<ol><li>one</li></ol><table border="0"><tr><td valign="top">c</td></tr></table>'),
    '<div><p style="text-align: center"><span style="font-weight: bold;">b</span> <a href="https://example.org">x</a></p>' +
      '<ol><li>one</li></ol><table border="0"><tr><td valign="top">c</td></tr></table></div>');
});

test('a Markdown note is rendered as Freeplane does: a single line break stays in its paragraph', () => {
  const note = new MindMap(notes).note(MARKDOWN) as { text: string };
  assert.equal(markdownHtml(note.text),
    '<h1>Main title</h1>\n<h2>Subtitle</h2>\n<p><strong>bold</strong> text in Mardown</p>\n<p>a &lt; b &amp; c &gt; &quot;d&quot;</p>\n');
  assert.equal(markdownHtml('one\ntwo\n\n- a\n1. b'), '<p>one\ntwo</p>\n<ul>\n<li>a</li>\n</ul>\n<ol>\n<li>b</li>\n</ol>\n');
  assert.equal(markdownHtml('~~gone~~ *it*'), '<p><del>gone</del> <em>it</em></p>\n');
});

test('a Markdown note keeps its formatting, and its raw HTML is made safe like any note', () => {
  assert.equal(rendered('~~gone~~ [web](https://example.org) [code](javascript:alert(1))'),
    '<div><p><del>gone</del> <a href="https://example.org">web</a> <a>code</a></p>\n</div>');
  assert.equal(rendered('a <script>alert(1)</script> <b onclick="x()">b</b>'), '<div><p>a  <b>b</b></p>\n</div>');
  assert.equal(rendered('a  \nb\n\n---\n\n- [x] done\n- [ ] todo ![image](x.png)'),
    '<div><p>a<br/>b</p>\n<hr/>\n<ul>\n<li><input type="checkbox" disabled="" checked=""/> done</li>\n<li><input type="checkbox" disabled=""/> todo </li>\n</ul>\n</div>');
  assert.equal(rendered('| a |\n|---|\n| 1 |'),
    '<div><table>\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n<tbody><tr>\n<td>1</td>\n</tr>\n</tbody></table>\n</div>');
});

test('a note shows nothing that could run code or reach the network', () => {
  assert.equal(safe('<script>alert(1)</script><style>p{}</style><p onclick="alert(1)">a</p>'), '<div><p>a</p></div>');
  assert.equal(safe('<a href="javascript:alert(1)">a</a><a href="other.mm#ID_1">b</a>'), '<div><a>a</a><a>b</a></div>');
  assert.equal(safe('<p style="background: url(https://example.org/x.png)">a</p><img src="https://example.org/y.png"/>'),
    '<div><p>a</p></div>');
  assert.equal(safe('<input type="text" value="x"/><input type="checkbox" onclick="x()"/>'),
    '<div><input type="checkbox" disabled=""/></div>');
  // An escape is a url() all the same for the browser (audit of 2026-11-21): no escape is kept.
  assert.equal(safe('<p style="color: #c00; background-image: u\\72l(https://audit.invalid/pixel)">a</p>'),
    '<div><p style="color: #c00">a</p></div>');
  assert.equal(safe('<p style="background-color: #fff; border-image: url(x.png) 1; font-family: \'x\' /* c */">a</p>'),
    '<div><p style="background-color: #fff">a</p></div>');
});

test('a note keeps no style that would place it outside its panel', () => {
  assert.equal(safe('<p style="position: fixed; inset: 0; z-index: 99; transform: translate(0); margin-top: 2px">a</p>'),
    '<div><p style="margin-top: 2px">a</p></div>');
  // Freeplane's own styles are kept (fixture10).
  assert.equal(safe('<td style="width: 33%; border-top-style: solid; border-top-width: 1; vertical-align: top">c</td>'),
    '<div><td style="width: 33%; border-top-style: solid; border-top-width: 1; vertical-align: top">c</td></div>');
  // Any other element gives its content only.
  assert.equal(safe('<form><input/><button>ok</button></form>'), '<div>ok</div>');
});

// ---------- editing Markdown notes ----------

const SMALL =
  '<map version="freeplane 1.12.15">\n<node TEXT="r" ID="ID_0">\n' +
  '<node TEXT="leaf" ID="ID_1" CREATED="1" MODIFIED="1"/>\n' +
  '<node TEXT="parent" ID="ID_2" CREATED="1" MODIFIED="1">\n<icon BUILTIN="yes"/>\n<node TEXT="child" ID="ID_3"/>\n</node>\n' +
  '</node>\n</map>\n';

test('a new note is written as Freeplane writes a Markdown note, before the node\'s children', () => {
  const map = new MindMap(SMALL);
  assert.equal(map.setNote('ID_1', 'It\'s "nice"\r\n- a', 5), true);
  assert.equal(map.setNote('ID_2', '# t', 6), true);
  assert.equal(map.serialize(), SMALL
    .replace('<node TEXT="leaf" ID="ID_1" CREATED="1" MODIFIED="1"/>',
      '<node TEXT="leaf" ID="ID_1" CREATED="1" MODIFIED="5"><richcontent TYPE="NOTE" CONTENT-TYPE="plain/markdown">\n' +
      '<text>It\'s &quot;nice&quot;\n- a</text></richcontent>\n</node>')
    .replace('MODIFIED="1">\n<icon BUILTIN="yes"/>\n<node',
      'MODIFIED="6">\n<icon BUILTIN="yes"/>\n<richcontent TYPE="NOTE" CONTENT-TYPE="plain/markdown">\n<text># t</text></richcontent>\n<node'));
  assert.deepEqual(map.note('ID_1'), { text: 'It\'s "nice"\n- a', markdown: true });
});

test('editing a Markdown note changes its text only; a blank one is removed, as in Freeplane', () => {
  const map = new MindMap(notes);
  assert.equal(map.setNote(MARKDOWN, (map.note(MARKDOWN) as { text: string }).text), false, 'unchanged');
  assert.equal(map.setNote(MARKDOWN, 'new <text>', 7), true);
  const written = map.serialize();
  assert.match(written, /ID="ID_1048198066" CREATED="1795285855252" MODIFIED="7"><richcontent TYPE="NOTE" CONTENT-TYPE="plain\/markdown">\n<text>new &lt;text&gt;<\/text><\/richcontent>/);
  assert.equal(map.setNote(MARKDOWN, '  \n ', 8), true);
  assert.equal(map.note(MARKDOWN), null);
  assert.match(map.serialize(), /<node TEXT="Children with Markdown note" ID="ID_1048198066" CREATED="1795285855252" MODIFIED="8"\/>/);
  assert.equal(map.setNote(NO_NOTE, ' '), false, 'a blank note is not created');
});

test('an HTML note is not changed by setNote', () => {
  assert.throws(() => new MindMap(notes).setNote(HTML, 'x'), /Markdown/);
});

test('the Markdown bar surrounds the selection, or marks the lines it touches', () => {
  const apply = (text: string, start: number, end: number, format: Parameters<typeof formatMarkdown>[3]) => {
    const c = formatMarkdown(text, start, end, format);
    const result = text.slice(0, c.from) + c.insert + text.slice(c.to);
    return [result, result.slice(c.start, c.end)];
  };
  assert.deepEqual(apply('a word here', 2, 6, 'bold'), ['a **word** here', 'word']);
  assert.deepEqual(apply('ab', 1, 1, 'italic'), ['a**b', ''], 'the caret between the marks');
  assert.deepEqual(apply('one\ntwo', 5, 5, 'heading'), ['one\n# two', '']);
  assert.deepEqual(apply('one\ntwo\nthree', 1, 6, 'numberedList'), ['1. one\n2. two\nthree', 'ne\n2. tw']);
  assert.deepEqual(apply('\nx', 0, 0, 'bulletList'), ['- \nx', '']);
  // The end of a selection is excluded: a selection ending with a line break leaves the next line.
  assert.deepEqual(apply('one\ntwo\nthree', 0, 4, 'bulletList'), ['- one\ntwo\nthree', 'one\n']);
  assert.deepEqual(apply('one\ntwo', 4, 4, 'heading'), ['one\n# two', ''], 'a caret alone at a line start');
  assert.deepEqual(apply('buy\nmilk', 0, 5, 'taskList'), ['- [ ] buy\n- [ ] milk', 'buy\n- [ ] m']);
});

test('bold and italic are toggles: the stars around the selection, or selected with it, are taken away', () => {
  const press = (text: string, start: number, end: number, ...formats: ('bold' | 'italic')[]) => {
    for (const format of formats) {
      const c = formatMarkdown(text, start, end, format);
      text = text.slice(0, c.from) + c.insert + text.slice(c.to);
      [start, end] = [c.start, c.end];
    }
    return [text, text.slice(start, end)];
  };
  assert.deepEqual(press('a word here', 2, 6, 'bold', 'bold'), ['a word here', 'word'], 'on, then off');
  assert.deepEqual(press('a word here', 2, 6, 'italic', 'italic'), ['a word here', 'word']);
  assert.deepEqual(press('a **word** here', 2, 10, 'bold'), ['a word here', 'word'], 'the stars selected too');
  assert.deepEqual(press('a word here', 2, 6, 'bold', 'italic'), ['a ***word*** here', 'word'], 'both');
  assert.deepEqual(press('a ***word*** here', 5, 9, 'bold'), ['a *word* here', 'word'], 'bold off, italic kept');
  assert.deepEqual(press('a ***word*** here', 5, 9, 'italic'), ['a **word** here', 'word'], 'italic off, bold kept');
  assert.deepEqual(press('a **word** here', 4, 8, 'italic'), ['a ***word*** here', 'word'], 'italic added to bold');
  assert.deepEqual(press('ab', 1, 1, 'bold', 'bold'), ['ab', ''], 'a caret: the stars it got, taken away');
  assert.deepEqual(press('* item', 2, 6, 'bold'), ['* **item**', 'item'], 'a bullet is not an emphasis');
});

test('list buttons are toggles: a line gets the mark of the button in place of its own, or none if it had it', () => {
  const press = (text: string, format: 'bulletList' | 'numberedList' | 'taskList', start = 0, end = text.length) => {
    const c = formatMarkdown(text, start, end, format);
    return text.slice(0, c.from) + c.insert + text.slice(c.to);
  };
  assert.equal(press('- a\n- b', 'bulletList'), 'a\nb', 'off');
  assert.equal(press('- a\nb', 'bulletList'), '- a\n- b', 'not all of them: on');
  assert.equal(press('- a\n* b', 'taskList'), '- [ ] a\n- [ ] b', 'a bullet becomes a task');
  assert.equal(press('- [ ] a\n- [x] b', 'taskList'), 'a\nb', 'tasks off, checked or not');
  assert.equal(press('- [x] a', 'bulletList'), '- a', 'a task becomes a bullet');
  assert.equal(press('1. a\n2) b', 'numberedList'), 'a\nb');
  assert.equal(press('- a\n- b', 'numberedList'), '1. a\n2. b');
  assert.equal(press('  - nested', 'taskList'), '  - [ ] nested', 'its indent kept');
  const c = formatMarkdown('- [ ] milk', 0, 0, 'taskList');
  assert.deepEqual([c.insert, c.start], ['milk', 0], 'the caret stays at the line start');
});

test('the heading button again makes a heading one level deeper, down to level 6', () => {
  const heading = (text: string, start = text.length, end = start) => {
    const c = formatMarkdown(text, start, end, 'heading');
    return [text.slice(0, c.from) + c.insert + text.slice(c.to), c.start];
  };
  assert.deepEqual(heading(''), ['# ', 2]);
  assert.deepEqual(heading('# '), ['## ', 3], 'a heading begun, deeper: the caret after its space');
  assert.deepEqual(heading('## Title', 5), ['### Title', 6]);
  assert.deepEqual(heading('###### Six'), ['###### Six', 10], 'no deeper than 6');
  assert.deepEqual(heading('#tag'), ['# #tag', 6], 'no space: not a heading yet');
  assert.deepEqual(heading('a\n# b', 0, 5), ['# a\n## b', 2], 'each line its own level');
});

test('task boxes typed with stray spaces are written as Markdown needs them, in list items only', () => {
  assert.equal(tidyTaskBoxes('- [ x] a\n* [x ] b\n  + [ X ] c\n1. [  ] d\n2) [] e'), '- [x] a\n* [x] b\n  + [X] c\n1. [ ] d\n2) [ ] e');
  assert.equal(tidyTaskBoxes('- [x] done\n- [ ] todo'), '- [x] done\n- [ ] todo', 'already right');
  assert.equal(tidyTaskBoxes('see [ x ] here\n-[ x] no\n- a [ x] later'), 'see [ x ] here\n-[ x] no\n- a [ x] later', 'not a list item\'s box');
  assert.equal(tidyTaskBoxes('- [ y] other'), '- [ y] other');
});

test('a task box typed loosely is written tidy when the note goes into the map', () => {
  const { bridge, send, edit, type } = setup();
  edit(NO_NOTE);
  type('- [ x] milk');
  send({ type: 'closeNote' });
  assert.deepEqual(bridge.current?.map.note(NO_NOTE), { text: '- [x] milk', markdown: true });
});

test('a note is shown whole when only what the filter keeps is in it, as in every note Freeplane writes', () => {
  for (const text of [notes, html11]) {
    const map = new MindMap(text);
    for (const key of map.nodeKeys()) {
      const note = map.note(key);
      if (note && 'html' in note) assert.ok(isSafeHtml(note.html), key);
    }
  }
  const whole = (body: string) => isSafeHtml(new DOMParser().parseFromString(`<body>${body}</body>`, 'text/xml').documentElement);
  assert.ok(whole('<p style="margin-top: 1; text-align: center">a <a href="https://example.org">b</a></p>'));
  for (const body of ['<img src="x.png"/>', '<script>x</script>', '<!-- c -->', '<p onclick="x()">a</p>',
    '<p style="background: url(x.png)">a</p>', '<a href="javascript:x()">a</a>', '<span href="https://example.org">a</span>',
    '<input type="checkbox"/>', '<form>a</form>']) {
    assert.equal(whole(body), false, body);
  }
});

test('a style is copied as written when all of it is kept; an empty attribute too', () => {
  assert.equal(safe('<p style="margin-top: 1; TEXT-ALIGN: center;">a</p>'), '<div><p style="margin-top: 1; TEXT-ALIGN: center;">a</p></div>');
  assert.equal(safe('<td width="" style="">a</td><p style="position: fixed">b</p>'), '<div><td width="" style="">a</td><p>b</p></div>', 'emptied by the filter: dropped');
});

test('a color Chromium writes rgb() when it moves styled text is written as Freeplane does', () => {
  assert.equal(safe('<span style="font-size: 18pt; color: rgb(0, 0, 192); font-weight: bold;">a</span>'),
    '<div><span style="font-size: 18pt; color: #0000c0; font-weight: bold">a</span></div>');
  assert.equal(safe('<span style="color: rgba(0, 0, 192, 0.5)">a</span>'), '<div><span>a</span></div>', 'no other function');
  const whole = (body: string) => isSafeHtml(new DOMParser().parseFromString(`<body>${body}</body>`, 'text/xml').documentElement);
  assert.equal(whole('<span style="color: rgb(0, 0, 192)">a</span>'), false, 'not as written: only read');
});

test('an HTML note edited is written safe, a list out of the paragraph Chromium puts it in', () => {
  const page = new DOMParser().parseFromString('<body><p>a</p><p style="text-align: center"><ul><li>b</li></ul></p><script>x</script></body>', 'text/html');
  const content = safeNoteContent(page.getElementsByTagName('body')[0]);
  assert.equal(new XMLSerializer().serializeToString(content), '<body><p>a</p><ul><li>b</li></ul></body>');
});

test('setHtmlNote changes the body of the note only; the same content changes nothing; no text removes it', () => {
  const map = new MindMap(html11);
  const body = (map.note(SIMPLE_TEXT) as { html: Element }).html;
  assert.equal(map.setHtmlNote(SIMPLE_TEXT, safeNoteContent(body), 1), false, 'as it was');
  const content = new DOMParser().parseFromString('<body><p>new</p></body>', 'text/xml').documentElement;
  assert.equal(map.setHtmlNote(SIMPLE_TEXT, content, 1), true);
  const start = html11.indexOf('<node TEXT="simple text"');
  const end = html11.indexOf('<node TEXT="bold, italic, lists, link"');
  const written = map.serialize();
  assert.ok(written.startsWith(html11.slice(0, start)), 'before the node: unchanged');
  assert.ok(written.endsWith(html11.slice(end)), 'after it: unchanged');
  assert.match(written, /MODIFIED="1"><richcontent TYPE="NOTE">\n<html>\n {2}<head>\n {4}\n {2}<\/head>\n {2}<body><p>new<\/p><\/body>\n<\/html><\/richcontent>/);
  const blank = new DOMParser().parseFromString('<body><p> </p></body>', 'text/xml').documentElement;
  assert.equal(map.setHtmlNote(SIMPLE_TEXT, blank, 2), true);
  assert.equal(map.note(SIMPLE_TEXT), null, 'removed, as Freeplane does');
  assert.throws(() => new MindMap(notes).setHtmlNote(MARKDOWN, content), /Only an HTML note/);
});

test('an HTML note shown whole is edited, then written as one edit undone on the map', () => {
  const { bridge, send, take, edit, typeHtml } = setup();
  edit(HTML);
  assert.equal(take().at(-1).note.editing, true, 'edited');
  typeHtml('<p>changed <span style="font-weight: bold;">here</span></p>');
  send({ type: 'editNote', editing: false });
  const written = (bridge.current?.map.note(HTML) as { html: Element }).html;
  assert.equal(new XMLSerializer().serializeToString(written), '<body><p>changed <span style="font-weight: bold;">here</span></p></body>');
  send({ type: 'closeNote' });
  send({ type: 'undo' });
  const undone = (bridge.current?.map.note(HTML) as { html: Element }).html;
  assert.doesNotMatch(undone.textContent ?? '', /changed/);
  assert.ok(isSafeHtml(undone));
});

test('a point of a Markdown note read is found in its text, the Markdown around skipped', () => {
  const source = '# Title\n\n- [x] **milk** and *bread*\n\nsee [here](https://x.org) now\n\na &amp; b then c';
  const texts = ['Title', '\n', 'milk', ' and ', 'bread', '\n', 'see ', 'here', ' now', '\n', 'a & b then c'];
  const at = (index: number, offset: number) => sourceOffset(source, texts, index, offset);
  assert.equal(source.slice(at(0, 2)), source.slice(source.indexOf('tle')), 'in the heading');
  assert.equal(source.slice(at(4, 1)).slice(0, 4), 'read', 'in italics, after the bold');
  assert.equal(source.slice(at(8, 1)).slice(0, 3), 'now', 'after the link, not in its address');
  assert.equal(at(10, 4), source.indexOf(' now') + 4, 'written otherwise: the end of the text found before');
});

test('the tasks of a Markdown text are those marked shows, nested and quoted too, none in code', () => {
  const text = '- [ ] a\n  - [x] b\n\n```\n- [ ] code\n```\n\n> 1. [X] c\n\n- [y] not\n- d';
  assert.deepEqual(taskStates(text), [false, true, true]);
  assert.equal(rendered(text).match(/<input /g)?.length, 3, 'one checkbox each');
});

test('a task is checked or unchecked by its index, the boxes in code blocks left alone', () => {
  const text = '```\n- [ ] code\n```\n- [ ] a\n  - [x] b\n> - [X] c';
  assert.equal(toggleTask(text, 0), '```\n- [ ] code\n```\n- [x] a\n  - [x] b\n> - [X] c');
  assert.equal(toggleTask(text, 1), '```\n- [ ] code\n```\n- [ ] a\n  - [ ] b\n> - [X] c');
  assert.equal(toggleTask(text, 2), '```\n- [ ] code\n```\n- [ ] a\n  - [x] b\n> - [ ] c');
  assert.equal(toggleTask(text, 3), null, 'no such task');
  assert.equal(toggleTask('- [ ] a', -1), null);
});

test('a task of a Markdown note read is checked as one edit, undone on the map; not in a note only read', () => {
  const { bridge, send, edit, type } = setup();
  edit(NO_NOTE);
  type('- [ ] milk\n- [ ] eggs');
  send({ type: 'editNote', editing: false });
  assert.equal(bridge.toggleNoteTask(1), true);
  assert.deepEqual(bridge.current?.map.note(NO_NOTE), { text: '- [ ] milk\n- [x] eggs', markdown: true });
  assert.equal(bridge.toggleNoteTask(5), false, 'no such task');
  send({ type: 'closeNote' });
  send({ type: 'undo' });
  assert.deepEqual(bridge.current?.map.note(NO_NOTE), { text: '- [ ] milk\n- [ ] eggs', markdown: true });
  send({ type: 'openNote', id: HTML });
  assert.equal(bridge.toggleNoteTask(0), false, 'an HTML note');
  edit(NO_NOTE);
  assert.equal(bridge.toggleNoteTask(0), false, 'a note being edited');
});

test('no task is checked in a read-only map', () => {
  const { bridge, send } = setup(true);
  send({ type: 'openNote', id: MARKDOWN });
  assert.equal(bridge.toggleNoteTask(0), false);
});

test('Enter in a Markdown list starts the next item; on an empty item, it ends the list', () => {
  const enter = (text: string, caret = text.length) => {
    const c = continueList(text, caret, caret);
    if (!c) return null;
    const result = text.slice(0, c.from) + c.insert + text.slice(c.to);
    return [result, c.start];
  };
  assert.deepEqual(enter('- milk'), ['- milk\n- ', 9]);
  assert.deepEqual(enter('a\n  * eggs'), ['a\n  * eggs\n  * ', 15], 'its indent and its mark');
  assert.deepEqual(enter('9. nine'), ['9. nine\n10. ', 12]);
  assert.deepEqual(enter('1)  one'), ['1)  one\n2)  ', 12], 'its delimiter and its spaces');
  assert.deepEqual(enter('- [x] done'), ['- [x] done\n- [ ] ', 17], 'a new task, unchecked');
  assert.deepEqual(enter('- milkshake', 6), ['- milk\n- shake', 9], 'the rest of the line goes to the new item');
  assert.deepEqual(enter('- one\n- '), ['- one\n', 6], 'an empty item ends the list');
  assert.deepEqual(enter('- one\n- [ ] '), ['- one\n', 6], 'an empty task too');
  assert.equal(enter('plain'), null);
  assert.equal(enter('-not a list'), null);
  assert.equal(enter('- milk', 1), null, 'the caret within the mark');
  assert.equal(continueList('- milk', 2, 4), null, 'a selection');
});

/** A bridge on `map` (fixture10 unless said otherwise), with a view that records what it is asked. */
function setup(readOnly = false, map = notes) {
  const sent: any[] = [];
  const shown: [Note | null, boolean][] = [];
  const formats: string[] = [];
  const revealed: string[] = [];
  let typed: string | null = null;
  let edited: Element | null = null; // the HTML note being edited, as the page would hold it
  // The editor's history, as the text area keeps it: what undo and redo would go back to.
  const history = { undone: [] as string[], redone: [] as string[] };
  const bridge = new Bridge((json) => sent.push(JSON.parse(json)), {
    show() {}, setReadOnly() {}, command() {}, center() {}, zoom() {}, editing: () => false,
    reveal: (key) => revealed.push(key),
    showNote: (note, editing) => {
      shown.push([note, editing]);
      typed = note && editing && 'text' in note ? note.text : null;
      edited = note && editing && 'html' in note ? note.html : null;
      history.undone = [];
      history.redone = [];
    },
    noteText: () => typed,
    noteHtml: () => edited,
    formatNote: (format) => formats.push(format),
    undoNote: (direction) => {
      const [from, to] = direction === 'undo' ? [history.undone, history.redone] : [history.redone, history.undone];
      const text = from.pop();
      if (text === undefined) return;
      to.push(typed as string);
      typed = text;
      bridge.noteInput();
    },
    noteHistory: () => ({ canUndo: history.undone.length > 0, canRedo: history.redone.length > 0 }),
  });
  const send = (message: object) => bridge.receive(JSON.stringify({ v: 1, ...message }));
  const data = Buffer.from(map, 'utf8').toString('base64');
  send({ type: 'load', requestId: 'r1', name: 'notes.mm', data, readOnly });
  const take = () => sent.splice(0).filter((m) => m.type === 'noteChanged');
  take();
  /** Opens the note of `key`, then edits it. */
  const edit = (key: string) => {
    send({ type: 'openNote', id: key });
    send({ type: 'editNote', editing: true });
  };
  /** Types in the editor, as an input event: one step of its history. */
  const type = (text: string) => {
    history.undone.push(typed as string);
    history.redone = [];
    typed = text;
    bridge.noteInput();
  };
  /** Changes the HTML note being edited, as the page would: its new content, read as HTML. */
  const typeHtml = (markup: string) => {
    edited = new DOMParser().parseFromString(`<body>${markup}</body>`, 'text/html').getElementsByTagName('body')[0];
  };
  return { bridge, send, take, shown, formats, revealed, data, edit, type, typeHtml, sent };
}

/** What noteChanged tells of a note shown, read and editable unless said otherwise. */
function shownNote(id: string, title: string, previous: string | null, next: string | null, more: object = {}) {
  const format = WITH_NOTE.has(id) && id !== MARKDOWN ? 'html' : 'markdown';
  const note = { id, title, format, editable: true, editing: false, hasNote: WITH_NOTE.has(id), previous, next, ...more };
  return { v: 1, type: 'noteChanged', note };
}

test('the nodes of a map are in pre-order: the root, then each branch in document order', () => {
  assert.deepEqual(new MindMap(notes).nodeKeys(), [ROOT, HTML, 'ID_192583075', XML_HTML, MARKDOWN, NO_NOTE, LEFT]);
});

test('a note opens read over the map, its node selected, with its neighbours, and closes', () => {
  const { send, take, shown, revealed } = setup();
  send({ type: 'openNote', id: MARKDOWN });
  assert.deepEqual(take(), [shownNote(MARKDOWN, 'Children with Markdown note', XML_HTML, NO_NOTE)]);
  assert.ok(shown[0][0] && 'text' in shown[0][0]);
  assert.equal(shown[0][1], false, 'read, not edited');
  assert.deepEqual(revealed, [MARKDOWN]);
  send({ type: 'closeNote' });
  assert.deepEqual(take(), [{ v: 1, type: 'noteChanged', note: null }]);
  assert.deepEqual(shown[1], [null, false]);
  assert.deepEqual(revealed, [MARKDOWN, MARKDOWN], 'shown on the map again');
  send({ type: 'closeNote' });
  assert.deepEqual(take(), [], 'already closed');
});

test('the first and last nodes have no previous or next; stepping goes from one to the other', () => {
  const { bridge, send, take, revealed } = setup();
  send({ type: 'openNote', id: ROOT });
  assert.deepEqual(take(), [shownNote(ROOT, 'fixture10', null, HTML)]);
  bridge.stepNote(-1);
  assert.deepEqual(take(), [], 'nothing before the root');
  bridge.stepNote(1);
  assert.equal(take()[0].note.id, HTML);
  send({ type: 'openNote', id: LEFT });
  assert.deepEqual(take(), [shownNote(LEFT, 'left node', NO_NOTE, null)]);
  bridge.stepNote(1);
  assert.deepEqual(take(), [], 'nothing after the last node');
  assert.deepEqual(revealed, [ROOT, HTML, LEFT]);
});

test('a Markdown note is edited on demand, then read again, as one edit undone on the map', () => {
  const { bridge, send, take, shown, type } = setup();
  send({ type: 'openNote', id: MARKDOWN });
  send({ type: 'editNote', editing: true });
  assert.deepEqual(take().at(-1), shownNote(MARKDOWN, 'Children with Markdown note', XML_HTML, NO_NOTE, { editing: true }));
  assert.equal(shown.at(-1)?.[1], true, 'in a text area');
  type('changed');
  send({ type: 'editNote', editing: false });
  assert.deepEqual(take(), [shownNote(MARKDOWN, 'Children with Markdown note', XML_HTML, NO_NOTE)]);
  assert.deepEqual(shown.at(-1), [{ text: 'changed', markdown: true }, false], 'read as written');
  assert.deepEqual(bridge.current?.map.note(MARKDOWN), { text: 'changed', markdown: true });
  send({ type: 'closeNote' });
  send({ type: 'undo' });
  assert.match((bridge.current?.map.note(MARKDOWN) as { text: string }).text, /^# Main title/);
});

test('F2 switches a note between reading and editing, keeping what is typed; a note only read stays read', () => {
  const { bridge, send, take, shown, type } = setup();
  send({ type: 'openNote', id: MARKDOWN });
  bridge.toggleNoteEditing();
  assert.deepEqual(take().at(-1), shownNote(MARKDOWN, 'Children with Markdown note', XML_HTML, NO_NOTE, { editing: true }));
  type('toggled');
  bridge.toggleNoteEditing();
  assert.deepEqual(take().at(-1), shownNote(MARKDOWN, 'Children with Markdown note', XML_HTML, NO_NOTE));
  assert.deepEqual(shown.at(-1), [{ text: 'toggled', markdown: true }, false], 'read again, as written');
  const image = setup(false, WITH_IMAGE);
  image.send({ type: 'openNote', id: HTML });
  image.take();
  image.bridge.toggleNoteEditing();
  assert.deepEqual(image.take(), [], 'an HTML note with an image is only read');
});

test('Escape reads again a note edited, keeping what is typed, then closes it', () => {
  const { bridge, send, take, shown, edit, type } = setup();
  edit(MARKDOWN);
  type('escaped');
  take();
  bridge.escapeNote();
  assert.deepEqual(take(), [shownNote(MARKDOWN, 'Children with Markdown note', XML_HTML, NO_NOTE)]);
  assert.deepEqual(shown.at(-1), [{ text: 'escaped', markdown: true }, false], 'read, as written');
  assert.deepEqual(bridge.current?.map.note(MARKDOWN), { text: 'escaped', markdown: true });
  bridge.escapeNote();
  assert.deepEqual(take().at(-1), { v: 1, type: 'noteChanged', note: null }, 'closed');
  send({ type: 'closeNote' });
  assert.deepEqual(take(), [], 'already closed');
});

test('a note typed is kept on closing, or on going to another node, which is then read', () => {
  const { bridge, send, take, shown, edit, type } = setup();
  edit(MARKDOWN);
  type('closed');
  send({ type: 'closeNote' });
  assert.deepEqual(bridge.current?.map.note(MARKDOWN), { text: 'closed', markdown: true });
  assert.deepEqual(take().at(-1), { v: 1, type: 'noteChanged', note: null }, 'closed at once');
  edit(MARKDOWN);
  type('stepped');
  send({ type: 'openNote', id: NO_NOTE });
  assert.deepEqual(bridge.current?.map.note(MARKDOWN), { text: 'stepped', markdown: true });
  assert.deepEqual(take().at(-1), shownNote(NO_NOTE, 'right node', MARKDOWN, LEFT));
  assert.deepEqual(shown.at(-1), [{ text: '', markdown: true }, false], 'no note yet: empty, read');
});

test('a node without a note opens empty; a note is written only once something is typed', () => {
  const { bridge, send, take, edit, type } = setup();
  edit(NO_NOTE);
  send({ type: 'closeNote' });
  assert.equal(bridge.current?.map.note(NO_NOTE), null, 'left empty: no note');
  assert.equal(bridge.current?.dirty, false);
  edit(NO_NOTE);
  type('A **new** note');
  send({ type: 'closeNote' });
  assert.deepEqual(bridge.current?.map.note(NO_NOTE), { text: 'A **new** note', markdown: true });
  take();
});

test('a note being typed is in the drafts and the saves, without being closed', () => {
  const { bridge, send, take, edit, type, sent } = setup();
  edit(NO_NOTE);
  type('draft');
  send({ type: 'flushDraft' });
  const draft = sent.find((m) => m.type === 'draftData');
  assert.match(Buffer.from(draft.data, 'base64').toString('utf8'), /<text>draft<\/text>/);
  type('saved');
  send({ type: 'save', requestId: 's1' });
  const save = sent.find((m) => m.type === 'saveData');
  assert.match(Buffer.from(save.data, 'base64').toString('utf8'), /<text>saved<\/text>/);
  assert.deepEqual(take().filter((m) => m.note === null), [], 'still open');
  assert.equal(bridge.current?.map.note(NO_NOTE) !== null, true);
});

test('an HTML note not shown whole, or any note of a read-only map, is only read; formats reach an edited note only', () => {
  const { send, take, formats, edit } = setup(false, WITH_IMAGE);
  edit(HTML);
  assert.deepEqual(take().map((m) => [m.note.editable, m.note.editing]), [[false, false]], 'editNote ignored');
  send({ type: 'formatNote', format: 'bold' });
  send({ type: 'openNote', id: MARKDOWN });
  send({ type: 'formatNote', format: 'bold' });
  assert.deepEqual(formats, [], 'read, not edited');
  send({ type: 'editNote', editing: true });
  send({ type: 'formatNote', format: 'bold' });
  assert.deepEqual(formats, ['bold']);
  const readOnly = setup(true);
  readOnly.edit(MARKDOWN);
  assert.deepEqual(readOnly.take().map((m) => [m.note.editable, m.note.editing]), [[false, false]]);
  readOnly.send({ type: 'openNote', id: NO_NOTE });
  assert.deepEqual(readOnly.take(), [shownNote(NO_NOTE, 'right node', MARKDOWN, LEFT, { editable: false })], 'empty, read');
});

test('an HTML note without a body is only read', () => {
  const { send, take } = setup(false, WITHOUT_BODY);
  send({ type: 'openNote', id: HTML });
  assert.equal(take().at(-1).note.editable, false);
});

test('a note closes with its map or its node; an unknown node is an outdated command', () => {
  const { bridge, send, take, data, sent } = setup();
  send({ type: 'openNote', id: 'ID_unknown' });
  assert.equal(sent.at(-1).code, 'OUTDATED_COMMAND');
  send({ type: 'openNote', id: HTML });
  take();
  send({ type: 'load', requestId: 'r2', name: 'notes.mm', data });
  assert.deepEqual(take(), [{ v: 1, type: 'noteChanged', note: null }], 'another map');
  bridge.openNote(MARKDOWN);
  take();
  bridge.edit((map) => map.removeNode(MARKDOWN));
  assert.deepEqual(take(), [{ v: 1, type: 'noteChanged', note: null }], 'its node removed');
});

test('a note being typed is kept when the map becomes read-only, then read; editable again after', () => {
  const { bridge, send, take, edit, type } = setup();
  edit(NO_NOTE);
  take();
  type('kept');
  send({ type: 'setReadOnly', readOnly: true });
  assert.deepEqual(bridge.current?.map.note(NO_NOTE), { text: 'kept', markdown: true });
  assert.deepEqual(take(), [shownNote(NO_NOTE, 'right node', MARKDOWN, LEFT, { editable: false, hasNote: true })]);
  send({ type: 'setReadOnly', readOnly: false });
  assert.deepEqual(take(), [shownNote(NO_NOTE, 'right node', MARKDOWN, LEFT, { hasNote: true })], 'still read, editable again');
  send({ type: 'editNote', editing: true });
  send({ type: 'setReadOnly', readOnly: false });
  assert.equal(take().at(-1).note.editing, true, 'an editable map leaves the note edited');
});

test('a note kept on loading another map does not lend its revision to the new map', () => {
  const { bridge, send, type, data, sent, edit } = setup();
  edit(NO_NOTE);
  type('typed');
  const previous = bridge.current!;
  send({ type: 'load', requestId: 'bad', name: 'x.mm', data: Buffer.from('not a map').toString('base64') });
  assert.equal(sent.at(-1).code, 'PARSE_ERROR');
  assert.equal(previous.map.note(NO_NOTE), null, 'a refused file changes nothing: the note stays open, unwritten');
  send({ type: 'load', requestId: 'r2', name: 'notes.mm', data });
  assert.deepEqual(previous.map.note(NO_NOTE), { text: 'typed', markdown: true }, 'kept in its own map');
  assert.ok(bridge.current!.revision > previous.lastCreatedRevision);
});

test('removeNote removes a note of any kind, MODIFIED changed; false on a node without one', () => {
  const map = new MindMap(notes);
  assert.equal(map.removeNote(HTML, 42), true);
  assert.equal(map.note(HTML), null);
  assert.match(map.serialize(), /ID="ID_174053484"[^>]*MODIFIED="42"/);
  assert.equal(map.removeNote(HTML), false, 'already gone');
  assert.equal(map.removeNote(NO_NOTE), false);
  assert.equal(map.removeNote(MARKDOWN), true);
  assert.equal(map.note(MARKDOWN), null);
});

test('deleteNote removes the note shown, Markdown or HTML, and closes it so undo is at hand', () => {
  const { bridge, send, take, shown, sent, edit, type } = setup();
  edit(MARKDOWN);
  type('typed, dropped');
  take();
  send({ type: 'deleteNote', id: MARKDOWN });
  assert.equal(bridge.current?.map.note(MARKDOWN), null);
  assert.deepEqual(sent.filter((m) => m.type === 'historyChanged').at(-1), { v: 1, type: 'historyChanged', canUndo: true, canRedo: false });
  assert.deepEqual(take(), [{ v: 1, type: 'noteChanged', note: null }]);
  assert.deepEqual(shown.at(-1), [null, false], 'closed');
  send({ type: 'openNote', id: HTML });
  take();
  send({ type: 'deleteNote', id: HTML });
  assert.equal(bridge.current?.map.note(HTML), null);
  assert.deepEqual(take(), [{ v: 1, type: 'noteChanged', note: null }]);
  send({ type: 'undo' });
  assert.ok(bridge.current?.map.note(HTML), 'one edit, undone right away on the map: it comes back');
  take();
  send({ type: 'deleteNote', id: 'ID_unknown' });
  assert.equal(sent.at(-1).code, 'OUTDATED_COMMAND');
  edit(NO_NOTE);
  type('a new note, not written yet');
  send({ type: 'deleteNote', id: NO_NOTE });
  assert.equal(bridge.current?.map.note(NO_NOTE), null);
  send({ type: 'closeNote' });
  assert.deepEqual(bridge.current?.map.note(NO_NOTE), { text: 'a new note, not written yet', markdown: true }, 'ignored: kept, then written');
  const readOnly = setup(true);
  readOnly.send({ type: 'deleteNote', id: HTML });
  assert.ok(readOnly.bridge.current?.map.note(HTML), 'ignored on a read-only map');
});

test('while a note is edited, undo and redo act on its text only; read, on nothing; closed, on the map', () => {
  const { bridge, send, sent, edit, type } = setup();
  const history = () => sent.filter((m) => m.type === 'historyChanged').map((m) => [m.canUndo, m.canRedo]);
  bridge.edit((map) => map.updateText(ROOT, 'changed root'));
  edit(MARKDOWN);
  assert.deepEqual(history(), [[true, false], [false, false]], "the map's history, then the editor's: empty");
  type('one');
  type('two');
  send({ type: 'undo' });
  assert.deepEqual(history().slice(2), [[true, false], [true, true]]);
  send({ type: 'redo' });
  send({ type: 'undo' });
  send({ type: 'undo' });
  assert.deepEqual(history().slice(4), [[true, false], [true, true], [false, true]]);
  assert.equal(bridge.current?.map.text(ROOT), 'changed root', 'the map untouched');
  send({ type: 'undo' });
  assert.equal(history().length, 7, 'nothing left to undo in the note');
  type('three');
  send({ type: 'editNote', editing: false });
  assert.deepEqual(bridge.current?.map.note(MARKDOWN), { text: 'three', markdown: true });
  assert.deepEqual(history().at(-1), [false, false], 'read: no history');
  send({ type: 'undo' });
  send({ type: 'redo' });
  assert.deepEqual(bridge.current?.map.note(MARKDOWN), { text: 'three', markdown: true }, 'read: undo and redo ignored');
  bridge.closeNote(); // the map's history is reported back
  assert.deepEqual(history().at(-1), [true, false]);
  send({ type: 'undo' });
  assert.match((bridge.current?.map.note(MARKDOWN) as { text: string }).text, /^# Main title/, 'closed: undo acts on the map');
});
