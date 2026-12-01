#!/usr/bin/env node
/**
 * Guard: the agent run loop must live on the client only.
 *
 * The refactor deleted `AgentLoop`, the supervisor's loop scheduling, the goal
 * and team dispatchers, and the server SSE transport. A future change that
 * reintroduces any of them would silently create a second executor — exactly
 * the failure mode this refactor exists to prevent — so fail the build here.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = process.cwd()
const SCAN_ROOTS = [
    'backend/knowledgecloud/knowledge-service/knowledge-agent-skills/src/main/java',
]
const FORBIDDEN = [
    { pattern: /\bAgentLoop\b/, why: 'the server run loop was deleted; runs execute on the client' },
    { pattern: /\bGoalDispatcher\b/, why: 'goal dispatch is a client tick (POST /goals/tick)' },
    { pattern: /\bTeamDispatcher\b/, why: 'team dispatch is a client tick (POST /teams/tick)' },
    { pattern: /\bstartLoop\s*\(/, why: 'the supervisor must not start a loop' },
    { pattern: /\bRunStreamer\b/, why: 'run events are local to the client; the SSE transport is gone' },
    {
        pattern: /@PostMapping\([^)]*\/resume/,
        why: 'resume was the server loop input channel; inputs use /runs/{id}/inputs',
        file: /EditorAgentController\.java$/,
    },
    { pattern: /setHost\(\s*"server"\s*\)/, why: 'every new run is host=client' },
]

function walk(dir, out) {
    for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        const stat = statSync(path)
        if (stat.isDirectory()) walk(path, out)
        else if (name.endsWith('.java')) out.push(path)
    }
}

function stripComments(source) {
    return source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '')
}

const files = []
for (const scanRoot of SCAN_ROOTS) walk(join(ROOT, scanRoot), files)

const violations = []
for (const file of files) {
    const source = stripComments(readFileSync(file, 'utf8'))
    for (const rule of FORBIDDEN) {
        if (rule.file && !rule.file.test(file)) continue
        if (rule.pattern.test(source)) {
            violations.push({ file: relative(ROOT, file), rule: rule.pattern.source, why: rule.why })
        }
    }
}

if (violations.length > 0) {
    console.error('\nAgent host guard failed: server-side loop code is back.\n')
    for (const violation of violations) {
        console.error('  ' + violation.file + '  [' + violation.rule + ']\n    ' + violation.why)
    }
    process.exit(1)
}

console.log('agent host guard: ok (' + files.length + ' Java files, no server loop / dispatcher / SSE / host=server)')
