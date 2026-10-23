import { pinyin } from 'pinyin-pro';

export function normalizeNameSearch(value: string): string {
  return value.replace(/\s+/gu, '').toLowerCase();
}

// Keep conversions bounded and local to the database connection. Historical names
// come from change_events, so removed people need no persons row or backfill.
export function createNameMatcher() {
  const cache = new Map<string, string>();
  const maxCachedNames = 5000;

  return (name: string, search: string): number => {
    const query = normalizeNameSearch(search);
    const normalizedName = normalizeNameSearch(name);
    if (!query) return 1;
    if (/\p{Script=Han}/u.test(query)) return Number(normalizedName.includes(query));
    if (!/^[a-z]+$/.test(query)) return 0;

    let initials = cache.get(normalizedName);
    if (initials === undefined) {
      // Use the library's default common reading; do not expand polyphonic names.
      const syllables = pinyin(normalizedName, { toneType: 'none', type: 'array' });
      initials = syllables.map((syllable) => syllable[0]).join('');
      if (cache.size >= maxCachedNames) cache.delete(cache.keys().next().value!);
      cache.set(normalizedName, initials);
    }

    return Number(initials.includes(query));
  };
}
