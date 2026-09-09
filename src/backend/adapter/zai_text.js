// src/backend/adapter/zai_text.js
/**
 * @fileoverview Z.ai (GLM) text adapter — targets https://chat.z.ai/
 *
 * Flow:
 *   1. Navigate to https://chat.z.ai/
 *   2. Wait for the rich-text input (ProseMirror)
 *   3. Select the requested GLM model via the model picker (optional)
 *   4. Type the prompt
 *   5. Arm an SSE listener on the chat completion endpoint BEFORE pressing Enter
 *   6. Send the prompt
 *   7. Parse the SSE stream and return { text, reasoning? }
 *
 * Authentication: requires a logged-in Z.ai account (Google or email).
 * Run `npm start -- -login=zai` once to persist cookies.
 *
 * NOTE: chat.z.ai is frequently congested. The adapter retries on
 * "model busy" / rate-limit responses up to 3 times with a 2-second backoff.
 */

import {
    sleep,
    humanType,
    safeClick
} from '../engine/utils.js';
import {
    normalizePageError,
    waitForInput,
    gotoWithCheck
} from '../utils/index.js';
import { logger } from '../../utils/logger.js';

const TARGET_URL = 'https://chat.z.ai/';
const INPUT_SELECTOR = '.ProseMirror, textarea';

// Maximum retry attempts when chat.z.ai returns "model busy" or empty responses.
const MAX_RETRIES = 5;
// Random backoff range in milliseconds — randomized to avoid triggering spam/abuse detection.
// The adapter picks a random value in [RETRY_BACKOFF_MIN_MS, RETRY_BACKOFF_MAX_MS] for each retry.
const RETRY_BACKOFF_MIN_MS = 1500;
const RETRY_BACKOFF_MAX_MS = 3700;

/**
 * Select a GLM model via the UI model picker.
 */
async function selectModel(page, codeName, meta = {}) {
    if (!codeName) return false;
    try {
        const candidates = [
            page.getByRole('button', { name: /GLM|model|Model|模型/i }),
            page.locator('button').filter({ hasText: /GLM|model|Model|模型/i })
        ];

        let btn = null;
        for (const c of candidates) {
            if (await c.count().catch(() => 0)) {
                btn = c.first();
                break;
            }
        }
        if (!btn) {
            logger.warn('zai_text', 'Model picker button not found, using default model', meta);
            return false;
        }

        await safeClick(page, btn, { bias: 'button', timeout: 5000 });
        await sleep(300, 500);

        const item = page
            .getByRole('menuitem', { name: new RegExp(`^${codeName}`, 'i') })
            .or(page.getByRole('option', { name: new RegExp(`^${codeName}`, 'i') }))
            .or(page.locator('[role="menuitem"], [role="option"], button')
                .filter({ hasText: new RegExp(codeName, 'i') }))
            .first();

        if (await item.count().catch(() => 0)) {
            await safeClick(page, item, { bias: 'button', timeout: 5000 });
            logger.info('zai_text', `Model selected: ${codeName}`, meta);
            await sleep(200, 400);
            return true;
        }

        logger.warn('zai_text', `Model "${codeName}" not found in picker, using default`, meta);
        await page.keyboard.press('Escape').catch(() => {});
        return false;
    } catch (e) {
        logger.warn('zai_text', `Model selection failed: ${e.message}`, meta);
        await page.keyboard.press('Escape').catch(() => {});
        return false;
    }
}

/**
 * Click the send button. Falls back to Enter if no clickable button is found.
 */
async function clickSend(page, inputLocator, meta = {}) {
    const candidates = [
        page.locator('button[type="submit"]').last(),
        page.getByRole('button', { name: /send|Send|发送/i }).last(),
        page.locator('button[aria-label*="Send" i], button[aria-label*="发送"]').last()
    ];
    for (const loc of candidates) {
        try {
            await loc.waitFor({ state: 'visible', timeout: 3000 });
            if (!(await loc.isEnabled().catch(() => false))) continue;
            await loc.click({ force: true, timeout: 5000 });
            return;
        } catch (e) {
            logger.debug('zai_text', `Send button candidate failed: ${e.message}`, meta);
        }
    }
    logger.warn('zai_text', 'Send button not clickable, falling back to Enter', meta);
    await safeClick(page, inputLocator, { bias: 'input', timeout: 5000 });
    await page.keyboard.press('Enter');
}

/**
 * Capture ALL POST responses matching the URL patterns, then return the bodies.
 * chat.z.ai fires multiple POSTs on send (user-message echo, then streaming).
 * We grab them all and pick the AI response later.
 *
 * @param {import('playwright-core').Page} page
 * @param {number} timeout - milliseconds to wait for the first matching response
 * @param {object} meta
 * @returns {Promise<Array<{url: string, status: number, body: string, contentType: string}>>}
 */
async function captureCompletionResponses(page, timeout, meta = {}) {
    const captured = [];
    const deadline = Date.now() + timeout + 30000; // extra grace for late responses

    return new Promise((resolve) => {
        let timerId = setTimeout(() => {
            cleanup();
            resolve(captured);
        }, timeout);

        const onResponse = async (response) => {
            try {
                const url = response.url();
                const method = response.request().method();
                const status = response.status();

                if (method !== 'POST') return;
                if (status !== 200 && status < 400) return;

                // Match common streaming-completion URL patterns.
                // We intentionally match broadly here and filter later,
                // because chat.z.ai's exact endpoint path may vary.
                const isCompletionEndpoint =
                    url.includes('completion') ||
                    url.includes('/api/chat/') && url.includes('stream') ||
                    url.includes('/backend-api/conversation') && url.includes('message');
                if (!isCompletionEndpoint) return;

                // Read body — but guard against binary responses
                let body = '';
                let contentType = '';
                try {
                    contentType = response.headers()['content-type'] || '';
                    if (contentType.includes('text/event-stream') ||
                        contentType.includes('application/json') ||
                        contentType.includes('text/plain') ||
                        contentType.includes('application/x-ndjson')) {
                        const buf = await response.body();
                        body = buf.toString('utf-8');
                    } else {
                        return; // skip binary
                    }
                } catch {
                    return; // body read failed — skip
                }

                captured.push({ url, status, body, contentType });
                logger.debug('zai_text', `Captured POST response (${captured.length}): ${url} [${status}] ct=${contentType.slice(0, 40)} body=${body.length}b`, meta);

                // If we got an obviously-complete streaming response (has [DONE] or stop),
                // we can resolve early.
                if (body.includes('[DONE]') || body.includes('"finish_reason"') || body.includes('"stop_reason"')) {
                    // Give a short grace period for any trailing events, then resolve.
                    if (timerId) clearTimeout(timerId);
                    timerId = setTimeout(() => {
                        cleanup();
                        resolve(captured);
                    }, 500);
                }
            } catch (e) {
                // Swallow — keep listening
            }
        };

        const cleanup = () => {
            if (timerId) { clearTimeout(timerId); timerId = null; }
            page.off('response', onResponse);
        };

        page.on('response', onResponse);
    });
}

/**
 * Parse an SSE / NDJSON / JSON body into { text, reasoning }.
 * Handles OpenAI-style, Anthropic-style, and plain-text deltas.
 */
function parseResponseBody(bodyText, promptText) {
    let text = '';
    let reasoning = '';
    let currentEvent = '';

    const lines = bodyText.split('\n');
    for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, '').trim();

        if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
            continue;
        }
        if (!line.startsWith('data:')) {
            // Maybe a bare JSON object on its own line (NDJSON)
            if (line.startsWith('{') && line.endsWith('}')) {
                try {
                    const obj = JSON.parse(line);
                    collectFromObject(obj);
                } catch {
                    // not JSON, ignore
                }
            }
            continue;
        }

        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;

        try {
            const obj = JSON.parse(payload);
            collectFromObject(obj);
        } catch {
            // Not JSON — ignore
        }
    }

    function collectFromObject(obj) {
        // OpenAI-style chunked
        if (Array.isArray(obj.choices)) {
            for (const choice of obj.choices) {
                const delta = choice.delta || choice.message || {};
                if (typeof delta.content === 'string') text += delta.content;
                if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
                if (typeof delta.reasoning === 'string') reasoning += delta.reasoning;
            }
        }
        // Anthropic-style
        if (obj.type === 'content_block_delta' && obj.delta) {
            if (typeof obj.delta.text === 'string') text += obj.delta.text;
            if (typeof obj.delta.thinking === 'string') reasoning += obj.delta.thinking;
        }
        // Legacy "completion" field
        if (typeof obj.completion === 'string') text += obj.completion;
        // Plain text/reasoning fields
        if (typeof obj.text === 'string') text += obj.text;
        if (typeof obj.reasoning === 'string') reasoning += obj.reasoning;
        // Z.ai custom: messages array
        if (Array.isArray(obj.messages) && obj.messages.length > 0) {
            const last = obj.messages[obj.messages.length - 1];
            if (last?.role === 'assistant' && typeof last.content === 'string') {
                text += last.content;
            }
        }
    }

    // Detect "echo" — if the captured text is (or contains) the prompt verbatim,
    // this is almost certainly the user-message echo endpoint, not the AI response.
    // We don't return that as a valid response.
    if (promptText && text.trim() === promptText.trim()) {
        return { text: '', reasoning: '', isEcho: true };
    }
    // Also handle the case where the response body literally is the prompt
    // wrapped in a "user message" structure
    if (promptText && text.includes(promptText.trim()) && text.length < promptText.length + 200) {
        return { text: '', reasoning: '', isEcho: true };
    }

    return { text, reasoning, isEcho: false };
}

/**
 * Inspect a response body for "model busy" / rate-limit / error signals.
 * Returns a human-readable reason if the response is a retryable failure,
 * or null if the response looks valid.
 */
function detectBusyOrError(body, status) {
    if (!body) return 'empty response body';
    const lower = body.toLowerCase();

    // Z.ai-specific congestion messages
    if (lower.includes('at capacity')) return 'model at capacity';
    if (lower.includes('switch to another model')) return 'model at capacity';
    if (lower.includes('model is busy') || lower.includes('model busy')) return 'model busy';
    if (lower.includes('currently unavailable')) return 'model unavailable';
    if (lower.includes('please try again')) return 'try again later';

    // Generic rate limiting
    if (lower.includes('rate limit') || lower.includes('too many requests')) return 'rate limited';
    if (lower.includes('429')) return 'rate limited (429)';

    // Service errors
    if (lower.includes('service unavailable')) return 'service unavailable';
    if (lower.includes('try again later')) return 'try again later';
    if (lower.includes('overload') || lower.includes('overloaded')) return 'overloaded';
    if (lower.includes('internal server error') || lower.includes('internal error')) return 'internal error';

    // Structured error objects
    if (lower.includes('"error"') && (lower.includes('overload') || lower.includes('capacity') || lower.includes('busy'))) {
        return 'structured error: congestion';
    }

    // HTTP status fallback
    if (status >= 500) return `HTTP ${status}`;
    if (status === 429) return 'HTTP 429';
    return null;
}

/**
 * DOM fallback: extract the latest assistant message from the page.
 */
async function extractFromDOM(page, promptText, meta = {}) {
    try {
        const domText = await page.evaluate((p) => {
            const selectors = [
                '[data-testid="assistant-message"]',
                '[data-message-author-role="assistant"]',
                '[class*="assistant" i]',
                '[class*="markdown" i]',
                '.prose'
            ];
            const seen = new Set();
            const candidates = [];
            for (const sel of selectors) {
                for (const n of document.querySelectorAll(sel)) {
                    if (!seen.has(n)) { seen.add(n); candidates.push(n); }
                }
            }
            // Iterate from latest to earliest
            for (let i = candidates.length - 1; i >= 0; i--) {
                const t = (candidates[i].innerText || candidates[i].textContent || '').trim();
                if (t && t.length > 20 && t !== p) return t;
            }
            return '';
        }, promptText);
        return domText;
    } catch (e) {
        logger.warn('zai_text', `DOM fallback failed: ${e.message}`, meta);
        return '';
    }
}

/**
 * Clear the input box so we can retry without double-submitting.
 */
async function clearInput(page, inputLocator) {
    try {
        await safeClick(page, inputLocator, { bias: 'input', timeout: 3000 });
        const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
        await page.keyboard.down(mod);
        await page.keyboard.press('A');
        await page.keyboard.up(mod);
        await page.keyboard.press('Backspace');
        await sleep(100, 200);
    } catch {
        // ignore
    }
}

/**
 * Core generation entry point.
 */
async function generate(context, prompt, imgPaths, modelId, meta = {}) {
    const { page, config } = context;
    const waitTimeout = config?.backend?.pool?.waitTimeout ?? 120000;
    const inputLocator = page.locator(INPUT_SELECTOR).last();

    let lastError = null;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
            logger.info('zai_text', `Opening chat (attempt ${attempt}/${MAX_RETRIES})...`, meta);
            await gotoWithCheck(page, TARGET_URL);

            // 1. Wait for the input box
            await waitForInput(page, inputLocator, { click: false, timeout: 30000 });

            // 2. Select model (only on first attempt — model persists across retries if we don't navigate)
            if (attempt === 1 && modelId) {
                const modelConfig = manifest.models.find(m => m.id === modelId);
                if (modelConfig?.codeName) {
                    await selectModel(page, modelConfig.codeName, meta);
                }
            }

            // 3. Type the prompt
            logger.info('zai_text', 'Typing prompt...', meta);
            await safeClick(page, inputLocator, { bias: 'input' });
            await humanType(page, inputLocator, prompt);
            await sleep(300, 500);

            // 4. Arm response listener BEFORE sending
            logger.debug('zai_text', 'Arming response listener...', meta);
            const capturePromise = captureCompletionResponses(page, waitTimeout, meta);

            // 5. Send
            logger.info('zai_text', 'Sending prompt...', meta);
            await clickSend(page, inputLocator, meta);

            // 6. Wait for captured responses
            const responses = await capturePromise;
            logger.debug('zai_text', `Captured ${responses.length} candidate response(s)`, meta);

            // 7. Pick the AI response — skip echoes and error responses
            let bestText = '';
            let bestReasoning = '';

            for (const r of responses) {
                // Skip obvious errors
                const busyReason = detectBusyOrError(r.body, r.status);
                if (busyReason) {
                    logger.warn('zai_text', `Response from ${r.url} indicates ${busyReason}`, meta);
                    lastError = busyReason;
                    continue;
                }

                const parsed = parseResponseBody(r.body, prompt);
                if (parsed.isEcho) {
                    logger.debug('zai_text', `Skipping user-message echo from ${r.url}`, meta);
                    continue;
                }
                if (parsed.text.trim().length > bestText.length) {
                    bestText = parsed.text;
                    bestReasoning = parsed.reasoning;
                }
            }

            // 8. DOM fallback if no good SSE response
            if (!bestText.trim()) {
                logger.warn('zai_text', 'No valid SSE response, trying DOM extraction...', meta);
                await sleep(2000, 3000); // let the page render
                const domText = await extractFromDOM(page, prompt, meta);
                if (domText && domText !== prompt) {
                    // CRITICAL: Check DOM text for error patterns too.
                    // Z.ai displays "Model is currently at capacity" AS an assistant
                    // message in the chat UI, so the DOM extractor would pick it up
                    // and return it as a successful response — bypassing the retry logic.
                    const domError = detectBusyOrError(domText, 200);
                    if (domError) {
                        logger.warn('zai_text', `DOM extraction returned error pattern: ${domError}`, meta);
                        lastError = domError;
                        // Leave bestText empty so retry logic triggers
                    } else {
                        bestText = domText;
                        logger.info('zai_text', `DOM fallback succeeded (${bestText.length} chars)`, meta);
                    }
                }
            }

            // 9. If we got something usable, return it
            if (bestText.trim()) {
                const result = { text: bestText.trim() };
                if (bestReasoning.trim()) result.reasoning = bestReasoning.trim();
                logger.info('zai_text', `Done on attempt ${attempt} (${bestText.length} chars)`, meta);
                return result;
            }

            // 10. Retry decision
            if (attempt < MAX_RETRIES) {
                const backoff = Math.floor(Math.random() * (RETRY_BACKOFF_MAX_MS - RETRY_BACKOFF_MIN_MS + 1)) + RETRY_BACKOFF_MIN_MS;
                logger.warn('zai_text', `Attempt ${attempt} failed (${lastError || 'no usable response'}), retrying in ${backoff}ms...`, meta);
                await sleep(backoff, backoff + 500);
                // The next loop iteration will gotoWithCheck again, refreshing the page
                continue;
            } else {
                return {
                    error: `Empty response from Z.ai after ${MAX_RETRIES} attempts. Last reason: ${lastError || 'unknown'}. ` +
                           'The model may be overloaded — try again later, or check chat.z.ai status.',
                    retryable: true
                };
            }

        } catch (err) {
            const pageError = normalizePageError(err, meta);
            if (pageError && !pageError.retryable) return pageError;
            lastError = pageError?.error || err.message;
            if (attempt < MAX_RETRIES) {
                const backoff = Math.floor(Math.random() * (RETRY_BACKOFF_MAX_MS - RETRY_BACKOFF_MIN_MS + 1)) + RETRY_BACKOFF_MIN_MS;
                logger.warn('zai_text', `Attempt ${attempt} threw: ${lastError}, retrying in ${backoff}ms...`, meta);
                await sleep(backoff, backoff + 500);
                continue;
            }
            return pageError || { error: `Generation failed: ${err.message}` };
        }
    }

    return { error: `Generation failed after ${MAX_RETRIES} attempts: ${lastError}`, retryable: true };
}

/**
 * Adapter manifest — the contract every adapter must export.
 */
export const manifest = {
    id: 'zai_text',
    displayName: 'Z.ai (GLM, Text)',
    description: 'Drives https://chat.z.ai/ — requires a logged-in Z.ai account. ' +
                 'Retries up to 3 times on "model busy" responses.',

    configSchema: [],

    getTargetUrl(/* config, workerConfig */) {
        return TARGET_URL;
    },

    models: [
        { id: 'glm-5.2',            codeName: 'GLM-5.2',            imagePolicy: 'optional', type: 'text' },
        { id: 'glm-5.1',            codeName: 'GLM-5.1',            imagePolicy: 'optional', type: 'text' },
        { id: 'glm-5',              codeName: 'GLM-5',              imagePolicy: 'optional', type: 'text' },
        { id: 'glm-5-thinking',     codeName: 'GLM-5 Thinking',     imagePolicy: 'optional', type: 'text' },
        { id: 'glm-4.6',            codeName: 'GLM-4.6',            imagePolicy: 'optional', type: 'text' },
        { id: 'glm-4.5',            codeName: 'GLM-4.5',            imagePolicy: 'optional', type: 'text' }
    ],

    navigationHandlers: [],

    generate
};