// Card / bank statement CSV -> statement lines (pure functions; runs in the browser at import time).
// The column mapping is chosen by the user on the first import of a source and saved with it, so no
// bank- or card-specific format is hard-coded.

export type StatementKind = "card" | "bank";
export type StatementEntryType = "income" | "expense";

export const STATEMENT_KIND_LABELS: Record<StatementKind, string> = {
  card: "クレジットカード",
  bank: "銀行口座",
};

// Column indexes are 0-based. Either amountColumn, or withdrawalColumn and / or depositColumn.
export type StatementMapping = {
  dateColumn: number;
  payeeColumns: number[];
  // Card: positive = purchase, negative = refund. Bank: positive = deposit, negative = withdrawal.
  amountColumn: number | null;
  withdrawalColumn: number | null;
  depositColumn: number | null;
  // Header cells at the time of mapping (null = the file has no header). A different header on a
  // later import means the layout changed, and the saved indexes would read the wrong columns.
  header: string[] | null;
  // Cells in the first data row.
  columnCount: number;
};

export type StatementLine = {
  entryType: StatementEntryType;
  itemDate: string; // "YYYY-MM-DD"
  payee: string;
  amount: number; // tax included, non-zero integer
};

export const MAX_STATEMENT_LINES = 3000;
export const MAX_PAYEE_LENGTH = 200;

// UTF-8 when the bytes are valid UTF-8, otherwise Shift_JIS (what most Japanese banks export).
export const decodeCsv = (bytes: ArrayBuffer | Uint8Array): string => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("shift_jis").decode(bytes);
  }
};

// RFC 4180. Blank lines are dropped.
export const parseCsv = (text: string): string[][] => {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const endRow = () => {
    row.push(cell);
    cell = "";
    if (row.some((value) => value.trim() !== "")) rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char !== '"') {
        cell += char;
      } else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = false;
      }
    } else if (char === '"' && cell.trim() === "") {
      cell = "";
      quoted = true;
    } else if (char === ",") {
      row.push(cell);
      cell = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      endRow();
    } else {
      cell += char;
    }
  }
  endRow();
  return rows;
};

// NFKC turns the half-width kana of bank statements into full-width and full-width digits into ASCII.
export const normalizeCell = (value: string | undefined): string =>
  (value ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();

const REIWA_OFFSET = 2018;

// "2026/11/5", "2026-11-05", "2026年11月5日", "20261105", "R8.11.5", "令和8年11月5日" (a trailing time is
// ignored). Two-digit years without an era are not read: 08 could be 2008 or Reiwa 8.
export const parseStatementDate = (
  value: string | undefined,
): string | null => {
  const text = normalizeCell(value);
  const match =
    /^(\d{4})[/\-.年](\d{1,2})[/\-.月](\d{1,2})日?(?:\s.*)?$/.exec(text) ??
    /^(\d{4})(\d{2})(\d{2})$/.exec(text);
  const era = match
    ? null
    : /^(?:R|令和)\s?(\d{1,2}|元)[/\-.年](\d{1,2})[/\-.月](\d{1,2})日?$/i.exec(
        text,
      );
  const parts = match ?? era;
  if (!parts) return null;
  const year = era
    ? REIWA_OFFSET + (era[1] === "元" ? 1 : Number(era[1]))
    : Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  // Rejects e.g. 2026/02/30, which Date would roll over.
  if (
    year < 2000 ||
    year > 2100 ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date.toISOString().slice(0, 10);
};

// Whole yen only. null = not an amount (including empty).
export const parseStatementAmount = (
  value: string | undefined,
): number | null => {
  const text = normalizeCell(value)
    .replace(/[,\s¥\\円]/g, "")
    .replace(/\u2212/g, "-")
    // Some issuers put the sign last.
    .replace(/^(\d.*)-$/, "-$1");
  const match =
    /^([-+△▲]?)(\d+)(?:\.0+)?$/.exec(text) ??
    /^(\()(\d+)(?:\.0+)?\)$/.exec(text);
  if (!match) return null;
  const amount = Number(match[2]);
  if (!Number.isSafeInteger(amount)) return null;
  return match[1] === "" || match[1] === "+"
    ? amount
    : amount === 0
      ? 0
      : -amount;
};

const isAmountCell = (cell: string) =>
  parseStatementDate(cell) === null && parseStatementAmount(cell) !== null;

// A dated row with an amount; a date alone also appears in preambles ("照会期間, 2026/11/01, ...").
const isDataRow = (row: string[]): boolean =>
  row.some((cell) => parseStatementDate(cell) !== null) &&
  row.some(isAmountCell);

// The first row shaped like most data rows (cell count and date position). A preamble can also hold a
// date and a number ("口座番号, 1234567, 照会日, 2026/12/01"); on a tie the later shape wins, because
// preambles come first.
const findFirstDataRow = (rows: string[][]): number => {
  const shapes = new Map<string, { index: number; count: number }>();
  rows.forEach((row, index) => {
    if (!isDataRow(row)) return;
    const date = row.findIndex((cell) => parseStatementDate(cell) !== null);
    const key = `${row.length}:${date}`;
    const shape = shapes.get(key);
    if (shape) shape.count++;
    else shapes.set(key, { index, count: 1 });
  });
  let best = { index: -1, count: 0 };
  shapes.forEach((shape) => {
    if (shape.count >= best.count) best = shape;
  });
  return best.index;
};

const isBlank = (value: string | undefined) => normalizeCell(value) === "";

const DATE_TITLE = /日/;
const MONEY_TITLE = /額|入金|出金|引き?出|預け?入|預り|支払/;

// The row just above the first data row, when it has both a date title and a money title (card CSVs
// often start with a holder / card number row instead).
const findJapaneseHeader = (rows: string[][]): string[] | null => {
  const first = findFirstDataRow(rows);
  if (first <= 0) return null;
  const candidate = rows[first - 1].map(normalizeCell);
  const hasTitle = (pattern: RegExp) =>
    candidate.some((cell) => pattern.test(cell) && !isAmountCell(cell));
  return hasTitle(DATE_TITLE) && hasTitle(MONEY_TITLE) ? candidate : null;
};

// Also accepts titles in other words, such as English: as many cells as the data row, all of them
// text without digits (a title row can hold a month that changes every time).
export const detectHeader = (rows: string[][]): string[] | null => {
  const titled = findJapaneseHeader(rows);
  if (titled) return titled;
  const first = findFirstDataRow(rows);
  if (first <= 0) return null;
  const candidate = rows[first - 1].map(normalizeCell);
  return candidate.length === rows[first].length &&
    candidate.every((cell) => cell !== "" && !/[0-9]/.test(cell))
    ? candidate
    : null;
};

// What has to stay the same for a saved mapping to be usable. The column count covers files without a
// header.
export const detectLayout = (
  rows: string[][],
): Pick<StatementMapping, "header" | "columnCount"> => ({
  header: detectHeader(rows),
  columnCount: rows[findFirstDataRow(rows)]?.length ?? 0,
});

const findColumn = (header: string[], patterns: RegExp[]): number | null => {
  for (const pattern of patterns) {
    const index = header.findIndex((cell) => pattern.test(cell));
    if (index >= 0) return index;
  }
  return null;
};

// First guess shown in the mapping form; the user confirms it against the preview.
export const guessMapping = (
  rows: string[][],
  kind: StatementKind,
): StatementMapping => {
  const header = findJapaneseHeader(rows);
  const layout = detectLayout(rows);
  const first = rows[findFirstDataRow(rows)] ?? [];
  const dateIndex = first.findIndex((cell) => parseStatementDate(cell));

  if (header) {
    const withdrawal =
      kind === "bank"
        ? findColumn(header, [/^(お?引き?出し?|お?支払い?|出金)/])
        : null;
    const deposit =
      kind === "bank"
        ? findColumn(header, [/^(お?預け?入れ?|お?預か?り|入金)/])
        : null;
    const amount =
      withdrawal === null && deposit === null
        ? findColumn(header, [/利用金額/, /金額/, /支払総額/, /入出金/])
        : null;
    const payee = findColumn(header, [
      /利用店|利用先|ご利用内容|店名/,
      /摘要|内容/,
      /取引先|相手|依頼人/,
      /名/,
    ]);
    return {
      dateColumn:
        findColumn(header, [/利用日|取引日|お?取扱日|年月日/, /日付|日/]) ??
        Math.max(dateIndex, 0),
      payeeColumns: payee === null ? [] : [payee],
      amountColumn: amount,
      withdrawalColumn: withdrawal,
      depositColumn: deposit,
      ...layout,
    };
  }

  // No titles to go by: first text cell, then the first amount after it.
  const payee = first.findIndex(
    (cell, index) =>
      index !== dateIndex &&
      !isBlank(cell) &&
      parseStatementDate(cell) === null &&
      parseStatementAmount(cell) === null,
  );
  const amount = first.findIndex(
    (cell, index) => index > payee && isAmountCell(cell),
  );
  return {
    dateColumn: Math.max(dateIndex, 0),
    payeeColumns: payee >= 0 ? [payee] : [],
    amountColumn: amount >= 0 ? amount : null,
    withdrawalColumn: null,
    depositColumn: null,
    ...layout,
  };
};

export const isMappingComplete = (mapping: StatementMapping): boolean =>
  mapping.payeeColumns.length > 0 &&
  (mapping.amountColumn !== null ||
    mapping.withdrawalColumn !== null ||
    mapping.depositColumn !== null);

// The month is ignored: some issuers put it in the titles ("12月支払金額").
const headerKey = (header: string[] | null): string =>
  JSON.stringify(
    header?.map((cell) =>
      cell.replace(/([0-9]{4}年)?[0-9]{1,2}(?=月)/g, "#"),
    ) ?? null,
  );

// Whether the file still has the layout the mapping was made for.
export const matchesSavedLayout = (
  mapping: StatementMapping,
  rows: string[][],
): boolean => {
  const { header, columnCount } = detectLayout(rows);
  return (
    columnCount === mapping.columnCount &&
    headerKey(header) === headerKey(mapping.header)
  );
};

const isColumn = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;
const isColumnOrNull = (value: unknown): value is number | null =>
  value === null || isColumn(value);

// Validates a mapping read from the DB (jsonb) or sent by the client.
export const parseStatementMapping = (
  value: unknown,
): StatementMapping | null => {
  if (typeof value !== "object" || value === null) return null;
  const mapping = value as Partial<StatementMapping>;
  if (
    !isColumn(mapping.dateColumn) ||
    !Array.isArray(mapping.payeeColumns) ||
    !mapping.payeeColumns.every(isColumn) ||
    !isColumnOrNull(mapping.amountColumn) ||
    !isColumnOrNull(mapping.withdrawalColumn) ||
    !isColumnOrNull(mapping.depositColumn) ||
    !isColumn(mapping.columnCount) ||
    !(
      mapping.header === null ||
      (Array.isArray(mapping.header) &&
        mapping.header.every((cell) => typeof cell === "string"))
    )
  ) {
    return null;
  }
  const parsed: StatementMapping = {
    dateColumn: mapping.dateColumn,
    payeeColumns: mapping.payeeColumns,
    amountColumn: mapping.amountColumn,
    withdrawalColumn: mapping.withdrawalColumn,
    depositColumn: mapping.depositColumn,
    header: mapping.header,
    columnCount: mapping.columnCount,
  };
  return isMappingComplete(parsed) ? parsed : null;
};

const resolveAmount = (
  row: string[],
  mapping: StatementMapping,
  kind: StatementKind,
): Pick<StatementLine, "entryType" | "amount"> | null => {
  const read = (column: number | null) =>
    column === null ? null : parseStatementAmount(row[column]);

  if (mapping.amountColumn !== null) {
    const amount = read(mapping.amountColumn);
    if (!amount) return null;
    if (kind === "card") return { entryType: "expense", amount };
    return amount > 0
      ? { entryType: "income", amount }
      : { entryType: "expense", amount: -amount };
  }
  const withdrawal = read(mapping.withdrawalColumn);
  const deposit = read(mapping.depositColumn);
  // Both filled: not a row this mapping understands.
  if (withdrawal && deposit) return null;
  if (withdrawal) return { entryType: "expense", amount: withdrawal };
  if (deposit) return { entryType: "income", amount: deposit };
  return null;
};

// Rows before the first data row (title, header) are ignored; later rows that cannot be read are
// returned in `skipped` so the user can see that only totals and the like were left out.
export const extractStatementLines = (
  rows: string[][],
  mapping: StatementMapping,
  kind: StatementKind,
): { lines: StatementLine[]; skipped: string[] } => {
  const lines: StatementLine[] = [];
  const skipped: string[] = [];
  // Any dated row with an amount, not the usual shape only: an odd first line must be listed as
  // unreadable, not dropped silently.
  const start = rows.findIndex(isDataRow);
  if (start < 0) return { lines, skipped };
  rows.slice(start).forEach((row) => {
    const itemDate = parseStatementDate(row[mapping.dateColumn]);
    const amount = resolveAmount(row, mapping, kind);
    const payee = mapping.payeeColumns
      .map((column) => normalizeCell(row[column]))
      .filter((cell) => cell !== "")
      .join(" ")
      .slice(0, MAX_PAYEE_LENGTH);
    if (!itemDate || !amount || payee === "") {
      skipped.push(row.map(normalizeCell).join(", "));
      return;
    }
    lines.push({ itemDate, payee, ...amount });
  });
  return { lines, skipped };
};

// Server-side check of client-sent lines.
export const isStatementLine = (value: unknown): value is StatementLine => {
  if (typeof value !== "object" || value === null) return false;
  const line = value as Partial<StatementLine>;
  return (
    (line.entryType === "income" || line.entryType === "expense") &&
    typeof line.itemDate === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(line.itemDate) &&
    parseStatementDate(line.itemDate) === line.itemDate &&
    typeof line.payee === "string" &&
    line.payee.trim() !== "" &&
    line.payee.length <= MAX_PAYEE_LENGTH &&
    typeof line.amount === "number" &&
    Number.isSafeInteger(line.amount) &&
    line.amount !== 0
  );
};
