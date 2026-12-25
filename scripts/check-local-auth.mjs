#!/usr/bin/env node
/**
 * Guard: account cloud is optional; no auth/sign-out/expiry path may force a
 * standalone login page. In-app sign-in/sign-up entries use AuthDialog over
 * the local workspace; the legacy /login and /sign-up routes remain only for
 * external/deep links and old invitations.
 *
 * Regression: sign-out and stale-token 401s used to navigate to /login, and
 * the user menu used to open /login instead of the in-place dialog.
 */
import { readFileSync } from 'node:fs'

const checks = [
    {
        file: 'packages/core/src/components/UserMenu.tsx',
        forbidden: [
            'window.location.href = "/login"',
            'window.location.assign("/login")',
            'window.location.href = loginUrl()',
        ],
    },
    {
        file: 'packages/core/src/components/mobile/MobileTabBar.tsx',
        forbidden: ['window.location.href = "/login"', 'window.location.assign("/login")'],
    },
    {
        file: 'packages/core/src/components/settings/components/MyAccount.tsx',
        forbidden: [
            "window.location.assign('/login')",
            'window.location.assign("/login")',
            'window.location.href = "/login?redirect="',
        ],
    },
    {
        file: 'packages/core/src/components/settings/components/Member.tsx',
        forbidden: ['window.location.assign("/login")', "window.location.assign('/login')"],
    },
    {
        file: 'packages/core/src/Layout.tsx',
        forbidden: ["navigator.go({ to: '/login' })", 'window.location.href = "/login"', 'window.location.assign("/login")'],
    },
    {
        file: 'packages/common/src/utils/session.ts',
        forbidden: ["window.location.href = '/login'", 'window.location.href = "/login"'],
    },
]

let failed = false
for (const check of checks) {
    const source = readFileSync(check.file, 'utf8')
    for (const needle of check.forbidden) {
        if (source.includes(needle)) {
            console.error(`local auth guard: ${check.file} still forces login via ${needle}`)
            failed = true
        }
    }
}

// In-app account entries must open the dialog, not a standalone page. The
// legacy auth routes stay for external/deep links and old invitations.
const app = readFileSync('packages/core/src/App.tsx', 'utf8')
const userMenu = readFileSync('packages/core/src/components/UserMenu.tsx', 'utf8')
const myAccount = readFileSync('packages/core/src/components/settings/components/MyAccount.tsx', 'utf8')
if (!app.includes("<Route path='/login' element={<Login />} />")) {
    console.error('local auth guard: legacy login fallback route disappeared')
    failed = true
}
if (!userMenu.includes('<AuthDialog') || !userMenu.includes('setAuthOpen(true)')) {
    console.error('local auth guard: user-menu sign-in does not open the in-place AuthDialog')
    failed = true
}
if (!myAccount.includes('<AuthDialog')) {
    console.error('local auth guard: account settings sign-in does not open the in-place AuthDialog')
    failed = true
}
const authDialog = readFileSync('packages/core/src/components/AuthDialog/index.tsx', 'utf8')
if (!authDialog.includes('<Login') || !authDialog.includes('<SignUpForm')) {
    console.error('local auth guard: AuthDialog does not host both sign-in and sign-up')
    failed = true
}

if (failed) process.exit(1)
console.log('local auth guard: ok (sign-out/401 stay local; cloud auth opens in place)')
