/** A PDF table cell: plain text, or text written once across `rowSpan` rows. */
export type PdfBodyCell = string | { content: string; rowSpan: number };
