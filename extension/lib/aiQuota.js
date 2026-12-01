// Multi-source AI Quota Collector & Parsers for Linux Island
// Collects and parses quota data for Google Antigravity, OpenAI Codex, and Claude Code.

let Gio = null;
let GLib = null;
if (typeof process === 'undefined') {
    try {
        Gio = (await import('gi://Gio')).default;
        GLib = (await import('gi://GLib')).default;
    } catch (_) {}
}

export function formatResetCountdown(resetsAtMs, nowMs = Date.now()) {
    if (!Number.isFinite(resetsAtMs) || resetsAtMs <= 0) {
        return '';
    }
    const diffMs = resetsAtMs - nowMs;
    if (diffMs <= 0) {
        return 'now';
    }
    if (diffMs < 3600000) {
        return `${Math.max(1, Math.floor(diffMs / 60000))}m`;
    }
    if (diffMs < 86400000) {
        const h = Math.floor(diffMs / 3600000);
        const m = Math.floor((diffMs % 3600000) / 60000);
        return `${h}h ${m}m`;
    }
    const d = Math.floor(diffMs / 86400000);
    const h = Math.floor((diffMs % 86400000) / 3600000);
    return `${d}d ${h}h`;
}

export function normalizeWindowLabel(rawLabel, durationMs) {
    if (typeof durationMs === 'number' && durationMs > 0) {
        if (durationMs === 18000000 || durationMs === 300 * 60 * 1000) return '5h';
        if (durationMs === 604800000 || durationMs === 10080 * 60 * 1000) return '7d';
        if (durationMs === 2592000000 || durationMs === 30 * 86400 * 1000) return '30d';
    }
    const s = String(rawLabel || '').trim().toLowerCase();
    if (s.includes('argon')) return 'Argon 7d';
    if (s.includes('weekly') || s.includes('7d') || s === '10080m') return '7d';
    if (s.includes('5h') || s.includes('5 hour') || s.includes('flash') || s.includes('sonnet') || s.includes('opus') || s.includes('300m')) return '5h';
    if (s.includes('30d') || s.includes('30 day') || s.includes('month') || s.includes('session')) return '30d';
    return String(rawLabel || '').trim() || 'Quota';
}

function clamp(min, max, val) {
    return Math.max(min, Math.min(max, val));
}

// Antigravity failure codes → card text. Kept in step with
// island-ui/ai_quota_provider.cpp and the Python helper's error codes.
export const ANTIGRAVITY_ERROR_TEXT = {
    oauth_config_missing: ['Setup needed', 'Set up Antigravity quota sync'],
    oauth_client_invalid: ['Setup invalid', 'Check Antigravity OAuth setup'],
    reauth_required: ['Sign in again', 'Check OAuth setup or sign in again'],
    token_expired: ['Sign in again', 'Check OAuth setup or sign in again'],
    keyring_locked: ['Keyring locked', 'Unlock keyring to sync'],
    keyring_unavailable: ['Unavailable', 'Credential service unavailable'],
    forbidden: ['Access denied', 'Quota access denied'],
    rate_limited: ['Rate limited', 'Too many requests · retry later'],
    network: ['Unreachable', 'Network error · retrying'],
    service_unavailable: ['Unavailable', 'Quota service unavailable'],
    invalid_response: ['Unavailable', 'Quota response unavailable'],
};

// Terminal failures must stay visible; old quota must never hide them.
export const ANTIGRAVITY_TERMINAL_ERRORS = new Set([
    'oauth_config_missing', 'oauth_client_invalid', 'reauth_required', 'token_expired',
    'keyring_locked', 'keyring_unavailable', 'forbidden', 'invalid_response',
]);

export const ANTIGRAVITY_TRANSIENT_ERRORS = new Set([
    'network', 'rate_limited', 'service_unavailable',
]);

export function describeAntigravityError(code) {
    const known = ANTIGRAVITY_ERROR_TEXT[code];
    if (known) return { primaryText: known[0], detailText: known[1] };
    return { primaryText: 'Offline', detailText: 'No active session' };
}

function parseLimitItem(limit, nowMs) {
    if (!limit || typeof limit !== 'object') return null;
    const id = String(limit.id || '');
    const label = String(limit.label || '');
    const win = limit.window || {};
    const amt = limit.amount || {};

    let windowLabel = normalizeWindowLabel(win.label || win.id, win.durationMs);
    if (id.toLowerCase().includes('argon')) {
        windowLabel = 'Argon 7d';
    }

    let remainingFraction = null;
    if (typeof amt.remainingFraction === 'number' && Number.isFinite(amt.remainingFraction)) {
        remainingFraction = amt.remainingFraction;
    } else if (typeof amt.usedFraction === 'number' && Number.isFinite(amt.usedFraction)) {
        remainingFraction = 1.0 - amt.usedFraction;
    } else if (typeof amt.remaining === 'number' && typeof amt.limit === 'number' && amt.limit > 0) {
        remainingFraction = amt.remaining / amt.limit;
    } else if (typeof amt.used === 'number' && typeof amt.limit === 'number' && amt.limit > 0) {
        remainingFraction = 1.0 - (amt.used / amt.limit);
    } else if (typeof amt.remaining === 'number' && amt.unit === 'percent') {
        remainingFraction = amt.remaining / 100.0;
    }

    const rf = (remainingFraction !== null) ? clamp(0, 1, remainingFraction) : 1.0;
    const remainingPercent = Math.round(rf * 100);
    const usedPercent = 100 - remainingPercent;
    const resetsAt = (typeof win.resetsAt === 'number' && win.resetsAt > 0) ? win.resetsAt : null;
    const resetText = formatResetCountdown(resetsAt, nowMs);

    return {
        id,
        label,
        window: windowLabel,
        durationMs: win.durationMs || 0,
        remainingPercent,
        usedPercent,
        resetsAt,
        resetText,
    };
}

/**
 * OMP quota reports carry no fetch time, so `cacheOnly` rows are undated cache
 * data and must never enter a snapshot: they would otherwise override a
 * verified live reading or outlive the cache window.
 */
function isUndatedAntigravityReport(entry) {
    if (!entry || typeof entry !== 'object') return false;
    const value = (entry.value && typeof entry.value === 'object') ? entry.value : entry;
    return value?.provider === 'google-antigravity' && value?.cacheOnly === true;
}

export function parseOmpUsageCache(cacheEntries, nowMs = Date.now()) {
    const result = {
        antigravity: { geminiLimits: [], sharedLimits: [] },
        codex: { limits: [] },
        claude: { limits: [] },
    };

    if (!Array.isArray(cacheEntries)) {
        return result;
    }

    for (const rawEntry of cacheEntries) {
        let entry = rawEntry;
        if (typeof entry === 'string') {
            try {
                entry = JSON.parse(entry);
            } catch (_) {
                continue;
            }
        }
        if (!entry || typeof entry !== 'object') continue;

        if (isUndatedAntigravityReport(entry)) continue;
        const val = (entry.value && typeof entry.value === 'object') ? entry.value : entry;
        const provider = String(val.provider || '');
        const limits = Array.isArray(val.limits) ? val.limits : [];

        if (provider === 'google-antigravity') {
            if (val.metadata?.email) {
                result.antigravity.email = val.metadata.email;
            }
            for (const lim of limits) {
                const parsed = parseLimitItem(lim, nowMs);
                if (!parsed) continue;
                if (parsed.id.toLowerCase().includes('gemini')) {
                    result.antigravity.geminiLimits.push(parsed);
                } else if (parsed.id.toLowerCase().includes('anthropic') || parsed.id.toLowerCase().includes('3p')) {
                    // Avoid duplicate window entries for shared limits (e.g. anthropic and openai shared weekly)
                    const exists = result.antigravity.sharedLimits.some(s => s.window === parsed.window);
                    if (!exists) {
                        result.antigravity.sharedLimits.push(parsed);
                    }
                }
            }
        } else if (provider === 'openai-codex') {
            for (const lim of limits) {
                const parsed = parseLimitItem(lim, nowMs);
                if (parsed) {
                    result.codex.limits.push(parsed);
                }
            }
        } else if (provider === 'anthropic' || provider === 'claude') {
            for (const lim of limits) {
                const parsed = parseLimitItem(lim, nowMs);
                if (parsed) {
                    result.claude.limits.push(parsed);
                }
            }
        }
    }

    return result;
}

export function parseCodexSessionJsonl(jsonlText, nowMs = Date.now()) {
    if (!jsonlText || typeof jsonlText !== 'string') return null;
    const lines = jsonlText.split('\n');

    for (let i = lines.length - 1; i >= 0; --i) {
        const line = lines[i].trim();
        if (!line || !line.includes('token_count') || !line.includes('rate_limits')) continue;

        try {
            const data = JSON.parse(line);
            const rateLimits = data?.payload?.rate_limits;
            if (!rateLimits) continue;

            const res = {};
            if (rateLimits.primary && typeof rateLimits.primary.used_percent === 'number') {
                const p = rateLimits.primary;
                const resetsAt = (typeof p.resets_at === 'number' && p.resets_at > 0) ? p.resets_at * 1000 : null;
                const isReset = Boolean(resetsAt && nowMs >= resetsAt);
                const usedPercent = isReset ? 0 : clamp(0, 100, Math.round(p.used_percent));
                const remainingPercent = 100 - usedPercent;
                const window = normalizeWindowLabel('', (p.window_minutes || 300) * 60 * 1000);
                res.primary = {
                    window,
                    remainingPercent,
                    usedPercent,
                    resetsAt: isReset ? null : resetsAt,
                    resetText: isReset ? '' : formatResetCountdown(resetsAt, nowMs),
                };
            }
            if (rateLimits.secondary && typeof rateLimits.secondary.used_percent === 'number') {
                const s = rateLimits.secondary;
                const resetsAt = (typeof s.resets_at === 'number' && s.resets_at > 0) ? s.resets_at * 1000 : null;
                const isReset = Boolean(resetsAt && nowMs >= resetsAt);
                const usedPercent = isReset ? 0 : clamp(0, 100, Math.round(s.used_percent));
                const remainingPercent = 100 - usedPercent;
                const window = normalizeWindowLabel('', (s.window_minutes || 10080) * 60 * 1000);
                res.secondary = {
                    window,
                    remainingPercent,
                    usedPercent,
                    resetsAt: isReset ? null : resetsAt,
                    resetText: isReset ? '' : formatResetCountdown(resetsAt, nowMs),
                };
            }

            if (res.primary || res.secondary) {
                return res;
            }
        } catch (_) {}
    }

    return null;
}

export function parseNineRouterUsage(nineRouterData, nowMs = Date.now()) {
    const res = { antigravity: [], codex: [], claude: [], antigravityEmail: null };
    if (!nineRouterData || typeof nineRouterData !== 'object') return res;

    res.antigravityEmail = nineRouterData.antigravity?.email || null;

    if (nineRouterData.antigravity && typeof nineRouterData.antigravity === 'object') {
        const quotas = nineRouterData.antigravity.quotas || nineRouterData.antigravity.limits || {};
        const quotaEntries = Array.isArray(quotas)
            ? quotas.map(q => [q.id || q.displayName, q])
            : Object.entries(quotas);

        for (const [key, q] of quotaEntries) {
            if (!q || typeof q !== 'object') continue;
            let remainingPercent = 100;
            if (typeof q.remainingPercentage === 'number') {
                remainingPercent = clamp(0, 100, Math.round(q.remainingPercentage));
            } else if (typeof q.remaining === 'number' && typeof q.total === 'number' && q.total > 0) {
                remainingPercent = clamp(0, 100, Math.round((q.remaining / q.total) * 100));
            } else if (typeof q.used === 'number' && typeof q.total === 'number' && q.total > 0) {
                remainingPercent = clamp(0, 100, Math.round((1 - (q.used / q.total)) * 100));
            }

            const usedPercent = 100 - remainingPercent;
            let resetsAt = null;
            if (typeof q.resetAt === 'number') {
                resetsAt = q.resetAt > 1e11 ? q.resetAt : q.resetAt * 1000;
            } else if (typeof q.resetAt === 'string') {
                const parsed = Date.parse(q.resetAt);
                if (!isNaN(parsed)) resetsAt = parsed;
            }

            const isReset = Boolean(resetsAt && nowMs >= resetsAt);
            const actualRemaining = isReset ? 100 : remainingPercent;
            const actualUsed = isReset ? 0 : usedPercent;
            const window = normalizeWindowLabel(q.displayName || key, q.durationMs);

            const isClaude = key.includes('claude') || (q.displayName && q.displayName.toLowerCase().includes('claude'));
            const targetList = isClaude ? res.claude : res.antigravity;

            targetList.push({
                id: key,
                label: q.displayName || key,
                window,
                remainingPercent: actualRemaining,
                usedPercent: actualUsed,
                resetsAt: isReset ? null : resetsAt,
                resetText: isReset ? '' : formatResetCountdown(resetsAt, nowMs),
            });
        }
    }

    if (nineRouterData.codex && typeof nineRouterData.codex === 'object') {
        const quotas = nineRouterData.codex.quotas || nineRouterData.codex.limits || {};
        const quotaEntries = Array.isArray(quotas)
            ? quotas.map(q => [q.id || q.displayName, q])
            : Object.entries(quotas);

        for (const [key, q] of quotaEntries) {
            if (!q || typeof q !== 'object') continue;
            let remainingPercent = 100;
            if (typeof q.remainingPercentage === 'number') {
                remainingPercent = clamp(0, 100, Math.round(q.remainingPercentage));
            } else if (typeof q.remaining === 'number' && typeof q.total === 'number' && q.total > 0) {
                remainingPercent = clamp(0, 100, Math.round((q.remaining / q.total) * 100));
            } else if (typeof q.used === 'number' && typeof q.total === 'number' && q.total > 0) {
                remainingPercent = clamp(0, 100, Math.round((1 - (q.used / q.total)) * 100));
            }

            const usedPercent = 100 - remainingPercent;
            let resetsAt = null;
            if (typeof q.resetAt === 'number') {
                resetsAt = q.resetAt > 1e11 ? q.resetAt : q.resetAt * 1000;
            } else if (typeof q.resetAt === 'string') {
                const parsed = Date.parse(q.resetAt);
                if (!isNaN(parsed)) resetsAt = parsed;
            }

            const isReset = Boolean(resetsAt && nowMs >= resetsAt);
            const actualRemaining = isReset ? 100 : remainingPercent;
            const actualUsed = isReset ? 0 : usedPercent;
            const window = normalizeWindowLabel(q.displayName || key, q.durationMs);

            res.codex.push({
                id: key,
                label: q.displayName || key,
                window,
                remainingPercent: actualRemaining,
                usedPercent: actualUsed,
                resetsAt: isReset ? null : resetsAt,
                resetText: isReset ? '' : formatResetCountdown(resetsAt, nowMs),
            });
        }
    }
    if (nineRouterData.claude && typeof nineRouterData.claude === 'object') {
        const quotas = nineRouterData.claude.quotas || nineRouterData.claude.limits || {};
        const quotaEntries = Array.isArray(quotas)
            ? quotas.map(q => [q.id || q.displayName, q])
            : Object.entries(quotas);

        for (const [key, q] of quotaEntries) {
            if (!q || typeof q !== 'object') continue;
            let remainingPercent = 100;
            if (typeof q.remainingPercentage === 'number') {
                remainingPercent = clamp(0, 100, Math.round(q.remainingPercentage));
            } else if (typeof q.remaining === 'number' && typeof q.total === 'number' && q.total > 0) {
                remainingPercent = clamp(0, 100, Math.round((q.remaining / q.total) * 100));
            } else if (typeof q.used === 'number' && typeof q.total === 'number' && q.total > 0) {
                remainingPercent = clamp(0, 100, Math.round((1 - (q.used / q.total)) * 100));
            }

            const usedPercent = 100 - remainingPercent;
            let resetsAt = null;
            if (typeof q.resetAt === 'number') {
                resetsAt = q.resetAt > 1e11 ? q.resetAt : q.resetAt * 1000;
            } else if (typeof q.resetAt === 'string') {
                const parsed = Date.parse(q.resetAt);
                if (!isNaN(parsed)) resetsAt = parsed;
            }

            const isReset = Boolean(resetsAt && nowMs >= resetsAt);
            const actualRemaining = isReset ? 100 : remainingPercent;
            const actualUsed = isReset ? 0 : usedPercent;
            const window = normalizeWindowLabel(q.displayName || key, q.durationMs);

            res.claude.push({
                id: key,
                label: q.displayName || key,
                window,
                remainingPercent: actualRemaining,
                usedPercent: actualUsed,
                resetsAt: isReset ? null : resetsAt,
                resetText: isReset ? '' : formatResetCountdown(resetsAt, nowMs),
            });
        }
    }

    return res;
}

function deduplicateWindows(windows) {
    const map = new Map();
    for (const w of windows) {
        if (!w || !w.window) continue;
        const existing = map.get(w.window);
        if (!existing || w.remainingPercent < existing.remainingPercent) {
            map.set(w.window, w);
        }
    }
    return Array.from(map.values());
}

function formatWindowSummary(w) {
    if (w.window === 'Argon 7d') {
        return `Arg ${w.remainingPercent}%`;
    }
    return `${w.window} ${w.remainingPercent}%`;
}

function findEarliestResetText(windows, nowMs) {
    let minReset = Infinity;
    for (const w of windows) {
        if (typeof w.resetsAt === 'number' && w.resetsAt > nowMs) {
            if (w.resetsAt < minReset) {
                minReset = w.resetsAt;
            }
        }
    }
    return Number.isFinite(minReset) ? formatResetCountdown(minReset, nowMs) : '';
}

export function buildAiQuotaSnapshot(rawSources = {}, nowMs = Date.now()) {
    let omp = { antigravity: { geminiLimits: [], sharedLimits: [] }, codex: { limits: [] }, claude: { limits: [] } };
    if (Array.isArray(rawSources.ompCache)) {
        omp = parseOmpUsageCache(rawSources.ompCache, nowMs);
    } else if (rawSources.ompCache && typeof rawSources.ompCache === 'object') {
        omp = rawSources.ompCache;
    }

    let codexSession = null;
    const codexRl = rawSources.deviceCodex || rawSources.codexRateLimits;
    if (typeof rawSources.codexJsonl === 'string') {
        codexSession = parseCodexSessionJsonl(rawSources.codexJsonl, nowMs);
    } else if (codexRl && typeof codexRl === 'object') {
        const rl = codexRl;
        codexSession = {};
        if (rl.primary && typeof rl.primary.used_percent === 'number') {
            const resetsAt = (typeof rl.primary.resets_at === 'number' && rl.primary.resets_at > 0)
                ? (rl.primary.resets_at > 1e11 ? rl.primary.resets_at : rl.primary.resets_at * 1000)
                : null;
            const isReset = Boolean(resetsAt && nowMs >= resetsAt);
            const usedPercent = isReset ? 0 : clamp(0, 100, Math.round(rl.primary.used_percent));
            codexSession.primary = {
                window: normalizeWindowLabel('', (rl.primary.window_minutes || 300) * 60 * 1000),
                remainingPercent: 100 - usedPercent,
                usedPercent,
                resetsAt: isReset ? null : resetsAt,
                resetText: isReset ? '' : formatResetCountdown(resetsAt, nowMs),
            };
        }
        if (rl.secondary && typeof rl.secondary.used_percent === 'number') {
            const resetsAt = (typeof rl.secondary.resets_at === 'number' && rl.secondary.resets_at > 0)
                ? (rl.secondary.resets_at > 1e11 ? rl.secondary.resets_at : rl.secondary.resets_at * 1000)
                : null;
            const isReset = Boolean(resetsAt && nowMs >= resetsAt);
            const usedPercent = isReset ? 0 : clamp(0, 100, Math.round(rl.secondary.used_percent));
            codexSession.secondary = {
                window: normalizeWindowLabel('', (rl.secondary.window_minutes || 10080) * 60 * 1000),
                remainingPercent: 100 - usedPercent,
                usedPercent,
                resetsAt: isReset ? null : resetsAt,
                resetText: isReset ? '' : formatResetCountdown(resetsAt, nowMs),
            };
        }
    }

    const nineRouter = rawSources.nineRouter ? parseNineRouterUsage(rawSources.nineRouter, nowMs) : null;

    // 1. Antigravity: strictly use the Google account on Antigravity.
    // A terminal authentication failure outranks any stale quota report: an old
    // OMP row must not paper over "sign in again".
    const agyError = rawSources.errors?.antigravity;
    const agyTerminal = ANTIGRAVITY_TERMINAL_ERRORS.has(agyError);
    const agWindowsRaw = agyTerminal ? [] : ((omp?.antigravity?.geminiLimits && omp.antigravity.geminiLimits.length > 0)
        ? [...omp.antigravity.geminiLimits]
        : [...(nineRouter?.antigravity || [])]);

    // Sort windows order: 5h, 7d, Argon 7d
    const agOrder = { '5h': 1, '7d': 2, 'Argon 7d': 3 };
    agWindowsRaw.sort((a, b) => (agOrder[a.window] || 99) - (agOrder[b.window] || 99));
    const agWindows = deduplicateWindows(agWindowsRaw);

    let antigravityState;
    if (agWindows.length > 0) {
        const remainingPercent = Math.min(...agWindows.map(w => w.remainingPercent));
        const usedPercent = 100 - remainingPercent;
        const earliestReset = findEarliestResetText(agWindows, nowMs);

        const winParts = agWindows.map(formatWindowSummary);
        if (earliestReset) {
            winParts.push(`↻ ${earliestReset}`);
        }
        const detailText = winParts.join(' · ');

        // Bottleneck and Argon summary
        const bottleneck = agWindows.reduce((min, cur) => cur.remainingPercent < min.remainingPercent ? cur : min, agWindows[0]);
        const argonWin = agWindows.find(w => w.window === 'Argon 7d');
        let altDetailText = `Gemini ${bottleneck.window}: ${bottleneck.remainingPercent}% left (${bottleneck.usedPercent}% used)`;
        if (argonWin && argonWin !== bottleneck) {
            altDetailText += ` · Argon 7d: ${argonWin.remainingPercent}%`;
        }
        if (earliestReset) {
            altDetailText += ` · ↻ ${earliestReset}`;
        }
        const agEmail = omp?.antigravity?.email || nineRouter?.antigravityEmail;
        if (agEmail) {
            altDetailText += ` · ${agEmail}`;
        }

        antigravityState = {
            connected: true,
            remainingPercent,
            usedPercent,
            primaryText: `${remainingPercent}% left`,
            detailText,
            altDetailText,
            has5h: agWindows.some(w => w.window === '5h'),
            has7d: agWindows.some(w => w.window === '7d' || w.window === 'Argon 7d'),
            // Presentation label for the long window: a monthly period must
            // read 30d, never 7d.
            weeklyWindow: agWindows.find(w => w.window === '30d')?.window
                || (agWindows.some(w => w.window === '7d' || w.window === 'Argon 7d') ? '7d' : null),
            windows: agWindows,
        };
    } else {
        const text = describeAntigravityError(agyError);
        antigravityState = {
            connected: false,
            remainingPercent: 0,
            usedPercent: 0,
            primaryText: text.primaryText,
            detailText: text.detailText,
            altDetailText: text.detailText,
            error: agyError || null,
            has5h: false,
            has7d: false,
            windows: [],
        };
    }

    // 2. OpenAI Codex: strictly prioritize device's native Codex session
    const codexWindowsRaw = [];
    if (codexSession?.primary) codexWindowsRaw.push(codexSession.primary);
    if (codexSession?.secondary) codexWindowsRaw.push(codexSession.secondary);
    if (!rawSources.deviceCodex) {
        if (omp?.codex?.limits) {
            codexWindowsRaw.push(...omp.codex.limits);
        }
        if (nineRouter?.codex) {
            codexWindowsRaw.push(...nineRouter.codex);
        }
    }
    const codexOrder = { '5h': 1, '7d': 2, '30d': 3 };
    codexWindowsRaw.sort((a, b) => (codexOrder[a.window] || 99) - (codexOrder[b.window] || 99));
    const codexWindows = deduplicateWindows(codexWindowsRaw);

    let codexState;
    if (codexWindows.length > 0) {
        const remainingPercent = Math.min(...codexWindows.map(w => w.remainingPercent));
        const usedPercent = 100 - remainingPercent;
        const earliestReset = findEarliestResetText(codexWindows, nowMs);

        const winParts = codexWindows.map(formatWindowSummary);
        if (earliestReset) {
            winParts.push(`↻ ${earliestReset}`);
        }
        const detailText = winParts.join(' · ');

        const bottleneck = codexWindows.reduce((min, cur) => cur.remainingPercent < min.remainingPercent ? cur : min, codexWindows[0]);
        const otherWindows = codexWindows.filter(w => w !== bottleneck);
        let altDetailText = `${bottleneck.window}: ${bottleneck.remainingPercent}% left (${bottleneck.usedPercent}% used)`;
        if (otherWindows.length > 0) {
            altDetailText += ` · ${otherWindows[0].window}: ${otherWindows[0].remainingPercent}% left`;
        }
        if (codexRl?.email) {
            altDetailText += ` · ${codexRl.email}`;
        }
        codexState = {
            connected: true,
            remainingPercent,
            usedPercent,
            primaryText: `${remainingPercent}% left`,
            detailText,
            altDetailText,
            has5h: codexWindows.some(w => w.window === '5h'),
            has7d: codexWindows.some(w => w.window === '7d' || w.window === '30d'),
            weeklyWindow: codexWindows.find(w => w.window === '30d')?.window
                || (codexWindows.some(w => w.window === '7d') ? '7d' : null),
            windows: codexWindows,
        };
    } else {
        codexState = {
            connected: false,
            remainingPercent: 0,
            usedPercent: 0,
            primaryText: 'Offline',
            detailText: 'No active session',
            altDetailText: 'No active session',
            has5h: false,
            has7d: false,
            windows: [],
        };
    }

    // 3. Claude Code
    let claudeState;
    const standaloneClaude = [
        ...(omp?.claude?.limits || []),
        ...(nineRouter?.claude || []),
    ];
    if (rawSources.claudeQuota && Array.isArray(rawSources.claudeQuota)) {
        standaloneClaude.push(...rawSources.claudeQuota);
    }

    if (standaloneClaude.length > 0) {
        const windowOrder = { '5h': 1, '7d': 2, '30d': 3 };
        const claudeWindows = deduplicateWindows(standaloneClaude).sort((a, b) => (windowOrder[a.window] || 99) - (windowOrder[b.window] || 99));
        const remainingPercent = Math.min(...claudeWindows.map(w => w.remainingPercent));
        const usedPercent = 100 - remainingPercent;
        const earliestReset = findEarliestResetText(claudeWindows, nowMs);

        const winParts = claudeWindows.map(formatWindowSummary);
        if (earliestReset) {
            winParts.push(`↻ ${earliestReset}`);
        }
        const detailText = winParts.join(' · ');

        const bottleneck = claudeWindows.reduce((min, cur) => cur.remainingPercent < min.remainingPercent ? cur : min, claudeWindows[0]);
        let altDetailText = `Claude ${bottleneck.window}: ${bottleneck.remainingPercent}% left (${bottleneck.usedPercent}% used)`;
        if (earliestReset) {
            altDetailText += ` · ↻ ${earliestReset}`;
        }

        claudeState = {
            connected: true,
            remainingPercent,
            usedPercent,
            primaryText: `${remainingPercent}% left`,
            detailText,
            altDetailText,
            source: 'standalone',
            has5h: claudeWindows.some(w => w.window === '5h'),
            has7d: claudeWindows.some(w => w.window === '7d' || w.window === '30d'),
            weeklyWindow: claudeWindows.find(w => w.window === '30d')?.window
                || (claudeWindows.some(w => w.window === '7d') ? '7d' : null),
            windows: claudeWindows,
        };
    } else if (omp?.antigravity?.sharedLimits && omp.antigravity.sharedLimits.length > 0) {
        // Fallback: Antigravity Claude & GPT (shared) quota
        const windowOrder = { '5h': 1, '7d': 2, '30d': 3 };
        const sharedWindows = deduplicateWindows(omp.antigravity.sharedLimits).sort((a, b) => (windowOrder[a.window] || 99) - (windowOrder[b.window] || 99));
        const remainingPercent = Math.min(...sharedWindows.map(w => w.remainingPercent));
        const usedPercent = 100 - remainingPercent;
        const earliestReset = findEarliestResetText(sharedWindows, nowMs);

        const winParts = sharedWindows.map(formatWindowSummary);
        const detailPrefix = `${winParts.join(' · ')} (AGY)`;
        const detailText = earliestReset ? `${detailPrefix} · ↻ ${earliestReset}` : detailPrefix;

        let altDetailText = `Antigravity Claude (shared): ${remainingPercent}% left`;
        if (earliestReset) {
            altDetailText += ` · ↻ ${earliestReset}`;
        }

        claudeState = {
            connected: true,
            remainingPercent,
            usedPercent,
            primaryText: `${remainingPercent}% left`,
            detailText,
            altDetailText,
            source: 'antigravity-shared',
            has5h: sharedWindows.some(w => w.window === '5h'),
            has7d: sharedWindows.some(w => w.window === '7d' || w.window === '30d'),
            weeklyWindow: sharedWindows.find(w => w.window === '30d')?.window
                || (sharedWindows.some(w => w.window === '7d') ? '7d' : null),
            windows: sharedWindows,
        };
    } else if (rawSources.claudeLocal?.installed) {
        claudeState = {
            connected: true,
            remainingPercent: 100,
            usedPercent: 0,
            primaryText: 'Ready',
            detailText: 'Claude Code CLI installed · no active lock',
            altDetailText: 'Claude Code CLI installed',
            source: 'local-installed',
            has5h: false,
            has7d: false,
            windows: [],
        };
    } else {
        claudeState = {
            connected: false,
            remainingPercent: 0,
            usedPercent: 0,
            primaryText: 'Offline',
            detailText: 'No active session',
            altDetailText: 'No active session',
            source: 'none',
            has5h: false,
            has7d: false,
            windows: [],
        };
    }

    return {
        timestamp: nowMs,
        antigravity: antigravityState,
        codex: codexState,
        claude: claudeState,
    };
}

// The Python helper is the single probe implementation shared with the Qt
// collector (island-ui embeds the same file as a resource).
const PROBE_HELPER_PATH = (() => {
    try {
        if (!Gio?.File || typeof import.meta === 'undefined' || !import.meta.url) return null;
        // GJS has no URL global; Gio.File resolves the module URI and rejects
        // non-file schemes (its get_path() is null for them).
        const moduleFile = Gio.File.new_for_uri(import.meta.url);
        const parent = moduleFile.get_parent();
        const helper = parent?.get_child('ai_quota_probe.py');
        return helper?.get_path() || null;
    } catch (_) {}
    return null;
})();

/**
 * Overlay "still working" / "restored from cache" markers onto a snapshot.
 * A disconnected provider is only honestly offline once a probe has actually
 * completed; before that it is still being checked.
 */
export function applySnapshotStatus(snapshot, { checking = false, cached = false } = {}) {
    if (!snapshot) return snapshot;
    const result = { ...snapshot, checking: Boolean(checking), cached: Boolean(cached) };
    for (const key of ['antigravity', 'codex', 'claude']) {
        const provider = result[key];
        if (!provider) continue;
        if (!provider.connected && checking) {
            result[key] = {
                ...provider,
                checking: true,
                primaryText: 'Checking…',
                detailText: 'Checking…',
                altDetailText: 'Checking…',
            };
        } else if (provider.connected && cached) {
            result[key] = { ...provider, cached: true };
        }
    }
    return result;
}

export class AiQuotaCollector {
    constructor({ probeRunner, readFile, now = () => Date.now(), cachePath, cacheTtlMs = 30 * 60 * 1000,
        timeoutMs = 15000 } = {}) {
        this._probeRunner = probeRunner;
        this._readFile = readFile;
        this._now = now;
        this._cachePath = cachePath ?? defaultProbeCachePath();
        this._cacheTtlMs = cacheTtlMs;
        this._timeoutMs = timeoutMs;
        this._refreshing = false;
        this._callbacks = [];
        this._hasLiveData = false;
        this._fromCache = false;
        this._lastRaw = null;
        this._lastAgyAt = 0;

        const cached = this._readProbeCache();
        const fresh = cached && this._cacheTtlMs > 0
            && this._now() - (Number(cached.savedAt) || 0) <= this._cacheTtlMs;
        if (cached && fresh) {
            const agyFetchedAt = Number(cached.agyFetchedAt) || 0;
            const agyFresh = agyFetchedAt > 0
                && (this._cacheTtlMs <= 0 || this._now() - agyFetchedAt <= this._cacheTtlMs);
            const raw = agyFresh ? cached.raw : stripAntigravityCache(cached.raw);
            this._fromCache = true;
            this._lastRaw = raw;
            this._lastAgyAt = agyFresh ? agyFetchedAt : 0;
            this._lastSnapshot = applySnapshotStatus(
                buildAiQuotaSnapshot(raw, this._now()), { cached: true });
        } else {
            this._lastSnapshot = buildAiQuotaSnapshot({}, this._now());
        }
    }

    get lastSnapshot() {
        return this._lastSnapshot;
    }

    get isRefreshing() {
        return this._refreshing;
    }

    get hasData() {
        return this._hasLiveData || this._fromCache;
    }

    collect(onUpdated) {
        if (typeof this._probeRunner === 'function') {
            try {
                const res = this._probeRunner();
                if (res && typeof res === 'object') {
                    this._lastSnapshot = buildAiQuotaSnapshot(res, this._now());
                    this._hasLiveData = true;
                    this._fromCache = false;
                    return this._present();
                }
            } catch (_) {}
        }

        if (typeof this._readFile === 'function') {
            try {
                const res = this._readFile();
                if (res) {
                    const parsed = typeof res === 'string' ? JSON.parse(res) : res;
                    this._lastSnapshot = buildAiQuotaSnapshot(parsed, this._now());
                    this._hasLiveData = true;
                    this._fromCache = false;
                    return this._present();
                }
            } catch (_) {}
        }

        this.refreshAsync(onUpdated).catch(() => {});
        return this._present();
    }

    refreshAsync(onUpdated) {
        if (typeof onUpdated === 'function') {
            this._callbacks.push(onUpdated);
        }

        if (this._refreshing) return Promise.resolve(this._present());
        this._refreshing = true;

        if (typeof this._probeRunner === 'function') {
            return Promise.resolve()
                .then(() => this._probeRunner())
                .then(raw => {
                    const data = (raw && typeof raw === 'string') ? JSON.parse(raw) : (raw || {});
                    this._acceptProbeResult(data);
                })
                .catch(() => {})
                .then(() => {
                    this._refreshing = false;
                    return this._present();
                });
        }

        if (!Gio?.Subprocess) {
            this._refreshing = false;
            this._flushCallbacks(this._present());
            return Promise.resolve(this._present());
        }

        // Callback-driven on purpose: GJS modules that use top-level await never
        // drain promise continuations, so `await` on the subprocess callback
        // would leave the page on its initial snapshot forever.
        return new Promise(resolve => {
            if (!PROBE_HELPER_PATH) {
                this._refreshing = false;
                this._flushCallbacks(this._present());
                resolve(this._present());
                return;
            }
            const proc = new Gio.Subprocess({
                argv: ['python3', PROBE_HELPER_PATH],
                flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
            });
            proc.init(null);

            let settled = false;
            let timerId = null;
            const settle = () => {
                if (settled) return;
                settled = true;
                if (timerId !== null) {
                    try { GLib.source_remove(timerId); } catch (_) {}
                    timerId = null;
                }
                try {
                    if (proc.get_if_exited && !proc.get_if_exited()) {
                        proc.force_exit();
                    }
                } catch (_) {}
                this._refreshing = false;
                resolve(this._present());
            };

            if (GLib && this._timeoutMs > 0) {
                timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._timeoutMs, () => {
                    timerId = null;
                    try { proc.force_exit(); } catch (_) {}
                    settle();
                    return GLib.SOURCE_REMOVE;
                });
            }

            proc.communicate_utf8_async(null, null, (p, res) => {
                try {
                    const [ok, stdout] = p.communicate_utf8_finish(res);
                    if (ok && stdout) {
                        this._acceptProbeResult(JSON.parse(stdout));
                    }
                } catch (_) {}
                settle();
            });
        });
    }

    _present() {
        return applySnapshotStatus(this._lastSnapshot, {
            checking: this._refreshing && !this.hasData,
            cached: this._fromCache,
        });
    }

    _acceptProbeResult(raw) {
        // Undated OMP rows never reach a snapshot: they would override a
        // verified reading or outlive the cache window. Keep the payload
        // untouched when there is nothing to drop.
        let effectiveRaw = raw;
        let incoming = Array.isArray(raw?.ompCache) ? raw.ompCache : [];
        const dated = incoming.filter(e => !isUndatedAntigravityReport(e));
        if (dated.length !== incoming.length) {
            incoming = dated;
            effectiveRaw = { ...raw, ompCache: dated };
        }
        const isAgyEntry = e => {
            const v = (e && typeof e === 'object' && e.value && typeof e.value === 'object') ? e.value : e;
            return v?.provider === 'google-antigravity';
        };
        const hasLiveAgy = Array.isArray(incoming) && incoming.some(isAgyEntry);
        let preserved = false;
        if (hasLiveAgy) {
            this._lastAgyAt = this._now();
        } else if (ANTIGRAVITY_TRANSIENT_ERRORS.has(raw?.errors?.antigravity) && this._lastRaw?.ompCache
            && this._lastAgyAt > 0
            && (this._cacheTtlMs <= 0 || this._now() - this._lastAgyAt <= this._cacheTtlMs)) {
            // Only transient failures may fall back to the last verified
            // reading, and it keeps its real age: a failed probe never
            // refreshes it. Past the TTL the error is shown instead.
            const prevAgy = this._lastRaw.ompCache.filter(isAgyEntry);
            if (prevAgy.length > 0) {
                const nextErrors = { ...(raw.errors || {}) };
                delete nextErrors.antigravity;
                effectiveRaw = {
                    ...effectiveRaw,
                    ompCache: [...incoming, ...prevAgy],
                    errors: nextErrors,
                };
                preserved = true;
            }
        }
        this._lastRaw = effectiveRaw;
        this._lastSnapshot = buildAiQuotaSnapshot(effectiveRaw, this._now());
        if (preserved && this._lastSnapshot.antigravity?.connected) {
            this._lastSnapshot.antigravity = { ...this._lastSnapshot.antigravity, cached: true };
        }
        this._hasLiveData = true;
        this._fromCache = preserved;
        this._writeProbeCache(effectiveRaw);
        this._flushCallbacks(this._present());
    }

    _readProbeCache() {
        if (!this._cachePath || !GLib?.file_get_contents) return null;
        try {
            const [ok, bytes] = GLib.file_get_contents(this._cachePath);
            if (!ok || !bytes) return null;
            const text = new TextDecoder().decode(bytes);
            const parsed = JSON.parse(text);
            if (!parsed || typeof parsed !== 'object' || !parsed.raw) return null;
            // TTL is enforced by the constructor so every cache source obeys it.
            return {
                raw: parsed.raw,
                savedAt: Number(parsed.savedAt) || 0,
                agyFetchedAt: Number(parsed.agyFetchedAt) || 0,
            };
        } catch (_) {
            return null;
        }
    }

    _writeProbeCache(raw) {
        if (!this._cachePath || !GLib?.file_set_contents_full) return;
        try {
            const dir = GLib.path_get_dirname(this._cachePath);
            GLib.mkdir_with_parents(dir, 0o700);
            const payload = JSON.stringify({
                savedAt: this._now(),
                agyFetchedAt: this._lastAgyAt || 0,
                raw,
            });
            GLib.file_set_contents_full(this._cachePath, payload, GLib.FileSetContentsFlags.CONSISTENT, 0o600);
        } catch (_) {}
    }

    _flushCallbacks(snapshot) {
        const cbs = this._callbacks;
        this._callbacks = [];
        for (const cb of cbs) {
            try { cb(snapshot); } catch (_) {}
        }
    }
}

/**
 * Drop Antigravity rows whose age cannot be established. Legacy cache files
 * carry no successful-fetch timestamp, so their quota must not be shown.
 */
function stripAntigravityCache(raw) {
    if (!raw || typeof raw !== 'object') return raw;
    const isAgy = e => {
        const v = (e && typeof e === 'object' && e.value && typeof e.value === 'object') ? e.value : e;
        return v?.provider === 'google-antigravity';
    };
    const ompCache = Array.isArray(raw.ompCache) ? raw.ompCache.filter(e => !isAgy(e)) : raw.ompCache;
    return { ...raw, ompCache: ompCache || [] };
}

function defaultProbeCachePath() {
    if (!GLib?.get_user_cache_dir || !GLib?.build_filenamev) return null;
    try {
        const dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'linux-island']);
        return GLib.build_filenamev([dir, 'ai-quota-probe.json']);
    } catch (_) {
        return null;
    }
}
