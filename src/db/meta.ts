// Instance-level settings in the `meta` table: instance_id, created_at, origin,
// setup_token_hash.

export function getMeta(sql: SqlStorage, key: string): SqlStorageValue | null {
  const row = sql
    .exec<{ value: SqlStorageValue }>("SELECT value FROM meta WHERE key = ?", key)
    .toArray()[0];
  return row ? row.value : null;
}

export function setMeta(sql: SqlStorage, key: string, value: SqlStorageValue | Uint8Array): void {
  sql.exec(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    key,
    value,
  );
}
