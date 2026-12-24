import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "@kn/common";
import { Button, Input, Label, toast } from "@kn/ui";
import { Plus, Trash2 } from "@kn/icon";
import {
    hasLocalAiKey,
    loadLocalAiConfig,
    localAiSecretsAvailable,
    saveLocalAiConfig,
    type LocalAiProtocol,
    type LocalAiProviderModel,
} from "../../../ai/local-ai-config";
import { SettingsPanel, SettingsSection } from "./primitives";

interface ProviderDraft {
    id: string;
    name: string;
    baseUrl: string;
    modelsText: string;
    protocol: LocalAiProtocol;
    apiKey: string;
    hasKey: boolean;
    clearKey: boolean;
    originalModels: LocalAiProviderModel[];
    originalHeaders?: Record<string, string>;
}

const splitModels = (value: string): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const part of value.split(/[,\n]/)) {
        const id = part.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
    }
    return out;
};

/**
 * 「AI 模型」设置：本地直连模型供应商所需的 provider + key + model 列表。
 *
 * API Key 写入桌面加密存储（storage.secret*），只有不可用时才退回本地 SQLite；
 * 面板不会回显已保存的 Key，留空保存表示沿用旧值。
 */
export const AIProviderSettings: React.FC = () => {
    const { t } = useTranslation();
    const [drafts, setDrafts] = useState<ProviderDraft[]>([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [secretsAvailable, setSecretsAvailable] = useState<boolean | undefined>(undefined);

    const reload = useCallback(async () => {
        const config = await loadLocalAiConfig();
        const next = await Promise.all(
            config.providers.map(async (provider) => ({
                id: provider.id,
                name: provider.name,
                baseUrl: provider.baseUrl,
                modelsText: provider.models.map((model) => model.id).join(", "),
                protocol: provider.protocol ?? "openai",
                apiKey: "",
                hasKey: await hasLocalAiKey(provider.id),
                clearKey: false,
                originalModels: provider.models,
                ...(provider.headers ? { originalHeaders: provider.headers } : {}),
            })),
        );
        setDrafts(next);
    }, []);

    useEffect(() => {
        let cancelled = false;
        void reload()
            .catch(() => {
                if (!cancelled) toast.error(t("settings.aiModels.loadFailed", "读取模型配置失败"));
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        void localAiSecretsAvailable().then((available) => {
            if (!cancelled) setSecretsAvailable(available);
        });
        return () => {
            cancelled = true;
        };
    }, [reload, t]);

    const patch = (id: string, change: Partial<ProviderDraft>) => {
        setDrafts((previous) => previous.map((draft) => (draft.id === id ? { ...draft, ...change } : draft)));
    };

    const addProvider = () => {
        setDrafts((previous) => [
            ...previous,
            {
                id: `provider-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                name: "",
                baseUrl: "",
                modelsText: "",
                protocol: "openai",
                apiKey: "",
                hasKey: false,
                clearKey: false,
                originalModels: [],
            },
        ]);
    };

    const save = async () => {
        setSaving(true);
        try {
            const providers = drafts.map((draft) => {
                const existing = new Map(draft.originalModels.map((model) => [model.id, model]));
                return {
                    id: draft.id,
                    name: draft.name.trim() || draft.id,
                    baseUrl: draft.baseUrl.trim(),
                    protocol: draft.protocol,
                    models: splitModels(draft.modelsText).map((id) => existing.get(id) ?? { id }),
                    ...(draft.originalHeaders ? { headers: draft.originalHeaders } : {}),
                };
            });
            const keys: Record<string, string | null | undefined> = {};
            for (const draft of drafts) {
                if (draft.clearKey) keys[draft.id] = null;
                else if (draft.apiKey.trim()) keys[draft.id] = draft.apiKey.trim();
            }
            await saveLocalAiConfig({ providers }, keys);
            await reload();
            toast.success(t("settings.aiModels.saved", "模型配置已保存"));
        } catch (error) {
            toast.error(
                t("settings.aiModels.saveFailed", "保存模型配置失败") +
                    (error instanceof Error ? `: ${error.message}` : ""),
            );
        } finally {
            setSaving(false);
        }
    };

    return (
        <SettingsPanel>
            <SettingsSection
                title={t("settings.aiModels.title", "AI 模型")}
                description={t(
                    "settings.aiModels.desc",
                    "直接连接模型厂商。支持 OpenAI 兼容接口（DeepSeek、OpenAI、Ollama 等）和 Anthropic Messages（Claude）。",
                )}
                action={
                    <div className="flex items-center gap-2">
                        <Button variant="outline" size="sm" onClick={addProvider}>
                            <Plus className="mr-1 h-3.5 w-3.5" />
                            {t("settings.aiModels.addProvider", "添加供应商")}
                        </Button>
                        <Button size="sm" disabled={saving || loading} onClick={() => void save()}>
                            {saving ? t("settings.aiModels.saving", "保存中…") : t("settings.aiModels.save", "保存")}
                        </Button>
                    </div>
                }
                bare
            >
                <div className="space-y-3">
                    {loading ? (
                        <p className="text-xs text-muted-foreground">{t("settings.aiModels.loading", "读取中…")}</p>
                    ) : drafts.length === 0 ? (
                        <p className="text-xs text-muted-foreground">
                            {t(
                                "settings.aiModels.empty",
                                "还没有配置模型供应商。添加一个供应商，填入 API Key 和模型 ID 后即可在本地直连模型。",
                            )}
                        </p>
                    ) : (
                        drafts.map((draft) => (
                            <SettingsSection
                                key={draft.id}
                                title={draft.name || draft.id}
                                action={
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        onClick={() =>
                                            setDrafts((previous) => previous.filter((item) => item.id !== draft.id))
                                        }
                                        aria-label={t("settings.aiModels.remove", "删除")}
                                    >
                                        <Trash2 className="h-3.5 w-3.5" />
                                    </Button>
                                }
                            >
                                <div className="space-y-3 p-4">
                                    <div className="grid gap-2 md:grid-cols-2">
                                        <div className="space-y-1">
                                            <Label htmlFor={`${draft.id}-name`}>
                                                {t("settings.aiModels.name", "名称")}
                                            </Label>
                                            <Input
                                                id={`${draft.id}-name`}
                                                value={draft.name}
                                                placeholder="DeepSeek"
                                                onChange={(event) => patch(draft.id, { name: event.target.value })}
                                            />
                                        </div>
                                        <div className="space-y-1">
                                            <Label htmlFor={`${draft.id}-base`}>
                                                {t("settings.aiModels.baseUrl", "接口地址")}
                                            </Label>
                                            <Input
                                                id={`${draft.id}-base`}
                                                value={draft.baseUrl}
                                                placeholder={
                                                    draft.protocol === "anthropic"
                                                        ? "https://api.anthropic.com"
                                                        : "https://api.deepseek.com/v1"
                                                }
                                                onChange={(event) => patch(draft.id, { baseUrl: event.target.value })}
                                            />
                                        </div>
                                    </div>
                                    <div className="space-y-1">
                                        <Label htmlFor={`${draft.id}-protocol`}>
                                            {t("settings.aiModels.protocol", "协议")}
                                        </Label>
                                        <select
                                            id={`${draft.id}-protocol`}
                                            className="h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm"
                                            value={draft.protocol}
                                            onChange={(event) =>
                                                patch(draft.id, {
                                                    protocol: event.target.value === "anthropic" ? "anthropic" : "openai",
                                                })
                                            }
                                        >
                                            <option value="openai">
                                                {t("settings.aiModels.protocolOpenAi", "OpenAI 兼容（/chat/completions）")}
                                            </option>
                                            <option value="anthropic">
                                                {t("settings.aiModels.protocolAnthropic", "Anthropic Messages（/v1/messages）")}
                                            </option>
                                        </select>
                                    </div>
                                    <div className="space-y-1">
                                        <Label htmlFor={`${draft.id}-key`}>
                                            {t("settings.aiModels.apiKey", "API Key")}
                                        </Label>
                                        <div className="flex items-center gap-2">
                                            <Input
                                                id={`${draft.id}-key`}
                                                type="password"
                                                autoComplete="new-password"
                                                value={draft.apiKey}
                                                placeholder={
                                                    draft.hasKey
                                                        ? t("settings.aiModels.keyPlaceholder", "已保存；输入新 Key 可替换")
                                                        : t("settings.aiModels.keyEmpty", "输入 API Key")
                                                }
                                                onChange={(event) =>
                                                    patch(draft.id, {
                                                        apiKey: event.target.value,
                                                        clearKey: false,
                                                    })
                                                }
                                            />
                                            {draft.hasKey && (
                                                <Button
                                                    variant="ghost"
                                                    size="sm"
                                                    onClick={() => patch(draft.id, { apiKey: "", clearKey: true })}
                                                >
                                                    {t("settings.aiModels.clearKey", "清除")}
                                                </Button>
                                            )}
                                        </div>
                                        <p className="text-xs text-muted-foreground">
                                            {draft.clearKey
                                                ? t("settings.aiModels.keyWillClear", "保存后将清除该 Key")
                                                : draft.hasKey
                                                  ? t("settings.aiModels.keyPresent", "已保存 API Key")
                                                  : t("settings.aiModels.keyMissing", "未配置 API Key")}
                                        </p>
                                    </div>
                                    <div className="space-y-1">
                                        <Label htmlFor={`${draft.id}-models`}>
                                            {t("settings.aiModels.models", "模型 ID（逗号分隔）")}
                                        </Label>
                                        <Input
                                            id={`${draft.id}-models`}
                                            value={draft.modelsText}
                                            placeholder={
                                                draft.protocol === "anthropic"
                                                    ? "claude-sonnet-4-5, claude-opus-4-1"
                                                    : "deepseek-chat, deepseek-reasoner"
                                            }
                                            onChange={(event) => patch(draft.id, { modelsText: event.target.value })}
                                        />
                                    </div>
                                </div>
                            </SettingsSection>
                        ))
                    )}
                    {secretsAvailable === false && (
                        <p className="text-xs text-muted-foreground">
                            {t(
                                "settings.aiModels.secretsUnavailable",
                                "系统钥匙串不可用，API Key 将以明文保存到本地数据库。",
                            )}
                        </p>
                    )}
                </div>
            </SettingsSection>
        </SettingsPanel>
    );
};

export default AIProviderSettings;
