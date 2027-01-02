"use client";

import {
  Alert,
  Button,
  FileInput,
  Group,
  Modal,
  MultiSelect,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
} from "@mantine/core";
import { useMemo, useState } from "react";
import { useStatementWrite } from "@/app/hooks/useStatementWrite";
import { formatCurrency, formatDateToJp } from "@/app/utils/formatter";
import { notifyError } from "@/app/utils/notify";
import {
  MAX_STATEMENT_LINES,
  STATEMENT_KIND_LABELS,
  decodeCsv,
  detectHeader,
  detectLayout,
  extractStatementLines,
  guessMapping,
  isMappingComplete,
  matchesSavedLayout,
  parseCsv,
  type StatementKind,
  type StatementLine,
  type StatementMapping,
} from "@/app/utils/statementCsv";
import type { StatementSource } from "@/app/utils/supabase/statementImportData";
import { importStatement } from "@/app/utils/supabase/statementImports";

type Props = {
  sources: StatementSource[];
  paymentMethodList: string[];
  onClose: () => void;
};

const NEW_SOURCE = "new";
const KIND_OPTIONS = Object.entries(STATEMENT_KIND_LABELS).map(
  ([value, label]) => ({ value, label }),
);
const PREVIEW_ROWS = 5;

type CsvFile = { name: string; rows: string[][] };

const LineTable = ({ lines }: { lines: StatementLine[] }) => (
  <Table withTableBorder>
    <Table.Thead>
      <Table.Tr>
        <Table.Th>日付</Table.Th>
        <Table.Th>内容</Table.Th>
        <Table.Th>種別</Table.Th>
        <Table.Th className="text-right">金額（税込）</Table.Th>
      </Table.Tr>
    </Table.Thead>
    <Table.Tbody>
      {lines.map((line, index) => (
        <Table.Tr key={index}>
          <Table.Td>{formatDateToJp(line.itemDate)}</Table.Td>
          <Table.Td>{line.payee}</Table.Td>
          <Table.Td>{line.entryType === "income" ? "収入" : "支出"}</Table.Td>
          <Table.Td className="text-right">
            {formatCurrency(line.amount)}
          </Table.Td>
        </Table.Tr>
      ))}
    </Table.Tbody>
  </Table>
);

const StatementImportModal = ({
  sources,
  paymentMethodList,
  onClose,
}: Props) => {
  const { run, isPending } = useStatementWrite();
  const [file, setFile] = useState<CsvFile | null>(null);
  const [sourceValue, setSourceValue] = useState<string | null>(
    sources.length === 0 ? NEW_SOURCE : null,
  );
  const [name, setName] = useState("");
  const [kind, setKind] = useState<StatementKind>("card");
  const [paymentMethod, setPaymentMethod] = useState<string | null>(null);
  // null = use the saved mapping, or the guess for a new source.
  const [editedMapping, setEditedMapping] = useState<StatementMapping | null>(
    null,
  );
  const [isEditingMapping, setIsEditingMapping] = useState(false);
  // Set after an import that left lines out: the modal then shows only those.
  const [alreadyImported, setAlreadyImported] = useState<
    StatementLine[] | null
  >(null);

  const source =
    sources.find((item) => String(item.id) === sourceValue) ?? null;
  const isNew = sourceValue === NEW_SOURCE;
  const activeKind = source?.kind ?? kind;

  const savedMapping = source?.mapping ?? null;
  const isLayoutChanged =
    !!file && !!savedMapping && !matchesSavedLayout(savedMapping, file.rows);
  const mapping = useMemo(() => {
    if (!file) return null;
    if (editedMapping) return editedMapping;
    if (savedMapping && !isLayoutChanged) return savedMapping;
    return guessMapping(file.rows, activeKind);
  }, [file, editedMapping, savedMapping, isLayoutChanged, activeKind]);
  const showMapping =
    isNew || isEditingMapping || isLayoutChanged || (!!source && !savedMapping);

  const result = useMemo(
    () =>
      file && mapping && isMappingComplete(mapping)
        ? extractStatementLines(file.rows, mapping, activeKind)
        : null,
    [file, mapping, activeKind],
  );
  const lines = result?.lines ?? [];
  const skipped = result?.skipped ?? [];

  const columnOptions = useMemo(() => {
    if (!file) return [];
    const header = detectHeader(file.rows);
    const count = Math.max(...file.rows.map((row) => row.length));
    // The first full-width row: title rows are usually shorter.
    const sample =
      file.rows.find((row) => row.length === count) ?? file.rows[0];
    return Array.from({ length: count }, (_, index) => ({
      value: String(index),
      label: `${index + 1}列目：${
        header?.[index] || sample[index]?.trim() || "（空欄）"
      }`,
    }));
  }, [file]);

  const handleFile = async (selected: File | null) => {
    setEditedMapping(null);
    if (!selected) {
      setFile(null);
      return;
    }
    try {
      const rows = parseCsv(decodeCsv(await selected.arrayBuffer()));
      if (rows.length === 0) {
        notifyError("ファイルに明細がありません。");
        setFile(null);
        return;
      }
      setFile({ name: selected.name, rows });
    } catch {
      notifyError("ファイルを読み取れませんでした。");
      setFile(null);
    }
  };

  const updateMapping = (updates: Partial<StatementMapping>) => {
    if (!mapping || !file) return;
    setEditedMapping({
      ...mapping,
      ...updates,
      ...detectLayout(file.rows),
    });
  };

  const handleImport = async () => {
    const sourcePaymentMethod = source?.paymentMethod ?? paymentMethod ?? null;
    if (!file || !mapping || (!isNew && !source)) return;
    if (isNew && name.trim() === "") {
      notifyError("取り込み元の名前を入力してください。");
      return;
    }
    if (!sourcePaymentMethod) {
      notifyError("決済方法を選択してください。");
      return;
    }
    let message = "";
    let skippedLines: StatementLine[] = [];
    const succeeded = await run(
      async () => {
        const response = await importStatement(
          {
            id: source?.id ?? null,
            name: source?.name ?? name,
            kind: activeKind,
            paymentMethod: sourcePaymentMethod,
            mapping,
          },
          file.name,
          lines,
        );
        if (response.error) return { error: response.error };
        skippedLines = response.skippedLines;
        message =
          response.insertedCount === 0
            ? "すべて取り込み済みの明細でした。追加した明細はありません。"
            : `${response.insertedCount} 件を取り込みました。${
                skippedLines.length > 0
                  ? `取り込み済みの ${skippedLines.length} 件は除きました。`
                  : ""
              }`;
        return {};
      },
      () => message,
    );
    if (!succeeded) return;
    if (skippedLines.length > 0) setAlreadyImported(skippedLines);
    else onClose();
  };

  const columnSelect = (
    label: string,
    key: "amountColumn" | "withdrawalColumn" | "depositColumn",
    description?: string,
  ) => (
    <Select
      label={label}
      description={description}
      placeholder="使わない"
      clearable
      data={columnOptions}
      value={mapping && mapping[key] !== null ? String(mapping[key]) : null}
      onChange={(value) =>
        updateMapping({
          [key]: value === null ? null : Number(value),
          // One signed column or separate columns, never both.
          ...(value === null
            ? {}
            : key === "amountColumn"
              ? { withdrawalColumn: null, depositColumn: null }
              : { amountColumn: null }),
        })
      }
    />
  );

  if (alreadyImported) {
    return (
      <Modal opened onClose={onClose} title="明細を取り込む" size="xl">
        <Stack>
          <Text size="sm">
            次の {alreadyImported.length}{" "}
            件は、日付・内容・金額が同じ明細を取り込み済みのため除きました。同じ日に同じ金額を
            2 回払っていた場合は、除かれた分を経理追加収支から登録してください。
          </Text>
          <LineTable lines={alreadyImported} />
          <Group justify="flex-end">
            <Button onClick={onClose}>閉じる</Button>
          </Group>
        </Stack>
      </Modal>
    );
  }

  return (
    <Modal
      opened
      onClose={() => {
        if (!isPending) onClose();
      }}
      title="明細を取り込む"
      size="xl"
    >
      <Stack>
        <FileInput
          label="CSV ファイル"
          description="カード会社・銀行のサイトからダウンロードした CSV を、そのまま選んでください。"
          placeholder="ファイルを選択"
          accept=".csv,text/csv"
          clearable
          onChange={handleFile}
        />
        <Select
          label="取り込み元"
          placeholder="どのカード・口座の明細か選択"
          data={[
            ...sources.map((item) => ({
              value: String(item.id),
              label: `${item.name}（${STATEMENT_KIND_LABELS[item.kind]}）`,
            })),
            { value: NEW_SOURCE, label: "新しいカード・口座を登録" },
          ]}
          value={sourceValue}
          allowDeselect={false}
          onChange={(value) => {
            setSourceValue(value);
            setEditedMapping(null);
            setIsEditingMapping(false);
          }}
        />

        {isNew && (
          <Group grow align="flex-start">
            <TextInput
              label="名前"
              placeholder="例：〇〇カード（代表）"
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
            />
            <Select
              label="種類"
              data={KIND_OPTIONS}
              value={kind}
              allowDeselect={false}
              onChange={(value) => {
                setKind(value === "bank" ? "bank" : "card");
                setEditedMapping(null);
              }}
            />
            <Select
              label="決済方法"
              placeholder="支出の決済方法"
              data={paymentMethodList}
              value={paymentMethod}
              allowDeselect={false}
              onChange={setPaymentMethod}
            />
          </Group>
        )}

        {file && (isNew || source) && mapping && (
          <>
            {isLayoutChanged && (
              <Alert color="yellow" title="CSV の形式が前回と違います">
                列の対応を確認してください。取り込むと、新しい対応が保存されます。
              </Alert>
            )}
            {showMapping ? (
              <Stack gap="xs">
                <Text size="sm" fw={600}>
                  列の対応（次回からは自動で使います）
                </Text>
                <Group grow align="flex-start">
                  <Select
                    label="日付"
                    data={columnOptions}
                    value={String(mapping.dateColumn)}
                    allowDeselect={false}
                    onChange={(value) =>
                      updateMapping({ dateColumn: Number(value) })
                    }
                  />
                  <MultiSelect
                    label="内容（支払先・摘要）"
                    data={columnOptions}
                    value={mapping.payeeColumns.map(String)}
                    onChange={(values) =>
                      updateMapping({ payeeColumns: values.map(Number) })
                    }
                  />
                </Group>
                <Group grow align="flex-start">
                  {activeKind === "bank" && (
                    <>
                      {columnSelect("出金額", "withdrawalColumn")}
                      {columnSelect("入金額", "depositColumn")}
                    </>
                  )}
                  {columnSelect(
                    activeKind === "bank" ? "入出金が 1 列のとき" : "利用金額",
                    "amountColumn",
                  )}
                </Group>
              </Stack>
            ) : (
              <Button
                variant="subtle"
                size="xs"
                className="self-start"
                onClick={() => setIsEditingMapping(true)}
              >
                列の対応を変更する
              </Button>
            )}

            {lines.length === 0 ? (
              <Alert color="red">
                取り込める明細がありません。列の対応を確認してください。
              </Alert>
            ) : (
              <div>
                <Text size="sm" fw={600} mb="xs">
                  読み取った明細 {lines.length} 件
                  {lines.length > PREVIEW_ROWS &&
                    `（先頭の ${PREVIEW_ROWS} 件を表示）`}
                </Text>
                <LineTable lines={lines.slice(0, PREVIEW_ROWS)} />
              </div>
            )}
            {lines.length > MAX_STATEMENT_LINES && (
              <Alert color="red">
                一度に取り込めるのは {MAX_STATEMENT_LINES}{" "}
                件までです。期間を分けてダウンロードしてください。
              </Alert>
            )}
            {skipped.length > 0 && (
              <Alert
                color="yellow"
                title={`読み取れなかった行が ${skipped.length} 件あります`}
              >
                <Text size="xs">
                  合計行などであれば問題ありません。明細の行が含まれているときは、列の対応を確認してください。
                </Text>
                <div className="mt-1 max-h-40 overflow-y-auto">
                  {skipped.map((text, index) => (
                    <Text key={index} size="xs" c="dimmed">
                      {text}
                    </Text>
                  ))}
                </div>
              </Alert>
            )}
          </>
        )}

        <Group justify="flex-end">
          <Button variant="default" disabled={isPending} onClick={onClose}>
            キャンセル
          </Button>
          <Button
            loading={isPending}
            disabled={
              lines.length === 0 ||
              lines.length > MAX_STATEMENT_LINES ||
              (!isNew && !source)
            }
            onClick={handleImport}
          >
            取り込む
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
};

export default StatementImportModal;
