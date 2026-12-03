const fs = require('node:fs');

async function readJsonLines(path, fromOffset, previous = {}, options, consume) {
  let offset = fromOffset;
  let line = previous.line || 0;
  let unterminated = previous.unterminated || false;
  let pieces = previous.partial ? [previous.partial] : [];

  function parseLine() {
    const bytes = pieces.length === 1 ? pieces[0] : Buffer.concat(pieces);
    const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
    try {
      return { valid: true, record: JSON.parse(text) };
    } catch {
      return { valid: false, record: null };
    }
  }

  if (options.endOffset === fromOffset) return { ...previous, offset };

  const stream = fs.createReadStream(path, {
    start: fromOffset,
    end: options.endOffset === undefined ? undefined : options.endOffset - 1,
    highWaterMark: 256 * 1024,
  });
  for await (const chunk of stream) {
    const chunkOffset = offset;
    offset += chunk.length;
    let start = 0;
    if (unterminated) {
      // A complete final JSON object can precede a delimiter written on the next append.
      while (start < chunk.length && [9, 13, 32].includes(chunk[start])) start++;
      if (start === chunk.length) continue;
      if (chunk[start] === 10) start++;
      unterminated = false;
    }

    let newline = chunk.indexOf(10, start);
    while (newline !== -1) {
      pieces.push(chunk.subarray(start, newline));
      const { record } = parseLine();
      pieces = [];
      line++;
      if (consume(record, line)) return { line, offset: chunkOffset + newline + 1 };
      start = newline + 1;
      newline = chunk.indexOf(10, start);
    }
    if (start < chunk.length) pieces.push(chunk.subarray(start));
  }

  if (pieces.length) {
    const { valid, record } = parseLine();
    if (!valid) return { line, offset, partial: Buffer.concat(pieces) };
    line++;
    consume(record, line);
    unterminated = true;
  }
  return { line, offset, unterminated };
}

module.exports = { readJsonLines };
