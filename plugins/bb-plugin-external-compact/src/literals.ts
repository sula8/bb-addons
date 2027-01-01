/**
 * Точные значения в тексте сводки: числа, пути, имена файлов и параметров, хеши,
 * адреса. Их нельзя пересказать другими словами, поэтому пропажу видно без модели.
 */
const TOKEN = /[\w@~.:/-]+/g;
const EDGE = "@~.:/-";
const MIN_LENGTH = 4;
/** Длиннее бывают только вставленные данные, а не имена и значения. */
const MAX_LENGTH = 200;

/** Убирает знаки по краям: «src/a.ts.» и «src/a.ts» — одно значение. */
function trimEdges(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && EDGE.includes(token[start])) start++;
  while (end > start && EDGE.includes(token[end - 1])) end--;
  return token.slice(start, end);
}

export function exactLiterals(text: string): Set<string> {
  const found = new Set<string>();
  for (const [raw] of text.matchAll(TOKEN)) {
    const token = trimEdges(raw);
    if (token.length < MIN_LENGTH || token.length > MAX_LENGTH) continue;
    if (/\d/.test(token) || /[a-z][._/][a-z]/i.test(token)) found.add(token);
  }
  return found;
}

/** Составное имя, разнесённое по столбцам таблицы: «db.timeout_ms» → «| db | timeout_ms |». */
function splitAcrossRow(literal: string, rows: readonly string[]): boolean {
  const parts = literal.split(".");
  // Короткие части — дроби, версии и расширения файлов: они совпали бы случайно.
  if (parts.length < 2 || parts.some((part) => part.length < MIN_LENGTH)) return false;
  return rows.some((row) => parts.every((part) => row.includes(part)));
}

/** Сколько точных значений из `source`, кроме `ignored`, не встречается в `result`. */
export function countLostLiterals(
  source: string,
  result: string,
  ignored: readonly string[] = [],
): { lost: number; total: number } {
  const literals = exactLiterals(source);
  for (const literal of ignored) literals.delete(literal);
  const rows = result.split("\n").filter((line) => line.trimStart().startsWith("|"));
  let lost = 0;
  for (const literal of literals) {
    if (!result.includes(literal) && !splitAcrossRow(literal, rows)) lost++;
  }
  return { lost, total: literals.size };
}
