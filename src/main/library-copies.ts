/** The fields that identify a library file as a copy of another. */
export type CopyCandidate = { id: string; filePath: string; fileSize: number; title: string; artist: string; addedAtMs?: number };

/**
 * Keeps one track per set of identical files: same size, title and artist.
 * Copies in other folders (a DJ crate, a USB selection) otherwise show up as
 * the same song twice in the list and the queue. The copy added first is
 * kept; the ids of the others are listed on it, so saved playlists, queues
 * and sessions that point at a hidden copy still find the song.
 */
export function mergeIdenticalCopies<T extends CopyCandidate>(records: T[]): Array<T & { aliasIds?: string[] }> {
  const ordered = [...records].sort((a, b) =>
    (a.addedAtMs ?? Number.MAX_SAFE_INTEGER) - (b.addedAtMs ?? Number.MAX_SAFE_INTEGER) || a.filePath.localeCompare(b.filePath));
  const kept = new Map<string, T & { aliasIds?: string[] }>();
  for (const record of ordered) {
    const key = `${record.fileSize}\0${record.title.toLocaleLowerCase()}\0${record.artist.toLocaleLowerCase()}`;
    const original = kept.get(key);
    if (original) (original.aliasIds ??= []).push(record.id);
    else kept.set(key, { ...record });
  }
  return [...kept.values()];
}
