import React, { useEffect, useState } from "react";
import { useOptionalService, useTranslation, type LocalStoreInfo } from "@kn/common";
import { Badge } from "@kn/ui";
import { CloudOff, Database } from "@kn/icon";
import { SettingsPanel, SettingsSection, SettingsRow } from "./primitives";

/**
 * 「本地数据」设置面板。
 *
 * 桌面端的数据以本机 SQLite 为唯一权威：不登录、不联网也能完整使用，本地数据不向云端
 * 同步。这里只展示本地库的状态（引擎、路径、各表行数），不再提供任何同步开关。
 */
export const LocalData: React.FC = () => {
    const { t } = useTranslation();
    const desktop = useOptionalService("desktop");
    const store = desktop?.spacePage;
    const [info, setInfo] = useState<LocalStoreInfo | undefined>(undefined);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        if (!store) return;
        let cancelled = false;
        store
            .info()
            .then((next) => {
                if (!cancelled) setInfo(next);
            })
            .catch(() => {
                if (!cancelled) setFailed(true);
            });
        return () => {
            cancelled = true;
        };
    }, [store]);

    if (!store) {
        return (
            <SettingsPanel>
                <SettingsSection title={t("settings.localData.title")} description={t("settings.localData.desc")}>
                    <SettingsRow
                        icon={<CloudOff />}
                        label={t("settings.localData.unavailable")}
                        description={t("settings.localData.unavailableHint")}
                    />
                </SettingsSection>
            </SettingsPanel>
        );
    }

    return (
        <SettingsPanel>
            <SettingsSection title={t("settings.localData.title")} description={t("settings.localData.desc")}>
                <SettingsRow
                    icon={<Database />}
                    label={t("settings.localData.engine")}
                    description={
                        info
                            ? [
                                  info.engine,
                                  info.durable ? t("settings.localData.durable") : t("settings.localData.notDurable"),
                                  info.location ?? "",
                              ]
                                  .filter(Boolean)
                                  .join(" · ")
                            : failed
                              ? t("settings.localData.unavailableHint")
                              : t("settings.localData.loading")
                    }
                    control={
                        info ? (
                            <Badge variant="secondary">{t("settings.localData.localOnly")}</Badge>
                        ) : null
                    }
                />
                <SettingsRow
                    label={t("settings.localData.counts")}
                    description={t("settings.localData.countsHint")}
                    control={
                        info ? (
                            <span className="font-mono text-xs text-muted-foreground">
                                {t("settings.localData.countsValue", {
                                    spaces: info.spaces,
                                    pages: info.pages,
                                    blocks: info.blocks,
                                    documents: info.documents,
                                })}
                            </span>
                        ) : null
                    }
                />
            </SettingsSection>
        </SettingsPanel>
    );
};

export default LocalData;
