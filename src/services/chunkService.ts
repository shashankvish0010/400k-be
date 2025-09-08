export interface ChunkOptions {
  chunkSize?: number;
  overlap?: number;
}

export function simpleChunk(text: string, opts?: ChunkOptions): string[] {
  const size = opts?.chunkSize ?? 2000;
  const overlap = Math.min(opts?.overlap ?? 200, Math.floor(size / 2));
  const chunks: string[] = [];
  let i = 0; const n = text.length;
  while (i < n) {
    const end = Math.min(n, i + size);
    const piece = text.slice(i, end);
    if (piece.trim()) chunks.push(piece);
    if (end >= n) break;
    i = end - overlap;
  }
  return chunks;
}
