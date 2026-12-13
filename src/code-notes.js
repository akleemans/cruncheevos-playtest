/**
 * Parser for RetroAchievements code notes files. Two formats are supported,
 * auto-detected:
 *
 * 1. Local notes ("<gameid>-User.txt", RAIntegration's unsaved-notes file):
 *      N0:0x0770:"[8-bit] Game state\r\n0x01 = ..."
 *
 * 2. JSON ("<gameid>-Notes.json" from RAIntegration's RACache/Data folder,
 *    or the API_GetCodeNotes web API):
 *      [{ "User": "...", "Address": "0x000770", "Note": "[8-bit] ..." }, ...]
 *    optionally wrapped as { "CodeNotes": [...] }.
 *
 *    NOTE: "<gameid>.json" in RACache/Data is the game *patch data* (title,
 *    rich presence, achievement sets) and contains no code notes - the
 *    parser rejects it with a pointer to the right file.
 *
 * The size tag on the first line of a note determines how many bytes the
 * value spans, usually at its start but anywhere on that line is accepted:
 *   - bit sizes with optional BE/BCD: "[8-bit]", "[16-bit BE BCD]", "[24-bit BCD]"
 *   - named sizes: "[Float]", "[Float BE]", "[MBF32]", "[Double32]" (4 bytes),
 *     "[Lower4]", "[Upper4]", "[Bit0]", "[BitCount]" (1 byte)
 *   - byte counts for structs and arrays: "[16 bytes]", "[64-bytes]",
 *     "[0x40 bytes]", "[6x4 bytes]" (6 elements of 4 bytes)
 * Notes without a tag count as 8-bit.
 */

/**
 * @typedef {{ offset: number, bytes: number, label: string }} CodeNoteField
 * @typedef {{ address: number, sizeBits: number, bytes: number, label: string, note: string,
 *             elementBytes: number, fields: CodeNoteField[] }} CodeNote
 * elementBytes: element size of an array note ("[40x4 bytes]" -> 4), else bytes.
 * fields: the "|0x00 = [8-bit] Name" offset lines of a struct or array note.
 */

const NUMBER = '(0x[0-9a-f]+|\\d+)';
const BIT_TAG = /\[(\d+)[\s-]?bits?((?:\s+(?:BE|LE|BCD))*)\]/i;
const NAMED_TAG = /\[(Float|MBF32|Double32|Lower4|Upper4|Bit[0-7]|BitCount)((?:\s+(?:BE|LE))*)\]/i;
const BYTES_TAG = new RegExp(`\\[${NUMBER}(?:\\s*x\\s*${NUMBER})?[\\s-]?bytes?\\]`, 'i');
const NAMED_BITS = { float: 32, mbf32: 32, double32: 32 };
/* "|0x00 = [8-bit] Name" (one level only, not "||" or pointer "+|" lines) */
const FIELD_LINE = /^\|\s*(0x[0-9a-f]+|\d+)\s*=\s*(.*)$/i;

/** Size tag in a line: { match, bits, elementBits } or null, see the module docs. */
function findTag(line) {
  let match = line.match(BIT_TAG);
  if (match) {
    const bits = parseInt(match[1], 10);
    return { match, bits, elementBits: bits };
  }
  match = line.match(NAMED_TAG);
  if (match) {
    const bits = NAMED_BITS[match[1].toLowerCase()] ?? 8;
    return { match, bits, elementBits: bits };
  }
  match = line.match(BYTES_TAG);
  if (match) {
    const count = Math.max(1, Number(match[1]));
    const elementSize = match[2] === undefined ? count : Math.max(1, Number(match[2]));
    const total = match[2] === undefined ? count : count * elementSize;
    return { match, bits: total * 8, elementBits: elementSize * 8 };
  }
  return null;
}

/** A line without its size tag, whitespace collapsed. */
function withoutTag(line, tag) {
  if (!tag) return line.trim();
  const { index } = tag.match;
  return (line.slice(0, index) + ' ' + line.slice(index + tag.match[0].length)).replace(/\s+/g, ' ').trim();
}

function makeNote(address, note) {
  const lines = note.split('\n');
  const tag = findTag(lines[0]);
  const sizeBits = tag ? tag.bits : 8;
  const bytes = Math.ceil(sizeBits / 8);

  /* only struct and array notes ("[16 bytes]", "[40x4 bytes]") have fields */
  const fields = [];
  const isRegion = tag && BYTES_TAG.test(tag.match[0]);
  for (const line of isRegion ? lines.slice(1) : []) {
    const match = line.trim().match(FIELD_LINE);
    if (!match) continue;
    const fieldTag = findTag(match[2]);
    fields.push({
      offset: Number(match[1]),
      bytes: Math.ceil((fieldTag ? fieldTag.bits : 8) / 8),
      label: withoutTag(match[2], fieldTag),
    });
  }

  return {
    address,
    sizeBits,
    bytes,
    /* first line without the size tag is the short label */
    label: withoutTag(lines[0], tag),
    note,
    elementBytes: tag ? Math.ceil(tag.elementBits / 8) : bytes,
    fields,
  };
}

function parseJsonNotes(data) {
  let entries = data;
  if (!Array.isArray(entries)) {
    entries = data.CodeNotes ?? data.codeNotes;
    if (!Array.isArray(entries)) {
      if (data.Sets || data.RichPresencePatch !== undefined) {
        throw new Error('this is the game patch data file, not code notes - ' +
          'use "<gameid>-Notes.json" from RACache/Data (or API_GetCodeNotes)');
      }
      throw new Error('unrecognized JSON code notes format (expected an array ' +
        'of {Address, Note} or a {CodeNotes: [...]} wrapper)');
    }
  }

  const notes = [];
  for (const entry of entries) {
    const rawAddress = entry.Address ?? entry.address;
    const rawNote = entry.Note ?? entry.note;
    if (rawAddress === undefined || !rawNote || !String(rawNote).trim()) continue;

    const address = typeof rawAddress === 'number'
      ? rawAddress
      : parseInt(String(rawAddress).trim(), /^0x/i.test(String(rawAddress).trim()) ? 16 : 10);
    if (!Number.isFinite(address)) continue;

    notes.push(makeNote(address, String(rawNote).replace(/\r\n/g, '\n')));
  }
  return notes;
}

/**
 * Parse a code notes file (format auto-detected, see module docs). Returns
 * an array of CodeNote sorted by address. In the text format, lines that
 * are not notes (version header, game title, local achievement definitions)
 * are ignored.
 */
export function parseCodeNotes(text) {
  let notes;

  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    notes = parseJsonNotes(JSON.parse(trimmed));
  } else {
    notes = [];
    for (const line of text.split('\n')) {
      const match = line.match(/^N0:0x([0-9a-fA-F]+):"(.*)"\s*$/);
      if (!match || !match[2].trim()) continue;  /* "" = deleted note */

      /* local notes escape newlines (\r\n), quotes and backslashes */
      const note = match[2].replace(/\\(\\|"|r\\n|n|r)/g, (_, e) => e === '\\' || e === '"' ? e : '\n');
      notes.push(makeNote(parseInt(match[1], 16), note));
    }
  }

  notes.sort((a, b) => a.address - b.address);
  return notes;
}

/** Notes spanning more bytes than this are watched byte by byte. */
const MAX_SCALAR_BYTES = 4;

/**
 * Derive a watch list (what the Lua recorder should track) from code notes:
 * [{ address, size, label }] with size 'u8' | 'u16' | 'u32'.
 * 24-bit notes are widened to u32 (mirrors the engine's shared-size reads).
 * Struct and array notes with "|0x00 = [8-bit] Name" field lines get one watch
 * per field and element, sized like the field and labelled
 * "<label> [+0x04] Name". Other notes larger than 32 bits (like
 * "[64-bytes] Board") and bytes no field covers get one u8 entry per byte,
 * labelled "<label> [+0x00]". Bytes that have their own note keep that note.
 */
export function codeNotesToWatchlist(notes) {
  const scalarSize = (bytes) => bytes <= 1 ? 'u8' : bytes === 2 ? 'u16' : 'u32';
  const expands = (note) => note.fields.length > 0 || note.bytes > MAX_SCALAR_BYTES;

  /* addresses claimed by a note of their own */
  const claimed = new Set();
  for (const note of notes) {
    const span = expands(note) ? 1 : note.bytes;
    for (let i = 0; i < span; i++) claimed.add(note.address + i);
  }

  const entries = [];
  for (const note of notes) {
    const { address, bytes, label } = note;
    if (!expands(note)) {
      entries.push({ address, size: scalarSize(bytes), label });
      continue;
    }

    const width = Math.max(2, (bytes - 1).toString(16).length);
    const offsetLabel = (offset, name) =>
      `${label} [+0x${offset.toString(16).padStart(width, '0')}]${name ? ` ${name}` : ''}`;
    const add = (offset, size, span, name) => {
      const at = address + offset;
      if (offset > 0 && claimed.has(at)) {
        /* the field starts at another note: watch its remaining bytes one by one */
        for (let i = 1; i < span; i++) add(offset + i, 'u8', 1, name);
        return;
      }
      for (let i = 0; i < span; i++) claimed.add(at + i);
      entries.push({ address: at, size, label: offsetLabel(offset, name) });
    };

    const elementBytes = Math.min(note.elementBytes, bytes);
    const fields = note.fields.filter((f) => f.offset < elementBytes).sort((a, b) => a.offset - b.offset);
    for (let start = 0; start < bytes; start += elementBytes) {
      const covered = new Set();
      for (const field of fields) {
        const span = Math.min(field.bytes, elementBytes - field.offset);
        for (let i = 0; i < span; i++) covered.add(field.offset + i);
        if (span <= MAX_SCALAR_BYTES) {
          add(start + field.offset, scalarSize(span), span, field.label);
        } else {
          for (let i = 0; i < span; i++) add(start + field.offset + i, 'u8', 1, field.label);
        }
      }
      for (let i = 0; i < elementBytes && start + i < bytes; i++) {
        if (!covered.has(i)) add(start + i, 'u8', 1);
      }
    }
  }

  entries.sort((a, b) => a.address - b.address);
  return entries;
}
