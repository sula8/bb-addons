/**
 * Оценка размера текста в токенах с запасом: 3 ASCII-символа или один
 * не-ASCII символ на токен. Код, пути и JSON токенизируются плотнее прозы,
 * поэтому оптимистичная оценка привела бы к отказу провайдера.
 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++;
  return Math.ceil(ascii / 3) + (text.length - ascii);
}

const ELISION = /\n\[… пропущено (\d+) символов …\]\n/;

/**
 * Вырезает середину длинного текста, явно отмечая пропуск. Отметка в предел не
 * входит, а при повторном сокращении число в ней растёт.
 */
export function elideMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const half = Math.floor(maxChars / 2);
  const earlier = ELISION.exec(text);
  const head = earlier ? text.slice(0, earlier.index) : text;
  const tail = earlier ? text.slice(earlier.index + earlier[0].length) : text;
  if (earlier && head.length <= half && tail.length <= half) return text;
  const kept = head.slice(0, half).length + tail.slice(-half).length;
  const original = earlier ? head.length + tail.length + Number(earlier[1]) : text.length;
  return `${head.slice(0, half)}\n[… пропущено ${original - kept} символов …]\n${tail.slice(-half)}`;
}

/** Делит текст без потерь на части не больше maxTokens, по возможности по строкам. */
export function splitByTokens(text: string, maxTokens: number): string[] {
  const parts: string[] = [];
  let start = 0;
  let newline = 0;
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 128) ascii++;
    else other++;
    if (Math.ceil(ascii / 3) + other > maxTokens) {
      let cut = newline - start >= (i - start) / 2 ? newline : i;
      // Не разрываем суррогатную пару.
      if (cut === i && code >= 0xdc00 && code <= 0xdfff && i - 1 > start) cut--;
      parts.push(text.slice(start, cut));
      start = cut;
      ascii = 0;
      other = 0;
      i = cut - 1;
      continue;
    }
    if (code === 10) newline = i + 1;
  }
  parts.push(text.slice(start));
  return parts;
}
