import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  convert, display, editSource, paragraph, parse, serialize, withBody,
} from '../../web/workspace/src/modules/blog/editor/markdown.ts';
import {
  asMarkdown, inline, format, plain, replaceText, safeLink,
} from '../../web/workspace/src/modules/blog/editor/inline.ts';
import {
  at, insert, join, paste, remove, reposition, split, transform,
} from '../../web/workspace/src/modules/blog/editor/operations.ts';
import { differences } from '../../web/workspace/src/modules/blog/compare.ts';

test('Markdown partitions are lossless, even at ambiguous and unsupported syntax boundaries', () => {
  const pieces = ['', '\r', ' ', '\n', '\t', '\r\n', '中', '🌙', 'e\u0301', '# \t', '***', '\u00a0',
    '<div>', '|a|b|', '|---|---|', '[^x]: ', '[a](b)', '![alt][x]', '    ', '  - ', '>', '- ', '```',
    '~~~~', '  ````js    ', '---', '\n\n', '\n\r', '1) ', '\t\r\t', '   **', '\ufeff'];
  let seed = 71;
  const generate = () => pieces[(seed = seed * 48271 % 2147483647) % pieces.length];
  for (let n = 0; n < 2000; n++) {
    const text = Array.from({ length: n % 80 }, generate).join('');
    assert.equal(serialize(parse(text)), text);
    assert.equal(editSource(text, display(text)), text);
    assert.equal(asMarkdown(inline(text)), text);
  }
  const long = '[*'.repeat(131072);
  assert.equal(serialize(parse(long)), long);
  assert.equal(asMarkdown(inline(long)), long);
});

test('source textareas patch the original string instead of replacing unrelated newline styles', () => {
  const original = '章\r\n\r\n同\r同\n\n# 余白  \r\n';
  assert.equal(editSource(original, '章\n\n同\n改\n\n# 余白  \n', 6), original.replace('\r同\n', '\r改\n'));
  assert.equal(editSource('a\r\n\nb', 'a\nb', 1), 'a\nb');
  assert.equal(editSource('a\r\n\nb', 'a\nb', 2), 'a\r\nb');
  assert.equal(editSource('a\r\nb', 'a\n\nb', 2), 'a\r\n\r\nb');
});

test('deleting or inserting at mixed line endings cannot collapse two breaks into one CRLF', () => {
  const endings = ['\r', '\n', '\r\n'];
  for (const first of endings) for (const before of endings) for (const after of endings) {
    const left = '序' + first + '甲' + before;
    const right = after + '乙\r\n[^注]: 留白';
    const source = left + '中' + right;
    for (const insert of ['', '\n', '\n\n', '\n新', '新\n', '新']) {
      const view = display(left) + insert + display(right);
      const changed = editSource(source, view, display(left).length + insert.length);
      assert.equal(display(changed), view);
      assert.ok(changed.startsWith(left) && changed.endsWith(right));
      assert.equal(serialize(parse(changed)), changed);
    }
    const rows = parse(source);
    const erased = rows.map(row => row.body === '中' ? withBody(row, '') : row);
    assert.equal(display(serialize(erased)), display(left) + display(right));
  }
});

test('literal blocks remain verbatim while a neighboring heading changes', () => {
  const body = '| A | B |\r\n| :--- | --- |\n| 1 | 2 |\n\n- outer\n  - inner\n\n[^x]: note\n\n![alt](local)\r\n```js\nopen';
  const rows = parse('# 章\r\n \n' + body);
  assert.deepEqual(rows.map(x => x.kind), ['h1', 'raw', 'raw', 'raw', 'raw', 'raw']);
  assert.equal(serialize(transform(rows, 0, 'quote', '\n').blocks), '> 章\r\n \n' + body);
});

test('fences round-trip including an empty body and grow to contain pasted delimiters', () => {
  for (const value of ['```js\r\n```', '  ~~~text\n\n~~~~  ', '```\r\none\r\ntwo\n```  \r\n']) {
    const [row] = parse(value);
    assert.equal(row.kind, 'code');
    const body = 'before\n```\n~~~~\nafter';
    const rewritten = serialize([withBody(row, body)]);
    assert.equal(parse(rewritten).length, 1);
    assert.equal(parse(rewritten)[0].body, body);
  }
  assert.equal(serialize([convert(paragraph('x'), 'code', '\n')]), '```\nx\n```');
});

test('move, split, continuation, merge, delete and paste preserve slot boundaries', () => {
  const rows = parse('第一段\r\n \n## 第二段\n\n- 甲\n- 乙');
  const moved = reposition(rows, at(3), 0);
  assert.equal(serialize(moved.blocks), '- 乙\r\n \n第一段\n\n## 第二段\n- 甲');
  assert.equal(serialize(reposition(moved.blocks, at(0), 3).blocks), serialize(rows));
  const parts = split(rows, at(0, 1), '\r\n');
  assert.equal(serialize(join(parts.blocks, 0).blocks), serialize(rows));
  assert.equal(serialize(split(parse('9. 甲乙'), at(0, 1), '\n').blocks), '9. 甲\n10. 乙');
  assert.equal(serialize(split(parse('- '), at(0), '\n').blocks), '');
  assert.equal(serialize(insert(parse('x'), 0, 'divider', '\n').blocks), 'x\n\n---\n\n');
  assert.equal(serialize(remove(parse('x\n\ny'), 1).blocks), 'x');
  assert.equal(serialize(paste(parse('前后'), at(0, 1), '缀\n\n- 项目\n\n最').blocks), '前缀\n\n- 项目\n\n最后');
  assert.equal(serialize(paste([paragraph()], at(0), 't\r\n\r\n').blocks), 't\r\n\r\n');
});

test('many short lines fit within the document limit and do not overflow the paste call stack', () => {
  const source = '文\n'.repeat(130000);
  assert.equal(serialize(paste([paragraph()], at(0), source).blocks), source);
});

test('formatting uses visible offsets, preserves old marks, and only accepts inert web links', () => {
  const src = '到**河边**等渡船';
  assert.equal(plain(inline(src)), '到河边等渡船');
  assert.equal(asMarkdown(replaceText(inline(src), '到河岸等渡船', 3)), '到**河岸**等渡船');
  const italic = format(inline(src), 1, 3, 'italic');
  assert.equal(italic, '到***河边***等渡船');
  assert.equal(format(inline(italic), 1, 3, 'italic'), src);
  const linked = format(inline(src), 1, 3, 'link', 'https://example.invalid/path');
  assert.equal(plain(inline(linked)), '到河边等渡船');
  assert.equal(format(inline(linked), 1, 3, 'link'), src);
  assert.ok(safeLink('https://example.invalid/docs#intro'));
  for (const url of ['data:text/html,X', 'javascript:alert(0)', 'file:///x', '//example.invalid', 'http://a:b@example.invalid',
    'https://example.invalid/)\n![](http://x', 'https://example.invalid\\x']) assert.equal(safeLink(url), false);
});

test('comparison reproduces both sources exactly and bounds the work on large revisions', () => {
  for (const [a, b] of [['', ''], ['x\r\n', 'x\n'], ['a\nB\nc\nD\ne', 'z\na\nb\nc\nd\ne'],
    ['旧\n'.repeat(100000), '新\n'.repeat(100000)]]) {
    const [left, right] = differences(a, b);
    assert.equal(left.map(p => p.text).join(''), a);
    assert.equal(right.map(p => p.text).join(''), b);
  }
});
