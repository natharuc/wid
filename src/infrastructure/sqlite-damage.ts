const damage = [11, 26]; // SQLITE_CORRUPT and SQLITE_NOTADB

// A disk or lock error can pass, so only these justify another file in the place of this one.
export const isSqliteDamage = (error: unknown) =>
  damage.includes(((error as { errcode?: number }).errcode ?? 0) & 255);
