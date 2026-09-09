// src/backend/adapter/deepseek_text.js
/**
 * @fileoverview DeepSeek 文本生成适配器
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

// --- Configuration constants ---
const TARGET_URL = 'https://chat.deepseek.com/';
const INPUT_SELECTOR = 'textarea';

// --- Session continuity cache ---
// Maps conversationId → { page, chatUrl }
// DeepSeek URLs look like: https://chat.deepseek.com/a/chat/s/<session_id>
const sessionCache = new Map();

/**
 * 切换功能按钮状态
 * @param {import('playwright-core').Page} page - 页面对象
 * @param {string} buttonName - 按钮名称 (DeepThink / Search)
 * @param {boolean} targetState - 目标状态 (true=开启, false=关闭)
 * @param {object} meta - 日志元数据
 * @returns {Promise<boolean>} 是否成功切换
 */
async function toggleButton(page, buttonName, targetState, meta = {}) {
    try {
        const btn = page.getByRole('button', { name: buttonName });
        const btnCount = await btn.count();
        if (btnCount === 0) {
            logger.debug('适配器', `未找到 ${buttonName} 按钮`, meta);
            return false;
        }

        // 获取当前状态 (检查 class 是否包含 ds-toggle-button--selected)
        const isSelected = await btn.evaluate(el => el.classList.contains('ds-toggle-button--selected'));

        if (isSelected !== targetState) {
            logger.info('适配器', `切换 ${buttonName}: ${isSelected} -> ${targetState}`, meta);
            await safeClick(page, btn, { bias: 'button' });
            await sleep(300, 500);
            return true;
        } else {
            logger.debug('适配器', `${buttonName} 已是目标状态: ${targetState}`, meta);
            return true;
        }
    } catch (e) {
        logger.warn('适配器', `切换 ${buttonName} 失败: ${e.message}`, meta);
        return false;
    }
}

/**
 * 配置模型功能 (thinking / search)
 * @param {import('playwright-core').Page} page - 页面对象
 * @param {object} modelConfig - 模型配置
 * @param {object} meta - 日志元数据
 */
async function configureModel(page, modelConfig, meta = {}) {
    const thinking = modelConfig?.thinking || false;
    const search = modelConfig?.search || false;

    // 切换 DeepThink 状态
    await toggleButton(page, 'DeepThink', thinking, meta);
    await sleep(200, 400);

    // 切换 Search 状态
    await toggleButton(page, 'Search', search, meta);
    await sleep(200, 400);
}

/**
 * 执行文本生成任务
 * @param {object} context - 浏览器上下文 { page, config }
 * @param {string} prompt - 提示词
 * @param {string[]} imgPaths - 图片路径数组 (此适配器不支持)
 * @param {string} [modelId] - 模型 ID
 * @param {object} [meta={}] - 日志元数据
 * @returns {Promise<{text?: string, reasoning?: string, error?: string}>}
 */
async function generate(context, prompt, imgPaths, modelId, meta = {}) {
    const { page, config } = context;
    const waitTimeout = config?.backend?.pool?.waitTimeout ?? 120000;
    const conversationId = meta.conversationId || null;

    try {
        // --- Session continuity ---
        const cached = conversationId ? sessionCache.get(conversationId) : null;
        if (cached && cached.page === page) {
            const currentUrl = page.url();
            if (currentUrl.includes('chat.deepseek.com/a/chat/s/') && currentUrl === cached.chatUrl) {
                logger.info('deepseek_text', 'Reusing existing chat session (same URL)', meta);
            } else {
                logger.info('deepseek_text', 'Navigating back to cached chat URL', { ...meta, chatUrl: cached.chatUrl });
                await gotoWithCheck(page, cached.chatUrl);
            }
        } else {
            logger.info('deepseek_text', 'Opening new chat...', meta);
            await gotoWithCheck(page, TARGET_URL);
        }

        const isSessionReuse = !!(cached && cached.page === page);

        // 1. Wait for the input box to load
        await waitForInput(page, INPUT_SELECTOR, { click: false });

        // 1.5 Switch Instant/Expert mode (skip on session reuse — already set)
        if (!isSessionReuse) {
            try {
                const isExpert = modelId ? modelId.endsWith('-expert') : false;
                const targetType = isExpert ? 'expert' : 'default';
                const modeBtn = page.locator(`div[data-model-type="${targetType}"]`).first();

                if (await modeBtn.count() > 0) {
                    logger.info('deepseek_text', `Switching to ${isExpert ? 'Expert' : 'Instant'} mode...`, meta);
                    await safeClick(page, modeBtn, { bias: 'button' });
                    await sleep(300, 500);
                }
            } catch (e) {
                logger.debug('deepseek_text', `Mode switch failed (some accounts may not have this): ${e.message}`, meta);
            }
        }

        // 2. Configure model features (thinking / search) — skip on session reuse
        if (!isSessionReuse) {
            const modelConfig = manifest.models.find(m => m.id === modelId);
            if (modelConfig) {
                await configureModel(page, modelConfig, meta);
            }
        }

        // 3. Type the prompt
        logger.info('deepseek_text', 'Typing prompt...', meta);
        await safeClick(page, INPUT_SELECTOR, { bias: 'input' });
        await humanType(page, INPUT_SELECTOR, prompt);
        await sleep(300, 500);

        // 4. Arm API listener BEFORE sending

        let textContent = '';
        let thinkingContent = '';  // thinking 内容
        let isComplete = false;
        let isCollecting = false;  // 当前最后一个 fragment 是否为 RESPONSE 类型
        let isCollectingThinking = false;  // 是否正在收集 thinking

        const responsePromise = page.waitForResponse(async (response) => {
            const url = response.url();
            if (!url.includes('chat/completion')) return false;
            if (response.request().method() !== 'POST') return false;
            if (response.status() !== 200) return false;

            try {
                const body = await response.text();
                const lines = body.split('\n');

                for (const line of lines) {
                    // 跳过事件行和空行
                    if (line.startsWith('event:') || !line.startsWith('data:')) continue;

                    const dataStr = line.slice(5).trim();
                    if (!dataStr || dataStr === '{}') continue;

                    try {
                        const data = JSON.parse(dataStr);

                        // --- 处理 fragment 列表变更，更新 isCollecting 状态 ---

                        // 初始响应中可能已有 fragments (如 THINK / SEARCH / RESPONSE)
                        if (data.v?.response?.fragments && Array.isArray(data.v.response.fragments)) {
                            for (const fragment of data.v.response.fragments) {
                                if (fragment.type === 'RESPONSE') {
                                    isCollecting = true;
                                    isCollectingThinking = false;
                                    if (fragment.content) textContent += fragment.content;
                                } else if (fragment.type === 'THINK') {
                                    // DeepSeek 使用 THINK (不是 THINKING)
                                    isCollectingThinking = true;
                                    isCollecting = false;
                                    if (fragment.content) thinkingContent += fragment.content;
                                } else {
                                    isCollecting = false;
                                    isCollectingThinking = false;
                                }
                            }
                        }

                        // fragments APPEND - 新增 fragment (非 BATCH)
                        if (data.p === 'response/fragments' && data.o === 'APPEND' && Array.isArray(data.v)) {
                            for (const fragment of data.v) {
                                if (fragment.type === 'RESPONSE') {
                                    isCollecting = true;
                                    isCollectingThinking = false;
                                    if (fragment.content) textContent += fragment.content;
                                } else if (fragment.type === 'THINK') {
                                    isCollectingThinking = true;
                                    isCollecting = false;
                                    if (fragment.content) thinkingContent += fragment.content;
                                } else {
                                    isCollecting = false;
                                    isCollectingThinking = false;
                                }
                            }
                        }

                        // BATCH 操作中的 fragments
                        if (data.o === 'BATCH' && data.p === 'response' && Array.isArray(data.v)) {
                            for (const item of data.v) {
                                if (item.p === 'fragments' && item.o === 'APPEND' && Array.isArray(item.v)) {
                                    for (const fragment of item.v) {
                                        if (fragment.type === 'RESPONSE') {
                                            isCollecting = true;
                                            isCollectingThinking = false;
                                            if (fragment.content) textContent += fragment.content;
                                        } else if (fragment.type === 'THINK') {
                                            isCollectingThinking = true;
                                            isCollecting = false;
                                            if (fragment.content) thinkingContent += fragment.content;
                                        } else {
                                            isCollecting = false;
                                            isCollectingThinking = false;
                                        }
                                    }
                                }
                                // 检查是否完成 (quasi_status 或 status)
                                if ((item.p === 'status' || item.p === 'quasi_status') && item.v === 'FINISHED') {
                                    isComplete = true;
                                }
                            }
                        }

                        // --- 处理文本内容追加 ---

                        // 带路径的 content 操作 (如 response/fragments/-1/content)
                        if (data.p && typeof data.v === 'string') {
                            const match = data.p.match(/response\/fragments\/(-?\d+)\/content/);
                            if (match) {
                                if (isCollecting) {
                                    textContent += data.v;
                                } else if (isCollectingThinking) {
                                    thinkingContent += data.v;
                                }
                            }
                        }

                        // 纯文本追加 (只有 v 字符串，没有 p 和 o)
                        if (data.v && typeof data.v === 'string' && !data.p && !data.o) {
                            if (isCollecting) {
                                textContent += data.v;
                            } else if (isCollectingThinking) {
                                thinkingContent += data.v;
                            }
                        }

                        // --- 检查完成信号 ---

                        // 独立的 status SET 操作
                        if (data.p === 'response/status' && data.o === 'SET' && data.v === 'FINISHED') {
                            isComplete = true;
                        }
                    } catch {
                        // 忽略解析错误
                    }
                }

                return isComplete;
            } catch {
                return false;
            }
        }, { timeout: waitTimeout });

        // 5. Send the prompt
        logger.debug('deepseek_text', 'Sending prompt...', meta);
        await page.keyboard.press('Enter');

        logger.info('deepseek_text', 'Waiting for response...', meta);

        // 6. Wait for the API response
        try {
            await responsePromise;
        } catch (e) {
            const pageError = normalizePageError(e, meta);
            if (pageError) return pageError;
            throw e;
        }

        // --- Capture the canonical chat URL for session continuity ---
        // DeepSeek redirects to chat.deepseek.com/a/chat/s/<session_id> after first message
        if (conversationId) {
            const chatUrl = page.url();
            if (chatUrl.includes('chat.deepseek.com/a/chat/s/')) {
                sessionCache.set(conversationId, { page, chatUrl });
                logger.debug('deepseek_text', `Cached chat URL for conversationId=${conversationId}: ${chatUrl}`, meta);
            }
        }

        if (!textContent || textContent.trim() === '') {
            logger.warn('deepseek_text', 'Response is empty', meta);
            return { error: 'Response is empty' };
        }

        logger.info('deepseek_text', `Text received (${textContent.length} chars)`, meta);
        logger.info('deepseek_text', 'Generation complete', meta);

        const trimmedThinking = thinkingContent.trim();
        const result = { text: textContent.trim() };

        // Include reasoning if thinking mode produced content
        if (trimmedThinking) {
            logger.info('deepseek_text', `Thinking process captured (${trimmedThinking.length} chars)`, meta);
            result.reasoning = trimmedThinking;
        }
        return result;

    } catch (err) {
        const pageError = normalizePageError(err, meta);
        if (pageError) return pageError;
        logger.error('deepseek_text', 'Generation failed', { ...meta, error: err.message });
        return { error: `Generation failed: ${err.message}` };
    } finally { }
}

/**
 * 适配器 manifest
 */
export const manifest = {
    id: 'deepseek_text',
    displayName: 'DeepSeek (文本生成)',
    description: '使用 DeepSeek 官网生成文本，支持 DeepThink 深度思考和 Search 搜索模式。需要已登录的 DeepSeek 账户。',

    // 入口 URL
    getTargetUrl(config, workerConfig) {
        return TARGET_URL;
    },

    // 模型列表
    models: [
        { id: 'deepseek', imagePolicy: 'forbidden' },
        { id: 'deepseek-thinking', imagePolicy: 'forbidden', thinking: true },
        { id: 'deepseek-search', imagePolicy: 'forbidden', search: true },
        { id: 'deepseek-thinking-search', imagePolicy: 'forbidden', thinking: true, search: true },
        { id: 'deepseek-expert', imagePolicy: 'forbidden' },
        { id: 'deepseek-thinking-expert', imagePolicy: 'forbidden', thinking: true },
        { id: 'deepseek-search-expert', imagePolicy: 'forbidden', search: true },
        { id: 'deepseek-thinking-search-expert', imagePolicy: 'forbidden', thinking: true, search: true },
    ],

    // 无需导航处理器
    navigationHandlers: [],

    // 核心文本生成方法
    generate
};