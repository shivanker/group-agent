import type { DatabaseSync } from 'node:sqlite';

export function indexPassage(db: DatabaseSync, source: number, text: string): void {
  db.prepare(
    `INSERT OR REPLACE INTO passages(rowid,body,derived)
    VALUES(?,?,(SELECT group_concat(text, char(10) ORDER BY id) FROM jobs WHERE source=?))`,
  ).run(source, text, source);
}

export function unitVector(values: number[]): Float32Array | undefined {
  let squared = 0;
  for (const x of values) squared += x * x;
  if (!squared || !Number.isFinite(squared)) return;
  const norm = Math.sqrt(squared);
  return Float32Array.from(values, (x) => x / norm);
}

function semantic(db: DatabaseSync, query: Float32Array, limit: number, model: string): string[] {
  const hits: { id: string; score: number }[] = [];
  // Exact cosine similarity. Keep only the top k in memory, and ignore
  // embeddings from incompatible dimensions.
  const rows = db
    .prepare(
      `SELECT message_id,embedding FROM active
    WHERE length(embedding)=? AND embedding_model=? ORDER BY timestamp DESC,message_id DESC`,
    )
    .iterate(query.byteLength, model);
  for (const row of rows) {
    const bytes = row.embedding as Uint8Array;
    const vector = new Float32Array(bytes.buffer, bytes.byteOffset, query.length);
    let score = 0;
    for (let i = 0; i < query.length; i++) score += query[i]! * vector[i]!;
    if (score <= 0 || (hits.length === limit && score <= hits[limit - 1]!.score)) continue;
    hits.push({ id: String(row.message_id), score });
    hits.sort((a, b) => b.score - a.score);
    if (hits.length > limit) hits.pop();
  }
  return hits.map((hit) => hit.id);
}

export function find(
  db: DatabaseSync,
  query: string,
  vector: number[] | undefined,
  limit: number,
  model: string,
  includeNeighbors = true,
): string[] {
  if (!Number.isSafeInteger(limit) || limit <= 0) return [];
  // Never interpret user input as FTS operators or column names.
  const words =
    query
      .slice(0, 4096)
      .match(/[\p{L}\p{N}\p{M}]+/gu)
      ?.slice(0, 32) ?? [];
  const expression = [...new Set(words)].map((word) => '"' + word + '"').join(' OR ');
  const lexical = expression
    ? db
        .prepare(
          `SELECT e.message_id FROM passages JOIN active e ON e.id=passages.rowid
    WHERE passages MATCH ? ORDER BY rank, e.timestamp DESC,e.message_id DESC LIMIT ?`,
        )
        .all(expression, limit)
        .map((row) => String(row.message_id))
    : [];
  const unit = vector && unitVector(vector);
  // Reciprocal rank fusion avoids treating BM25 and cosine as comparable scores.
  const scores = new Map<string, number>();
  for (const list of [lexical, unit ? semantic(db, unit, limit, model) : []]) {
    list.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (60 + i + 1)));
  }
  const ranked = [...scores.keys()].sort((a, b) => scores.get(b)! - scores.get(a)!);
  if (!ranked.length || !includeNeighbors) return ranked.slice(0, limit);
  // Reserve some room for context, keeping primary hits first.
  const hits = ranked.slice(0, Math.min(limit, Math.max(2, Math.ceil(limit / 2))));
  const results = new Set(hits);
  const adjacent = (op: '<' | '>', order: 'ASC' | 'DESC') =>
    db.prepare(`
    SELECT message_id FROM active WHERE (timestamp,message_id) ${op}
      (SELECT timestamp,message_id FROM active WHERE message_id=?)
    ORDER BY timestamp ${order},message_id ${order} LIMIT 1`);
  const before = adjacent('<', 'DESC');
  const after = adjacent('>', 'ASC');
  for (const hit of hits) {
    for (const stmt of [before, after]) {
      if (results.size === limit) return [...results];
      const neighbor = stmt.get(hit);
      if (neighbor) results.add(String(neighbor.message_id));
    }
  }
  return [...new Set([...results, ...ranked])].slice(0, limit);
}
