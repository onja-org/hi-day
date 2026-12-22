import type { PdfBodyCell } from "@/types/pdfTable";

/**
 * Writes a first cell once across each run of back-to-back rows that share
 * it — a date beside all of that day's entries instead of on every line.
 * Only neighbours merge, so a row is never drawn under a date that isn't its
 * own, whatever order the rows come in. The rows a span covers leave the
 * first column out, as a spanned PDF table expects; every other cell stays
 * on its own row.
 */
export function mergeRepeatedFirstCells(rows: string[][]): PdfBodyCell[][] {
  const merged: PdfBodyCell[][] = [];
  let start = 0;
  while (start < rows.length) {
    const first = rows[start][0];
    let end = start + 1;
    while (end < rows.length && rows[end][0] === first) end += 1;
    merged.push([{ content: first, rowSpan: end - start }, ...rows[start].slice(1)]);
    for (const row of rows.slice(start + 1, end)) merged.push(row.slice(1));
    start = end;
  }
  return merged;
}
