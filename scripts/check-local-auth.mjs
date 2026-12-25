#!/usr/bin/env node
/**
 * Guard: account cloud is optional; no auth/sign-out/expiry path may force the
 * login page. The login route stays available only behind an explicit sign-in
 * action (UserMenu / MyAccount), because account/member/collaboration are
 * optional cloud modules.
 *
 * Regression: sign-out and stale-token 401s used to navigate to /login, so a
 * local-first user would land on the login page after leaving the cloud.
 */
import { readFileSync } from 'node:fs'

const checks = [
    {
        file: 'packages/core/src/components/UserMenu.tsx',
        forbidden: ['window.location.href = "/login"', 'window.location.assign("/login")'],
    },
    {
        file: 'packages/core/src/components/mobile/MobileTabBar.tsx',
        forbidden: ['window.location.href = "/login"', 'window.location.assign("/login")'],
    },
    {
        file: 'packages/core/src/components/settings/components/MyAccount.tsx',
        forbidden: ["window.location.assign('/login')", 'window.location.assign("/login")'],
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

// The explicit cloud sign-in entry and the optional login page must remain.
const app = readFileSync('packages/core/src/App.tsx', 'utf8')
const userMenu = readFileSync('packages/core/src/components/UserMenu.tsx', 'utf8')
if (!app.includes("<Route path='/login' element={<Login />} />")) {
    console.error('local auth guard: optional cloud login route disappeared')
    failed = true
}
if (!userMenu.includes('window.location.href = loginUrl()')) {
    console.error('local auth guard: explicit cloud sign-in entry disappeared')
    failed = true
}

if (failed) process.exit(1)
console.log('local auth guard: ok (sign-out/401 stay local; cloud sign-in is explicit)')
