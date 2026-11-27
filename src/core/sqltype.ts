const SQL_TYPE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\s+[A-Za-z][A-Za-z0-9_]*)*(?:\(\s*\d+\s*(?:,\s*\d+\s*)?\))?(?:\[\])?$/;
const FORBIDDEN_SQL_KEYWORD_RE = /\b(?:NOT|NULL|DEFAULT|REFERENCES|CHECK|PRIMARY|UNIQUE|CONSTRAINT)\b/i;

/** A SQL type declaration (e.g. VARCHAR(100), DECIMAL(10,2)), never an arbitrary SQL fragment. */
export function isSqlTypeName(s: string): boolean {
  return SQL_TYPE_RE.test(s) && !FORBIDDEN_SQL_KEYWORD_RE.test(s);
}
