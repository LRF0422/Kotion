import { KPlugin, PluginConfig } from "@kn/common"
import { Palette } from "@kn/icon"
import React from "react"
import { ThemeSettings } from "./ThemeSettings"
import { themeTools } from "./tools"
import { themeColorSkill } from "./skill"
import { themeLocales } from "./locales"

class ThemePlugin extends KPlugin<PluginConfig> {}

export const theme = new ThemePlugin({
    name: "Theme",
    status: "ACTIVE",
    tools: themeTools,
    skills: [themeColorSkill],
    settings: {
        key: "theme-settings",
        label: "theme.title",
        description: "theme.settingsDescription",
        icon: React.createElement(Palette, { className: "h-4 w-4" }),
        component: ThemeSettings,
    },
    locales: themeLocales,
})
