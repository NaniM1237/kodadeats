/**
 * Eat.in Zero-Dependency ISO/IEC 18004 QR Code Encoder (Level M, Versions 1-10)
 * Shared across Node.js (PNG & flyer generation) and Browser (Admin QR Studio & /install)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EatInQR = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Error Correction Level M (Medium ~15% recovery), Versions 1..10 (index 1..10)
  // Format indicator for M in ISO 18004 is 0 (binary 00)
  const EC_LEVEL_M_FORMAT = 0;
  const EC_CODEWORDS_PER_BLOCK_M = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
  const NUM_ERROR_CORRECTION_BLOCKS_M = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
  const MAX_VERSION = 10;

  function toUtf8Bytes(str) {
    const s = String(str == null ? '' : str);
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(s);
    }
    if (typeof Buffer !== 'undefined') {
      return Uint8Array.from(Buffer.from(s, 'utf8'));
    }
    const bytes = [];
    for (let i = 0; i < s.length; i++) {
      let c = s.charCodeAt(i);
      if (c < 0x80) bytes.push(c);
      else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
    return new Uint8Array(bytes);
  }

  function getAlignmentPatternPositions(ver) {
    if (ver === 1) return [];
    const size = 17 + 4 * ver;
    const last = size - 7;
    if (ver <= 6) return [6, last];
    return [6, (6 + last) >> 1, last];
  }

  function getNumRawDataModules(ver) {
    let result = (16 * ver + 128) * ver + 64;
    if (ver >= 2) {
      const numAlign = Math.floor(ver / 7) + 2;
      result -= (25 * numAlign - 10) * numAlign - 55;
      if (ver >= 7) result -= 36;
    }
    return result;
  }

  function getNumDataCodewordsM(ver) {
    const rawCodewords = getNumRawDataModules(ver) >> 3;
    return rawCodewords - EC_CODEWORDS_PER_BLOCK_M[ver] * NUM_ERROR_CORRECTION_BLOCKS_M[ver];
  }

  function gfMultiply(x, y) {
    let z = 0;
    for (let i = 7; i >= 0; i--) {
      z = (z << 1) ^ ((z >>> 7) * 0x11d);
      z ^= ((y >>> i) & 1) * x;
    }
    return z;
  }

  function rsComputeDivisor(degree) {
    const result = new Uint8Array(degree);
    result[degree - 1] = 1;
    let root = 1;
    for (let i = 0; i < degree; i++) {
      for (let j = 0; j < degree; j++) {
        result[j] = gfMultiply(result[j], root);
        if (j + 1 < degree) result[j] ^= result[j + 1];
      }
      root = gfMultiply(root, 0x02);
    }
    return result;
  }

  function rsComputeRemainder(data, divisor) {
    const result = new Uint8Array(divisor.length);
    for (let k = 0; k < data.length; k++) {
      const factor = data[k] ^ result[0];
      for (let i = 0; i < divisor.length - 1; i++) {
        result[i] = result[i + 1];
      }
      result[divisor.length - 1] = 0;
      for (let i = 0; i < divisor.length; i++) {
        result[i] ^= gfMultiply(divisor[i], factor);
      }
    }
    return result;
  }

  function buildDataCodewords(bytes, ver) {
    const dataCap = getNumDataCodewordsM(ver);
    const totalBits = dataCap * 8;
    const countBits = ver <= 9 ? 8 : 16;
    const bits = [];

    function pushBits(val, len) {
      for (let i = len - 1; i >= 0; i--) {
        bits.push((val >>> i) & 1);
      }
    }

    // Mode indicator: Byte = 0100
    pushBits(0b0100, 4);
    pushBits(bytes.length, countBits);
    for (let i = 0; i < bytes.length; i++) {
      pushBits(bytes[i], 8);
    }

    if (bits.length > totalBits) {
      throw new Error('Payload exceeds capacity for version ' + ver);
    }

    // Terminator up to 4 zeros
    const termLen = Math.min(4, totalBits - bits.length);
    for (let i = 0; i < termLen; i++) bits.push(0);

    // Pad to byte boundary
    while (bits.length % 8 !== 0) bits.push(0);

    // Pad with 0xEC, 0x11 alternating codewords
    const padBytes = [0xec, 0x11];
    let padIdx = 0;
    while (bits.length < totalBits) {
      pushBits(padBytes[padIdx & 1], 8);
      padIdx++;
    }

    const codewords = new Uint8Array(dataCap);
    for (let i = 0; i < dataCap; i++) {
      let val = 0;
      for (let b = 0; b < 8; b++) {
        val = (val << 1) | bits[i * 8 + b];
      }
      codewords[i] = val;
    }
    return codewords;
  }

  function addEccAndInterleave(dataCodewords, ver) {
    const numBlocks = NUM_ERROR_CORRECTION_BLOCKS_M[ver];
    const ecLen = EC_CODEWORDS_PER_BLOCK_M[ver];
    const rawCodewords = getNumRawDataModules(ver) >> 3;
    const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
    const shortBlockLen = Math.floor(rawCodewords / numBlocks);
    const rsDivisor = rsComputeDivisor(ecLen);

    const blocks = [];
    let offset = 0;
    for (let i = 0; i < numBlocks; i++) {
      const datLen = shortBlockLen - ecLen + (i < numShortBlocks ? 0 : 1);
      const dat = dataCodewords.slice(offset, offset + datLen);
      offset += datLen;
      const ecc = rsComputeRemainder(dat, rsDivisor);
      blocks.push({ dat, ecc });
    }

    const result = new Uint8Array(rawCodewords);
    let idx = 0;
    const maxDatLen = shortBlockLen - ecLen + (numShortBlocks < numBlocks ? 1 : 0);
    for (let i = 0; i < maxDatLen; i++) {
      for (let b = 0; b < numBlocks; b++) {
        if (i < blocks[b].dat.length) result[idx++] = blocks[b].dat[i];
      }
    }
    for (let i = 0; i < ecLen; i++) {
      for (let b = 0; b < numBlocks; b++) {
        result[idx++] = blocks[b].ecc[i];
      }
    }
    return result;
  }

  function createGrid(size, fill) {
    const grid = new Array(size);
    for (let y = 0; y < size; y++) {
      grid[y] = new Uint8Array(size);
      if (fill) grid[y].fill(fill);
    }
    return grid;
  }

  function drawFunctionPatterns(ver) {
    const size = 17 + 4 * ver;
    const modules = createGrid(size, 0);
    const isFunction = createGrid(size, 0);

    function setFn(x, y, dark) {
      if (x >= 0 && x < size && y >= 0 && y < size) {
        modules[y][x] = dark ? 1 : 0;
        isFunction[y][x] = 1;
      }
    }

    function drawFinder(cx, cy) {
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFn(cx + dx, cy + dy, dist !== 2 && dist !== 4);
        }
      }
    }

    function drawAlignment(cx, cy) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFn(cx + dx, cy + dy, dist !== 1);
        }
      }
    }

    // Timing patterns (drawn first; finders & alignments overwrite properly)
    for (let i = 0; i < size; i++) {
      setFn(6, i, i % 2 === 0);
      setFn(i, 6, i % 2 === 0);
    }

    // Three finder patterns
    drawFinder(3, 3);
    drawFinder(size - 4, 3);
    drawFinder(3, size - 4);

    // Alignment patterns
    const alignPos = getAlignmentPatternPositions(ver);
    for (let i = 0; i < alignPos.length; i++) {
      for (let j = 0; j < alignPos.length; j++) {
        const skipCorner =
          (i === 0 && j === 0) ||
          (i === 0 && j === alignPos.length - 1) ||
          (i === alignPos.length - 1 && j === 0);
        if (!skipCorner) drawAlignment(alignPos[i], alignPos[j]);
      }
    }

    // Reserve format areas (actual values stamped after masking)
    for (let i = 0; i <= 8; i++) {
      if (i !== 6) {
        setFn(8, i, false);
        setFn(i, 8, false);
      }
    }
    for (let i = size - 8; i < size; i++) {
      setFn(i, 8, false);
      setFn(8, i, false);
    }
    // Always-dark module at (col=8, row=size-8)
    setFn(8, size - 8, true);

    // Version information blocks for Version >= 7
    if (ver >= 7) {
      let rem = ver;
      for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
      const bits = (ver << 12) | rem;
      for (let i = 0; i < 18; i++) {
        const bit = ((bits >>> i) & 1) !== 0;
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        setFn(a, b, bit);
        setFn(b, a, bit);
      }
    }

    return { size, modules, isFunction, setFn };
  }

  function drawCodewords(state, allCodewords) {
    const { size, modules, isFunction } = state;
    let bitIndex = 0;
    const totalBits = allCodewords.length * 8;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      const upward = ((right + 1) & 2) === 0;
      for (let vert = 0; vert < size; vert++) {
        const y = upward ? size - 1 - vert : vert;
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          if (!isFunction[y][x]) {
            let dark = 0;
            if (bitIndex < totalBits) {
              dark = (allCodewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1;
              bitIndex++;
            }
            modules[y][x] = dark;
          }
        }
      }
    }
  }

  function applyMask(modules, isFunction, size, mask) {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (isFunction[y][x]) continue;
        let invert = false;
        switch (mask) {
          case 0: invert = (x + y) % 2 === 0; break;
          case 1: invert = y % 2 === 0; break;
          case 2: invert = x % 3 === 0; break;
          case 3: invert = (x + y) % 3 === 0; break;
          case 4: invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
          case 5: invert = ((x * y) % 2) + ((x * y) % 3) === 0; break;
          case 6: invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
          case 7: invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break;
        }
        if (invert) modules[y][x] ^= 1;
      }
    }
  }

  function drawFormatBits(state, mask) {
    const { size, setFn } = state;
    const data = (EC_LEVEL_M_FORMAT << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((data << 10) | rem) ^ 0x5412;

    const getBit = (i) => ((bits >>> i) & 1) !== 0;

    // Copy 1 (around top-left finder)
    for (let i = 0; i <= 5; i++) setFn(8, i, getBit(i));
    setFn(8, 7, getBit(6));
    setFn(8, 8, getBit(7));
    setFn(7, 8, getBit(8));
    for (let i = 9; i < 15; i++) setFn(14 - i, 8, getBit(i));

    // Copy 2 (top-right and bottom-left finders)
    for (let i = 0; i < 8; i++) setFn(size - 1 - i, 8, getBit(i));
    for (let i = 8; i < 15; i++) setFn(8, size - 15 + i, getBit(i));
    setFn(8, size - 8, true);
  }

  function finderPenaltyCountPatterns(runHistory) {
    const n = runHistory[1];
    const core =
      n > 0 &&
      runHistory[2] === n &&
      runHistory[3] === n * 3 &&
      runHistory[4] === n &&
      runHistory[5] === n;
    return (
      (core && runHistory[0] >= n * 4 && runHistory[6] >= n ? 1 : 0) +
      (core && runHistory[6] >= n * 4 && runHistory[0] >= n ? 1 : 0)
    );
  }

  function finderPenaltyAddHistory(currentRunLength, runHistory, size) {
    if (runHistory[0] === 0) currentRunLength += size;
    for (let i = runHistory.length - 1; i >= 1; i--) {
      runHistory[i] = runHistory[i - 1];
    }
    runHistory[0] = currentRunLength;
  }

  function getPenaltyScore(modules, size) {
    let result = 0;

    // N1 + N3 horizontal
    for (let y = 0; y < size; y++) {
      let runColor = 0;
      let runX = 0;
      const runHistory = new Int32Array(7);
      for (let x = 0; x < size; x++) {
        if (modules[y][x] === runColor) {
          runX++;
          if (runX === 5) result += 3;
          else if (runX > 5) result += 1;
        } else {
          finderPenaltyAddHistory(runX, runHistory, size);
          if (!runColor) result += finderPenaltyCountPatterns(runHistory) * 40;
          runColor = modules[y][x];
          runX = 1;
        }
      }
      finderPenaltyAddHistory(runX + (!runColor ? 0 : 0), runHistory, size);
      if (runColor === 0) {
        finderPenaltyAddHistory(0, runHistory, size);
      }
      // Standard trailing flush for N3
      const endHist = new Int32Array(runHistory);
      if (!runColor) result += finderPenaltyCountPatterns(endHist) * 40;
    }

    // N1 + N3 vertical
    for (let x = 0; x < size; x++) {
      let runColor = 0;
      let runY = 0;
      const runHistory = new Int32Array(7);
      for (let y = 0; y < size; y++) {
        if (modules[y][x] === runColor) {
          runY++;
          if (runY === 5) result += 3;
          else if (runY > 5) result += 1;
        } else {
          finderPenaltyAddHistory(runY, runHistory, size);
          if (!runColor) result += finderPenaltyCountPatterns(runHistory) * 40;
          runColor = modules[y][x];
          runY = 1;
        }
      }
      if (!runColor) {
        finderPenaltyAddHistory(runY, runHistory, size);
        result += finderPenaltyCountPatterns(runHistory) * 40;
      }
    }

    // N2: 2x2 blocks of same color
    for (let y = 0; y < size - 1; y++) {
      for (let x = 0; x < size - 1; x++) {
        const c = modules[y][x];
        if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) {
          result += 3;
        }
      }
    }

    // N4: dark/light balance
    let dark = 0;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (modules[y][x]) dark++;
      }
    }
    const total = size * size;
    const k = Math.floor(Math.abs(dark * 20 - total * 10) / total);
    result += k * 10;

    return result;
  }

  function chooseVersion(byteLen) {
    for (let v = 1; v <= MAX_VERSION; v++) {
      const capBits = getNumDataCodewordsM(v) * 8;
      const headerBits = 4 + (v <= 9 ? 8 : 16);
      if (headerBits + byteLen * 8 <= capBits) {
        return v;
      }
    }
    throw new Error('Text too long for Eat.in QR encoder (max 213 UTF-8 bytes)');
  }

  function encodeText(text, forcedVersion) {
    const bytes = toUtf8Bytes(text);
    const version = forcedVersion || chooseVersion(bytes.length);
    const dataCodewords = buildDataCodewords(bytes, version);
    const allCodewords = addEccAndInterleave(dataCodewords, version);

    const state = drawFunctionPatterns(version);
    drawCodewords(state, allCodewords);

    let bestMask = 0;
    let minPenalty = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      applyMask(state.modules, state.isFunction, state.size, mask);
      drawFormatBits(state, mask);
      const penalty = getPenaltyScore(state.modules, state.size);
      if (penalty < minPenalty) {
        minPenalty = penalty;
        bestMask = mask;
      }
      applyMask(state.modules, state.isFunction, state.size, mask);
    }

    applyMask(state.modules, state.isFunction, state.size, bestMask);
    drawFormatBits(state, bestMask);

    return {
      text: String(text == null ? '' : text),
      version,
      size: state.size,
      mask: bestMask,
      ecLevel: 'M',
      matrix: state.modules.map((row) => Array.from(row)),
      totalDataCodewords: dataCodewords.length,
      totalCodewords: allCodewords.length
    };
  }

  function toSvgString(text, opts) {
    const o = opts || {};
    const qr = typeof text === 'object' && text.matrix ? text : encodeText(text);
    const quiet = typeof o.quietZone === 'number' ? o.quietZone : 4;
    const pxSize = typeof o.size === 'number' ? o.size : 512;
    const fg = o.darkColor || '#0F172A';
    const bg = o.lightColor || '#FFFFFF';
    const totalModules = qr.size + quiet * 2;
    const paths = [];
    for (let y = 0; y < qr.size; y++) {
      for (let x = 0; x < qr.size; x++) {
        if (qr.matrix[y][x]) {
          paths.push('M' + (x + quiet) + ',' + (y + quiet) + 'h1v1h-1z');
        }
      }
    }
    return (
      '<svg xmlns="http://www.w3.org/2000/svg" width="' +
      pxSize +
      '" height="' +
      pxSize +
      '" viewBox="0 0 ' +
      totalModules +
      ' ' +
      totalModules +
      '" shape-rendering="crispEdges">' +
      '<rect width="100%" height="100%" fill="' +
      bg +
      '"/>' +
      '<path d="' +
      paths.join('') +
      '" fill="' +
      fg +
      '"/>' +
      '</svg>'
    );
  }

  function renderToCanvas(canvas, text, opts) {
    if (!canvas) return null;
    const o = opts || {};
    const qr = typeof text === 'object' && text.matrix ? text : encodeText(text);
    const quiet = typeof o.quietZone === 'number' ? o.quietZone : 4;
    const targetPx = typeof o.size === 'number' ? o.size : 480;
    const fg = o.darkColor || '#0F172A';
    const bg = o.lightColor || '#FFFFFF';
    const totalModules = qr.size + quiet * 2;
    const scale = Math.max(2, Math.floor(targetPx / totalModules));
    const dim = totalModules * scale;

    canvas.width = dim;
    canvas.height = dim;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, dim, dim);
    ctx.fillStyle = fg;
    for (let y = 0; y < qr.size; y++) {
      for (let x = 0; x < qr.size; x++) {
        if (qr.matrix[y][x]) {
          ctx.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale);
        }
      }
    }
    return { qr, dimension: dim, modulePx: scale, quietZone: quiet };
  }

  return {
    encodeText,
    toSvgString,
    renderToCanvas,
    getAlignmentPatternPositions,
    getNumDataCodewordsM,
    gfMultiply,
    rsComputeDivisor,
    rsComputeRemainder
  };
});
