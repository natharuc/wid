import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'jsonc-parser';
import {
  appendValue,
  removeEntry,
  removeValue,
  setValue,
} from '../src/infrastructure/json-settings.js';

const read = (source: string) => JSON.parse(JSON.stringify(parse(source)));

test('taking out a value leaves valid settings with every comment of the person', () => {
  const layouts: [string, (string | number)[], string][] = [
    ['{ "list": ["mine.md", "wid.md"] }', ['list', 1], '{ "list": ["mine.md"] }'],
    ['{ "list": ["wid.md", "mine.md"] }', ['list', 0], '{ "list": ["mine.md"] }'],
    ['{"one":1,"wid":{"a":[1,2]},"two":2}', ['wid'], '{"one":1,"two":2}'],
    ['{"hooks":[{"mine":1},{"wid":2}]}', ['hooks', 1], '{"hooks":[{"mine":1}]}'],
    [
      '{\n  "servers": {\n    "wid": { "command": "one" },\n  },\n}\n',
      ['servers', 'wid'],
      '{\n  "servers": {\n  },\n}\n',
    ],
    [
      '{\r\n  "one": 1, // first\r\n  /* mine */\r\n  "wid": {\r\n    "a": 1\r\n  }\r\n}\r\n',
      ['wid'],
      '{\r\n  "one": 1 // first\r\n  /* mine */\r\n}\r\n',
    ],
    [
      '{\n\t"wid": 1, // about wid\n\t"text": "a, b", // about text\n}',
      ['wid'],
      '{\n\t// about wid\n\t"text": "a, b", // about text\n}',
    ],
    ['{ "wid": 1 /* , */ , "one": 1 }', ['wid'], '{ /* , */  "one": 1 }'],
    ['{ "one": 1 }', ['wid'], '{ "one": 1 }'],
  ];
  for (const [source, path, expected] of layouts) {
    assert.equal(removeValue(source, path), expected);
    // The file of a person who adds the same value by hand again comes back to the same meaning.
    const list = typeof path.at(-1) === 'number';
    const added = list
      ? appendValue(expected, path.slice(0, -1), 'again')
      : setValue(expected, path, 'again');
    const position = list ? read(expected)[path[0]].length : path.at(-1)!;
    assert.deepEqual(
      read(removeValue(added, [...path.slice(0, -1), position])),
      read(expected),
      added,
    );
  }
});

test('a group that is empty without the entry goes too, but not one with a comment', () => {
  for (const [source, expected] of [
    ['{"mcp":{"servers":{"wid":{"a":1}}}}', '{}'],
    ['{"one":1,"mcp":{"servers":{"wid":{"a":1}}}}', '{"one":1}'],
    ['{"mcp":{"servers":{"wid":{},"mine":{}}}}', '{"mcp":{"servers":{"mine":{}}}}'],
    [
      '{\n  "mcp": {\n    "servers": {\n      "wid": {}\n    },\n    "mine": {}\n  }\n}\n',
      '{\n  "mcp": {\n    "mine": {}\n  }\n}\n',
    ],
    [
      '{\n  "mcp": {\n    "servers": {\n      // mine\n      "wid": {}\n    }\n  }\n}\n',
      '{\n  "mcp": {\n    "servers": {\n      // mine\n    }\n  }\n}\n',
    ],
    ['{"mcp":{"servers": /* mine */ {"wid":{}}}}', '{"mcp":{"servers": /* mine */ {}}}'],
  ])
    assert.equal(removeEntry(source, ['mcp', 'servers', 'wid']), expected);
});

test('a file that repeats a name is refused, because the change would reach the other one', () => {
  const source = '{"hooks":{"mine":[1]},"hooks":{"wid":[2]}}';
  for (const change of [
    () => removeValue(source, ['hooks']),
    () => removeValue(source, ['hooks', 'wid']),
    () => setValue(source, ['hooks', 'mine'], 3),
    () => appendValue(source, ['hooks', 'mine'], 3),
    () => appendValue(source, ['hooks', 'wid'], 3),
  ])
    assert.throws(change, /layout that WID cannot change safely/);
  assert.throws(() => setValue('{"one":', ['two'], 1), /not valid JSON/);
  assert.throws(() => setValue('[]', ['two'], 1), /not valid JSON/);
});
