import type { ReportTableColumn } from "@/types/reportTable";

/** The columns given a fixed PDF width, as `toPdfBlob`'s `{ columnIndex: widthInMm }`. */
export function pdfColumnWidths(columns: ReportTableColumn[]): Record<number, number> {
  return Object.fromEntries(
    columns.flatMap((column, index) => (column.pdfWidth === undefined ? [] : [[index, column.pdfWidth]])),
  );
}
