import { useTranslation } from "@kn/common";
import { Cloud, FileText, Layers, Sparkles, Users } from "@kn/icon";
import React from "react";

type AuthMode = "signin" | "signup";

/** Brand mark shared by the dialog panel and the compact mobile header. */
export const KnowledgeMark: React.FC<{ className?: string }> = ({ className }) => (
    <span
        aria-hidden="true"
        className={`relative inline-flex shrink-0 items-center justify-center rounded-[10px] bg-[#635bff] text-white ${className ?? ""}`}
    >
        <Sparkles className="h-[52%] w-[52%]" strokeWidth={2.2} />
    </span>
);

/**
 * Flat preview of the workspace — pure decoration, not interactive.
 * Kept free of real copy so it never needs translating.
 */
const WorkspacePreview: React.FC<{ className?: string }> = ({ className }) => (
    <div aria-hidden="true" className={`relative ${className ?? ""}`}>
        <div className="overflow-hidden rounded-xl border border-white/10 bg-[#17171c]">
            <div className="flex items-center gap-1.5 border-b border-white/10 px-3.5 py-2.5">
                <span className="h-2 w-2 rounded-full bg-[#ff5f57]" />
                <span className="h-2 w-2 rounded-full bg-[#febc2e]" />
                <span className="h-2 w-2 rounded-full bg-[#28c840]" />
                <span className="ml-2 text-[10px] font-medium tracking-wide text-zinc-500">
                    Knowledge
                </span>
            </div>
            <div className="grid grid-cols-[74px_1fr]">
                <div className="space-y-2.5 border-r border-white/10 p-3">
                    <div className="h-1.5 w-8 rounded-full bg-white/15" />
                    <div className="h-1.5 w-12 rounded-full bg-[#6c63ff]" />
                    <div className="h-1.5 w-10 rounded-full bg-white/10" />
                    <div className="h-1.5 w-11 rounded-full bg-white/10" />
                    <div className="h-1.5 w-9 rounded-full bg-white/10" />
                </div>
                <div className="space-y-2.5 p-3.5">
                    <div className="flex items-center gap-2">
                        <div className="h-2 w-24 rounded-full bg-white/25" />
                        <span className="flex items-center gap-1 rounded-full bg-[#27214a] px-1.5 py-0.5 text-[8px] font-medium uppercase tracking-wider text-[#cfcaff]">
                            <Sparkles className="h-2 w-2" />
                            AI
                        </span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-white/[0.08]" />
                    <div className="h-1.5 w-11/12 rounded-full bg-white/[0.06]" />
                    <div className="h-1.5 w-4/5 rounded-full bg-white/[0.06]" />
                    <div className="flex gap-1.5 pt-1">
                        <div className="h-4 w-10 rounded-md border border-white/10 bg-[#1f1f27]" />
                        <div className="h-4 w-12 rounded-md border border-white/10 bg-[#1f1f27]" />
                    </div>
                </div>
            </div>
        </div>
        <div className="absolute -bottom-3 right-4 flex items-center gap-1.5 rounded-full border border-white/15 bg-[#1d1d26] px-2.5 py-1.5">
            <span className="flex h-4 w-4 items-center justify-center rounded-full bg-[#635bff]">
                <Sparkles className="h-2.5 w-2.5 text-white" />
            </span>
            <span className="text-[10px] font-medium text-zinc-200">AI</span>
        </div>
    </div>
);

/**
 * Left-hand brand panel shown inside the account dialog on desktop.
 * The standalone login / sign-up pages keep their own full-page panel.
 */
export const AuthBrandPanel: React.FC<{ mode: AuthMode }> = ({ mode }) => {
    const { t } = useTranslation();
    const scope = mode === "signin" ? "login" : "signup";

    const features =
        mode === "signin"
            ? [
                  { icon: Layers, text: t(`auth.${scope}.feature1`) },
                  { icon: Users, text: t(`auth.${scope}.feature2`) },
                  { icon: FileText, text: t(`auth.${scope}.feature3`) },
              ]
            : [
                  { icon: Layers, text: t(`auth.${scope}.feature1`) },
                  { icon: Cloud, text: t(`auth.${scope}.feature2`) },
                  { icon: Sparkles, text: t(`auth.${scope}.feature3`) },
              ];

    return (
        <aside className="relative hidden w-[400px] shrink-0 overflow-hidden border-r border-white/10 bg-[#111114] text-zinc-100 lg:flex lg:flex-col xl:w-[430px]">
            <div className="flex min-h-full flex-1 flex-col p-8 xl:p-10">
                <div className="flex items-center gap-2.5">
                    <KnowledgeMark className="h-9 w-9" />
                    <span className="text-[15px] font-semibold tracking-tight">Knowledge</span>
                </div>

                <div className="mt-9">
                    <h2 className="text-[30px] font-semibold leading-[1.18] tracking-tight xl:text-[34px]">
                        <span className="block text-white">{t(`auth.${scope}.heroLine1`)}</span>
                        <span className="block text-[#b9b4ff]">{t(`auth.${scope}.heroLine2`)}</span>
                    </h2>
                    <p className="mt-4 max-w-[330px] text-[13px] leading-relaxed text-zinc-400">
                        {t(`auth.${scope}.heroSubtitle`)}
                    </p>

                    <ul className="mt-6 space-y-3">
                        {features.map(({ icon: Icon, text }) => (
                            <li key={text} className="flex items-center gap-3 text-[13px] leading-snug text-zinc-200">
                                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-[#1a1a21] text-[#b9b4ff]">
                                    <Icon className="h-3.5 w-3.5" />
                                </span>
                                <span>{text}</span>
                            </li>
                        ))}
                    </ul>
                </div>

                <WorkspacePreview className="mt-8" />

                <div className="mt-auto pt-6 text-[11px] text-zinc-500">
                    © {new Date().getFullYear()} Knowledge Repo
                </div>
            </div>
        </aside>
    );
};

/** Compact brand header shown above the form when the dialog is single-column. */
export const AuthDialogMobileBrand: React.FC = () => (
    <div className="flex flex-col items-center gap-2.5 px-6 pt-8 lg:hidden">
        <KnowledgeMark className="h-11 w-11 rounded-[13px]" />
        <span className="text-lg font-semibold tracking-tight text-foreground">Knowledge</span>
    </div>
);
