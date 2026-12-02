// lib/config/load.js
// Small pure helpers shared by the k6 resolve step and the Node CLI: strict JSON
// parse with a useful error, suite-id construction, and scenario selection
// (enabled + optional tag filter). No file I/O here — each runtime reads bytes
// its own way (k6 open(), Node fs) and passes the text/object in.

export function parseSuite(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`suite file is not valid JSON: ${e.message}`);
  }
}

function two(n) { return String(n).padStart(2, '0'); }

// test-id / suite-id: "<id_prefix>-YYYYMMDD-HHMMSS-<hex>" in UTC, so folders sort
// and prune by time. `date` and `hex` are passed in to keep this pure/testable.
export function makeSuiteId(idPrefix, date, hex) {
  const p = idPrefix && String(idPrefix).length ? String(idPrefix) : 'latest';
  const d = date || new Date();
  const stamp = `${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}`
    + `-${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}`;
  return `${p}-${stamp}-${hex || '0000'}`;
}

// Decide which scenarios run: enabled !== false, and (if a tag filter is given)
// at least one tag matches. Returns one row per scenario with the reason, so the
// orchestrator and the CLI can show a consistent plan (disabled entries are still
// validated upstream).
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
    rows.push({ index, name: s.name, included, reason, ladder: !!s.ladder });
  });
  return rows;
}

function normalizeTags(tagFilter) {
  if (!tagFilter) return [];
  const arr = Array.isArray(tagFilter) ? tagFilter : String(tagFilter).split(/[,\s]+/);
  return arr.map((t) => t.trim()).filter(Boolean);
}
