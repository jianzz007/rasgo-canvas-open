import { App } from "antd";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";

import { buildSavedPromptMap, findSavedPromptAssetId } from "@/lib/workbench-handoff";
import type { Prompt } from "@/services/api/prompts";
import { useAssetStore } from "@/stores/use-asset-store";
import { requireLogin } from "@/stores/use-auth-modal-store";

/**
 * 提示词收藏 / 取消收藏（提示词库页与创作页「灵感」区共用的唯一实现）：
 * - 未登录先唤起登录窗，登录成功后原地续行（requireLogin）；
 * - 点击瞬间记下用户意图（收藏 or 取消），续行时用 store 里**最新**的资产重新判定，
 *   避免拿登录前的旧 savedPromptMap 判断而重复收藏 / 误删。
 */
export function usePromptSaveToggle() {
    const { message } = App.useApp();
    const { t } = useTranslation();

    return useCallback(
        (item: Prompt) => {
            const wantSave = !findSavedPromptAssetId(buildSavedPromptMap(useAssetStore.getState().assets), item);
            requireLogin(() => {
                const { assets, addAsset, removeAsset } = useAssetStore.getState();
                const existingId = findSavedPromptAssetId(buildSavedPromptMap(assets), item);
                if (!wantSave) {
                    if (existingId) {
                        removeAsset(existingId);
                        message.success(t("prompts.removedFromAssets"));
                    }
                    return;
                }
                if (existingId) {
                    message.success(t("prompts.savedToAssets"));
                    return;
                }
                addAsset({
                    kind: "text",
                    title: item.title,
                    coverUrl: item.coverUrl,
                    tags: item.tags,
                    source: item.category,
                    data: { content: item.prompt },
                    metadata: { source: "prompt-library", promptId: item.id, githubUrl: item.githubUrl },
                });
                message.success(t("common.addedToAssets"));
            });
        },
        [message, t],
    );
}
