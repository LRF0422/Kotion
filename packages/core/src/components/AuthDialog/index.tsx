import { useTranslation } from "@kn/common";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@kn/ui";
import React, { useEffect, useState } from "react";
import { Login } from "../Login";
import { SignUpForm } from "../SignUp";

export type AuthDialogMode = "signin" | "signup";

export interface AuthDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    initialMode?: AuthDialogMode;
}

/**
 * Optional cloud account entry rendered over the local workspace.
 *
 * Signing in / signing up must not replace the local workspace with a
 * standalone auth page. Both forms reuse their page components in embedded
 * mode; success closes the dialog and reloads the current local route so the
 * Layout can fetch the optional cloud identity.
 */
export const AuthDialog: React.FC<AuthDialogProps> = ({
    open,
    onOpenChange,
    initialMode = "signin",
}) => {
    const { t } = useTranslation();
    const [mode, setMode] = useState<AuthDialogMode>(initialMode);

    useEffect(() => {
        if (open) setMode(initialMode);
    }, [open, initialMode]);

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="max-w-[420px] gap-0 overflow-hidden p-0">
                <DialogHeader className="sr-only">
                    <DialogTitle>
                        {mode === "signin" ? t("auth.login.title") : t("auth.signup.title")}
                    </DialogTitle>
                    <DialogDescription>
                        {mode === "signin" ? t("auth.login.subtitle") : t("auth.signup.subtitle")}
                    </DialogDescription>
                </DialogHeader>
                {mode === "signin" ? (
                    <Login
                        embedded
                        onSwitchToSignUp={() => setMode("signup")}
                        onSuccess={() => {
                            onOpenChange(false);
                            // Stay on the current local route; reloading only lets
                            // Layout pick up the optional cloud identity.
                            window.location.reload();
                        }}
                    />
                ) : (
                    <SignUpForm
                        embedded
                        onSwitchToSignIn={() => setMode("signin")}
                        onSuccess={() => setMode("signin")}
                    />
                )}
            </DialogContent>
        </Dialog>
    );
};
