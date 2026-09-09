// src/backend/adapter/chatgpt_text.js
/**
 * @fileoverview ChatGPT 文本生成适配器
 */

import {
    sleep,
    humanType,
    safeClick,
    uploadFilesViaChooser
} from '../engine/utils.js';
import {
    normalizePageError,
    waitForInput,
    gotoWithCheck
} from '../utils/index.js';
import { logger } from '../../utils/logger.js';

// --- Configuration constants ---
const TARGET_URL = 'https://chatgpt.com/'; // Base URL
const INPUT_SELECTOR = '.ProseMirror';

// --- Session continuity cache ---
// Maps conversationId → { page, chatUrl }
// When a request carries meta.conversationId, the adapter reuses the chat URL
// from the previous turn instead of opening a new chat. This preserves the
// web UI's own conversation history so the model sees real context, not
// a flattened re-paste of prior turns.
//
// The cache is per-page (each Worker has its own page object), so we key
// by conversationId only — the PoolManager's conversationAffinity map
// ensures the same conversationId lands on the same Worker/page.
const sessionCache = new Map();

/**
 * 通过 UI 选择模型
 * @param {import('playwright-core').Page} page - 页面对象
 * @param {string} codeName - 模型 codeName
 * @param {object} meta - 日志元数据
 * @returns {Promise<boolean>} 是否成功选择了模型
 */
async function selectModel(page, codeName, meta = {}) {
    try {
        // 1. 点击模型选择按钮。ChatGPT 网页经常改 aria-label，优先用 data-testid，再回退到可见文本。
        const candidates = [
            page.locator('[data-testid="model-switcher-dropdown-button"]'),
            page.getByRole('button', { name: /Model selector|models?|ChatGPT|GPT|Instant|Thinking|Pro/i }),
            page.locator('button').filter({ hasText: /ChatGPT|GPT|Instant|Thinking|Pro/i })
        ];
        let modelSelectorBtn = null;
        for (const candidate of candidates) {
            if (await candidate.count().catch(() => 0)) {
                modelSelectorBtn = candidate.first();
                break;
            }
        }
        if (!modelSelectorBtn) {
            logger.warn('适配器', '未找到模型选择器按钮，跳过选择模型', meta);
            return false;
        }

        await modelSelectorBtn.waitFor({ timeout: 5000 });
        await safeClick(page, modelSelectorBtn, { bias: 'button' });
        await sleep(500, 800);

        // 2. 检查是否有 Legacy models 选项
        const legacyMenuItem = page.getByRole('menuitem', { name: /^Legacy models/ });
        const legacyExists = await legacyMenuItem.count();
        if (legacyExists > 0) {
            logger.debug('适配器', '发现 Legacy models 选项，正在点击...', meta);
            await safeClick(page, legacyMenuItem, { bias: 'button' });
            await sleep(300, 500);
        }

        // 3. 查找匹配 codeName 开头的 menuitem 或 menuitemradio
        let targetMenuItem = page.getByRole('menuitemradio', { name: new RegExp(`^${codeName}`, 'i') });
        let targetExists = await targetMenuItem.count();
        if (targetExists === 0) {
            targetMenuItem = page.getByRole('menuitem', { name: new RegExp(`^${codeName}`, 'i') });
            targetExists = await targetMenuItem.count();
        }

        if (targetExists > 0) {
            logger.info('适配器', `正在选择模型: ${codeName}`, meta);
            await safeClick(page, targetMenuItem.first(), { bias: 'button' });
            return true;
        } else {
            logger.debug('适配器', `未找到模型 ${codeName}，使用默认模型`, meta);
            // 点击空白区域关闭菜单
            await page.keyboard.press('Escape');
            return false;
        }
    } catch (e) {
        logger.warn('适配器', `选择模型失败: ${e.message}`, meta);
        // 尝试关闭菜单
        await page.keyboard.press('Escape').catch(() => { });
        return false;
    }
}

/**
 * 执行文本生成任务
 * @param {object} context - 浏览器上下文 { page, config }
 * @param {string} prompt - 提示词
 * @param {string[]} imgPaths - 图片路径数组
 * @param {string} [modelId] - 模型 ID
 * @param {object} [meta={}] - 日志元数据
 * @returns {Promise<{text?: string, error?: string}>}
 */
async function generate(context, prompt, imgPaths, modelId, meta = {}) {
    const { page, config } = context;
    const waitTimeout = config?.backend?.pool?.waitTimeout ?? 120000;
    const sendBtnLocator = page.getByRole('button', { name: 'Send prompt' });
    const conversationId = meta.conversationId || null;

    try {
        const useTemp = config?.backend?.adapter?.chatgpt_text?.temporaryChat || false;
        const targetUrl = useTemp ? 'https://chatgpt.com/?temporary-chat=true' : 'https://chatgpt.com/';

        // --- Session continuity ---
        // If we have a cached chat URL for this conversationId AND the page is
        // still on that URL, skip navigation entirely (the chat is already loaded).
        // If we have a cached URL but the page navigated away, go back to it.
        const cached = conversationId ? sessionCache.get(conversationId) : null;
        if (cached && cached.page === page) {
            const currentUrl = page.url();
            if (currentUrl.includes('chatgpt.com/c/') && currentUrl === cached.chatUrl) {
                logger.info('chatgpt_text', 'Reusing existing chat session (same URL)', meta);
            } else {
                logger.info('chatgpt_text', 'Navigating back to cached chat URL', { ...meta, chatUrl: cached.chatUrl });
                await gotoWithCheck(page, cached.chatUrl);
            }
        } else {
            logger.info('chatgpt_text', 'Opening new chat...', meta);
            await gotoWithCheck(page, targetUrl);
        }

        // If we reused a session, we can skip model selection — the model
        // is already set from the first turn.
        const isSessionReuse = !!(cached && cached.page === page);

        // 1. Wait for the input box to load
        await waitForInput(page, INPUT_SELECTOR, { click: false });

        // 2. Select model (skip on session reuse — already selected)
        if (modelId && !isSessionReuse) {
            const modelConfig = manifest.models.find(m => m.id === modelId);
            if (modelConfig && modelConfig.codeName) {
                await selectModel(page, modelConfig.codeName, meta);
            } else {
                logger.info('chatgpt_text', `Unknown or unspecified model (${modelId}), skipping model selection`, meta);
            }
        }

        // 3. Upload images (double-click "Add files and more" button)
        if (imgPaths && imgPaths.length > 0) {
            logger.info('chatgpt_text', `Uploading ${imgPaths.length} image(s)...`, meta);
            const expectedUploads = imgPaths.length;
            let uploadedCount = 0;
            let processedCount = 0;

            logger.debug('chatgpt_text', 'Double-clicking Add files button...', meta);
            const addFilesBtn = page.getByRole('button', { name: 'Add files and more' });

            await uploadFilesViaChooser(page, addFilesBtn, imgPaths, {
                clickAction: 'dblclick',
                uploadValidator: (response) => {
                    const url = response.url();
                    if (response.status() === 200) {
                        if (url.includes('backend-api/files') && !url.includes('process_upload_stream')) {
                            uploadedCount++;
                            logger.debug('chatgpt_text', `Upload progress: ${uploadedCount}/${expectedUploads}`, meta);
                            return false;
                        }
                        if (url.includes('backend-api/files/process_upload_stream')) {
                            processedCount++;
                            logger.info('chatgpt_text', `Image processing: ${processedCount}/${expectedUploads}`, meta);
                            if (processedCount >= expectedUploads) return true;
                        }
                    }
                    return false;
                }
            }, meta);
        }

        // 4. Type the prompt
        logger.info('chatgpt_text', 'Typing prompt...', meta);
        await safeClick(page, INPUT_SELECTOR, { bias: 'input' });
        await humanType(page, INPUT_SELECTOR, prompt);

        // 5. Arm SSE listener BEFORE sending (avoid race condition)

        let textContent = '';
        let isComplete = false;
        let targetMessageId = null;  // Only track channel: "final" messages

        const responsePromise = page.waitForResponse(async (response) => {
            const url = response.url();
            if (!url.includes('backend-api/f/conversation')) return false;
            if (response.request().method() !== 'POST') return false;
            if (response.status() !== 200) return false;

            try {
                const body = await response.text();
                const lines = body.split('\n');

                for (const line of lines) {
                    if (!line.startsWith('data: ')) continue;

                    const dataStr = line.slice(6).trim();
                    if (dataStr === '[DONE]') {
                        isComplete = true;
                        continue;
                    }

                    try {
                        const data = JSON.parse(dataStr);

                        // Detect target message (assistant role, channel: "final", content_type: "text")
                        if (data.v?.message?.author?.role === 'assistant' &&
                            data.v?.message?.channel === 'final' &&
                            data.v?.message?.content?.content_type === 'text') {
                            targetMessageId = data.v.message.id;
                            const parts = data.v.message.content.parts;
                            textContent = (parts && parts[0]) || '';
                        }

                        // All content accumulation only happens after targetMessageId is set
                        // (prevents collecting commentary / thinking channel content)
                        if (!targetMessageId) continue;

                        // Accumulate delta content (append operation, top-level path)
                        if (data.o === 'append' && data.p === '/message/content/parts/0' && data.v) {
                            textContent += data.v;
                        }

                        // patch operation with append (array format)
                        if (Array.isArray(data.v)) {
                            for (const patch of data.v) {
                                if (patch.o === 'append' && patch.p === '/message/content/parts/0' && patch.v) {
                                    textContent += patch.v;
                                }
                                if (patch.p === '/message/status' && patch.v === 'finished_successfully') {
                                    isComplete = true;
                                }
                            }
                        }

                        if (data.type === 'message_stream_complete') {
                            isComplete = true;
                        }
                    } catch {
                        // Ignore parse errors on individual lines
                    }
                }

                return isComplete;
            } catch {
                return false;
            }
        }, { timeout: waitTimeout });

        // 6. Send the prompt
        logger.debug('chatgpt_text', 'Sending prompt...', meta);
        await page.keyboard.press('Enter');

        logger.info('chatgpt_text', 'Waiting for response...', meta);

        // 7. Wait for the SSE response to complete
        try {
            await responsePromise;
        } catch (e) {
            const pageError = normalizePageError(e, meta);
            if (pageError) return pageError;
            throw e;
        }

        // --- Capture the canonical chat URL for session continuity ---
        // After the first response, ChatGPT redirects to chatgpt.com/c/<conversation_id>
        // We capture this URL so subsequent turns with the same conversationId
        // can navigate directly to this chat instead of starting fresh.
        if (conversationId) {
            const chatUrl = page.url();
            if (chatUrl.includes('chatgpt.com/c/')) {
                sessionCache.set(conversationId, { page, chatUrl });
                logger.debug('chatgpt_text', `Cached chat URL for conversationId=${conversationId}: ${chatUrl}`, meta);
            }
        }

        if (!textContent || textContent.trim() === '') {
            logger.warn('chatgpt_text', 'SSE yielded no text, falling back to DOM extraction...', meta);
            try {
                const domWaitTimeout = Math.min(waitTimeout, 60000);
                const extractAssistantText = () => {
                    const rejectExact = new Set(['Thinking', 'Instant', 'Pro', 'ChatGPT']);
                    const clean = (value) => (value || '')
                        .replace(/^ChatGPT said:\s*/i, '')
                        .replace(/\u00a0/g, ' ')
                        .trim();
                    const acceptable = (value) => {
                        const text = clean(value);
                        if (!text || rejectExact.has(text)) return '';
                        if (/^(Thinking|Instant|Pro)\s*$/i.test(text)) return '';
                        if (/^\d+\s*\/\s*\d+$/.test(text)) return '';
                        return text;
                    };

                    const nodes = Array.from(document.querySelectorAll('[data-message-author-role="assistant"]'));
                    for (let i = nodes.length - 1; i >= 0; i--) {
                        const node = nodes[i];
                        const preferred = Array.from(node.querySelectorAll('.markdown, .prose, [data-message-content-part]'));
                        for (let j = preferred.length - 1; j >= 0; j--) {
                            const text = acceptable(preferred[j].innerText || preferred[j].textContent);
                            if (text) return text;
                        }

                        const lines = clean(node.innerText || node.textContent)
                            .split('\n')
                            .map(line => clean(line))
                            .filter(Boolean)
                            .filter(line => !rejectExact.has(line));
                        const text = acceptable(lines.join('\n'));
                        if (text) return text;
                    }
                    return '';
                };

                const isGenerating = () => {
                    const text = document.body.innerText || '';
                    if (/Thinking\.\.\.|Thinking…|正在思考|思考中/.test(text)) return true;
                    const buttons = Array.from(document.querySelectorAll('button'));
                    return buttons.some((button) => {
                        const label = `${button.getAttribute('aria-label') || ''} ${button.innerText || button.textContent || ''}`;
                        return /stop generating|stop streaming|停止生成|停止回答|cancel/i.test(label);
                    });
                };

                await page.waitForFunction(extractAssistantText, null, { timeout: domWaitTimeout }).catch(() => { });

                let domText = '';
                let lastText = '';
                let stableCount = 0;
                const stableStartedAt = Date.now();
                while (Date.now() - stableStartedAt < domWaitTimeout) {
                    const currentText = await page.evaluate(extractAssistantText);
                    const generating = await page.evaluate(isGenerating).catch(() => false);
                    if (currentText && currentText === lastText && !generating) {
                        stableCount++;
                    } else {
                        stableCount = 0;
                        lastText = currentText || lastText || '';
                    }

                    if (lastText && !generating && stableCount >= 8) {
                        domText = lastText;
                        break;
                    }

                    await sleep(1200, 1600);
                }

                if (!domText) {
                    domText = lastText || await page.evaluate(extractAssistantText);
                }

                if (domText && domText.trim()) {
                    textContent = domText.trim();
                    logger.info('chatgpt_text', `DOM fallback succeeded (${textContent.length} chars)`, meta);
                }
            } catch (e) {
                logger.warn('chatgpt_text', `DOM fallback failed: ${e.message}`, meta);
            }
        }

        if (!textContent || textContent.trim() === '') {
            logger.warn('chatgpt_text', 'Response is empty', meta);
            return { error: 'Response is empty' };
        }

        logger.info('chatgpt_text', `Text received (${textContent.length} chars)`, meta);
        logger.info('chatgpt_text', 'Generation complete', meta);
        return { text: textContent.trim() };

    } catch (err) {
        const pageError = normalizePageError(err, meta);
        if (pageError) return pageError;

        logger.error('chatgpt_text', 'Generation failed', { ...meta, error: err.message });
        return { error: `Generation failed: ${err.message}` };
    } finally { }
}

/**
 * 适配器 manifest
 */
export const manifest = {
    id: 'chatgpt_text',
    displayName: 'ChatGPT (文本生成)',
    description: '使用 ChatGPT 官网生成文本，支持多模型切换和图片上传。需要已登录的 ChatGPT 账户，若需要选择模型，请使用会员账号 (包含 K12 教室认证账号)。',

    // 配置项模式
    configSchema: [
        {
            key: 'temporaryChat',
            label: '临时对话',
            type: 'boolean',
            default: false,
            note: '开启后将使用临时对话模式 (?temporary-chat=true)'
        }
    ],

    // 入口 URL
    getTargetUrl(config, workerConfig) {
        const useTemp = config?.backend?.adapter?.chatgpt_text?.temporaryChat || false;
        return useTemp ? 'https://chatgpt.com/?temporary-chat=true' : 'https://chatgpt.com/';
    },

    // 模型列表
    models: [
        { id: 'gpt-instant', codeName: 'Instant', imagePolicy: 'optional', type: 'text' },
        { id: 'gpt-thinking', codeName: 'Thinking', imagePolicy: 'optional', type: 'text' },
        { id: 'gpt-pro', codeName: 'Pro', imagePolicy: 'optional', type: 'text' }
    ],

    // 无需导航处理器
    navigationHandlers: [],

    // 核心文本生成方法
    generate
};