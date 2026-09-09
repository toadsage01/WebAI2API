// src/backend/adapter/claude_text.js
/**
 * @fileoverview Claude.ai text adapter — SSE-intercepting version.
 *
 * Targets https://claude.ai/new
 *
 * Flow:
 *   1. Navigate to https://claude.ai/new
 *   2. Wait for the contenteditable input
 *   3. Type the prompt
 *   4. Arm an SSE listener on /api/organizations/<org>/chat_conversations/<conv>/completion
 *      BEFORE pressing Enter
 *   5. Send the prompt
 *   6. Parse the Anthropic-style SSE events (content_block_delta, message_stop, etc.)
 *   7. Return { text, reasoning? }
 *
 * Authentication: requires a logged-in claude.ai account.
 * Run `npm start -- -login=claude` once to persist cookies.
 *
 * NOTE: This adapter does NOT support image input — Claude.ai's web UI
 * accepts images but the upload flow is brittle and changes often.
 */

import {
    sleep,
    humanType,
    safeClick
} from '../engine/utils.js';
import {
    normalizePageError,
    normalizePageError as _npe,
    waitForInput,
    gotoWithCheck
} from '../utils/index.js';
import { logger } from '../../utils/logger.js';
import { createPageCloseWatcher } from '../engine/utils.js';

const TARGET_URL = 'https://claude.ai/new';
const INPUT_SELECTOR = '[contenteditable="true"], textarea';

/**
 * Select a Claude model (Sonnet, Haiku, Opus) via the UI.
 */
async function selectModel(page, codeName, meta = {}) {
    if (!codeName) return false;
    try {
        const candidates = [
            page.locator('[data-testid*="model" i]').filter({ hasText: /Claude|Sonnet|Haiku|Opus/i }),
            page.getByRole('button', { name: /Claude|Sonnet|Haiku|Opus|model/i }),
            page.locator('button').filter({ hasText: /Sonnet|Haiku|Opus/i })
        ];
        let btn = null;
        for (const c of candidates) {
            if (await c.count().catch(() => 0)) { btn = c.first(); break; }
        }
        if (!btn) {
            logger.debug('claude_text', 'Model picker not found, using default', meta);
            return false;
        }
        await safeClick(page, btn, { bias: 'button', timeout: 5000 });
        await sleep(400, 700);

        const item = page
            .getByRole('menuitem', { name: new RegExp(codeName, 'i') })
            .or(page.getByRole('option', { name: new RegExp(codeName, 'i') }))
            .or(page.locator('[role="menuitem"], [role="option"], button')
                .filter({ hasText: new RegExp(codeName, 'i') }))
            .first();

        if (await item.count().catch(() => 0)) {
            await safeClick(page, item, { bias: 'button', timeout: 5000 });
            logger.info('claude_text', `Model selected: ${codeName}`, meta);
            await sleep(200, 400);
            return true;
        }
        logger.debug('claude_text', `Model "${codeName}" not found, using default`, meta);
        await page.keyboard.press('Escape').catch(() => {});
        return false;
    } catch (e) {
        logger.warn('claude_text', `Model select failed: ${e.message}`, meta);
        await page.keyboard.press('Escape').catch(() => {});
        return false;
    }
}

async function clickSend(page, inputLocator, meta = {}) {
    const candidates = [
        page.locator('[data-testid="send-button"]').last(),
        page.getByRole('button', { name: /send|Send/i }).last(),
        page.locator('button[aria-label*="Send" i], button[type="submit"]').last()
    ];
    for (const loc of candidates) {
        try {
            await loc.waitFor({ state: 'visible', timeout: 5000 });
            if (!(await loc.isEnabled().catch(() => false))) continue;
            await loc.click({ force: true, timeout: 5000 });
            return;
        } catch (e) {
            logger.debug('claude_text', `Send button candidate failed: ${e.message}`, meta);
        }
    }
    logger.warn('claude_text', 'Send button not clickable, falling back to Enter', meta);
    await safeClick(page, inputLocator, { bias: 'input', timeout: 5000 });
    await page.keyboard.press('Enter');
}

/**
 * Wait for and capture Claude's streaming SSE completion response.
 * Implementation mirrors backend/utils/page.js waitApiResponse but is inlined
 * here because Claude's endpoint URL contains a dynamic conversation ID that
 * we don't know until after sending — so we match on a URL substring instead.
 *
 * @param {import('playwright-core').Page} page
 * @param {number} timeout - milliseconds
 * @param {object} meta
 * @returns {Promise<Buffer>} The full SSE response body as a Buffer.
 */
async function waitForClaudeSSE(page, timeout, meta = {}) {
    const pageWatcher = createPageCloseWatcher(page);

    return new Promise((resolve, reject) => {
        let timerId = setTimeout(() => {
            cleanup();
            reject(new Error(`API_TIMEOUT: Timed out waiting for Claude SSE response (${Math.round(timeout / 1000)}s)`));
        }, timeout);

        const onResponse = async (response) => {
            try {
                const url = response.url();
                const method = response.request().method();
                const status = response.status();

                // Claude's completion endpoint pattern.
                if (!url.includes('/chat_conversations/') || !url.includes('/completion')) return;
                if (method !== 'POST') return;
                if (status !== 200 && status < 400) return;

                // Match found — wait for the request to finish streaming.
                page.off('response', onResponse);
                const request = response.request();

                const onFinish = async (req) => {
                    if (req !== request) return;
                    if (timerId) { clearTimeout(timerId); timerId = null; }
                    page.off('requestfinished', onFinish);
                    page.off('requestfailed', onFail);
                    pageWatcher.cleanup();
                    try {
                        const body = await response.body();
                        resolve(body);
                    } catch (e) {
                        reject(new Error(`Failed to read Claude response body: ${e.message}`));
                    }
                };
                const onFail = (req) => {
                    if (req !== request) return;
                    if (timerId) { clearTimeout(timerId); timerId = null; }
                    page.off('requestfinished', onFinish);
                    page.off('requestfailed', onFail);
                    pageWatcher.cleanup();
                    reject(new Error('NETWORK_FAILED: Claude request failed'));
                };
                page.on('requestfinished', onFinish);
                page.on('requestfailed', onFail);
            } catch (e) {
                // Swallow — the matcher will keep trying on the next response.
            }
        };

        const cleanup = () => {
            if (timerId) { clearTimeout(timerId); timerId = null; }
            page.off('response', onResponse);
            pageWatcher.cleanup();
        };

        page.on('response', onResponse);

        // Also race against page close/crash.
        pageWatcher.promise.catch((err) => {
            if (timerId) { clearTimeout(timerId); timerId = null; }
            cleanup();
            reject(err);
        });
    });
}

/**
 * Parse Claude's Anthropic-style SSE body.
 *
 * Event shapes (simplified):
 *   event: completion
 *   data: {"completion":"Hello","stop_reason":null,...}
 *
 *   event: content_block_delta
 *   data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"world"}}
 *
 *   event: content_block_delta
 *   data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"..."}}
 *
 *   event: message_stop
 *   data: {"type":"message_stop"}
 *
 * Newer Claude.ai builds may emit raw text deltas with type "completion".
 * We handle all of them.
 */
function parseClaudeSSE(bodyText) {
    let text = '';
    let reasoning = '';
    let currentEvent = '';

    for (const rawLine of bodyText.split('\n')) {
        const line = rawLine.replace(/\r$/, '');

        if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
            continue;
        }
        if (!line.startsWith('data:')) continue;

        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;

        try {
            const obj = JSON.parse(payload);

            // Legacy "completion" event
            if (typeof obj.completion === 'string') {
                text += obj.completion;
            }

            // Anthropic content_block_delta
            if (obj.type === 'content_block_delta' && obj.delta) {
                if (obj.delta.type === 'text_delta' && typeof obj.delta.text === 'string') {
                    text += obj.delta.text;
                }
                if (obj.delta.type === 'thinking_delta' && typeof obj.delta.thinking === 'string') {
                    reasoning += obj.delta.thinking;
                }
            }

            // Some builds send plain text deltas
            if (currentEvent === 'completion' && typeof obj.text === 'string') {
                text += obj.text;
            }

            // message_stop / ping / error events are ignored (we only care about content)
            if (obj.type === 'error') {
                return { text, reasoning, error: obj.error?.message || 'Claude stream error' };
            }
        } catch {
            // Not JSON — skip.
        }
    }
    return { text, reasoning, error: null };
}

/**
 * Core generation entry point.
 */
async function generate(context, prompt, imgPaths, modelId, meta = {}) {
    const { page, config } = context;
    const waitTimeout = config?.backend?.pool?.waitTimeout ?? 120000;
    const inputLocator = page.locator(INPUT_SELECTOR).last();

    try {
        if (imgPaths && imgPaths.length > 0) {
            return { error: 'claude_text does not support image input in this build' };
        }

        logger.info('claude_text', 'Opening new chat...', meta);
        await gotoWithCheck(page, TARGET_URL);

        // Claude's contenteditable sometimes takes a while to mount.
        await waitForInput(page, inputLocator, { click: false, timeout: 90000 });

        // Model selection
        if (modelId) {
            const modelConfig = manifest.models.find(m => m.id === modelId);
            if (modelConfig?.codeName) {
                await selectModel(page, modelConfig.codeName, meta);
            }
        }

        // Type the prompt
        logger.info('claude_text', 'Typing prompt...', meta);
        await inputLocator.click({ force: true, timeout: 10000 });
        await humanType(page, inputLocator, prompt, { skipFocus: true });
        await sleep(300, 500);

        // Arm SSE listener BEFORE sending
        logger.debug('claude_text', 'Arming SSE listener...', meta);
        const ssePromise = waitForClaudeSSE(page, waitTimeout, meta);

        // Send
        logger.info('claude_text', 'Sending prompt...', meta);
        await clickSend(page, inputLocator, meta);

        // Wait for the full SSE body
        let bodyBuffer;
        try {
            bodyBuffer = await ssePromise;
        } catch (e) {
            const pageError = normalizePageError(e, meta);
            if (pageError) return pageError;
            throw e;
        }

        const bodyText = bodyBuffer.toString('utf-8');
        logger.debug('claude_text', `SSE body received (${bodyBuffer.length} bytes)`, meta);

        const { text, reasoning, error } = parseClaudeSSE(bodyText);

        if (error) {
            return { error: `Claude stream error: ${error}`, retryable: false };
        }

        if (!text.trim()) {
            // DOM fallback in case the SSE shape changed
            logger.warn('claude_text', 'SSE parse returned empty, falling back to DOM', meta);
            try {
                const domText = await page.evaluate(() => {
                    const nodes = Array.from(document.querySelectorAll(
                        '[data-testid="assistant-message"], ' +
                        '[data-message-author-role="assistant"], ' +
                        '.prose, .markdown'
                    ));
                    for (let i = nodes.length - 1; i >= 0; i--) {
                        const t = (nodes[i].innerText || nodes[i].textContent || '').trim();
                        if (t && t.length > 20) return t;
                    }
                    return '';
                });
                if (domText) {
                    return { text: domText };
                }
            } catch (e) {
                logger.warn('claude_text', `DOM fallback failed: ${e.message}`, meta);
            }
            return { error: 'Empty response from Claude — verify login and quota', retryable: true };
        }

        const result = { text: text.trim() };
        if (reasoning.trim()) result.reasoning = reasoning.trim();
        logger.info('claude_text', `Done (${text.length} chars, ${reasoning.length} reasoning chars)`, meta);
        return result;

    } catch (err) {
        const pageError = normalizePageError(err, meta);
        if (pageError) return pageError;
        logger.error('claude_text', `Generation failed: ${err.message}`, { ...meta, error: err.message });
        return { error: `Generation failed: ${err.message}` };
    }
}

/**
 * Adapter manifest.
 */
export const manifest = {
    id: 'claude_text',
    displayName: 'Claude.ai (Text)',
    description: 'Drives https://claude.ai/new — requires a logged-in claude.ai account. ' +
                 'Intercepts the SSE completion stream for reliable long-output capture.',

    configSchema: [],

    getTargetUrl() {
        return TARGET_URL;
    },

    models: [
        { id: 'claude-sonnet-5', codeName: 'Sonnet', imagePolicy: 'forbidden', type: 'text' },
        { id: 'claude-haiku-5',  codeName: 'Haiku',  imagePolicy: 'forbidden', type: 'text' },
        { id: 'claude-opus-5',   codeName: 'Opus',   imagePolicy: 'forbidden', type: 'text' },
        { id: 'claude-auto',     codeName: '',        imagePolicy: 'forbidden', type: 'text' }
    ],

    navigationHandlers: [],

    generate
};