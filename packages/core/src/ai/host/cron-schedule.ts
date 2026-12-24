/**
 * Small cron calculator for local goals.
 *
 * Accepts standard 5-field cron (minute hour day-of-month month day-of-week)
 * and Spring/Quartz-style 6-field cron with leading seconds, which is what the
 * old server goal docs used (for example `0 0 9 ? * MON`). Day/month names,
 * lists, ranges, steps and `?` are supported. There is no external scheduler:
 * the goal store calls this when it creates a goal and after a successful
 * attempt.
 *
 * Time is the desktop's local wall clock. The old server used its own system
 * zone; a local goal should fire at the time the user sees on this machine.
 */

const MONTH_NAMES: Record<string, number> = {
    JAN: 1,
    FEB: 2,
    MAR: 3,
    APR: 4,
    MAY: 5,
    JUN: 6,
    JUL: 7,
    AUG: 8,
    SEP: 9,
    OCT: 10,
    NOV: 11,
    DEC: 12,
};

const DAY_NAMES: Record<string, number> = {
    SUN: 0,
    MON: 1,
    TUE: 2,
    WED: 3,
    THU: 4,
    FRI: 5,
    SAT: 6,
};

interface ParsedField {
    values: number[];
    wildcard: boolean;
}

interface CronFields {
    seconds: number[];
    minutes: number[];
    hours: number[];
    daysOfMonth: number[];
    months: number[];
    daysOfWeek: number[];
    domRestricted: boolean;
    dowRestricted: boolean;
}

function replaceNames(raw: string, names: Record<string, number>): string {
    const upper = raw.toUpperCase();
    const pattern = new RegExp(`\\b(${Object.keys(names).join("|")})\\b`, "g");
    return upper.replace(pattern, (name) => String(names[name]));
}

function parseValue(token: string, min: number, max: number, dayOfWeek: boolean): number {
    if (!/^\d+$/.test(token)) {
        throw new Error(`无效的 cron 值：${token}`);
    }
    let value = Number(token);
    if (dayOfWeek && value === 7) value = 0;
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new Error(`cron 值超出范围：${token}`);
    }
    return value;
}

function parseField(
    raw: string,
    min: number,
    max: number,
    options: { allowQuestion?: boolean; names?: Record<string, number>; dayOfWeek?: boolean } = {},
): ParsedField {
    let field = raw.trim();
    if (!field) throw new Error("cron 字段不能为空");
    const wildcardInput = field === "*" || field === "?";
    if (field.includes("?")) {
        if (field !== "?") throw new Error("cron 的 ? 只能单独使用");
        if (!options.allowQuestion) throw new Error("cron 的 ? 只能用在日/星期字段");
        field = "*";
    }
    if (options.names) field = replaceNames(field, options.names);
    const values = new Set<number>();
    for (const item of field.split(",")) {
        const part = item.trim();
        if (!part) throw new Error("cron 字段包含空项");
        const stepSplit = part.split("/");
        if (stepSplit.length > 2) throw new Error(`无效的 cron 步长：${part}`);
        const base = stepSplit[0];
        const step = stepSplit.length === 2 ? Number(stepSplit[1]) : 1;
        if (!Number.isInteger(step) || step <= 0) throw new Error(`无效的 cron 步长：${part}`);
        let start: number;
        let end: number;
        if (base === "*") {
            start = min;
            end = max;
        } else if (base.includes("-")) {
            const range = base.split("-");
            if (range.length !== 2) throw new Error(`无效的 cron 范围：${part}`);
            start = parseValue(range[0], min, max, Boolean(options.dayOfWeek));
            end = parseValue(range[1], min, max, Boolean(options.dayOfWeek));
            if (start > end) throw new Error(`cron 范围起点大于终点：${part}`);
        } else {
            start = parseValue(base, min, max, Boolean(options.dayOfWeek));
            end = stepSplit.length === 2 ? max : start;
        }
        for (let value = start; value <= end; value += step) {
            let normalized = value;
            if (options.dayOfWeek && normalized === 7) normalized = 0;
            values.add(normalized);
        }
    }
    if (values.size === 0) throw new Error("cron 字段没有有效值");
    return { values: [...values].sort((a, b) => a - b), wildcard: wildcardInput };
}

export function parseCronExpression(expression: string): CronFields {
    const fields = (expression ?? "").trim().split(/\s+/).filter(Boolean);
    if (fields.length !== 5 && fields.length !== 6) {
        throw new Error("cron 表达式必须有 5 或 6 个字段");
    }
    const [secondField, minuteField, hourField, domField, monthField, dowField] =
        fields.length === 5 ? ["0", ...fields] : fields;
    const seconds = parseField(secondField, 0, 59);
    const minutes = parseField(minuteField, 0, 59);
    const hours = parseField(hourField, 0, 23);
    const daysOfMonth = parseField(domField, 1, 31, { allowQuestion: true });
    const months = parseField(monthField, 1, 12, { names: MONTH_NAMES });
    const daysOfWeek = parseField(dowField, 0, 7, {
        allowQuestion: true,
        dayOfWeek: true,
        names: DAY_NAMES,
    });
    return {
        seconds: seconds.values,
        minutes: minutes.values,
        hours: hours.values,
        daysOfMonth: daysOfMonth.values,
        months: months.values,
        daysOfWeek: daysOfWeek.values,
        domRestricted: !daysOfMonth.wildcard,
        dowRestricted: !daysOfWeek.wildcard,
    };
}

/**
 * Next matching instant strictly after `after` (epoch millis), in local time.
 * Throws when the expression is invalid or has no occurrence within 8 years.
 */
export function nextCronOccurrence(expression: string, after: number): number {
    const fields = parseCronExpression(expression);
    const limit = after + 8 * 366 * 24 * 60 * 60 * 1000;
    let date = new Date(Math.floor(after / 1000) * 1000 + 1000);
    for (let steps = 0; steps < 500_000; steps += 1) {
        if (date.getTime() > limit) {
            throw new Error("cron 表达式在 8 年内没有下一次触发时间");
        }
        const month = date.getMonth() + 1;
        if (!fields.months.includes(month)) {
            const nextMonth = fields.months.find((item) => item > month) ?? fields.months[0];
            const year = nextMonth > month ? date.getFullYear() : date.getFullYear() + 1;
            date = new Date(year, nextMonth - 1, 1, 0, 0, 0, 0);
            continue;
        }
        const day = date.getDate();
        const weekday = date.getDay();
        const domMatch = fields.daysOfMonth.includes(day);
        const dowMatch = fields.daysOfWeek.includes(weekday);
        const dayMatches = fields.domRestricted && fields.dowRestricted
            ? domMatch || dowMatch
            : fields.domRestricted
              ? domMatch
              : fields.dowRestricted
                ? dowMatch
                : true;
        if (!dayMatches) {
            date = new Date(date.getFullYear(), date.getMonth(), day + 1, 0, 0, 0, 0);
            continue;
        }
        const hour = date.getHours();
        if (!fields.hours.includes(hour)) {
            const nextHour = fields.hours.find((item) => item >= hour);
            date = nextHour === undefined
                ? new Date(date.getFullYear(), date.getMonth(), day + 1, 0, 0, 0, 0)
                : new Date(date.getFullYear(), date.getMonth(), day, nextHour, 0, 0, 0);
            continue;
        }
        const minute = date.getMinutes();
        if (!fields.minutes.includes(minute)) {
            const nextMinute = fields.minutes.find((item) => item >= minute);
            date = nextMinute === undefined
                ? new Date(date.getFullYear(), date.getMonth(), day, hour + 1, 0, 0, 0)
                : new Date(date.getFullYear(), date.getMonth(), day, hour, nextMinute, 0, 0);
            continue;
        }
        const second = date.getSeconds();
        if (!fields.seconds.includes(second)) {
            const nextSecond = fields.seconds.find((item) => item >= second);
            date = nextSecond === undefined
                ? new Date(date.getFullYear(), date.getMonth(), day, hour, minute + 1, 0, 0)
                : new Date(date.getFullYear(), date.getMonth(), day, hour, minute, nextSecond, 0);
            continue;
        }
        return date.getTime();
    }
    throw new Error("cron 表达式计算超过上限");
}
