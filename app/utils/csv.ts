// CSV building for downloads opened in Excel (Japanese Windows): UTF-8 with BOM so Excel does not read
// it as Shift_JIS, CRLF line endings, RFC 4180 quoting.

export type CsvCell = string | number | null | undefined;

// Text starting with these is evaluated as a formula by spreadsheet apps (CSV injection); customer
// names come from Stripe checkout input, so they are not trusted. Japanese Excel also converts the
// full-width forms. Numbers are written as is.
const FORMULA_PREFIX = /^[=+\-@\t\r\n＝＋－＠]/;

export const csvCell = (value: CsvCell): string => {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return String(value);
  const text = FORMULA_PREFIX.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export const buildCsv = (header: string[], rows: CsvCell[][]): string =>
  [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") +
  "\r\n";

const BOM = "\uFEFF";

// Browser only.
export const downloadCsv = (filename: string, csv: string) => {
  const blob = new Blob([BOM, csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Revoking synchronously can cancel the download in some Safari versions.
  setTimeout(() => URL.revokeObjectURL(url), 0);
};
