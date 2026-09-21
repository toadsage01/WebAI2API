// src/backend/adapter/zai_text.js
/**
 * @fileoverview Z.ai (GLM) text adapter — targets https://chat.z.ai/
 *
 * TWO-TIER ARCHITECTURE (v2, 2026-09):
 *
 *   Tier 1 — DIRECT API (default):
 *     Builds the exact request the chat.z.ai web UI sends to
 *     /api/v2/chat/completions (query-string fingerprint + X-Signature HMAC
 *     + features body) and executes it via in-page fetch() on the logged-in
 *     chat.z.ai tab. The full response body is awaited, so there is:
 *       - NO truncation (no SSE-listener race, no premature DOM scrape)
 *       - NO user-message echo (the request is ours; the answer is the stream)
 *       - NO peak-hours modal (API returns structured errors -> fast retries)
 *       - session continuity via chat_id + parent message id per conversationId
 *     Signature scheme ported from the FreeGLMKimiAPI reverse-engineering
 *     (2026): HMAC-SHA256 windowed key over `meta|b64(prompt)|timestamp`.
 *
 *   Tier 2 — UI FALLBACK (direct API unavailable / captcha / explicit uiOnly):
 *     Types the prompt and drives the real UI, with fixes for the classic
 *     failure modes:
 *       - peak-hours dialog: auto-dismiss (Escape) + re-send, no page reload
 *       - SSE capture: only resolves early on [DONE] in a NON-echo body
 *       - DOM extraction: waits for the generation-complete signal (stop
 *         button disappears / text stabilises) before reading — kills the
 *         "random truncation" bug (mid-generation DOM scrape)
 *       - agent mode: toggles the UI Agent switch before sending and logs
 *         the captured request fingerprints so the direct-API shape for
 *         agent mode can be wired in later
 *
 * Authentication: requires a logged-in Z.ai account (Google or email).
 * Run `npm start -- -login=zai` once to persist cookies.
 */

import crypto from 'crypto';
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
import { enforceJsonResponse } from '../../server/utils/jsonEnforce.js';

const TARGET_URL = 'https://chat.z.ai/';
const INPUT_SELECTOR = '.ProseMirror, textarea';

// ---------------------------------------------------------------------------
// Tunables (env-overridable so the owner can adjust without code changes)
// ---------------------------------------------------------------------------
const ZAI_FE_VERSION = process.env.ZAI_FE_VERSION || 'prod-fe-1.1.46';
const ZAI_SIGNATURE_SECRET = process.env.ZAI_SIGNATURE_SECRET || 'key-@@@@)))()((9))-xxxx&&&%%%%%';
const DIRECT_API_MAX_RETRIES = Number(process.env.ZAI_DIRECT_RETRIES || 8);
const UI_MAX_RETRIES = 5;
const RETRY_BACKOFF_MIN_MS = 400;
const RETRY_BACKOFF_MAX_MS = 1200;
// Long generations (thinking / agent) need a much larger ceiling than chat.
const AGENT_WAIT_MS = Number(process.env.ZAI_AGENT_WAIT_MS || 300000);
const DEFAULT_WAIT_MS = Number(process.env.ZAI_WAIT_MS || 180000);
// Session continuity: conversationId -> { page, chatId, parentMessageId }
const sessionCache = new Map();
const MAX_SESSION_ENTRIES = 200;

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------
function randomUuid() { return crypto.randomUUID(); }

function randInt(min, max) { return Math.floor(min + Math.random() * (max - min + 1)); }

function backoffMs() { return randInt(RETRY_BACKOFF_MIN_MS, RETRY_BACKOFF_MAX_MS); }

/**
 * Extract the user id from the Z.ai JWT-ish localStorage token.
 */
export function extractUserIdFromZaiToken(token) {
    try {
        const parts = String(token || '').split('.');
        if (parts.length < 2) return 'guest';
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        return payload.id || payload.user_id || payload.uid || payload.sub || 'guest';
    } catch { return 'guest'; }
}

/**
 * X-Signature for /api/v2/chat/completions — HMAC-SHA256 with a 5-minute
 * windowed derived key over `meta|base64(prompt)|timestamp`.
 * (Ported from FreeGLMKimiAPI's 2026 reverse-engineering of chat.z.ai.)
 */
export function generateZaiSignature(messageText, requestId, timestampMs, userId) {
    const meta = `requestId,${requestId},timestamp,${timestampMs},user_id,${userId}`;
    const b64Message = Buffer.from(messageText || '', 'utf8').toString('base64');
    const canonical = `${meta}|${b64Message}|${timestampMs}`;
    const windowIndex = Math.floor(timestampMs / (5 * 60 * 1000));
    const derivedKeyHex = crypto.createHmac('sha256', ZAI_SIGNATURE_SECRET)
        .update(String(windowIndex)).digest('hex');
    return crypto.createHmac('sha256', derivedKeyHex).update(canonical).digest('hex');
}

/**
 * Classify a Z.ai error string into { tier: 'retry' | 'ui' | 'fatal', reason }.
 *  - retry: transient congestion -> cheap fast retry on the direct API
 *  - ui   : captcha / WAF -> needs the real page (Tier 2) or human attention
 *  - fatal: auth / login problems -> surface to the caller immediately
 */
export function classifyZaiError(text, status = 0) {
    const t = String(text || '');
    const lower = t.toLowerCase();

    if (/captcha|frontend_captcha_required|verify again|verification failed|人机验证|aliyun|waf|punish/i.test(t)) {
        return { tier: 'ui', reason: 'captcha/waf challenge' };
    }
    if (/\b401\b|unauthorized|invalid token|not logged in|login expired|session expired|token expired|请登录|登录已过期/i.test(t) || status === 401) {
        return { tier: 'fatal', reason: 'not logged in (run npm start -- -login=zai)' };
    }
    if (/at capacity|switch to another model|model is busy|model busy|peak|高峰|currently unavailable|please try again|请稍后再试|try again later|rate limit|too many requests|overload/i.test(lower) || status === 429 || status >= 500) {
        return { tier: 'retry', reason: 'congestion/rate-limit' };
    }
    return { tier: 'retry', reason: lower.slice(0, 120) || `HTTP ${status}` };
}

// ---------------------------------------------------------------------------
// Tier 1: Direct API via in-page fetch
// ---------------------------------------------------------------------------

/**
 * Read the Z.ai auth token from the page's localStorage.
 */
async function getZaiToken(page, meta = {}) {
    try {
        const token = await page.evaluate(() => {
            try { return localStorage.getItem('token') || ''; } catch { return ''; }
        });
        return token;
    } catch (e) {
        logger.warn('zai_text', `Token read failed: ${e.message}`, meta);
        return '';
    }
}

/**
 * Build the full /api/v2/chat/completions request (URL + headers + body),
 * mirroring the web UI's own request shape.
 */
export function buildZaiCompletionRequest({ token, userId, model = 'glm-5', prompt = '', chatId = '', parentMessageId = null, thinking = false, webSearch = false, now = Date.now() }) {
    const timestamp = now();
    const requestId = randomUuid();
    const messageId = randomUuid();
    const signature = generateZaiSignature(prompt, requestId, timestamp, userId);
    const localTime = new Date(timestamp);

    const query = new URLSearchParams({
        timestamp: String(timestamp), requestId, user_id: userId, version: '0.0.1',
        platform: 'web', token,
        user_agent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
        language: 'en-US', languages: 'en-US,en', timezone: 'Asia/Kolkata',
        cookie_enabled: 'true',
        screen_width: '2048', screen_height: '858', screen_resolution: '2048x858',
        viewport_height: '718', viewport_width: '1358', viewport_size: '1358x718',
        color_depth: '24', pixel_ratio: '2',
        current_url: chatId ? `https://chat.z.ai/c/${chatId}` : 'https://chat.z.ai',
        pathname: chatId ? `/c/${chatId}` : '/',
        search: '', hash: '', host: 'chat.z.ai', hostname: 'chat.z.ai',
        protocol: 'https:', referrer: '',
        title: 'Z.ai - Free AI Chatbot & Agent powered by GLM',
        timezone_offset: '-330',
        local_time: localTime.toISOString(), utc_time: localTime.toUTCString(),
        is_mobile: 'false', is_touch: 'false', max_touch_points: '0',
        browser_name: 'Chrome', os_name: 'Mac OS',
        signature_timestamp: String(timestamp)
    });

    const body = {
        stream: true,
        model,
        messages: [{ role: 'user', content: prompt }],
        signature_prompt: prompt,
        params: {},
        extra: {},
        features: {
            image_generation: false,
            web_search: !!webSearch,
            auto_web_search: false,
            preview_mode: true,
            flags: [],
            vlm_tools_enable: false,
            vlm_web_search_enable: false,
            vlm_website_mode: false,
            enable_thinking: !!thinking
        },
        variables: {
            '{{USER_NAME}}': 'test', '{{USER_LOCATION}}': 'Unknown',
            '{{CURRENT_DATETIME}}': localTime.toISOString().replace('T', ' ').substring(0, 19),
            '{{CURRENT_DATE}}': localTime.toISOString().substring(0, 10),
            '{{CURRENT_TIME}}': localTime.toISOString().substring(11, 19),
            '{{CURRENT_WEEKDAY}}': ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][localTime.getDay()],
            '{{CURRENT_TIMEZONE}}': 'Asia/Kolkata', '{{USER_LANGUAGE}}': 'en-US'
        },
        chat_id: chatId,
        id: requestId,
        current_user_message_id: messageId,
        current_user_message_parent_id: parentMessageId,
        background_tasks: { title_generation: true, tags_generation: true }
    };

    // Only browser-settable headers — the browser adds Cookie/Origin/Referer/
    // sec-fetch-*/User-Agent itself (they are forbidden header names in fetch).
    const headers = {
        'Accept': '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
        'X-Signature': signature,
        'X-FE-Version': ZAI_FE_VERSION,
        'X-Region': 'overseas'
    };

    return { url: `https://chat.z.ai/api/v2/chat/completions?${query.toString()}`, headers, body, requestId, messageId };
}

/**
 * Parse a raw SSE body from /api/v2/chat/completions into
 * { text, reasoning, chatId, parentMessageId, error }.
 * Handles: chat:completion events, thinking-phase deltas, nested error objects.
 */
export function parseZaiSse(raw) {
    let text = '';
    let reasoning = '';
    let chatId = '';
    let parentMessageId = '';

    const contentDelta = (obj) => {
        const data = obj?.data;
        return obj?.choices?.[0]?.delta?.content
            || obj?.choices?.[0]?.message?.content
            || obj?.delta?.content
            || obj?.message?.content
            || obj?.content
            || data?.delta_content
            || data?.content
            || data?.message?.content
            || data?.data?.delta_content
            || data?.data?.content
            || '';
    };
    const nestedError = (obj) => obj?.data?.error || obj?.error || obj?.data?.data?.error || null;

    for (const block of String(raw || '').split(/\n\n+/)) {
        const line = block.split('\n').find(l => l.startsWith('data:'));
        if (!line) continue;
        const data = line.replace(/^data:\s*/, '').trim();
        if (!data || data === '[DONE]') continue;
        try {
            const obj = JSON.parse(data);
            const err = nestedError(obj);
            if (err) {
                return {
                    text, reasoning, chatId, parentMessageId,
                    error: err?.message || err?.detail || err?.code || JSON.stringify(err)
                };
            }
            const eventData = obj?.type === 'chat:completion' && obj?.data ? obj.data : obj;
            const delta = contentDelta(obj);
            if (eventData?.phase === 'thinking') {
                reasoning += delta;
            } else {
                text += delta;
            }
            reasoning += obj?.choices?.[0]?.delta?.reasoning_content
                || obj?.reasoning_content || obj?.thinking
                || eventData?.reasoning_content || eventData?.thinking || '';
            if (!parentMessageId) {
                parentMessageId = obj.message_id || obj.messageId || obj?.message?.id
                    || obj?.data?.message_id || (eventData?.role === 'assistant' ? eventData?.id : '') || '';
            }
            if (!chatId) {
                chatId = obj.chat_id || obj.chatId || obj?.chat?.id || obj?.data?.chat_id || eventData?.chat_id || '';
            }
        } catch { /* non-JSON keepalive line */ }
    }
    return { text, reasoning, chatId, parentMessageId };
}

/**
 * Execute a fetch INSIDE the chat.z.ai page (cookies + origin included).
 * Returns { ok, status, contentType, raw }. Aborts after timeoutMs.
 */
async function inPageFetch(page, { url, headers, body }, timeoutMs) {
    return await page.evaluate(async ({ url, headers, body, timeoutMs }) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                credentials: 'include',
                signal: controller.signal
            });
            const raw = await response.text();
            return {
                ok: response.ok,
                status: response.status,
                contentType: response.headers.get('content-type') || '',
                raw
            };
        } catch (e) {
            return { ok: false, status: 0, contentType: '', raw: '', fetchError: String(e && e.message || e) };
        } finally {
            clearTimeout(timer);
        }
    }, { url, headers, body, timeoutMs });
}

/**
 * Create a chat server-side (mirrors the UI's /api/v1/chats/new call) so the
 * first message has a proper chat_id + parent message id.
 */
async function createChatViaApi(page, token, model, timeoutMs, meta = {}) {
    const timestamp = Math.floor(Date.now() / 1000);
    const messageId = randomUuid();
    const body = {
        chat: {
            id: '', title: 'New Chat', models: [model], params: {},
            history: {
                messages: {},
                currentId: ''
            },
            tags: [], flags: [],
            features: [{ type: 'tool_selector', server: 'tool_selector_h', status: 'hidden' }],
            mcp_servers: [], enable_thinking: false, auto_web_search: false,
            message_version: 1, extra: {}, timestamp: Date.now()
        },
        messageId
    };
    const result = await inPageFetch(page, {
        url: 'https://chat.z.ai/api/v1/chats/new',
        headers: {
            'Accept': 'application/json',
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`,
            'X-FE-Version': ZAI_FE_VERSION,
            'X-Region': 'overseas'
        },
        body
    }, timeoutMs);
    let chatId = '';
    try { chatId = JSON.parse(result.raw)?.id || ''; } catch { /* non-JSON */ }
    if (!result.ok || !chatId) {
        logger.warn('zai_text', `createChat non-ok (${result.status}): ${result.raw.slice(0, 120)}`, meta);
        return null;
    }
    logger.debug('zai_text', `Created chat ${chatId} via API`, meta);
    return { chatId, messageId };
}

/**
 * Tier 1 orchestrator: direct API with retries + session continuity.
 */
async function generateViaDirectApi(context, prompt, modelId, modelConfig, meta) {
    const { page } = context;
    const conversationId = meta.conversationId || null;
    const thinking = !!(modelConfig?.thinking || meta.reasoning);
    const webSearch = !!modelConfig?.webSearch;
    const apiModel = modelConfig?.apiName || modelId || 'glm-5';
    const timeoutMs = (modelConfig?.agent || thinking) ? AGENT_WAIT_MS : DEFAULT_WAIT_MS;

    // The page must be on the chat.z.ai origin for in-page fetch to carry cookies.
    if (!page.url().includes('chat.z.ai')) {
        await gotoWithCheck(page, TARGET_URL);
    }

    const token = await getZaiToken(page, meta);
    if (!token) {
        return { error: 'Z.ai login required — run `npm start -- -login=zai` on the worker, then retry.', retryable: false, tier: 'fatal' };
    }
    const userId = extractUserIdFromZaiToken(token);

    // Session continuity (same pattern as chatgpt_text.js sessionCache).
    let chatId = '';
    let parentMessageId = null;
    const cached = conversationId ? sessionCache.get(conversationId) : null;
    if (cached && cached.page === page) {
        chatId = cached.chatId;
        parentMessageId = cached.parentMessageId;
        logger.debug('zai_text', `Reusing chat ${chatId} for conversationId=${conversationId}`, meta);
    }

    let lastReason = null;

    for (let attempt = 1; attempt <= DIRECT_API_MAX_RETRIES; attempt++) {
        if (!chatId) {
            const created = await createChatViaApi(page, token, apiModel, 30000, meta);
            if (created) {
                chatId = created.chatId;
                parentMessageId = created.messageId;
            }
            // If chat creation failed we still try with chat_id: '' — the
            // completion endpoint accepts it (UI sometimes does the same).
        }

        const req = buildZaiCompletionRequest({
            token, userId, model: apiModel, prompt,
            chatId, parentMessageId, thinking, webSearch
        });

        const result = await inPageFetch(page, req, timeoutMs);
        const parsed = parseZaiSse(result.raw);

        if (result.ok && !parsed.error && parsed.text.trim()) {
            // Success — remember the session for the next turn.
            rememberSession(conversationId, page, parsed.chatId || chatId, parsed.parentMessageId || req.messageId);

            let text = parsed.text;
            // Strict-output adherence: one nudge retry when json_mode is on
            // and the answer is not valid JSON.
            if (meta.jsonMode) {
                const check = enforceJsonResponse(text);
                if (!check.valid) {
                    logger.info('zai_text', 'json_mode: invalid JSON, sending nudge retry', meta);
                    const nudge = 'Your previous reply was not valid JSON. Respond again with ONLY the '
                        + 'valid JSON object that was requested — no prose, no explanations, no markdown '
                        + 'code fences. Output the raw JSON and nothing else.';
                    const nudgeReq = buildZaiCompletionRequest({
                        token, userId, model: apiModel, prompt: nudge,
                        chatId: parsed.chatId || chatId,
                        parentMessageId: parsed.parentMessageId || req.messageId,
                        thinking: false, webSearch: false
                    });
                    const nudgeResult = await inPageFetch(page, nudgeReq, timeoutMs);
                    const nudgeParsed = parseZaiSse(nudgeResult.raw);
                    if (nudgeResult.ok && !nudgeParsed.error && nudgeParsed.text.trim()) {
                        const nudgeCheck = enforceJsonResponse(nudgeParsed.text);
                        if (nudgeCheck.valid) {
                            text = nudgeCheck.normalized;
                        } else {
                            // Salvage whatever JSON we can (fences / prose wrap).
                            const salvaged = enforceJsonResponse(text);
                            text = salvaged.valid ? salvaged.normalized : text;
                        }
                        rememberSession(conversationId, page,
                            nudgeParsed.chatId || parsed.chatId || chatId,
                            nudgeParsed.parentMessageId || parsed.parentMessageId || req.messageId);
                    }
                } else {
                    text = check.normalized;
                }
            }

            const out = { text: text.trim() };
            if (parsed.reasoning.trim()) out.reasoning = parsed.reasoning.trim();
            out.chatId = parsed.chatId || chatId || '';
            logger.info('zai_text', `direct API ok on attempt ${attempt} (${out.text.length} chars`
                + (out.reasoning ? `, ${out.reasoning.length} reasoning chars` : '') + ')', meta);
            return out;
        }

        // Failure classification.
        const errText = parsed.error || result.raw.slice(0, 300) || result.fetchError || '';
        const cls = classifyZaiError(errText, result.status);
        lastReason = `${cls.reason}${result.status ? ` (HTTP ${result.status})` : ''}`;

        if (cls.tier === 'fatal') {
            return { error: `Z.ai direct API: ${lastReason}`, retryable: false, tier: 'fatal' };
        }
        if (cls.tier === 'ui') {
            logger.warn('zai_text', `direct API hit captcha/WAF (${lastReason}) — falling back to UI tier`, meta);
            return { error: lastReason, retryable: true, tier: 'ui' };
        }
        // retryable congestion — cheap retry, NO page reload needed.
        logger.warn('zai_text', `direct API attempt ${attempt}/${DIRECT_API_MAX_RETRIES}: ${lastReason}`, meta);
        if (attempt < DIRECT_API_MAX_RETRIES) {
            const wait = backoffMs();
            await sleep(wait, wait + 400);
        }
    }

    logger.warn('zai_text', `direct API exhausted retries (${lastReason}) — falling back to UI tier`, meta);
    return { error: lastReason || 'direct API exhausted', retryable: true, tier: 'ui' };
}

function rememberSession(conversationId, page, chatId, parentMessageId) {
    if (!conversationId || !chatId) return;
    if (sessionCache.size >= MAX_SESSION_ENTRIES) {
        const firstKey = sessionCache.keys().next().value;
        sessionCache.delete(firstKey);
    }
    sessionCache.set(conversationId, { page, chatId, parentMessageId });
}

// ---------------------------------------------------------------------------
// Tier 2: UI fallback (fixed)
// ---------------------------------------------------------------------------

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
 * Toggle Agent mode in the composer (chat.z.ai agent mode). Tolerant
 * multi-candidate selectors — logs loudly when nothing matches so the owner
 * can report the real selector from a live page.
 */
async function enableAgentMode(page, meta = {}) {
    const candidates = [
        page.getByRole('button', { name: /agent|智能体/i }),
        page.locator('button, [role="switch"], [role="menuitem"]')
            .filter({ hasText: /agent|智能体/i }),
        page.locator('label:has-text("Agent"), label:has-text("智能体")'),
        page.locator('[data-mode="agent"], [aria-label*="Agent" i]')
    ];
    for (const c of candidates) {
        try {
            if (await c.count().catch(() => 0)) {
                await safeClick(page, c.first(), { bias: 'button', timeout: 4000 });
                await sleep(300, 600);
                logger.info('zai_text', 'Agent mode toggle clicked', meta);
                return true;
            }
        } catch { /* try next */ }
    }
    logger.warn('zai_text', 'Agent-mode toggle NOT found — proceeding in normal chat mode. '
        + 'If chat.z.ai changed its composer, paste the button DOM so the selector can be updated.', meta);
    return false;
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
 * Detect and dismiss the peak-hours / congestion dialog, then re-send.
 * The prompt stays loaded in the textbox (per observed behavior), so we can
 * just dismiss + press send again — NO page reload, NO retype.
 * Returns true if a dialog was found and dismissed.
 */
async function dismissPeakHoursDialog(page, meta = {}) {
    try {
        const dismissed = await page.evaluate(() => {
            const DIALOG_TEXT = /peak|busy|at capacity|currently unavailable|please try again|高峰|繁忙|请稍后再试|稍后再试/i;
            const dialogs = document.querySelectorAll(
                '[role="dialog"], [role="alertdialog"], [role="alert"], .ant-modal, [class*="modal" i], [class*="dialog" i]'
            );
            for (const d of dialogs) {
                const t = (d.innerText || '').trim();
                if (t && DIALOG_TEXT.test(t) && t.length < 600) {
                    // Prefer clicking an explicit cancel/close/confirm button.
                    const btn = Array.from(d.querySelectorAll('button'))
                        .find(b => /cancel|close|ok|confirm|got it|知道了|取消|确定/i.test(b.innerText || b.getAttribute('aria-label') || ''));
                    if (btn) btn.click();
                    return true;
                }
            }
            return false;
        });
        if (dismissed) {
            logger.warn('zai_text', 'Peak-hours dialog detected and dismissed — resending', meta);
            await sleep(300, 700);
            await page.keyboard.press('Escape').catch(() => {});
            await sleep(200, 500);
            return true;
        }
    } catch (e) {
        logger.debug('zai_text', `Dialog check failed: ${e.message}`, meta);
    }
    return false;
}

/**
 * Wait until the assistant message in the DOM stops changing (generation
 * complete proxy) — kills the mid-generation DOM-scrape truncation bug.
 * Returns the stable text (or '' on timeout).
 */
async function waitForStableAssistantText(page, promptText, timeoutMs, meta = {}) {
    const readLatest = async () => {
        try {
            return await page.evaluate((p) => {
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
                for (let i = candidates.length - 1; i >= 0; i--) {
                    const t = (candidates[i].innerText || candidates[i].textContent || '').trim();
                    if (t && t.length > 20 && t !== p) return t;
                }
                return '';
            }, promptText);
        } catch { return ''; }
    };

    const deadline = Date.now() + timeoutMs;
    let prev = '';
    let stableCount = 0;
    while (Date.now() < deadline) {
        await sleep(1500, 2500);
        // Dismiss congestion dialogs while waiting (auto-retry the manual flow).
        if (await dismissPeakHoursDialog(page, meta)) {
            stableCount = 0;
            continue;
        }
        const cur = await readLatest();
        if (cur && cur === prev) {
            stableCount++;
            if (stableCount >= 2) return cur; // unchanged across ~2 polls
        } else {
            stableCount = 0;
        }
        prev = cur;
    }
    return prev; // best effort even if still moving
}

/**
 * Capture POST responses matching completion endpoints. v2 semantics:
 *  - resolves early ONLY when a NON-echo body contains [DONE] (the previous
 *    version resolved on any finish_reason — including the user-message echo —
 *    which raced the real stream and dropped it => truncation);
 *  - otherwise waits out the full timeout so late/slow streams still land.
 * Also records request fingerprints (url + model + features keys) for
 * endpoint learning (agent mode).
 */
async function captureCompletionResponses(page, timeout, promptText, meta = {}, wantFingerprints = false) {
    const captured = [];
    const fingerprints = [];

    return new Promise((resolve) => {
        let timerId = setTimeout(() => {
            cleanup();
            resolve({ captured, fingerprints });
        }, timeout);

        const onResponse = async (response) => {
            try {
                const url = response.url();
                const method = response.request().method();
                const status = response.status();

                if (method !== 'POST') return;
                if (status !== 200 && status < 400) return;

                const isCompletionEndpoint =
                    url.includes('completion') ||
                    (url.includes('/api/chat/') && url.includes('stream')) ||
                    (url.includes('/backend-api/conversation') && url.includes('message')) ||
                    url.includes('/api/v2/chat/');
                if (!isCompletionEndpoint) return;

                // Fingerprint for endpoint learning (agent mode discovery).
                if (wantFingerprints) {
                    try {
                        const postData = response.request().postData() || '';
                        if (postData.length > 0) {
                            const m = postData.match(/"model"\s*:\s*"([^"]+)"/);
                            const hasAgent = /agent/i.test(postData.slice(0, 2000));
                            fingerprints.push({
                                url: url.split('?')[0],
                                model: m ? m[1] : '',
                                agentFlag: hasAgent,
                                bodyChars: postData.length
                            });
                        }
                    } catch { /* fingerprint is best-effort */ }
                }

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
                logger.debug('zai_text', `Captured POST response (${captured.length}): ${url} [${status}] body=${body.length}b`, meta);

                // Early-resolve ONLY on a [DONE] body that is NOT the prompt echo.
                if (body.includes('[DONE]')) {
                    const looksLikeEcho = promptText &&
                        (body.includes(promptText.trim().slice(0, 120)) && body.length < promptText.length + 400);
                    if (!looksLikeEcho) {
                        if (timerId) clearTimeout(timerId);
                        timerId = setTimeout(() => {
                            cleanup();
                            resolve({ captured, fingerprints });
                        }, 800); // small grace for trailing events
                    }
                }
            } catch {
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
 */
export function parseResponseBody(bodyText, promptText) {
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
            if (line.startsWith('{') && line.endsWith('}')) {
                try {
                    const obj = JSON.parse(line);
                    collectFromObject(obj);
                } catch { /* not JSON */ }
            }
            continue;
        }

        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;

        try {
            const obj = JSON.parse(payload);
            collectFromObject(obj);
        } catch { /* not JSON */ }
    }

    function collectFromObject(obj) {
        if (Array.isArray(obj.choices)) {
            for (const choice of obj.choices) {
                const delta = choice.delta || choice.message || {};
                if (typeof delta.content === 'string') text += delta.content;
                if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
                if (typeof delta.reasoning === 'string') reasoning += delta.reasoning;
            }
        }
        if (obj.type === 'content_block_delta' && obj.delta) {
            if (typeof obj.delta.text === 'string') text += obj.delta.text;
            if (typeof obj.delta.thinking === 'string') reasoning += obj.delta.thinking;
        }
        if (typeof obj.completion === 'string') text += obj.completion;
        if (typeof obj.text === 'string') text += obj.text;
        if (typeof obj.reasoning === 'string') reasoning += obj.reasoning;
        if (Array.isArray(obj.messages) && obj.messages.length > 0) {
            const last = obj.messages[obj.messages.length - 1];
            if (last?.role === 'assistant' && typeof last.content === 'string') {
                text += last.content;
            }
        }
    }

    if (promptText && text.trim() === promptText.trim()) {
        return { text: '', reasoning: '', isEcho: true };
    }
    if (promptText && text.includes(promptText.trim()) && text.length < promptText.length + 200) {
        return { text: '', reasoning: '', isEcho: true };
    }

    return { text, reasoning, isEcho: false };
}

/**
 * Inspect a response body for congestion signals.
 */
export function detectBusyOrError(body, status) {
    if (!body) return 'empty response body';
    const lower = body.toLowerCase();

    if (lower.includes('at capacity')) return 'model at capacity';
    if (lower.includes('switch to another model')) return 'model at capacity';
    if (lower.includes('model is busy') || lower.includes('model busy')) return 'model busy';
    if (lower.includes('peak') || lower.includes('高峰')) return 'peak hours';
    if (lower.includes('currently unavailable')) return 'model unavailable';
    if (lower.includes('please try again')) return 'try again later';

    if (lower.includes('rate limit') || lower.includes('too many requests')) return 'rate limited';
    if (lower.includes('429')) return 'rate limited (429)';

    if (lower.includes('service unavailable')) return 'service unavailable';
    if (lower.includes('try again later')) return 'try again later';
    if (lower.includes('overload') || lower.includes('overloaded')) return 'overloaded';
    if (lower.includes('internal server error') || lower.includes('internal error')) return 'internal error';

    if (status >= 500) return `HTTP ${status}`;
    if (status === 429) return 'HTTP 429';
    return null;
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
    } catch { /* ignore */ }
}

/**
 * Tier 2 orchestrator: drive the real UI.
 */
async function generateViaUi(context, prompt, modelId, modelConfig, meta) {
    const { page, config } = context;
    const isAgent = !!modelConfig?.agent;
    const thinking = !!(modelConfig?.thinking || meta.reasoning);
    const waitTimeout = Math.max(
        Number(config?.backend?.pool?.waitTimeout || 120000),
        isAgent || thinking ? AGENT_WAIT_MS : 0
    );
    const inputLocator = page.locator(INPUT_SELECTOR).last();

    let lastError = null;

    for (let attempt = 1; attempt <= UI_MAX_RETRIES; attempt++) {
        try {
            logger.info('zai_text', `UI tier attempt ${attempt}/${UI_MAX_RETRIES}...`, meta);
            await gotoWithCheck(page, TARGET_URL);
            await waitForInput(page, inputLocator, { click: false, timeout: 30000 });

            if (modelId && attempt === 1) {
                const modelConfig2 = manifest.models.find(m => m.id === modelId);
                if (modelConfig2?.codeName) {
                    await selectModel(page, modelConfig2.codeName, meta);
                }
            }

            // Agent mode toggle (UI tier) — must happen BEFORE typing.
            if (isAgent) {
                await enableAgentMode(page, meta);
            }

            logger.info('zai_text', 'Typing prompt...', meta);
            await safeClick(page, inputLocator, { bias: 'input' });
            await humanType(page, inputLocator, prompt);
            await sleep(300, 500);

            // Peak-hours pre-check: dismiss any dialog that appeared on load.
            await dismissPeakHoursDialog(page, meta);

            logger.debug('zai_text', 'Arming response listener...', meta);
            const capturePromise = captureCompletionResponses(page, waitTimeout, prompt, meta, isAgent);

            logger.info('zai_text', 'Sending prompt...', meta);
            await clickSend(page, inputLocator, meta);

            const { captured, fingerprints } = await capturePromise;

            // Log agent-mode request fingerprints for endpoint learning.
            if (isAgent && fingerprints.length > 0) {
                for (const fp of fingerprints) {
                    logger.info('zai_text',
                        `[agent-learn] endpoint=${fp.url} model=${fp.model || '-'} agentFlag=${fp.agentFlag} bodyChars=${fp.bodyChars}`,
                        meta);
                }
            }

            let bestText = '';
            let bestReasoning = '';

            for (const r of captured) {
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

            // Completion-aware DOM fallback (was: blind 2-3s scrape = truncation).
            if (!bestText.trim()) {
                logger.warn('zai_text', 'No valid SSE response — waiting for stable assistant text in DOM...', meta);
                const domText = await waitForStableAssistantText(page, prompt, waitTimeout, meta);
                if (domText && domText !== prompt) {
                    const domError = detectBusyOrError(domText, 200);
                    if (domError) {
                        logger.warn('zai_text', `DOM extraction returned error pattern: ${domError}`, meta);
                        lastError = domError;
                    } else {
                        bestText = domText;
                        logger.info('zai_text', `DOM fallback succeeded after stability wait (${bestText.length} chars)`, meta);
                    }
                }
            }

            if (bestText.trim()) {
                let text = bestText;
                if (meta.jsonMode) {
                    const check = enforceJsonResponse(text);
                    if (check.valid) text = check.normalized;
                }
                const result = { text: text.trim() };
                if (bestReasoning.trim()) result.reasoning = bestReasoning.trim();
                logger.info('zai_text', `UI tier done on attempt ${attempt} (${result.text.length} chars)`, meta);
                return result;
            }

            if (attempt < UI_MAX_RETRIES) {
                const backoff = backoffMs();
                logger.warn('zai_text', `Attempt ${attempt} failed (${lastError || 'no usable response'}), retrying in ${backoff}ms...`, meta);
                await sleep(backoff, backoff + 500);
                continue;
            }
            return {
                error: `Empty response from Z.ai after ${UI_MAX_RETRIES} attempts. Last reason: ${lastError || 'unknown'}.`,
                retryable: true
            };

        } catch (err) {
            const pageError = normalizePageError(err, meta);
            if (pageError && !pageError.retryable) return pageError;
            lastError = pageError?.error || err.message;
            if (attempt < UI_MAX_RETRIES) {
                const backoff = backoffMs();
                logger.warn('zai_text', `Attempt ${attempt} threw: ${lastError}, retrying in ${backoff}ms...`, meta);
                await sleep(backoff, backoff + 500);
                continue;
            }
            return pageError || { error: `Generation failed: ${err.message}` };
        }
    }

    return { error: `Generation failed after ${UI_MAX_RETRIES} attempts: ${lastError}`, retryable: true };
}

// ---------------------------------------------------------------------------
// Core entry point
// ---------------------------------------------------------------------------

/**
 * Core generation entry point. Tier 1 (direct API) first; Tier 2 (UI) on
 * fallback or when the model is explicitly UI-only.
 */
async function generate(context, prompt, imgPaths, modelId, meta = {}) {
    const modelConfig = manifest.models.find(m => m.id === modelId) || {};
    const conversationId = meta.conversationId || null;
    const session = conversationId ? sessionCache.get(conversationId) : null;
    const sessionReusable = !!(session && session.page === context.page);

    // Tier 1 — direct API (skipped for uiOnly models).
    if (!modelConfig.uiOnly) {
        try {
            const direct = await generateViaDirectApi(context, prompt, modelId, modelConfig, meta);
            if (direct.text) return direct;
            if (direct.tier === 'fatal') return { error: direct.error, retryable: false };
            logger.warn('zai_text', `Direct API unavailable (${direct.error}) — using UI tier`, meta);
        } catch (e) {
            logger.warn('zai_text', `Direct API threw (${e.message}) — using UI tier`, meta);
        }
    }

    // Tier 2 — UI fallback. Session reuse: if we have a cached chat on this
    // same page, stay on that chat URL instead of a fresh chat.
    if (sessionReusable && session.chatUrl) {
        try {
            await gotoWithCheck(context.page, session.chatUrl);
        } catch { /* fall through to normal UI flow */ }
    }

    const uiResult = await generateViaUi(context, prompt, modelId, modelConfig, meta);

    // Remember the chat URL for session continuity on the UI tier.
    if (!uiResult.error && conversationId && !sessionReusable) {
        const url = context.page.url();
        if (url.includes('chat.z.ai/c/')) {
            rememberSession(conversationId, context.page, '', null);
            const s = sessionCache.get(conversationId);
            if (s) s.chatUrl = url;
        }
    }
    return uiResult;
}

/**
 * Adapter manifest — the contract every adapter must export.
 */
export const manifest = {
    id: 'zai_text',
    displayName: 'Z.ai (GLM, Text)',
    description: 'Drives https://chat.z.ai/ — direct /api/v2/chat/completions calls with '
        + 'UI fallback. Retries congestion automatically (peak-hours dialog auto-dismiss). '
        + 'Supports thinking variants and agent mode (UI tier).',

    configSchema: [],

    getTargetUrl(/* config, workerConfig */) {
        return TARGET_URL;
    },

    models: [
        { id: 'glm-5.2',            codeName: 'GLM-5.2',            apiName: 'glm-5.2',  imagePolicy: 'optional', type: 'text' },
        { id: 'glm-5.2-thinking',   codeName: 'GLM-5.2',            apiName: 'glm-5.2',  imagePolicy: 'optional', type: 'text', thinking: true },
        { id: 'glm-5.1',            codeName: 'GLM-5.1',            apiName: 'glm-5.1',  imagePolicy: 'optional', type: 'text' },
        { id: 'glm-5.1-thinking',   codeName: 'GLM-5.1',            apiName: 'glm-5.1',  imagePolicy: 'optional', type: 'text', thinking: true },
        { id: 'glm-5',              codeName: 'GLM-5',              apiName: 'glm-5',    imagePolicy: 'optional', type: 'text' },
        { id: 'glm-5-thinking',     codeName: 'GLM-5 Thinking',     apiName: 'glm-5',    imagePolicy: 'optional', type: 'text', thinking: true },
        { id: 'glm-5-search',       codeName: 'GLM-5',              apiName: 'glm-5',    imagePolicy: 'optional', type: 'text', webSearch: true },
        { id: 'glm-5.2-agent',      codeName: 'GLM-5.2',            apiName: 'glm-5.2',  imagePolicy: 'optional', type: 'text', agent: true },
        { id: 'glm-4.6',            codeName: 'GLM-4.6',            apiName: 'glm-4.6',  imagePolicy: 'optional', type: 'text' },
        { id: 'glm-4.5',            codeName: 'GLM-4.5',            apiName: 'glm-4.5',  imagePolicy: 'optional', type: 'text' }
    ],

    navigationHandlers: [],

    generate
};
