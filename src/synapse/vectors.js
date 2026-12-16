/**
 * Compact 768-dim int8 vector math and SQLite BLOB conversion helpers.
 */

export function l2Normalize(values) {
  const length = values?.length ?? 0;
  const out = new Float32Array(length);
  if (!length) return out;
  let sumSq = 0;
  for (let i = 0; i < length; i += 1) {
    const v = values[i];
    sumSq += v * v;
  }
  if (!Number.isFinite(sumSq) || sumSq <= 0) return out;
  const inv = 1 / Math.sqrt(sumSq);
  for (let i = 0; i < length; i += 1) {
    out[i] = values[i] * inv;
  }
  return out;
}

export function quantizeInt8(values) {
  const normalized = l2Normalize(values);
  const out = new Int8Array(normalized.length);
  for (let i = 0; i < normalized.length; i += 1) {
    const scaled = Math.round(normalized[i] * 127);
    out[i] = scaled > 127 ? 127 : scaled < -127 ? -127 : scaled;
  }
  return out;
}

export function int8ToBuffer(int8) {
  if (!int8) return null;
  return Buffer.from(int8.buffer, int8.byteOffset, int8.byteLength);
}

export function bufferToInt8(buffer) {
  if (!buffer) return null;
  // Copy bytes so the Int8Array never aliases a reused SQLite row buffer.
  const copy = Uint8Array.from(buffer);
  return new Int8Array(copy.buffer);
}

export function cosineInt8(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

export function meanNoteVector(chunkVectors, dim = 768) {
  const acc = new Float64Array(dim);
  let count = 0;
  for (const vec of chunkVectors ?? []) {
    if (!vec || vec.length !== dim) continue;
    for (let i = 0; i < dim; i += 1) {
      acc[i] += vec[i];
    }
    count += 1;
  }
  if (count === 0) return null;
  return quantizeInt8(acc);
}
