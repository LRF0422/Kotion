/**
 * Pure-logic tests for the `sqlite.*` payload rules (plain Node, no Electron,
 * no native SQLite): mode defaults, bounds, parameter validation and the
 * tokenizer that keeps SQL from reaching files outside the opened database.
 *
 * Run: node apps/desktop/src/main/capabilities/sqlite-params.test.mjs
 */
import {
    SQLITE_DEFAULT_MAX_ROWS,
    SQLITE_MAX_BUSY_TIMEOUT_MS,
    SQLITE_MAX_RESULT_BYTES,
    assertSqliteSqlAllowed,
    normalizeSqliteExecOptions,
    normalizeSqliteOpenOptions,
    normalizeSqliteParams,
    normalizeSqliteQueryOptions,
} from './sqlite-params.mjs'

const results = []
const check = (name, condition, detail = '') => {
    results.push({ name, ok: Boolean(condition), detail })
    console.log(`${condition ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`)
}
const throws = (fn) => {
    try {
        fn()
        return ''
    } catch (error) {
        return error instanceof Error ? error.message : String(error)
    }
}

const defaults = normalizeSqliteOpenOptions({ path: '/tmp/data.db' })
check('open: file defaults to readonly', defaults.mode === 'readonly', JSON.stringify(defaults))
const memory = normalizeSqliteOpenOptions({ path: ':memory:' })
check('open: :memory: defaults to create', memory.mode === 'create', JSON.stringify(memory))
check(
    'open: busy timeout is clamped',
    normalizeSqliteOpenOptions({ path: ':memory:', busyTimeoutMs: 10 ** 9 }).busyTimeoutMs ===
        SQLITE_MAX_BUSY_TIMEOUT_MS,
)
check('open: rejects a non-string path', /non-empty string/.test(throws(() => normalizeSqliteOpenOptions({ path: 4 }))))
check('open: rejects an unknown mode', /must be/.test(throws(() => normalizeSqliteOpenOptions({ path: 'x', mode: 'admin' }))))

const queryDefaults = normalizeSqliteQueryOptions({ sessionId: 's1', sql: 'SELECT 1' })
check(
    'query: maxRows defaults',
    queryDefaults.maxRows === SQLITE_DEFAULT_MAX_ROWS && queryDefaults.params === undefined,
)
check(
    'query: maxRows is clamped',
    normalizeSqliteQueryOptions({ sessionId: 's1', sql: 'SELECT 1', maxRows: 10 ** 9 }).maxRows === 10000,
)
check(
    'query: rejects an empty statement',
    /non-empty/.test(throws(() => normalizeSqliteQueryOptions({ sessionId: 's1', sql: '   ' }))),
)
check(
    'query: positional parameters keep order',
    JSON.stringify(normalizeSqliteParams([1, 'a', null, 2])) === '[1,"a",null,2]',
)
check(
    'query: named parameters become an object',
    JSON.stringify(normalizeSqliteParams({ id: 3, name: 'x' })) === '{"id":3,"name":"x"}',
)
check('query: rejects NaN', /finite number/.test(throws(() => normalizeSqliteParams([Number.NaN]))))
check('query: rejects booleans', /must be null/.test(throws(() => normalizeSqliteParams([true]))))
check(
    'query: rejects a non-array/object parameter bag',
    /must be an array/.test(throws(() => normalizeSqliteParams('x'))),
)
check(
    'exec: requires a statement and a session id',
    /sessionId/.test(throws(() => normalizeSqliteExecOptions({ sql: 'SELECT 1' }))),
)
check('constants: result cap is exposed', SQLITE_MAX_RESULT_BYTES === 8 * 1024 * 1024)

// ---- SQL escape guard -----------------------------------------------------
const allowed = [
    'SELECT 1',
    "SELECT 'ATTACH DATABASE' AS text",
    '-- ATTACH DATABASE /tmp/x AS y\nSELECT 1',
    '/* VACUUM INTO /tmp/x */ SELECT 1',
    'SELECT attachment, detached FROM notes',
    'PRAGMA table_info(users)',
    'VACUUM',
    'BEGIN; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, \'x\'); COMMIT;',
    'WITH x AS (SELECT 1 AS n) SELECT n FROM x',
    'SELECT "name" FROM "attach_history"',
]
for (const sql of allowed) {
    const error = throws(() => assertSqliteSqlAllowed(sql))
    check(`guard: allows ${JSON.stringify(sql.slice(0, 44))}`, error === '', error)
}
const denied = [
    'ATTACH DATABASE \'/tmp/other.db\' AS other',
    'DETACH DATABASE other',
    'VACUUM INTO \'/tmp/copy.db\'',
    'VACUUM main INTO \'/tmp/copy.db\'',
    'SELECT load_extension(\'/tmp/evil\')',
    'SELECT "load_extension"(\'/tmp/evil\')',
    'PRAGMA temp_store_directory = \'/tmp\'',
    'PRAGMA main.writable_schema = ON',
    'SELECT "attach" FROM t',
]
for (const sql of denied) {
    const error = throws(() => assertSqliteSqlAllowed(sql))
    check(`guard: refuses ${JSON.stringify(sql.slice(0, 44))}`, /not allowed/.test(error), error)
}

const failed = results.filter((entry) => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length) {
    console.log('failed:\n' + failed.map((entry) => `  - ${entry.name}: ${entry.detail}`).join('\n'))
    process.exit(1)
}
