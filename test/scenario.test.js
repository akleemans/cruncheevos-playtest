/**
 * Unit tests for the Test Scenario format, code notes parsing and the
 * conditionSpans helper.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRecording, serializeRecording, Scenario } from '../src/scenario-format.js';
import { parseCodeNotes, codeNotesToWatchlist } from '../src/code-notes.js';
import { conditionSpans } from '../src/engine/trigger.js';

test('sparse recording parses, expands held cells, and round-trips', () => {
  const text = [
    'frame,0x0770:u8,0x35a4:u32',
    '100,0x0770=12,0x35a4=0',   /* full snapshot */
    '103,0x0770=15,0x35a4=500', /* both changed */
    '105,0x0770=16',            /* only one cell: atoms held at 500 */
    '106',                      /* bare frame: recording end marker */
  ].join('\n');

  const { columns, rows } = parseRecording(text);
  assert.deepEqual(columns, [
    { address: 0x0770, size: 'u8' },
    { address: 0x35a4, size: 'u32' },
  ]);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[2], { frame: 105, values: [16, 500] }); /* held cell filled in */
  assert.deepEqual(rows[3], { frame: 106, values: [16, 500] }); /* bare row holds all */

  const scenario = new Scenario({ columns, rows });
  assert.equal(scenario.firstFrame, 100);
  assert.equal(scenario.lastFrame, 106);
  assert.equal(scenario.length, 7);

  /* held frames repeat the previous row's values */
  assert.equal(scenario.valueAt(100, 0x0770), 12);
  assert.equal(scenario.valueAt(102, 0x0770), 12);
  assert.equal(scenario.valueAt(103, 0x0770), 15);
  assert.equal(scenario.valueAt(106, 0x35a4), 500);

  /* unchanged frames share the same values array (change detection) */
  assert.equal(scenario.values[0], scenario.values[2]);
  assert.notEqual(scenario.values[2], scenario.values[3]);

  /* byte maps expand multi-byte values little-endian */
  const frame3 = scenario.frames[3];
  assert.equal(frame3[0x0770], 15);
  assert.equal(frame3[0x35a4], 500 & 0xff);
  assert.equal(frame3[0x35a5], 500 >> 8);

  /* round trip */
  const serialized = serializeRecording(columns, rows);
  const { columns: c2, rows: r2 } = parseRecording(serialized);
  assert.deepEqual(c2, columns);
  assert.deepEqual(r2, rows);
  /* no-change rows serialize back to a bare frame */
  assert.match(serialized, /\n106\n$/);
});

test('recording tolerates a torn final line, rejects earlier garbage', () => {
  const good = 'frame,0x0000:u8\n10,0x0000=1\n20,0x0000=2\n30,0x00';
  const { rows } = parseRecording(good);
  assert.equal(rows.length, 2); /* torn last line dropped */
  assert.equal(rows[1].frame, 20);

  assert.throws(() => parseRecording('frame,0x0000:u8\n10,0x00\n20,0x0000=2'),
    /bad cell/);
  assert.throws(() => parseRecording('frame,0x0000:u8\n10,0x9999=1\n20,0x0000=2'),
    /not in the header/);
});

test('scenario markers and slicing', () => {
  const { columns, rows } = parseRecording(
    'frame,0x0000:u8\n0,0x0000=1\n50,0x0000=2\n100,0x0000=3\n150');
  const scenario = new Scenario({
    meta: { name: 'x', markers: { middle: 75 } },
    columns, rows,
  });

  assert.equal(scenario.marker('middle'), 75);
  assert.throws(() => scenario.marker('nope'), /no marker "nope"/);

  const sliced = scenario.slice(40, 120);
  assert.equal(sliced.firstFrame, 40);
  assert.equal(sliced.lastFrame, 120);
  assert.equal(sliced.valueAt(40, 0), 1);  /* held from frame 0 */
  assert.equal(sliced.valueAt(60, 0), 2);
  assert.equal(sliced.valueAt(120, 0), 3);
});

test('JSON code notes parse (RACache -Notes.json / API_GetCodeNotes)', () => {
  const json = JSON.stringify({
    CodeNotes: [
      { User: 'a', Address: '0x000770', Note: '[8-bit] Game state\r\n0x0f = In game' },
      { User: 'a', Address: '0x0035a4', Note: '[32-bit] Atoms collected' },
      { User: 'a', Address: '0x00360c', Note: 'Buttons pressed' },  /* no size tag: 8-bit */
      { User: 'a', Address: '0x001820', Note: '[16-bit] Pumpkin 1' },
      { User: 'a', Address: '0x009999', Note: '' },                 /* deleted note: skipped */
    ],
  });
  const notes = parseCodeNotes(json);
  assert.equal(notes.length, 4);
  assert.deepEqual(
    notes.map((n) => [n.address, n.sizeBits, n.label]),
    [
      [0x0770, 8, 'Game state'],
      [0x1820, 16, 'Pumpkin 1'],
      [0x35a4, 32, 'Atoms collected'],
      [0x360c, 8, 'Buttons pressed'],
    ]);

  /* a bare array works too */
  assert.equal(parseCodeNotes('[{"Address": 1904, "Note": "x"}]')[0].address, 1904);

  /* the patch data file is rejected with a helpful message */
  assert.throws(
    () => parseCodeNotes('{"Success":true,"GameId":5260,"RichPresencePatch":"","Sets":[]}'),
    /patch data file, not code notes/);

  /* the RAIntegration local-notes text format is still supported */
  const textNotes = parseCodeNotes(
    'N0:0x0770:"[8-bit] Game state\\r\\n0x0f = In game"\nN0:0x35a4:"[32-bit] Atoms"\n');
  assert.deepEqual(textNotes.map((n) => [n.address, n.sizeBits, n.label]),
    [[0x0770, 8, 'Game state'], [0x35a4, 32, 'Atoms']]);
  assert.equal(codeNotesToWatchlist(textNotes)[1].size, 'u32');
});

test('byte-count notes parse and expand into one u8 watch per byte', () => {
  const notes = parseCodeNotes(JSON.stringify([
    { Address: '0x00cce8', Note: '[64-bytes] Board\r\n0x01 = Black' },
    { Address: '0x00cd27', Note: 'end of board' },                /* own note inside the array */
    { Address: '0x00cc68', Note: '[0x06 bytes] Name' },
    { Address: '0x00cc6a', Note: '[16-bit] Inside name' },        /* claims 2 bytes of the name */
    { Address: '0x000100', Note: '[3 byte] Small' },
    { Address: '0x000200', Note: '[24-bit] Score' },
  ]));
  assert.deepEqual(notes.map((n) => [n.address, n.bytes, n.label]), [
    [0x0100, 3, 'Small'],
    [0x0200, 3, 'Score'],
    [0xcc68, 6, 'Name'],
    [0xcc6a, 2, 'Inside name'],
    [0xcce8, 64, 'Board'],
    [0xcd27, 1, 'end of board'],
  ]);

  const watch = codeNotesToWatchlist(notes);
  const at = (address) => watch.filter((e) => e.address === address);

  /* up to 4 bytes stays a single scalar watch */
  assert.deepEqual(at(0x0100), [{ address: 0x0100, size: 'u32', label: 'Small' }]);
  assert.deepEqual(at(0x0200), [{ address: 0x0200, size: 'u32', label: 'Score' }]);

  /* arrays: one u8 per byte, own notes win */
  assert.deepEqual(watch.filter((e) => e.address >= 0xcc68 && e.address < 0xcc6e).map((e) => [e.address, e.size, e.label]), [
    [0xcc68, 'u8', 'Name [+0x00]'],
    [0xcc69, 'u8', 'Name [+0x01]'],
    [0xcc6a, 'u16', 'Inside name'],
    [0xcc6c, 'u8', 'Name [+0x04]'],
    [0xcc6d, 'u8', 'Name [+0x05]'],
  ]);
  const board = watch.filter((e) => e.address >= 0xcce8 && e.address <= 0xcd27);
  assert.equal(board.length, 64);
  assert.ok(board.every((e) => e.size === 'u8'));
  assert.equal(at(0xcce8)[0].label, 'Board [+0x00]');
  assert.equal(at(0xcd26)[0].label, 'Board [+0x3e]');
  assert.deepEqual(at(0xcd27), [{ address: 0xcd27, size: 'u8', label: 'end of board' }]);
});

test('size tags with BE/BCD, named sizes, arrays and tags later on the first line', () => {
  const cases = [
    ['[8-bit BCD] Floors left', 1, 'Floors left'],
    ['[16-bit BE BCD] Moves', 2, 'Moves'],
    ['[16-bit BCD] Score', 2, 'Score'],
    ['[24-bit BCD] Score', 3, 'Score'],
    ['[32-bit BE] Pointer', 4, 'Pointer'],
    ['[Float] Speed', 4, 'Speed'],
    ['[Float BE] Speed', 4, 'Speed'],
    ['[MBF32] Speed', 4, 'Speed'],
    ['[Double32 BE] Speed', 4, 'Speed'],
    ['[Lower4] Lives', 1, 'Lives'],
    ['[Upper4] Lives', 1, 'Lives'],
    ['[Bit3] Flag', 1, 'Flag'],
    ['[3 bytes] Timer\n|0x00 = [8-bit BCD] Minutes', 3, 'Timer'],
    ['[4x2 bytes] Puzzle progress', 8, 'Puzzle progress'],
    ['[6 x 4 bytes] Enemies', 24, 'Enemies'],
    ['[0x10x2 bytes] Table', 32, 'Table'],
    ['Lives [8-bit]', 1, 'Lives'],
    ['US - Lives [16-bit BE]\n0x00 = None', 2, 'US - Lives'],
    ['[8-bit][Bitflags] Old style', 1, '[Bitflags] Old style'],
    ['Game mode\n|0x00 = [32-bit] Not on the first line', 1, 'Game mode'],
  ];
  for (const [note, bytes, label] of cases) {
    const [parsed] = parseCodeNotes(JSON.stringify([{ Address: '0x00c000', Note: note }]));
    assert.deepEqual([parsed.bytes, parsed.label], [bytes, label], note);
  }

  /* arrays expand per byte like other byte-count notes */
  const watch = codeNotesToWatchlist(parseCodeNotes(JSON.stringify([{ Address: '0x00c10c', Note: '[4x2 bytes] Progress' }])));
  assert.equal(watch.length, 8);
  assert.equal(watch[7].label, 'Progress [+0x07]');
});

test('struct and array fields get one watch per field and element, sized like the field', () => {
  const notes = parseCodeNotes(JSON.stringify([
    { Address: '0x00c000', Note: '[40x4 bytes] Sprites\r\n|0x00 = [8-bit] Y\r\n|0x01=[8-bit] X\r\n|0x02 = Tile\r\n|0x03 = [8-bit] Attributes' },
    { Address: '0x00c2d5', Note: '[3 bytes] Timer\r\n|0x00 = [8-bit BCD] Minutes\r\n.0x59 = Max\r\n|0x01 = [8-bit BCD] Seconds\r\n|0x02 = [8-bit] Frames' },
    { Address: '0x00d000', Note: '[3x6 bytes] Enemies\r\n|0x00 = ID [8-bit]\r\n|0x02 = [16-bit BE] HP\r\n|0x09 = [8-bit] Outside the element' },
    { Address: '0x00d00e', Note: '[8-bit] Third enemy HP, own note' },
    { Address: '0x00e000', Note: '[16-bit] Not a struct\r\n|0x00 = [8-bit] Ignored' },
  ]));
  const watch = codeNotesToWatchlist(notes);
  const range = (from, to) => watch.filter((e) => e.address >= from && e.address <= to).map((e) => [e.address, e.size, e.label]);

  /* 40 sprites x 4 fields, field without a tag counts as 8-bit */
  const sprites = range(0xc000, 0xc09f);
  assert.equal(sprites.length, 160);
  assert.deepEqual(sprites.slice(4, 8), [
    [0xc004, 'u8', 'Sprites [+0x04] Y'],
    [0xc005, 'u8', 'Sprites [+0x05] X'],
    [0xc006, 'u8', 'Sprites [+0x06] Tile'],
    [0xc007, 'u8', 'Sprites [+0x07] Attributes'],
  ]);

  /* a struct up to 4 bytes is split into its fields instead of one u32 */
  assert.deepEqual(range(0xc2d5, 0xc2d7), [
    [0xc2d5, 'u8', 'Timer [+0x00] Minutes'],
    [0xc2d6, 'u8', 'Timer [+0x01] Seconds'],
    [0xc2d7, 'u8', 'Timer [+0x02] Frames'],
  ]);

  /* 16-bit fields, uncovered bytes per byte, offsets outside the element ignored, own notes win */
  assert.deepEqual(range(0xd000, 0xd011), [
    [0xd000, 'u8', 'Enemies [+0x00] ID'],
    [0xd001, 'u8', 'Enemies [+0x01]'],
    [0xd002, 'u16', 'Enemies [+0x02] HP'],
    [0xd004, 'u8', 'Enemies [+0x04]'],
    [0xd005, 'u8', 'Enemies [+0x05]'],
    [0xd006, 'u8', 'Enemies [+0x06] ID'],
    [0xd007, 'u8', 'Enemies [+0x07]'],
    [0xd008, 'u16', 'Enemies [+0x08] HP'],
    [0xd00a, 'u8', 'Enemies [+0x0a]'],
    [0xd00b, 'u8', 'Enemies [+0x0b]'],
    [0xd00c, 'u8', 'Enemies [+0x0c] ID'],
    [0xd00d, 'u8', 'Enemies [+0x0d]'],
    [0xd00e, 'u8', 'Third enemy HP, own note'],
    [0xd00f, 'u8', 'Enemies [+0x0f] HP'],
    [0xd010, 'u8', 'Enemies [+0x10]'],
    [0xd011, 'u8', 'Enemies [+0x11]'],
  ]);

  /* field lines only count in struct and array notes */
  assert.deepEqual(range(0xe000, 0xe001), [[0xe000, 'u16', 'Not a struct']]);
});

test('local notes (User.txt) unescape newlines, quotes and backslashes', () => {
  const text = '1.5.0.0\r\nGame\r\nN0:0x9906:""\r\nN0:0xc131:"[8-bit] Say \\"hi\\" \\\\ there\\r\\n0x00 = A"\r\n';
  const notes = parseCodeNotes(text);
  assert.equal(notes.length, 1);  /* the deleted (empty) note is skipped */
  assert.equal(notes[0].label, 'Say "hi" \\ there');
  assert.equal(notes[0].note, '[8-bit] Say "hi" \\ there\n0x00 = A');
});

test('conditionSpans aligns with parsed groups and survives 0xS operands', () => {
  const definition = '0xS0004=1_P:0xH3598=3.1.S~0xH0001!=d0xH0001SR:0xH770=12';
  const spans = conditionSpans(definition);

  assert.equal(spans.length, 3);
  assert.deepEqual(spans[0].map((s) => s.text), ['0xS0004=1', 'P:0xH3598=3.1.']);
  assert.deepEqual(spans[1].map((s) => s.text), ['~0xH0001!=d0xH0001']);
  assert.deepEqual(spans[2].map((s) => s.text), ['R:0xH770=12']);

  /* empty core */
  const spans2 = conditionSpans('S0xH0001=1S');
  assert.equal(spans2.length, 3);
  assert.deepEqual(spans2[0], []);
  assert.equal(spans2[1].length, 1);
  assert.deepEqual(spans2[2], []);
});
