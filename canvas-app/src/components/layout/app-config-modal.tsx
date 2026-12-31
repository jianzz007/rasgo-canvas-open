import { App, Form, Input, InputNumber, Modal, Popconfirm, Switch } from "antd";
import { Download, Layers, Pencil, Plus, Server, Sliders, Trash2, Upload } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { CountBadge, SurfaceButton } from "@/components/ui/surface-controls";

import { ModelPicker } from "@/components/model-picker";
import { CreditsAdminPanel } from "@/components/credits/credits-admin-panel";
import { ChannelEditorDrawer } from "@/components/layout/channel-editor-drawer";
import { ConfigPromptSources } from "@/components/layout/config-prompt-sources";
import { ModelSetupSteps } from "@/components/layout/model-setup-guide";
import { ConfigLocalStorage } from "@/components/layout/config-local-storage";
import { ConfigUsers } from "@/components/layout/config-users";
import { rateTextColor } from "@/components/layout/model-health-matrix";
import { PromptsHideSensitiveSwitch } from "@/components/layout/prompts-hide-sensitive-switch";
import { fetchModelHealthDetail, type ModelHealthDetailResponse } from "@/services/api/model-health";
import { exportAppConfig, importAppConfig } from "@/services/config-file";
import { entryKeyOf, providerKeyOf, readHiddenState } from "@/services/gateway-hidden";
import { syncGatewayChannel } from "@/services/gateway-channel";
import { parseUserFeatures, isAdminUser } from "@/services/api/auth";
import { isDesktopMode } from "@/lib/desktop";
import { isOwnChannelVisible } from "@/lib/model-visibility";
import { syncChannelModelsToProvider, isSyncableChannel, setModelHidden } from "@/services/api/provider-models";
import { createPersonalChannelDraft, fromPersonalRecord, savePersonalChannels as savePersonalChannelsApi, toPersonalRecord, validatePersonalChannel } from "@/services/api/user-channels";
import { deleteServerProvider, fetchServerProviders, hydrateChannelsFromServer, normalizeBaseUrl } from "@/services/api/provider-channels";
import { useSettingsStore } from "@/stores/use-settings-store";
import { markUserDefaultModelOverride, useTeamDefaultsStore } from "@/stores/use-team-defaults-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import { BUILTIN_CHANNEL_IDS, createModelChannel, GATEWAY_CHANNEL_ID, modelOptionsFromChannels, normalizeModelOptionValue, selectableModelsByCapability, useConfigStore, type AiConfig, type ApiCallFormat, type ConfigTabKey, type ModelCapability, type ModelChannel, type PersonalChannelRecord } from "@/stores/use-config-store";

type ModelGroup = {
    capability: ModelCapability;
    modelKey: "imageModel" | "videoModel" | "textModel" | "audioModel";
    labelKey: string;
};

const modelGroups: ModelGroup[] = [
    { capability: "image", modelKey: "imageModel", labelKey: "config.preferences.defaultImageModel" },
    { capability: "video", modelKey: "videoModel", labelKey: "config.preferences.defaultVideoModel" },
    { capability: "text", modelKey: "textModel", labelKey: "config.preferences.defaultTextModel" },
    { capability: "audio", modelKey: "audioModel", labelKey: "config.preferences.defaultAudioModel" },
];

function teamSnapshotSignature(config: AiConfig): string {
    return JSON.stringify([
        config.bridgeModeEnabled,
        config.imageModel,
        config.videoModel,
        config.textModel,
        config.audioModel,
        config.canvasImageCount,
        config.comfyAvoidPrompt,
        config.systemPrompt,
    ]);
}

function formatHostDisplay(url: string): string {
    const trimmed = url.trim();
    if (!trimmed) return "";
    try {
        const parsed = new URL(trimmed);
        return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
    } catch {
        return trimmed;
    }
}

export function AppConfigPanel({ showDoneButton = false, initialTab = "channels" }: { showDoneButton?: boolean; initialTab?: ConfigTabKey }) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const configInputRef = useRef<HTMLInputElement>(null);
    const [activeTab, setActiveTab] = useState<ConfigTabKey>(initialTab);

    // 已有渠道编辑用 key，新建渠道用草稿 state（点取消不污染 store）
    const [editingChannelKey, setEditingChannelKey] = useState("");
    const [newChannelDraft, setNewChannelDraft] = useState<ModelChannel | null>(null);

    const config = useConfigStore((state) => state.config);
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const shouldPromptContinue = useConfigStore((state) => state.shouldPromptContinue);
    const setConfigDialogOpen = useConfigStore((state) => state.setConfigDialogOpen);
    const clearPromptContinue = useConfigStore((state) => state.clearPromptContinue);
    const settings = useSettingsStore((state) => state.settings);

    const editingChannel = newChannelDraft || config.channels.find((channel) => channelKeyOf(channel) === editingChannelKey) || null;
    const me = useUserStore((state) => state.user);
    const isAdmin = false;
    const isDesktopGuest = isDesktopMode() && !me;
    const canEditPreferences = isAdmin || isDesktopGuest;
    const ownChannelVisible = isDesktopGuest || isOwnChannelVisible(me ? parseUserFeatures(me.features, me.serverRole) : null);

    // 团队默认发布状态 & 未发布变更感知
    const [publishingDefaults, setPublishingDefaults] = useState(false);
    const [gatewayHealth, setGatewayHealth] = useState<ModelHealthDetailResponse | null>(null);
    const [baselineTeamSig, setBaselineTeamSig] = useState(() => teamSnapshotSignature(config));
    const currentTeamSig = teamSnapshotSignature(config);
    const hasUnpublishedTeamChanges = isAdmin && currentTeamSig !== baselineTeamSig;

    useEffect(() => {
        if (activeTab !== "channels") return;
        let cancelled = false;
        void fetchModelHealthDetail(false).then((data) => {
            if (!cancelled && data) setGatewayHealth(data);
        });
        return () => {
            cancelled = true;
        };
    }, [activeTab]);

    useEffect(() => setActiveTab(initialTab), [initialTab]);
    useEffect(() => {
        if (activeTab === "users" || activeTab === "credits") {
            setActiveTab("channels");
        }
    }, [activeTab, me]);

    const saveConfig = (nextConfig: AiConfig) => {
        (Object.keys(nextConfig) as Array<keyof AiConfig>).forEach((key) => updateConfig(key, nextConfig[key]));
    };

    const publishTeamDefaults = async () => {
        setPublishingDefaults(true);
        try {
            const { skippedModels, switchedModels } = await useTeamDefaultsStore.getState().publish();
            setBaselineTeamSig(teamSnapshotSignature(useConfigStore.getState().config));
            message.success(t("config.teamDefaults.published"));
            if (switchedModels.length) message.info(t("config.teamDefaults.switchedModels", { fields: switchedModels.join(" / ") }));
            if (skippedModels.length) message.warning(t("config.teamDefaults.skippedModels", { fields: skippedModels.join(" / ") }));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("config.teamDefaults.publishFailed"));
        } finally {
            setPublishingDefaults(false);
        }
    };

    const finishConfig = () => {
        const ready = config.channels.some((channel) => channel.baseUrl.trim() && channel.apiKey.trim() && channel.models.length);
        setConfigDialogOpen(false);
        if (!ready) return;

        void useSettingsStore.getState().load().then(() => {
            syncGatewayChannel(useUserStore.getState().token || "", useSettingsStore.getState().settings);
        });

        message.success(t(shouldPromptContinue ? "config.savedContinue" : "config.saved"));
        clearPromptContinue();
    };

    const loadConfigFile = async (file: File) => {
        try {
            await importAppConfig(file);
            setBaselineTeamSig(teamSnapshotSignature(useConfigStore.getState().config));
            message.success(t("config.imported"));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("config.importFailed"));
        } finally {
            if (configInputRef.current) configInputRef.current.value = "";
        }
    };

    const updateChannels = (channels: ModelChannel[]) => saveConfig(withChannels(useConfigStore.getState().config, channels));

    const addChannel = () => {
        const current = useConfigStore.getState().config.channels;
        const customCount = current.filter((c) => !BUILTIN_CHANNEL_IDS.has(c.id) && c.id !== GATEWAY_CHANNEL_ID).length;
        setEditingChannelKey("");
        setNewChannelDraft(createModelChannel({ name: t("config.channels.numberedName", { count: customCount + 1 }) }));
    };

    const [serverProviderUrls, setServerProviderUrls] = useState<Set<string>>(new Set());
    const [serverProviderIds, setServerProviderIds] = useState<Set<string>>(new Set());
    const loadServerProviderUrls = async () => {
        let urls = new Set<string>();
        let ids = new Set<string>();
        try {
            const list = await fetchServerProviders();
            urls = new Set(list.map((provider) => normalizeBaseUrl(provider.baseUrl)));
            ids = new Set(list.map((provider) => provider.id));
        } catch {
            /* 非管理员或旧服务端 */
        }
        setServerProviderUrls(urls);
        setServerProviderIds(ids);
        return { urls, ids };
    };
    useEffect(() => {
        if (false) void loadServerProviderUrls();
    }, [me]);

    const isServerBackedChannel = (channel: ModelChannel, urls: Set<string>, ids?: Set<string>) => {
        if (ids?.has(channel.id)) return true;
        const baseUrl = channel.baseUrl.trim();
        return !!baseUrl && urls.has(normalizeBaseUrl(baseUrl));
    };

    const removeChannel = async (channel: ModelChannel) => {
        if (channel.id === GATEWAY_CHANNEL_ID) return;
        if (useConfigStore.getState().config.channels.length <= 1) {
            message.warning(t("config.channels.keepOne"));
            return;
        }
        const { urls, ids } = await loadServerProviderUrls();
        const serverBacked = isServerBackedChannel(channel, urls, ids);
        if (serverBacked) {
            try {
                await deleteServerProvider(channel.baseUrl, ids.has(channel.id) ? channel.id : undefined);
            } catch (error) {
                message.error(error instanceof Error ? error.message : t("config.channels.serverDeleteFailed"));
                return;
            }
        }
        const key = channelKeyOf(channel);
        updateChannels(useConfigStore.getState().config.channels.filter((item) => channelKeyOf(item) !== key));
        if (!serverBacked) return;
        await useSettingsStore.getState().load();
        syncGatewayChannel(useUserStore.getState().token || "", useSettingsStore.getState().settings);
        await hydrateChannelsFromServer();
        void loadServerProviderUrls();
        message.success(t("config.channels.serverDeleted", { name: channel.name || t("config.channels.unnamed") }));
    };

    const saveChannel = async (channel: ModelChannel, hiddenEntryKeys?: string[]) => {
        const isCreating = Boolean(newChannelDraft);
        const previous = isCreating ? null : config.channels.find((c) => channelKeyOf(c) === editingChannelKey) || null;
        const previousKey = previous ? channelKeyOf(previous) : channelKeyOf(channel);
        const currentConfig = useConfigStore.getState().config;
        const nextChannels = isCreating
            ? [...currentConfig.channels, channel]
            : currentConfig.channels.map((item) => (channelKeyOf(item) === previousKey ? channel : item));
        const nextConfig: AiConfig = withChannels(currentConfig, nextChannels);

        if (channel.id === GATEWAY_CHANNEL_ID && hiddenEntryKeys !== undefined) {
            nextConfig.hiddenGatewayModels = hiddenEntryKeys;
            // 先等服务端落盘，再刷新 settings，避免读到旧隐藏状态导致开关回弹
            await setModelHidden(hiddenEntryKeys).catch(() => undefined);
        }

        (Object.keys(nextConfig) as Array<keyof AiConfig>).forEach((key) => updateConfig(key, nextConfig[key]));

        if (channel.id !== GATEWAY_CHANNEL_ID && isSyncableChannel(channel)) {
            const previousBaseUrl = previous && normalizeBaseUrl(previous.baseUrl) !== normalizeBaseUrl(channel.baseUrl)
                ? previous.baseUrl
                : "";
            const targetProviderId = previous?.id || channel.id;
            const knownIds = !isCreating && serverProviderIds.size === 0
                ? (await loadServerProviderUrls()).ids
                : serverProviderIds;
            void syncChannelModelsToProvider(
                channel,
                isCreating
                    ? { createNew: true }
                    : { previousBaseUrl, providerId: knownIds.has(targetProviderId) ? targetProviderId : undefined },
            )
                .then(async (result) => {
                    if (!result.matched) {
                        if (result.skipped === "no-key") message.warning(t("config.channels.gatewaySkippedNoKey", { name: channel.name }));
                        return;
                    }
                    await useSettingsStore.getState().load();
                    syncGatewayChannel(useUserStore.getState().token || "", useSettingsStore.getState().settings);
                    message.success(
                        result.created
                            ? t("config.channels.gatewayChannelAdded", { name: channel.name })
                            : t("config.channels.gatewaySynced", { count: channel.models.length }),
                    );
                    await hydrateChannelsFromServer();
                    void loadServerProviderUrls();
                })
                .catch((error) => {
                    message.error(error instanceof Error ? error.message : "同步渠道到内置网关失败，请确认服务端已更新并重启");
                });
            return;
        }

        if (channel.id === GATEWAY_CHANNEL_ID) {
            await useSettingsStore.getState().load();
            syncGatewayChannel(useUserStore.getState().token || "", useSettingsStore.getState().settings);
            if (false) {
                void publishTeamDefaults();
            } else {
                message.info(t("config.teamDefaults.gatewayLocalOnly"));
            }
        }
    };

    // ── 我的渠道 ──
    const personalChannels = useConfigStore((state) => state.personalChannels);
    const [personalDraft, setPersonalDraft] = useState<ModelChannel | null>(null);

    const refreshGatewayAfterPersonalChange = async () => {
        await useSettingsStore.getState().load();
        syncGatewayChannel(useUserStore.getState().token || "", useSettingsStore.getState().settings);
    };

    const savePersonalChannel = async (channel: ModelChannel) => {
        const modelChannel = useSettingsStore.getState().settings?.modelChannel;
        const globalChannelNames = (modelChannel?.allModelEntries || modelChannel?.availableModelEntries || [])
            .filter((entry) => !entry.personal)
            .map((entry) => entry.channel);
        const ownChannelNames = useConfigStore
            .getState()
            .personalChannels.filter((item) => item.id !== channel.id)
            .map((item) => item.name);
        const errors = validatePersonalChannel(channel, { globalChannelNames, ownChannelNames });
        if (errors.length) {
            // 固定 key：连续点保存只替换同一条提示，不叠加。
            message.error({ content: errors[0].message, key: "personal-channel-save" });
            throw new Error(errors[0].message);
        }
        const record = toPersonalRecord(channel);
        const current = useConfigStore.getState().personalChannels;
        const exists = current.some((item) => item.id === record.id);
        const next = exists ? current.map((item) => (item.id === record.id ? record : item)) : [...current, record];
        try {
            await savePersonalChannelsApi(next);
            await refreshGatewayAfterPersonalChange();
            message.success(t("config.myChannels.saved", { name: record.name }));
            setPersonalDraft(null);
        } catch (error) {
            message.error({ content: error instanceof Error ? error.message : t("config.myChannels.saveFailed"), key: "personal-channel-save" });
            throw error;
        }
    };

    const removePersonalChannel = async (record: PersonalChannelRecord) => {
        try {
            await savePersonalChannelsApi(useConfigStore.getState().personalChannels.filter((item) => item.id !== record.id));
            await refreshGatewayAfterPersonalChange();
            message.success(t("config.myChannels.deleted", { name: record.name }));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("config.myChannels.deleteFailed"));
        }
    };

    // 网关与上游渠道分离统计
    const gatewayChannel = useMemo(
        () => config.channels.find((channel) => channel.id === GATEWAY_CHANNEL_ID) || null,
        [config.channels],
    );
    const upstreamChannels = useMemo(
        () => config.channels.filter((channel) => !BUILTIN_CHANNEL_IDS.has(channel.id) && channel.id !== GATEWAY_CHANNEL_ID),
        [config.channels],
    );
    const gatewayStats = useMemo(() => {
        const entries = (settings?.modelChannel?.allModelEntries || settings?.modelChannel?.availableModelEntries || []).filter((e) => !e.personal);
        const state = readHiddenState(entries, config.hiddenGatewayModels || []);
        let hiddenCount = 0;
        for (const entry of entries) {
            if (entry.hidden || state.hiddenEntries.has(entryKeyOf(entry)) || state.hiddenProviders.has(providerKeyOf(entry))) {
                hiddenCount += 1;
            }
        }
        return { total: entries.length, visible: entries.length - hiddenCount, hidden: hiddenCount };
    }, [settings, config.hiddenGatewayModels]);

    const sectionCardStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.025)" : "rgba(0, 0, 0, 0.015)",
        border: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid rgba(0, 0, 0, 0.07)",
    } as const;

    const itemCardStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.03)" : "#ffffff",
        border: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid rgba(0, 0, 0, 0.07)",
    } as const;

    const pillStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.07)" : "rgba(0, 0, 0, 0.045)",
        color: isDark ? "#d4d4d4" : "#525252",
    } as const;

    const tabItems: { key: string; label: string; children: ReactNode }[] = [
        ...(true
            ? ([
                  {
                      key: "channels",
                      label: t("config.tabs.channels"),
                      children: (
                          <div className="space-y-4">
                              {false && gatewayChannel ? (
                                  <div
                                      className="flex flex-wrap items-center justify-between gap-3 rounded-[10px] px-3 py-3 sm:px-4 sm:py-3.5"
                                      style={{
                                          backgroundColor: isDark ? "rgba(255, 255, 255, 0.045)" : "rgba(0, 0, 0, 0.028)",
                                          border: isDark ? "1px solid rgba(255, 255, 255, 0.12)" : "1px solid rgba(0, 0, 0, 0.10)",
                                      }}
                                  >
                                      <div className="flex min-w-0 flex-1 items-center gap-3">
                                          <div
                                              className="grid size-9 shrink-0 place-items-center rounded-[8px]"
                                              style={{
                                                  backgroundColor: isDark ? "#f5f5f5" : "#171717",
                                                  color: isDark ? "#171717" : "#fafafa",
                                              }}
                                          >
                                              <Layers className="size-4" />
                                          </div>
                                          <div className="min-w-0">
                                              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                                                  <span className="truncate text-sm font-semibold">
                                                      {gatewayChannel?.name || t("config.channelEditor.gatewayTitle")}
                                                  </span>
                                                  <span className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-medium" style={pillStyle}>
                                                      全局可见性与排序
                                                  </span>
                                              </div>
                                              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-neutral-500">
                                                  <span className="tabular-nums">显示中 {gatewayStats.visible}</span>
                                                  {gatewayStats.hidden > 0 ? (
                                                      <>
                                                          <span className="opacity-40">·</span>
                                                          <span className="tabular-nums">已隐藏 {gatewayStats.hidden}</span>
                                                      </>
                                                  ) : null}
                                                  {gatewayHealth?.overall.h24.total ? (
                                                      <>
                                                          <span className="opacity-40">·</span>
                                                          <span className="tabular-nums">
                                                              24h 可用{" "}
                                                              <strong
                                                                  className="font-semibold"
                                                                  style={{
                                                                      color: rateTextColor(
                                                                          gatewayHealth!.overall.h24.rate,
                                                                          gatewayHealth!.overall.h24.total,
                                                                          isDark,
                                                                      ),
                                                                  }}
                                                              >
                                                                  {gatewayHealth!.overall.h24.rate?.toFixed(1)}%
                                                              </strong>
                                                          </span>
                                                      </>
                                                  ) : null}
                                                  {gatewayHealth?.overall.d7.total ? (
                                                      <>
                                                          <span className="opacity-40">·</span>
                                                          <span className="tabular-nums">
                                                              7d{" "}
                                                              <strong
                                                                  className="font-semibold"
                                                                  style={{
                                                                      color: rateTextColor(
                                                                          gatewayHealth!.overall.d7.rate,
                                                                          gatewayHealth!.overall.d7.total,
                                                                          isDark,
                                                                      ),
                                                                  }}
                                                              >
                                                                  {gatewayHealth!.overall.d7.rate?.toFixed(1)}%
                                                              </strong>
                                                          </span>
                                                      </>
                                                  ) : null}
                                              </div>
                                          </div>
                                      </div>
                                      <SurfaceButton
                                          variant="primary"
                                          size="sm"
                                          onClick={() => {
                                              setNewChannelDraft(null);
                                              setEditingChannelKey(channelKeyOf(gatewayChannel!));
                                          }}
                                      >
                                          <Sliders className="size-3.5" />
                                          <span>管理模型</span>
                                      </SurfaceButton>
                                  </div>
                              ) : null}

                              <div>
                                  <div className="mb-2.5 flex items-center justify-between gap-3">
                                      <div className="flex items-center gap-2">
                                      <span className="text-xs font-semibold tracking-wide text-neutral-500 dark:text-neutral-400">
                                          模型渠道（OpenAI / Gemini / 火山方舟）
                                      </span>
                                          <CountBadge count={upstreamChannels.length} />
                                      </div>
                                      <SurfaceButton variant="primary" size="sm" onClick={addChannel}>
                                          <Plus className="size-3.5" />
                                          <span>{t("config.channels.add")}</span>
                                      </SurfaceButton>
                                  </div>

                                  {upstreamChannels.length ? (
                                      <div className="space-y-2">
                                          {upstreamChannels.map((channel) => {
                                              const isReady = Boolean(channel.baseUrl.trim() && channel.apiKey.trim() && channel.models.length > 0);
                                              const isSynced = isServerBackedChannel(channel, serverProviderUrls);
                                              const host = formatHostDisplay(channel.baseUrl);
                                              return (
                                                  <div
                                                      key={channelKeyOf(channel)}
                                                      className="group flex flex-wrap items-center justify-between gap-2.5 rounded-[10px] px-3 py-2.5 transition-colors sm:flex-nowrap sm:gap-3 sm:px-4 sm:py-3"
                                                      style={itemCardStyle}
                                                  >
                                                      <div className="flex min-w-0 flex-1 items-center gap-2.5 sm:gap-3">
                                                          <div
                                                              className="grid size-8 shrink-0 place-items-center rounded-[7px]"
                                                              style={pillStyle}
                                                          >
                                                              <Server className="size-4" />
                                                          </div>
                                                          <div className="min-w-0 flex-1">
                                                              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                                                                  <span
                                                                      className="size-1.5 shrink-0 rounded-full"
                                                                      style={{
                                                                          backgroundColor: isReady
                                                                              ? isDark ? "#4ade80" : "#16a34a"
                                                                              : isDark ? "#fbbf24" : "#d97706",
                                                                      }}
                                                                  />
                                                                  <span className="truncate text-sm font-semibold">
                                                                      {channel.name || t("config.channels.unnamed")}
                                                                  </span>
                                                                  <span className="shrink-0 rounded-[5px] px-1.5 py-0.5 text-[10px] font-medium" style={pillStyle}>
                                                                      {apiFormatLabel(channel.apiFormat, t)}
                                                                  </span>
                                                                  {isSynced ? (
                                                                      <span
                                                                          className="shrink-0 rounded-[5px] px-1.5 py-0.5 text-[10px] font-medium"
                                                                          style={{
                                                                              backgroundColor: isDark ? "rgba(74, 222, 128, 0.12)" : "rgba(22, 163, 74, 0.08)",
                                                                              color: isDark ? "#4ade80" : "#16a34a",
                                                                          }}
                                                                      >
                                                                          服务端
                                                                      </span>
                                                                  ) : null}
                                                              </div>
                                                              <div className="mt-1 flex items-center gap-1.5 truncate text-xs text-neutral-500">
                                                                  <span className="tabular-nums">
                                                                      {t("config.channels.modelCount", { count: channel.models.length })}
                                                                  </span>
                                                                  <span className="opacity-40">·</span>
                                                                  <span className="truncate font-mono text-[11px]" title={channel.baseUrl}>
                                                                      {host || t("config.channels.missingUrl")}
                                                                  </span>
                                                              </div>
                                                          </div>
                                                      </div>
                                                      <div className="flex shrink-0 items-center gap-1.5">
                                                          <SurfaceButton
                                                              size="sm"
                                                              onClick={() => {
                                                                  setNewChannelDraft(null);
                                                                  setEditingChannelKey(channelKeyOf(channel));
                                                              }}
                                                          >
                                                              <Pencil className="size-3.5" />
                                                              <span>{t("common.edit")}</span>
                                                          </SurfaceButton>
                                                          <Popconfirm
                                                              title={t("config.channels.deleteTitle", {
                                                                  name: channel.name || t("config.channels.unnamed"),
                                                              })}
                                                              description={
                                                                  isSynced
                                                                      ? t("config.channels.deleteDescriptionServer")
                                                                      : t("config.channels.deleteDescriptionLocal")
                                                              }
                                                              okText={t("common.delete")}
                                                              cancelText={t("common.cancel")}
                                                              okButtonProps={{ danger: true }}
                                                              onConfirm={() => void removeChannel(channel)}
                                                          >
                                                              <SurfaceButton size="icon-sm" variant="ghost" aria-label={t("common.delete")}>
                                                                  <Trash2 className="size-3.5 text-red-500" />
                                                              </SurfaceButton>
                                                          </Popconfirm>
                                                      </div>
                                                  </div>
                                              );
                                          })}
                                      </div>
                                  ) : (
                                      <div
                                          className="rounded-[10px] p-4 sm:p-5"
                                          style={{
                                              border: isDark ? "1px dashed rgba(255, 255, 255, 0.14)" : "1px dashed rgba(0, 0, 0, 0.14)",
                                          }}
                                      >
                                          <div className="mb-3.5 text-center">
                                              <div className="text-sm font-semibold">暂未配置模型渠道</div>
                                              <div className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
                                                  只需 3 步接入你的 API Key，即可解锁画布、成片工坊与智能工具
                                              </div>
                                          </div>
                                          <ModelSetupSteps onAdd={addChannel} />
                                      </div>
                                  )}
                              </div>
                          </div>
                      ),
                  },
              ] satisfies { key: ConfigTabKey; label: string; children: ReactNode }[])
            : []),
        ...(false
            ? ([
                  {
                      key: "my-channels",
                      label: t("config.tabs.myChannels"),
                      children: (
                          <div className="space-y-3">
                              <div className="flex items-center justify-between gap-3">
                                  <div className="flex items-center gap-2">
                                      <span className="text-xs font-semibold tracking-wide text-neutral-500 dark:text-neutral-400">
                                          {t("config.tabs.myChannels")}
                                      </span>
                                      <CountBadge count={personalChannels.length} />
                                  </div>
                                  <SurfaceButton
                                      variant="primary"
                                      size="sm"
                                      onClick={() => setPersonalDraft(createPersonalChannelDraft())}
                                  >
                                      <Plus className="size-3.5" />
                                      <span>{t("config.myChannels.add")}</span>
                                  </SurfaceButton>
                              </div>
                              <div className="space-y-2">
                                  {personalChannels.map((record) => {
                                      const models = record.models || [];
                                      const isReady = Boolean(record.base_url?.trim() && record.api_key?.trim() && models.length > 0);
                                      const capSummary = (["image", "video", "llm", "audio"] as const)
                                          .map((cap) => ({
                                              cap,
                                              count: models.filter((m) => (m.caps || []).includes(cap)).length,
                                          }))
                                          .filter((item) => item.count > 0)
                                          .map((item) => {
                                              const label = item.cap === "llm" ? "文本" : t(`config.channelEditor.capabilities.${item.cap}`);
                                              return `${label} ${item.count}`;
                                          })
                                          .join(" · ");
                                      return (
                                          <div
                                              key={record.id}
                                              className="flex flex-wrap items-center justify-between gap-2.5 rounded-[10px] px-3 py-2.5 sm:flex-nowrap sm:gap-3 sm:px-4 sm:py-3"
                                              style={itemCardStyle}
                                          >
                                              <div className="flex min-w-0 flex-1 items-center gap-2.5 sm:gap-3">
                                                  <div className="grid size-8 shrink-0 place-items-center rounded-[7px]" style={pillStyle}>
                                                      <Server className="size-4" />
                                                  </div>
                                                  <div className="min-w-0 flex-1">
                                                      <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                                                          <span
                                                              className="size-1.5 shrink-0 rounded-full"
                                                              style={{
                                                                  backgroundColor: isReady
                                                                      ? isDark ? "#4ade80" : "#16a34a"
                                                                      : isDark ? "#fbbf24" : "#d97706",
                                                              }}
                                                          />
                                                          <span className="truncate text-sm font-semibold">
                                                              {record.name || t("config.channels.unnamed")}
                                                          </span>
                                                          <span className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-medium" style={pillStyle}>
                                                              OpenAI
                                                          </span>
                                                          <span className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-medium" style={pillStyle}>
                                                              仅本人
                                                          </span>
                                                      </div>
                                                      <div className="mt-1 flex flex-wrap items-center gap-1.5 truncate text-xs text-neutral-500">
                                                          <span className="tabular-nums">
                                                              {t("config.channels.modelCount", { count: models.length })}
                                                          </span>
                                                          {capSummary ? (
                                                              <>
                                                                  <span className="opacity-40">·</span>
                                                                  <span>{capSummary}</span>
                                                              </>
                                                          ) : null}
                                                          <span className="opacity-40">·</span>
                                                          <span className="truncate font-mono text-[11px]" title={record.base_url}>
                                                              {formatHostDisplay(record.base_url) || t("config.channels.missingUrl")}
                                                          </span>
                                                      </div>
                                                  </div>
                                              </div>
                                              <div className="flex shrink-0 items-center gap-1.5">
                                                  <SurfaceButton
                                                      size="sm"
                                                      onClick={() => setPersonalDraft(fromPersonalRecord(record))}
                                                  >
                                                      <Pencil className="size-3.5" />
                                                      <span>{t("common.edit")}</span>
                                                  </SurfaceButton>
                                                  <Popconfirm
                                                      title={t("config.myChannels.deleteTitle", {
                                                          name: record.name || t("config.channels.unnamed"),
                                                      })}
                                                      description={t("config.myChannels.deleteDescription")}
                                                      okText={t("common.delete")}
                                                      cancelText={t("common.cancel")}
                                                      okButtonProps={{ danger: true }}
                                                      onConfirm={() => void removePersonalChannel(record)}
                                                  >
                                                      <SurfaceButton size="icon-sm" variant="ghost" aria-label={t("common.delete")}>
                                                          <Trash2 className="size-3.5 text-red-500" />
                                                      </SurfaceButton>
                                                  </Popconfirm>
                                              </div>
                                          </div>
                                      );
                                  })}
                                  {!personalChannels.length ? (
                                      <div
                                          className="rounded-[10px] px-4 py-10 text-center text-xs text-neutral-400"
                                          style={{
                                              border: isDark ? "1px dashed rgba(255, 255, 255, 0.12)" : "1px dashed rgba(0, 0, 0, 0.12)",
                                          }}
                                      >
                                          {t("config.myChannels.empty")}
                                      </div>
                                  ) : null}
                              </div>
                          </div>
                      ),
                  },
              ] satisfies { key: string; label: string; children: ReactNode }[])
            : []),
        {
            key: "preferences",
            label: t("config.tabs.preferences"),
            children: (
                <Form layout="vertical" requiredMark={false} className="divide-y" style={{ borderColor: isDark ? "rgba(255,255,255,0.07)" : "rgba(0,0,0,0.07)" }}>
                    {/* 1. 默认模型 */}
                    <section className="pb-5" style={{ borderColor: isDark ? "rgba(255,255,255,0.07)" : "rgba(0,0,0,0.07)" }}>
                        <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                                <span className="text-[13px] font-semibold">{t("config.preferences.defaultModels")}</span>
                                {canEditPreferences && hasUnpublishedTeamChanges ? (
                                    <span
                                        className="inline-flex items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[11px] font-medium"
                                        style={{
                                            backgroundColor: isDark ? "rgba(251, 191, 36, 0.14)" : "rgba(217, 119, 6, 0.10)",
                                            color: isDark ? "#fbbf24" : "#b45309",
                                        }}
                                    >
                                        <span className="size-1.5 rounded-full bg-current" />
                                        有未发布改动
                                    </span>
                                ) : null}
                            </div>
                            {isAdmin ? (
                                <SurfaceButton
                                    variant={hasUnpublishedTeamChanges ? "primary" : "secondary"}
                                    size="sm"
                                    disabled={publishingDefaults}
                                    onClick={() => void publishTeamDefaults()}
                                >
                                    <Upload className="size-3.5" />
                                    <span>{publishingDefaults ? "发布中..." : t("config.teamDefaults.publish")}</span>
                                </SurfaceButton>
                            ) : null}
                        </div>

                        <div className="grid gap-3.5 md:grid-cols-2 xl:grid-cols-4">
                            {modelGroups.map((group) => (
                                <Form.Item key={group.modelKey} label={t(group.labelKey)} className="!mb-0">
                                    <ModelPicker
                                        config={config}
                                        value={config[group.modelKey]}
                                        onChange={(model) => {
                                            updateConfig(group.modelKey, model);
                                            if (!isAdmin) {
                                                markUserDefaultModelOverride(me?.id, group.modelKey);
                                            }
                                        }}
                                        capability={group.capability}
                                        fullWidth
                                        modelScope={isAdmin ? "builtin" : undefined}
                                    />
                                </Form.Item>
                            ))}
                        </div>
                    </section>

                    {/* 2. 常规 */}
                    <section className="grid gap-x-10 gap-y-3 py-5 md:grid-cols-2" style={{ borderColor: isDark ? "rgba(255,255,255,0.07)" : "rgba(0,0,0,0.07)" }}>
                        <div className="flex items-center justify-between gap-4">
                            <span className="text-[13px] font-medium opacity-85">{t("config.preferences.canvasImageCount")}</span>
                            <InputNumber
                                size="small"
                                min={1}
                                max={8}
                                precision={0}
                                disabled={!canEditPreferences}
                                value={Number(config.canvasImageCount) || 1}
                                onChange={(v) => updateConfig("canvasImageCount", normalizeImageCount(String(v ?? 1)))}
                                style={{ width: 84 }}
                            />
                        </div>
                        <div className="flex items-center justify-between gap-4">
                            <span className="text-[13px] font-medium opacity-85">{t("config.preferences.bridgeMode")}</span>
                            <Switch
                                size="small"
                                checked={config.bridgeModeEnabled}
                                disabled={!canEditPreferences}
                                onChange={(checked) => updateConfig("bridgeModeEnabled", checked)}
                            />
                        </div>
                    </section>

                    {/* 3. 提示词（Qwen-Image 负面提示词仅管理员可见） */}
                    <section className={`grid gap-4 pt-5 ${isAdmin ? "md:grid-cols-2" : ""}`} style={{ borderColor: isDark ? "rgba(255,255,255,0.07)" : "rgba(0,0,0,0.07)" }}>
                        {isAdmin ? (
                            <Form.Item label={t("config.preferences.comfyAvoidPrompt")} className="!mb-0">
                                <Input.TextArea
                                    rows={3}
                                    disabled={!canEditPreferences}
                                    value={config.comfyAvoidPrompt}
                                    placeholder={t("config.preferences.comfyAvoidPromptPlaceholder")}
                                    onChange={(event) => updateConfig("comfyAvoidPrompt", event.target.value)}
                                />
                            </Form.Item>
                        ) : null}
                        <Form.Item label={t("config.preferences.systemPrompt")} className="!mb-0">
                            <Input.TextArea
                                rows={3}
                                disabled={!canEditPreferences}
                                value={config.systemPrompt}
                                placeholder={t("config.preferences.systemPromptPlaceholder")}
                                onChange={(event) => updateConfig("systemPrompt", event.target.value)}
                            />
                        </Form.Item>
                    </section>
                </Form>
            ),
        },
        {
            key: "prompt-sources",
            label: t("config.tabs.promptSources"),
            children: (
                <div className="space-y-4">
                    <div className="rounded-[10px] p-4" style={sectionCardStyle}>
                        <div className="flex items-center justify-between gap-3">
                            <div>
                                <div className="text-sm font-semibold">{t("prompts.hideSensitive")}</div>
                                <div className="mt-1 text-xs text-neutral-500">
                                    {t("prompts.hideSensitiveDescription")}
                                </div>
                            </div>
                            <PromptsHideSensitiveSwitch />
                        </div>
                    </div>
                    <ConfigPromptSources />
                </div>
            ),
        },
        {
            key: "local-storage",
            label: t("config.tabs.localStorage"),
            children: <ConfigLocalStorage active={activeTab === "local-storage"} />,
        },
        ...(false
            ? ([
                  {
                      key: "users",
                      label: t("config.tabs.users", { defaultValue: "用户管理" }),
                      children: <ConfigUsers />,
                  },
                  {
                      key: "credits",
                      label: t("config.tabs.credits", { defaultValue: "积分管理" }),
                      children: <CreditsAdminPanel />,
                  },
              ] satisfies { key: ConfigTabKey; label: string; children: ReactNode }[])
            : []),
    ];

    const currentTabPane = tabItems.find((item) => item.key === activeTab)?.children ?? tabItems[0]?.children;
    const showImportExport = activeTab === "channels" || activeTab === "preferences";

    return (
        <>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2.5 sm:gap-3">
                <SlidingTabs
                    scrollable
                    className="w-full sm:w-auto"
                    items={tabItems.map(({ key, label }) => ({ key, label }))}
                    value={activeTab}
                    onChange={(key) => setActiveTab(key as ConfigTabKey)}
                />
                {showImportExport ? (
                    <div className="flex shrink-0 items-center gap-2">
                        <SurfaceButton size="sm" onClick={() => configInputRef.current?.click()}>
                            <Upload className="size-3.5" />
                            <span>{t("config.import")}</span>
                        </SurfaceButton>
                        <SurfaceButton size="sm" onClick={exportAppConfig}>
                            <Download className="size-3.5" />
                            <span>{t("config.export")}</span>
                        </SurfaceButton>
                        <input
                            ref={configInputRef}
                            type="file"
                            accept="application/json,.json"
                            className="hidden"
                            onChange={(event) => event.target.files?.[0] && void loadConfigFile(event.target.files[0])}
                        />
                    </div>
                ) : null}
            </div>
            <div>{currentTabPane}</div>
            {showDoneButton ? (
                <div className="mt-5 flex justify-end">
                    <SurfaceButton variant="primary" onClick={finishConfig}>
                        {t("common.done")}
                    </SurfaceButton>
                </div>
            ) : null}
            <ChannelEditorDrawer
                open={Boolean(editingChannel)}
                channel={editingChannel}
                onSave={saveChannel}
                onClose={() => {
                    setEditingChannelKey("");
                    setNewChannelDraft(null);
                }}
            />
            <ChannelEditorDrawer
                open={Boolean(personalDraft)}
                channel={personalDraft}
                allowedApiFormats={["openai"]}
                onSave={(channel) => savePersonalChannel(channel)}
                onClose={() => setPersonalDraft(null)}
            />
        </>
    );
}

export function AppConfigModal() {
    const { t } = useTranslation();
    const isConfigOpen = useConfigStore((state) => state.isConfigOpen);
    const configTab = useConfigStore((state) => state.configTab);
    const setConfigDialogOpen = useConfigStore((state) => state.setConfigDialogOpen);
    return (
        <Modal
            title={<span className="text-[16px] font-semibold sm:text-[17px]">{t("config.title")}</span>}
            open={isConfigOpen}
            width="min(1000px, calc(100vw - 16px))"
            centered
            onCancel={() => setConfigDialogOpen(false)}
            styles={{ body: { maxHeight: "min(76dvh, 720px)", overflowY: "auto", paddingRight: 4 } }}
            footer={null}
        >
            <AppConfigPanel showDoneButton initialTab={configTab} />
        </Modal>
    );
}

function channelKeyOf(channel: Pick<ModelChannel, "id" | "baseUrl">) {
    return `${channel.id}|${normalizeBaseUrl(channel.baseUrl)}`;
}

function withChannels(config: AiConfig, channels: ModelChannel[]): AiConfig {
    const next: AiConfig = {
        ...config,
        channels,
        models: modelOptionsFromChannels(channels),
        baseUrl: channels[0]?.baseUrl || config.baseUrl,
        apiKey: channels[0]?.apiKey || config.apiKey,
        apiFormat: channels[0]?.apiFormat || config.apiFormat,
    };
    return {
        ...next,
        imageModel: pickDefaultModel(next, "image", config.imageModel),
        videoModel: pickDefaultModel(next, "video", config.videoModel),
        textModel: pickDefaultModel(next, "text", config.textModel),
        audioModel: pickDefaultModel(next, "audio", config.audioModel),
    };
}

function pickDefaultModel(config: AiConfig, capability: ModelCapability, current: string) {
    const options = selectableModelsByCapability(config, capability);
    const normalized = normalizeModelOptionValue(current, config.channels);
    return options.includes(normalized) ? normalized : options[0] || "";
}

function normalizeImageCount(value: string) {
    return String(Math.max(1, Math.min(8, Math.floor(Math.abs(Number(value)) || 1))));
}

function apiFormatLabel(apiFormat: ApiCallFormat, t: (key: string) => string) {
    if (apiFormat === "gemini") return "Gemini";
    if (apiFormat === "ark") return t("config.protocols.ark");
    return "OpenAI";
}
