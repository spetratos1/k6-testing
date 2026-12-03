// Pure suite parsing and selection helpers; callers handle file I/O.

export function parseSuite(text) {
    try {
        return JSON.parse(text);
    } catch (e) {
        throw new Error(`suite file is not valid JSON: ${e.message}`);
    }
}

function two(n) {
    return String(n).padStart(2, '0');
}

// UTC timestamp makes suite folders sort chronologically. date and hex are
// inputs so callers and tests can make IDs deterministically.
export function makeSuiteId(idPrefix, date, hex) {
    const p = idPrefix && String(idPrefix).length ? String(idPrefix) : 'latest';
    const d = date || new Date();
    const stamp = `${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}`
        + `-${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}`;
    return `${p}-${stamp}-${hex || '0000'}`;
}

// Selection rule: enabled !== false, plus one matching tag when a filter is set.
// Disabled scenarios remain in the list and are still validated by the caller.
export function selectScenarios(suite, tagFilter) {
    const want = normalizeTags(tagFilter);
    const rows = [];
    (suite.scenarios || []).forEach((s, index) => {
        const enabled = s.enabled !== false;
        const tags = Array.isArray(s.tags) ? s.tags : [];
        let included = enabled;
        let reason = enabled ? 'included' : 'disabled (enabled:false)';
        if (enabled && want.length) {
            const hit = tags.some((t) => want.includes(t));
            included = hit;
            reason = hit ? `included (tag match)` : `skipped (no tag in [${want.join(', ')}])`;
        }
        rows.push({index, name: s.name, included, reason, ladder: !!s.ladder});
    });
    return rows;
}

function normalizeTags(tagFilter) {
    if (!tagFilter) return [];
    const arr = Array.isArray(tagFilter) ? tagFilter : String(tagFilter).split(/[,\s]+/);
    return arr.map((t) => t.trim()).filter(Boolean);
}
