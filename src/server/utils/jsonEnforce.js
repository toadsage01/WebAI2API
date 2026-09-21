// src/server/utils/jsonEnforce.js
/**
 * @fileoverview Strict-output (json_mode) response enforcement.
 *
 * Web-bridged models frequently violate a "respond with only JSON" directive:
 * they wrap the object in markdown fences, prepend/append prose ("Here is the
 * JSON you asked for:"), or emit trailing commentary. This module salvages a
 * valid JSON payload from such responses WITHOUT another model call, and is
 * used both by adapters (post-generation) and by the queue (final safety net).
 *
 * Strategy (in order):
 *   1. Parse the text as-is.
 *   2. Strip markdown code fences and retry.
 *   3. Extract the first balanced {...} or [...] (string- and escape-aware)
 *      and retry.
 * The result carries `normalized` (compact JSON string) when valid so callers
 * can replace the raw text with the enforced payload.
 */

/**
 * Remove markdown code fences around a payload (```json ... ``` etc.).
 * Handles multiple fenced blocks by keeping the largest inner content.
 * @param {string} text
 * @returns {string}
 */
export function stripCodeFences(text) {
    const t = String(text || '').trim();
    if (!t.includes('```')) return t;

    // Collect all fenced blocks.
    const blocks = [];
    const re = /```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)```/g;
    let m;
    while ((m = re.exec(t)) !== null) {
        blocks.push(m[1]);
    }
    if (blocks.length > 0) {
        return blocks.sort((a, b) => b.length - a.length)[0].trim();
    }

    // Unterminated fence (truncated ``` opener) — strip the opener line.
    return t.replace(/^```[a-zA-Z0-9_-]*\r?\n?/, '').trim();
}

/**
 * Extract the first balanced JSON object or array from text.
 * String-aware (respects " and escapes) so braces inside string values
 * do not confuse the matcher.
 * @param {string} text
 * @returns {string|null} the extracted substring or null
 */
export function extractBalancedJson(text) {
    const t = String(text || '');
    const start = t.search(/[{[]/);
    if (start === -1) return null;

    const open = t[start];
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = start; i < t.length; i++) {
        const ch = t[i];

        if (inString) {
            if (escaped) { escaped = false; continue; }
            if (ch === '\\') { escaped = true; continue; }
            if (ch === '"') { inString = false; }
            continue;
        }

        if (ch === '"') { inString = true; continue; }
        if (ch === open) { depth++; continue; }
        if (ch === close) {
            depth--;
            if (depth === 0) {
                return t.slice(start, i + 1);
            }
        }
    }
    return null; // unbalanced (truncated JSON)
}

/**
 * Try to parse JSON, returning a discriminated result.
 * @param {string} text
 * @returns {{valid: boolean, json?: *}}
 */
function tryParse(text) {
    try {
        return { valid: true, json: JSON.parse(text) };
    } catch {
        return { valid: false };
    }
}

/**
 * Full enforcement pipeline for a model response under json_mode.
 * @param {string} text - raw model output
 * @returns {{valid: boolean, method: 'as-is'|'fence'|'extract'|'none', normalized?: string, json?: *}}
 *   `normalized` is present iff valid: a compact JSON string of the payload.
 */
export function enforceJsonResponse(text) {
    const raw = typeof text === 'string' ? text.trim() : '';

    if (!raw) return { valid: false, method: 'none' };

    // 1. As-is.
    let r = tryParse(raw);
    if (r.valid) return { valid: true, method: 'as-is', json: r.json, normalized: JSON.stringify(r.json) };

    // 2. Fence-stripped.
    const stripped = stripCodeFences(raw);
    if (stripped !== raw) {
        r = tryParse(stripped);
        if (r.valid) return { valid: true, method: 'fence', json: r.json, normalized: JSON.stringify(r.json) };
    }

    // 3. Balanced extraction from the (fence-stripped) text.
    const candidate = extractBalancedJson(stripped);
    if (candidate) {
        r = tryParse(candidate);
        if (r.valid) return { valid: true, method: 'extract', json: r.json, normalized: JSON.stringify(r.json) };
    }

    return { valid: false, method: 'none' };
}
