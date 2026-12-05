"use client";

import { useAtomValue } from "jotai";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Alert, Button, Modal, Select, Stack, Text } from "@mantine/core";
import { optionsAtom } from "@/app/atoms/optionsAtom";
import type { StripeMatterOption } from "@/app/utils/supabase/stripeAssignmentData";
import type { StripeAssignmentWriteResult } from "@/app/utils/supabase/stripeAssignments";
import { notifyError, notifySuccess } from "@/app/utils/notify";

export type StripeAssignmentModalValue = {
  team: string;
  matterId: number | null;
  // Price-level scope; only offered when `prices` is passed.
  priceId: string | null;
};

type Props = {
  opened: boolean;
  onClose: () => void;
  title: string;
  description: string;
  initial?: Partial<StripeAssignmentModalValue>;
  matters: StripeMatterOption[];
  prices?: { priceId: string; itemName: string }[];
  onSave: (
    value: StripeAssignmentModalValue,
  ) => Promise<StripeAssignmentWriteResult>;
  successMessage: string;
};

const ALL_PRICES = "__all__";

// Team (required) + matter (optional) picker shared by mapping registration and payment assignment.
const StripeAssignmentModal = ({
  opened,
  onClose,
  title,
  description,
  initial,
  matters,
  prices,
  onSave,
  successMessage,
}: Props) => {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { teamList } = useAtomValue(optionsAtom);
  const [team, setTeam] = useState<string | null>(initial?.team ?? null);
  const [matterId, setMatterId] = useState<string | null>(
    initial?.matterId != null ? String(initial.matterId) : null,
  );
  const [priceScope, setPriceScope] = useState<string>(
    initial?.priceId ?? ALL_PRICES,
  );
  const [isSaving, setIsSaving] = useState(false);

  const matterTeamById = useMemo(
    () => new Map(matters.map((matter) => [String(matter.id), matter.team])),
    [matters],
  );
  // Keeps the stored team (and the selected matter's team) selectable even if no longer active.
  const teamOptions = useMemo(() => {
    const extra = [initial?.team, team].filter(
      (value): value is string => !!value && !teamList.includes(value),
    );
    return [
      ...teamList,
      ...extra.filter((value, i) => extra.indexOf(value) === i),
    ];
  }, [teamList, initial?.team, team]);
  const matterOptions = useMemo(
    () =>
      [...matters]
        .sort((a, b) => b.id - a.id)
        .map((matter) => ({
          value: String(matter.id),
          label: `#${matter.id} ${matter.title}（${matter.team}）`,
        })),
    [matters],
  );

  // The server rejects a matter of another team, so the two selections are kept consistent here.
  const handleMatterChange = (value: string | null) => {
    setMatterId(value);
    const matterTeam = value ? matterTeamById.get(value) : undefined;
    if (matterTeam) setTeam(matterTeam);
  };

  const handleTeamChange = (value: string | null) => {
    setTeam(value);
    if (matterId && matterTeamById.get(matterId) !== value) setMatterId(null);
  };

  const handleClose = () => {
    if (isSaving) return;
    onClose();
  };

  const handleSave = async () => {
    if (!team) return;
    setIsSaving(true);
    try {
      const { error } = await onSave({
        team,
        matterId: matterId ? Number(matterId) : null,
        priceId: priceScope === ALL_PRICES ? null : priceScope,
      });
      if (error) {
        notifyError(error.message);
        return;
      }
      notifySuccess(successMessage);
      onClose();
      // The P&L is cached by TanStack Query across client navigation; routing changes its totals.
      queryClient.invalidateQueries({ queryKey: ["profitLoss"] });
      router.refresh();
    } catch {
      notifyError("保存に失敗しました。");
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Modal opened={opened} onClose={handleClose} title={title}>
      <Stack>
        <Text size="sm">{description}</Text>
        {prices && prices.length > 0 && (
          <Select
            label="対象"
            data={[
              { value: ALL_PRICES, label: "この商品のすべての価格" },
              ...prices.map((price) => ({
                value: price.priceId,
                label: `価格 ${price.priceId}（${price.itemName}）のみ`,
              })),
            ]}
            value={priceScope}
            onChange={(value) => setPriceScope(value ?? ALL_PRICES)}
            allowDeselect={false}
          />
        )}
        <Select
          label="チーム"
          placeholder="チームを選択"
          data={teamOptions}
          value={team}
          onChange={handleTeamChange}
          required
          searchable
        />
        <Select
          label="案件（任意）"
          placeholder="案件を選択（未選択ならチームのみ）"
          data={matterOptions}
          value={matterId}
          onChange={handleMatterChange}
          description="案件を選ぶとチームは案件のチームになります"
          searchable
          clearable
          nothingFoundMessage="該当する案件がありません"
        />
        <Alert color="gray" variant="light">
          <Text size="xs">
            確定済みの月の損益計算書には自動では反映されません。損益計算書の「確定後の変更」から反映してください。
          </Text>
        </Alert>
        <Button
          onClick={handleSave}
          loading={isSaving}
          disabled={!team}
          fullWidth
        >
          保存
        </Button>
      </Stack>
    </Modal>
  );
};

export default StripeAssignmentModal;
