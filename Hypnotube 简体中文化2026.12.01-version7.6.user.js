// ==UserScript==
// @name         Hypnotube 简体中文化
// @namespace    https://admin.com
// @version      2026.12.01-version7.6
// @description  Hypnotube 全页面汉化(本地词库+谷歌机翻)、广告净化、视频首屏居中与UI美化、视频展示页提供更多种实时排序方式、登录后自动返回原页面、音量1%精细控制(滚轮+OSD提示)、播放列表物理重构(自动聚焦当前视频)、翻译状态可视化(排队/翻译中/失败/拒译分级标记+一键重试)、跨标签页风控锁、品牌误译兜底修复、失败清单逐块重试
// @author       admin
// @match        *://*.hypnotube.com/*
// @match        *://hypnotube.com/*
// @connect      translate.googleapis.com
// @connect      google.com
// @connect      www.google.com
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @run-at       document-end
// @icon         
// ==/UserScript==

(function () {
    'use strict';

    // ════════════════════════════════════════════════════════════════════════
    // § 1  基础工具
    //      负责：配置持久化、面板位置合法性校验、全局状态对象的初始化。
    // ════════════════════════════════════════════════════════════════════════

    // localStorage 中存储用户偏好设置所用的键名。
    // 修改这里即可避免与其他脚本产生键名冲突。
    const STORAGE_KEY = 'hypnotube_cn_settings';

    // 面板在屏幕左下角的默认坐标（单位：像素）。
    // 若用户拖动后的位置超出屏幕，会回退到这里。
    const DEFAULT_POSITION = { left: 20, bottom: 20 };

    /**
     * 检查一个面板坐标是否仍在可见视口范围内。
     *
     * 当用户切换到分辨率更低的设备，或缩小浏览器窗口时，
     * 之前保存的坐标可能会使面板完全飞出屏幕。
     * 这里保留 margin=20px 的"安全边距"，确保面板至少有一小部分可见。
     *
     * @param {object|null} pos  待校验的位置对象 { left, bottom }
     * @returns {boolean}        true 表示位置合法，false 表示需要重置
     */
    function isPositionValid(pos) {
        const PANEL_W = 300, PANEL_H = 430, margin = 20;

        // pos 本身必须是带数字属性的对象
        if (!pos || typeof pos.left !== 'number' || typeof pos.bottom !== 'number') return false;

        // 面板右边缘至少保留 margin px 在屏幕内
        if (pos.left + PANEL_W - margin < 0)         return false;
        // 面板左边缘不能超过屏幕右侧 margin px
        if (pos.left + margin > window.innerWidth)    return false;
        // 面板顶边缘至少保留 margin px 在屏幕内
        if (pos.bottom + PANEL_H - margin < 0)        return false;
        // 面板底边缘不能超过屏幕顶部 margin px
        if (pos.bottom + margin > window.innerHeight) return false;

        return true;
    }

    /**
     * 从 localStorage 读取用户之前保存的设置，并做安全性校验。
     *
     * 如果解析失败（JSON 损坏）或面板坐标越界，
     * 会静默降级处理，不影响脚本正常运行。
     *
     * @returns {object}  合法的设置对象（可能为空对象 {}）
     */
    function loadSettings() {
        try {
            const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');

            // 坐标越界时自动重置，并在控制台留下提示便于调试
            if (saved.panelPosition && !isPositionValid(saved.panelPosition)) {
                console.warn('[HT-CN] 面板位置异常，已自动重置为默认位置');
                saved.panelPosition = { ...DEFAULT_POSITION };
            }

            return saved;
        } catch (e) {
            // JSON.parse 抛出异常时返回空对象，后续逻辑使用默认值填充
            return {};
        }
    }

    // 全局状态对象：所有模块共享同一份引用，修改属性即可同步到各处。
    // Object.assign 先写入默认值，再用已存储的设置覆盖——
    // 这样既保证所有键都有初始值，又能记住用户上次的偏好。
    const state = Object.assign(
        {
            translationEnabled:  true,                      // 页面汉化开关
            hideElementsEnabled: true,                      // 净化页面开关
            statusMarksEnabled:  true,                      // 🆕 翻译状态标记开关（排队/翻译中/失败/拒译的可视化装饰）
            statusLegendOpen:    false,
            statusFailedOpen:    false,                     // 🆕 面板内「图例」是否展开
            minimized:           false,                     // 面板是否最小化
            panelPosition:       { ...DEFAULT_POSITION }    // 面板坐标（展开运算符避免引用共享）
        },
        loadSettings()
    );

    /**
     * 将当前 state 序列化为 JSON 并写入 localStorage。
     * 每次用户操作开关、拖动面板后都应调用此函数，保证刷新页面后设置不丢失。
     */
    function saveSettings() {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    }

    /**
     * 向 <head> 注入一段 CSS 字符串。
     *
     * 使用原生 DOM 操作而非 GM_addStyle，
     * 方便在没有 GM_addStyle 权限的环境中降级使用。
     *
     * @param {string} css  要注入的 CSS 文本
     */
    function STYLE(css) {
        const style = document.createElement('style');
        style.textContent = css;
        document.head.appendChild(style);
    }


    // ════════════════════════════════════════════════════════════════════════
    // § 2  简体中文词库
    //      以「英文原文 → 中文译文」为键值对组织翻译表。
    //      需要新增翻译时，直接在此对象中添加条目即可。
    // ════════════════════════════════════════════════════════════════════════

    // 词库对象：键为页面上出现的英文字符串，值为对应的中文译文。
    // 翻译引擎会自动按键的长度从长到短排序匹配，避免短词干扰长词的替换。
    const dict = {
        "Search":                           "搜索",
        // 在此继续添加更多翻译条目……
    };


    // ════════════════════════════════════════════════════════════════════════
    // § 3  预编译正则
    //      将词库所有键合并为一条正则，页面翻译时只需一次 replace 扫描全文，
    //      效率远高于对每个键逐一调用 replace。
    // ════════════════════════════════════════════════════════════════════════

    // 用于转义正则元字符的模式，防止词库键中的特殊字符（如括号、点号）
    // 被正则引擎误解为语法符号。
    const SPECIAL_RE = /[.*+?^${}()|[\]\\]/g;

    /**
     * 对字符串中的所有正则元字符进行转义。
     *
     * @param {string} k  需要转义的原始字符串
     * @returns {string}  转义后可安全嵌入正则的字符串
     */
    function escapeRe(k) {
        return k.replace(SPECIAL_RE, '\\$&');
    }

    // 将词库的所有键按「长度从长到短」排序后拼接成一条交替正则。
    // 长词优先匹配，避免 "Search Results" 被拆成 "搜索 Results"。
    const regex = new RegExp(
        Object.keys(dict).sort((a, b) => b.length - a.length).map(escapeRe).join('|'), 'g'
    );

    /**
     * 对输入文本执行全局翻译替换。
     *
     * @param {string} text  原始文本
     * @returns {string}     替换后的文本（若无匹配则原样返回）
     */
    function translateText(text) {
        if (!text) return text;
        
        let protectedText = text;
        let extractedUsername = null;
        
        // 🛡️ 动态保护 1：智能识别特定前缀/后缀格式中的用户名
        const usernamePatterns = [
            { pattern: /^(Uploads by|Uploaded by|Messages to|Friends of|Playlists of|Donate to|Profile of)\s+([^-|]+?)(?:\s*[-|].*)?$/i, group: 2 },
            { pattern: /^([^-|]+?)'s\s+(profile|uploads|friends|playlists|messages|wall|videos|images|galleries)(?:\s*[-|].*)?$/i, group: 1 }
        ];
        
        for (const { pattern, group } of usernamePatterns) {
            const match = text.match(pattern);
            if (match) {
                extractedUsername = match[group].trim();
                protectedText = protectedText.split(extractedUsername).join('___HT_PATTERN_USERNAME___');
                break;
            }
        }
        
        // 🛡️ 动态保护 2：全局用户名保护 (如果在个人主页提取到了)
        const globalUsername = window.__ht_current_username;
        let hasGlobalUsername = false;
        if (globalUsername && protectedText.includes(globalUsername)) {
            hasGlobalUsername = true;
            protectedText = protectedText.split(globalUsername).join('___HT_GLOBAL_USERNAME___');
        }
        
        // 🚀 核心修复：使用你原有的 dict 进行替换，彻底抛弃 lowerDict，防止脚本报错崩溃！
        let translated = protectedText.replace(regex, match => dict[match] || match);
        
        // 还原全局用户名
        if (hasGlobalUsername) {
            translated = translated.split('___HT_GLOBAL_USERNAME___').join(globalUsername);
        }
        // 还原模式提取的用户名
        if (extractedUsername) {
            translated = translated.split('___HT_PATTERN_USERNAME___').join(extractedUsername);
        }
        
        return translated;
    }


    // ════════════════════════════════════════════════════════════════════════
    // § 4 翻译模块 (重构版：领地划分模式)
    // ════════════════════════════════════════════════════════════════════════
    const TRANSLATED = Symbol('translated');

    // 🚀 核心：定义谷歌翻译的“静态专属领地”
    const MS_TERRITORY_SELECTORS = [
        '.item-col:not(.item--channel) .item-info .title', // 视频列表标题 (精准排除分类卡片)
        '.item-tr-col h1',                                 // 视频详情页主标题
        '.main-description',                               // 视频简介
        '.tags-block a:not(.link12)',                      // 视频标签 (排除分类链接)
        '.playlist-widget .title',                         // 播放列表名称 及 列表内视频标题
        '.box-container .inner-box-container > p',         // 分类/板块描述文本 (防止被本地词库先手污染)
        '.profile-field-description .sub-desc',            // 个人资料页“关于我”简介
        '.profile-field-joined .sub-desc',                 // 注册时间 (如 February 3rd 2024 -> 2024年2月3日)
        '.profile-field-lastlogin .sub-desc',              // 上次登录时间
        '.profile-field-location .sub-desc',               // 所在地/位置 (通用)
        'title'                                            // 浏览器标签页标题 (Uploads by xxx)
    ].join(',');

    /**
     * 🧠 动态领地检测：结合 CSS 选择器与 URL 上下文，精准区分同构元素
     */
    function checkMsTerritory(el) {
        if (!el || !el.closest) return false;
        
        // 1. 命中静态领地
        if (el.closest(MS_TERRITORY_SELECTORS)) return true;
        
        // 2. 动态领地：仅在播放列表页面 (URL 包含 /playlist/)，才将页面主标题划给谷歌翻译
        // 这样 "ballbusting club" 会被翻译，而首页的 "当前热门" 依然由本地词库处理
        if (window.location.pathname.includes('/playlist/') && el.closest('.title-col--normal h1')) {
            return true;
        }
        
        return false;
    }

    function translateTextNode(node) {
        if (!node || !node.nodeValue) return;
        
        if (node.__originalText === undefined) {
            node.__originalText = node.nodeValue;
        }

        // 🛡️ 豁免区：精准保护个人资料页用户名及全局用户名链接
        const parentEl = node.parentNode;
        if (parentEl && parentEl.closest) {
            // 1. 上传者区域：豁免 .user-name 内的文本，但放行 .sub-label
            if (parentEl.closest('.user-name') && !parentEl.closest('.sub-label')) return;

            // 2. 个人资料页：仅豁免用户名字段 (.profile-field-username)
            if (parentEl.closest('.profile-field-username .sub-desc')) return;

            // 3. 🚀 核心修复：评论区/好友列表用户名豁免 (精准放行性别/年龄)
            const inNameLink = parentEl.closest('.name_normal, .name_premium');
            if (inNameLink && !parentEl.closest('.sub-label')) {
                // 如果节点位于 .item-stats (包含性别、年龄的统计区) 内，则【不豁免】，允许本地词库翻译！
                if (parentEl.closest('.item-stats')) {
                    // 不做任何操作，让它继续往下走进入翻译流程 (Male/N/A 等会被翻译)
                } else {
                    // 否则，它是用户名本身，直接豁免
                    return;
                }
            }
            
            // 4. 豁免 URL (防止 Patreon/以太坊等链接被切碎)
            const trimmedText = node.nodeValue.trim();
            if (/^https?:\/\//.test(trimmedText) || /\.(com|net|org|io|co)\//.test(trimmedText)) return;
        }

        // 🔑 核心判断：使用动态领地检测函数
        const isInMsTerritory = checkMsTerritory(parentEl);

        // 🚀 评论区专属领地：跳过本地词库，留给 TreeWalker 交给谷歌处理
        const isInCommentBlock = parentEl && parentEl.closest && parentEl.closest('.ajax-comments-col .block');

        if (isInMsTerritory || isInCommentBlock) {
            return; 
        }

        // 翻译开关关闭：还原本地词库翻译过的文本
        if (!state.translationEnabled) {
            if (node[TRANSLATED]) {
                node.nodeValue = node.__originalText;
                node[TRANSLATED] = false;
            }
            return;
        }

        // 翻译开关开启：本地词库处理非谷歌领地的文本
        if (!node[TRANSLATED]) {
            const translated = translateText(node.__originalText);
            if (translated !== node.nodeValue) {
                node.nodeValue = translated;
                node[TRANSLATED] = true;
            }
        }
    }

    function translateAttributes(el) {
        // 🚀 核心防守 1：谷歌领地防守 (使用动态检测)
        if (checkMsTerritory(el)) return;
        if (el.querySelector && el.querySelector(MS_TERRITORY_SELECTORS)) return;
        // 动态防守：播放列表页的主标题容器
        if (window.location.pathname.includes('/playlist/') && el.querySelector('.title-col--normal h1')) return;

        // 🛡️ 核心防守 2：用户名及头像防守 (防止 title 和 alt 被本地词库切碎)
        // 只要元素是用户名链接，或者位于上传者容器内，直接跳过属性翻译！
        if (el.matches && el.matches('.name_normal, .user-name, .submitter-container, .submitter-container *')) {
            return;
        }

        // 🚀 核心修复：使用 data-* 属性存储原始值，防止网站 JS 克隆 DOM 导致引用丢失
        ['title', 'placeholder', 'aria-label', 'alt', 'value'].forEach(attr => {
            const value = el.getAttribute(attr);
            if (!value) return;

            const dataKey = 'data-ht-orig-' + attr;
            // 优先从持久化的 data-* 属性读取原始值，兜底使用当前属性值
            const origValue = el.getAttribute(dataKey) || value;

            if (state.translationEnabled) {
                const translated = translateText(origValue);
                if (translated !== origValue) {
                    el.setAttribute(attr, translated);
                    // 仅在首次翻译时写入原始值备份，避免覆盖
                    if (!el.hasAttribute(dataKey)) {
                        el.setAttribute(dataKey, origValue);
                    }
                }
            } else {
                // 关闭开关时，从 data-* 读取原始值还原，并清理备份属性
                if (el.hasAttribute(dataKey)) {
                    el.setAttribute(attr, origValue);
                    el.removeAttribute(dataKey);
                }
            }
        });
    }

    function walk(node) {
        if (!node) return;
        
        // 🚀 简化 walk：不再需要复杂的 matches 跳过逻辑，全部交给 translateTextNode 同步判断
        
        // 若节点位于控制面板内部，跳过整棵子树
        if (node.nodeType === Node.ELEMENT_NODE && node.closest && node.closest('#ht-panel')) return;

        // 文本节点：直接翻译并返回
        if (node.nodeType === Node.TEXT_NODE) {
            translateTextNode(node);
            return;
        }

        // 非元素节点跳过
        if (node.nodeType !== Node.ELEMENT_NODE) return;

        // 跳过特殊标签
        if (['SCRIPT', 'STYLE', 'TEXTAREA', 'CODE', 'PRE'].includes(node.tagName)) return;

        translateAttributes(node);
        node.childNodes.forEach(walk);
    }

    /**
     * 对整个 <body> 执行一次完整的翻译遍历。
     * 初始化时调用一次；用户切换翻译开关时再调用一次。
     */
    function translatePage() {
        walk(document.body);
        // 同步翻译完成后，触发异步谷歌翻译
        if (state.translationEnabled) {
            translateTitlesAsync();
        } else {
            restoreTitles(); // 关闭开关时还原标题
        }
    }

    // ════════════════════════════════════════════════════════════════════════
    // § 4.1 翻译引擎 (Google Translate 替代版)
    //      由于微软已彻底关闭 edge.microsoft.com 免费端点 (404)，
    //      现替换为 Google Translate 免费 API，无需 Token，稳定可靠。
    // ════════════════════════════════════════════════════════════════════════
    
    const MS_CACHE_KEY = 'ht_translate_cache'; // 缓存键改名，与旧版隔离
    const CACHE_VERSION = 'v7_4_single_retry';

    // 🆕 v7.1：记录最近一次请求失败的原因与风控时间，供 § 4.2 状态标记显示具体失败类型
    let LAST_FAIL_REASON = '';
    let lastBlockedAt = 0;


    // 🆕 v7.5：跨标签页安全的风控弹窗调度
    //   - TAB_ID 持久化到 sessionStorage（刷新后同一标签页 ID 不变）
    //   - 窗口记录落 localStorage，所有标签页参与巡检
    //   - force 只豁免最小间隔，不豁免「已有存活窗口」
    //   - pagehide 不释放窗口记录，避免刷新瞬间锁被放掉
    const CAPTCHA_LOCK_KEY = 'ht_captcha_lock';
    const CAPTCHA_DONE_KEY = 'ht_captcha_done';
    const CAPTCHA_LOCK_TTL = 45000;
    const CAPTCHA_MAX_HOLD = 120000;
    const CAPTCHA_MIN_GAP  = 2000;
    const CAPTCHA_GRACE    = 30000;
    let _tabId = sessionStorage.getItem('ht_tab_id');
    if (!_tabId) { _tabId = Math.random().toString(36).slice(2) + Date.now().toString(36); sessionStorage.setItem('ht_tab_id', _tabId); }
    const TAB_ID = _tabId;
    let lastCaptchaOpenAt = 0, captchaOpening = false, captchaTimer = null;
    function readJsonLS(k){ try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch(e){ return null; } }
    function writeLS(k,v) { try { localStorage.setItem(k,v); } catch(e){} }
    function dropLS(k)    { try { localStorage.removeItem(k); } catch(e){} }
    function captchaLockActive() {
        const l = readJsonLS(CAPTCHA_LOCK_KEY);
        if (!l || !l.at) return false;
        if (Date.now() - l.at > CAPTCHA_LOCK_TTL) { dropLS(CAPTCHA_LOCK_KEY); return false; }
        return true;
    }
    function captchaCooldownActive() { return false; }
    function isWindowAlive(record, allowGrace) {
        if (!record) return false;
        if (record.tab === TAB_ID && window.__ht_captcha_window && !window.__ht_captcha_window.closed) return true;
        if (record.tab !== TAB_ID && Date.now() - record.at < CAPTCHA_LOCK_TTL) return true;
        if (allowGrace && record.tab === TAB_ID && Date.now() - record.at < CAPTCHA_GRACE) return true;
        return false;
    }
    window.addEventListener('storage', e => {
        if (e.key === CAPTCHA_DONE_KEY) {
            setTimeout(() => { if (state.translationEnabled) translateTitlesAsync(); }, 1200);
        } else if (e.key === CAPTCHA_LOCK_KEY) {
            const rec = readJsonLS(CAPTCHA_LOCK_KEY);
            if (rec && rec.tab === TAB_ID && window.__ht_captcha_window && window.__ht_captcha_window.closed) {
                window.__ht_captcha_window = null;
            }
        }
    });
    // 全局巡检：每 1s 检查自己持有的窗口是否已关
    setInterval(() => {
        const rec = readJsonLS(CAPTCHA_LOCK_KEY);
        if (!rec || rec.tab !== TAB_ID) return;
        if (window.__ht_captcha_window && window.__ht_captcha_window.closed) {
            window.__ht_captcha_window = null;
            dropLS(CAPTCHA_LOCK_KEY);
            writeLS(CAPTCHA_DONE_KEY, String(Date.now()));
            setTimeout(() => { if (state.translationEnabled) translateTitlesAsync(); }, 800);
        } else if (!window.__ht_captcha_window && Date.now() - rec.at > CAPTCHA_GRACE) {
            dropLS(CAPTCHA_LOCK_KEY);
        }
    }, 1000);
    function openCaptchaOnce(url, force) {
        // 同 tick 并发闸门
        if (captchaOpening) return;
        captchaOpening = true;
        try {
            // 已有存活窗口 → focus 提示，force 也拦
            const existing = readJsonLS(CAPTCHA_LOCK_KEY);
            if (existing && existing.tab === TAB_ID && !window.__ht_captcha_window) dropLS(CAPTCHA_LOCK_KEY);
            if (isWindowAlive(existing, !force)) {
                if (existing.tab === TAB_ID && window.__ht_captcha_window) {
                    try { window.__ht_captcha_window.focus(); } catch(e){}
                }
                return;
            }
            if (!force && Date.now() - lastCaptchaOpenAt < CAPTCHA_MIN_GAP) return;
            if (!force && captchaLockActive()) {
                console.log('[HT-CN] ⏳ 其它标签页正在验证，本页不重复弹窗');
                return;
            }
            writeLS(CAPTCHA_LOCK_KEY, JSON.stringify({ at: Date.now(), tab: TAB_ID }));
            const check = readJsonLS(CAPTCHA_LOCK_KEY);
            if (!force && (!check || check.tab !== TAB_ID)) return;
            const win = window.open(url, '_blank', 'width=450,height=600,scrollbars=yes');
            lastCaptchaOpenAt = Date.now();
            if (!win) {
                dropLS(CAPTCHA_LOCK_KEY);
                console.warn('[HT-CN] ⚠️ 弹窗被拦截，请允许本站弹窗');
                return;
            }
            window.__ht_captcha_window = win;
            const startedAt = Date.now();
            clearInterval(captchaTimer);
            captchaTimer = setInterval(() => {
                const c = readJsonLS(CAPTCHA_LOCK_KEY);
                if (c && c.tab !== TAB_ID) { clearInterval(captchaTimer); window.__ht_captcha_window = null; return; }
                if (win.closed || Date.now() - startedAt > CAPTCHA_MAX_HOLD) {
                    clearInterval(captchaTimer);
                    window.__ht_captcha_window = null;
                    dropLS(CAPTCHA_LOCK_KEY);
                    writeLS(CAPTCHA_DONE_KEY, String(Date.now()));
                    setTimeout(() => { if (state.translationEnabled) translateTitlesAsync(); }, 800);
                    return;
                }
                writeLS(CAPTCHA_LOCK_KEY, JSON.stringify({ at: Date.now(), tab: TAB_ID }));
            }, 1000);
        } finally {
            captchaOpening = false;
        }
    }
    const BRAND_BAD_RE   = /催眠\s*(?:管道|油管|管|电视|视频网|网站|tube|tv)/gi;
    const BRAND_BAD_TEST = /催眠\s*(?:管道|油管|管|电视|视频网|网站|tube|tv)/i;
    function guardBrands(originalText, translatedText) {
        if (!translatedText) return translatedText;
        let out = restoreBrands(originalText || '', translatedText);
        const hits = (originalText || '').match(BRAND_REGEX);
        if (hits && hits.length) { if (!/hypnotube/i.test(out)) out = out.replace(BRAND_BAD_RE, hits[0]); }
        else if (BRAND_BAD_TEST.test(out)) { out = out.replace(BRAND_BAD_RE, 'Hypnotube'); }
        return out;
    }
    function repairBrandMistranslation() {
        if (BRAND_BAD_TEST.test(document.title)) document.title = document.title.replace(BRAND_BAD_RE, 'Hypnotube');
        document.querySelectorAll('.video-title-translated').forEach(sp => {
            const t = sp.textContent;
            if (t && BRAND_BAD_TEST.test(t)) sp.textContent = t.replace(BRAND_BAD_RE, 'Hypnotube');
        });
        document.querySelectorAll('[data-ht-orig-title]').forEach(el => {
            const t = el.getAttribute('title');
            if (t && BRAND_BAD_TEST.test(t)) el.setAttribute('title', t.replace(BRAND_BAD_RE, 'Hypnotube'));
        });
    }

    function getMsCache() {
        try { 
            const raw = localStorage.getItem(MS_CACHE_KEY);
            if (!raw) return {};
            const parsed = JSON.parse(raw);
            if (parsed.__version !== CACHE_VERSION) {
                localStorage.removeItem(MS_CACHE_KEY);
                return { __version: CACHE_VERSION };
            }
            return parsed;
        } catch { return {}; }
    }
    
    function setMsCache(cache) {
        try {
            cache.__version = CACHE_VERSION;
            const keys = Object.keys(cache).filter(k => k !== '__version');
            if (keys.length > 2000) keys.slice(0, 500).forEach(k => delete cache[k]);
            localStorage.setItem(MS_CACHE_KEY, JSON.stringify(cache));
        } catch {}
    }

    /**
     * 🚀 Google Translate 极限提速版 (大载荷 POST 全并发)
     * 将 CHUNK_SIZE 提升至 50，大幅减少网络请求总次数。
     */
    async function msTranslateBatch(texts) {
        if (!texts.length) return [];
        
        const CHUNK_SIZE = 50; 
        const chunks = [];
        for (let i = 0; i < texts.length; i += CHUNK_SIZE) {
            chunks.push(texts.slice(i, i + CHUNK_SIZE));
        }
        
        const SPLITTER = "\n9527\n"; 
        
        const translateChunk = (chunk) => new Promise((resolve) => {
            const isSingle = chunk.length === 1;
            const payload = isSingle ? chunk[0] : chunk.join(SPLITTER);
            // 🚀 失败时返回 null 占位数组（保持索引对齐），让上层区分“API失败”和“谷歌拒译”
            // 🆕 v7.1：失败时记录原因（风控/网络/超时/解析/分隔符），供状态标记展示
            const fail = (reason) => {
                LAST_FAIL_REASON = reason || 'unknown';
                resolve(new Array(chunk.length).fill(null));
            };
            
            GM_xmlhttpRequest({
                method: 'POST',
                url: 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t',
                headers: { 
                    'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
                    'Accept': '*/*',
                    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
                    'Referer': 'https://translate.google.com/',
                    'Origin': 'https://translate.google.com'
                },
                data: `q=${encodeURIComponent(payload)}`,
                onload: res => {
                    const finalUrl = res.finalUrl || res.responseURL || '';
                    const isBlocked = res.status === 429 || res.status === 503 || 
                                      finalUrl.includes('/sorry/') || 
                                      (res.responseText && (res.responseText.includes('captcha') || res.responseText.includes('unusual traffic')));

                    if (isBlocked) {
                        lastBlockedAt = Date.now();   // 🆕 v7.1：面板提示「触发风控」
                        // 🆕 v7.2：跨标签页独占打开
                        const captchaUrl = finalUrl.includes('/sorry/') ? finalUrl : 'https://www.google.com/sorry/index';
                        openCaptchaOnce(captchaUrl);
                        fail('blocked');
                        return;
                    }

                    try {
                        const parsed = JSON.parse(res.responseText);
                        if (parsed && parsed[0]) {
                            const fullTranslated = parsed[0].map(item => item[0] || '').join('');
                            if (isSingle) {
                                resolve([fullTranslated]);
                            } else {
                                const results = fullTranslated.split(/\s*9527\s*/);
                                if (results.length === chunk.length) resolve(results);
                                else fail('split');
                            }
                            return;
                        }
                    } catch (e) {
                        console.warn('[HT-CN] ⚠️ 解析 Google 响应失败:', e);
                    }
                    fail('parse');
                },
                onerror: () => fail('network'),
                ontimeout: () => fail('timeout'),
                timeout: 20000
            });
        });

        const chunkResults = await Promise.all(chunks.map(translateChunk));
        return chunkResults.flat();
    }

    /**
     * 🚀 季集模式转换 (纯正则，全自动)
     */
    function applySeasonPatterns(out) {
        out = out.replace(/\bS(\d{1,2})\s*[-.]?\s*E(\d{1,3})\b/gi, (m, s, e) => `第${parseInt(s,10)}季 第${parseInt(e,10)}集`);
        out = out.replace(/\bSeason\s*(\d+)\b/gi, (m, n) => `第${parseInt(n,10)}季`);
        out = out.replace(/\bEpisode\s*(\d+)\b/gi, (m, n) => `第${parseInt(n,10)}集`);
        out = out.replace(/\bPart\s*(\d+)\b/gi, (m, n) => `第${parseInt(n,10)}部分`);
        return out;
    }

    /**
     * 🚀 残料二次翻译引擎 (全自动，零词库依赖)
     * 把谷歌漏翻的英文片段单独抠出来，孤立地再发回谷歌。
     * 孤立重发仍被拒译 → 小写 trick + 大小写还原。
     * 只有译文包含中文（证明真的翻译了）才回写，否则原样保留。
     */
    async function polishLeftovers(text) {
        // 匹配连续英文片段（含内部空格），如 "Sissy Hypno"、"Ashi Ashi PMV"
        const fragRegex = /[A-Za-z][A-Za-z'\-]*(?:\s+[A-Za-z][A-Za-z'\-]*)*/g;
        const fragments = [...new Set(text.match(fragRegex) || [])].filter(f => {
            if (f.length < 3) return false;
            // 跳过用户名，避免把人名翻成乱七八糟的东西
            if (window.__ht_current_username && f.includes(window.__ht_current_username)) return false;
            // 🆕 v7.2：品牌词永远不单独送谷歌
            if (/^hypnotube$/i.test(f.trim())) return false;
            return true;
        });
        if (!fragments.length) return text;

        // 批量孤立重发（msTranslateBatch 内部自动合并并发）
        const firstPass = await msTranslateBatch(fragments.map(f => protectBrands(f)));

        let out = text;
        for (let i = 0; i < fragments.length; i++) {
            const frag = fragments[i];
            let trans = firstPass[i] ? restoreBrands(frag, firstPass[i]) : null;

            // 孤立重发仍被拒译 → 小写 trick + 大小写还原（🆕 v7.2：过品牌保护）
            if (!trans || trans === frag) {
                const fragLow = protectBrands(frag.toLowerCase());
                const lrRaw   = (await msTranslateBatch([fragLow]))[0];
                if (lrRaw && lrRaw !== fragLow) {
                    trans = restoreCaseFromOriginal(frag, guardBrands(frag, restoreBrands(frag, lrRaw)));
                }
            }

            // 只有包含中文才回写，否则保留原文（如用户名、PMV 等代号）
            if (trans && trans !== frag && /[\u4e00-\u9fa5]/.test(trans)) {
                out = out.split(frag).join(guardBrands(frag, trans));
            }
        }
        return out;
    }

    /**
     * 🚀 大小写还原：把小写 trick 译文里未翻译的英文片段，还原为原文的大小写
     * 例：ashi ashi pmv → Ashi Ashi PMV
     */
    function restoreCaseFromOriginal(original, translated) {
        const origLower = original.toLowerCase();
        return translated.replace(/[a-z0-9][a-z0-9'\-]*(\s+[a-z0-9'\-]+)*/gi, (frag) => {
            const idx = origLower.indexOf(frag.toLowerCase());
            if (idx !== -1) return original.substr(idx, frag.length);
            return frag;
        });
    }

    // 🚀 核心修复：将品牌保护逻辑提升至全局作用域，解决 polishLeftovers 调用报错导致翻译整体失效的问题
    const BRAND_PLACEHOLDER = 'Zzxqbrandxqzz'; 
    const BRAND_REGEX = /hypnotube/gi; 

    function protectBrands(text) { return text.replace(BRAND_REGEX, BRAND_PLACEHOLDER); }

    function restoreBrands(originalText, translatedText) {
        if (!translatedText || !translatedText.includes(BRAND_PLACEHOLDER)) return translatedText;

        let result = translatedText;
        const originalMatches = [...originalText.matchAll(BRAND_REGEX)];
        
        for (let i = 0; i < originalMatches.length; i++) {
            result = result.replace(BRAND_PLACEHOLDER, originalMatches[i][0]);
        }
        result = result.split(BRAND_PLACEHOLDER).join('Hypnotube');
        return result;
    }

    /**
     * 异步翻译主函数
     */
    async function translateTitlesAsync() {
        if (!state.translationEnabled) return;
        repairBrandMistranslation();
        
        // 🚀 核心修复：脏数据清洗 (专治旧版遗留或 API 抽风导致的“假死”状态)
        // 如果发现带有 ht-ms-done 标记，但内容依然是纯英文，强制剥夺标记，让它重新参与翻译
        document.querySelectorAll('.ht-ms-done:not(.ht-ms-same)').forEach(el => {
            const text = el.textContent.trim();
            if (text && text.length > 2 && !/[\u4e00-\u9fa5]/.test(text)) {
                el.classList.remove('ht-ms-done', 'video-title-translated');
                el.removeAttribute('data-ht-orig');
                // 如果内部有包裹的 span，解开它恢复纯文本
                const span = el.querySelector('.video-title-translated');
                if (span && span.parentElement === el) {
                    el.textContent = text; 
                }
            }
        });

        const cache = getMsCache();
        const nodesMap = new Map(); 
        const attrNodesMap = new Map(); 

        // 1. 收集常规元素节点 (标题、简介、标签、播放列表小部件、描述文本)
        document.querySelectorAll(MS_TERRITORY_SELECTORS).forEach(el => {
            if (el.tagName === 'TITLE') return;
            if (el.classList.contains('ht-ms-done')) return;
            
            const text = el.textContent.trim();
            if (!text || text.length < 2 || /[\u4e00-\u9fa5]/.test(text)) return;
            
            if (!el.__origText) el.__origText = text;
            
            if (cache[text]) {
                // 🚀 核心修复：恢复 span 包裹策略，确保渐变文字 CSS 正常渲染，同时用 data-* 持久化原始文本
                const span = document.createElement('span');
                span.className = 'video-title-translated';
                span.textContent = cache[text];
                span.setAttribute('data-ht-orig', text);
                
                el.innerHTML = '';
                el.appendChild(span);
                
                el.__ms_replacedBy = span;
                span.__ms_originalParent = el;
                el.classList.add('ht-ms-done');
            } else {
                if (!nodesMap.has(text)) nodesMap.set(text, []);
                nodesMap.get(text).push({ type: 'el', target: el });
            }
        });

        // 2. 收集动态领地元素 (播放列表页主标题)
        // 仅在 URL 包含 /playlist/ 时生效，精准翻译播放列表名称
        if (window.location.pathname.includes('/playlist/')) {
            document.querySelectorAll('.title-col--normal h1').forEach(el => {
                if (el.classList.contains('ht-ms-done')) return;
                const text = el.textContent.trim();
                if (!text || text.length < 2 || /[\u4e00-\u9fa5]/.test(text)) return;
                
                if (!el.__origText) el.__origText = text;
                if (cache[text]) {
                    // 🚀 核心修复：恢复 span 包裹策略
                    const span = document.createElement('span');
                    span.className = 'video-title-translated';
                    span.textContent = cache[text];
                    span.setAttribute('data-ht-orig', text);
                    
                    el.innerHTML = '';
                    el.appendChild(span);
                    
                    el.__ms_replacedBy = span;
                    span.__ms_originalParent = el;
                    el.classList.add('ht-ms-done');
                } else {
                    if (!nodesMap.has(text)) nodesMap.set(text, []);
                    nodesMap.get(text).push({ type: 'el', target: el });
                }
            });
        }

        // 3. 单独处理浏览器标签页标题
        const originalTitle = document.title.trim();
        if (originalTitle && originalTitle.length > 2 && !/[\u4e00-\u9fa5]/.test(originalTitle)) {
            if (!document.__origTitle) document.__origTitle = originalTitle;
            
            if (cache[originalTitle]) {
                document.title = cache[originalTitle];
                document.__ms_title_done = true;
            } else {
                if (!nodesMap.has(originalTitle)) nodesMap.set(originalTitle, []);
                nodesMap.get(originalTitle).push({ type: 'doc-title', target: null });
            }
        }

        // 4. 收集评论区文本节点 (使用 span 包裹以支持渐变色，并建立双向引用)
        document.querySelectorAll('.ajax-comments-col .block').forEach(block => {
            const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
                acceptNode: function(node) {
                    if (node.parentNode.closest('.name_normal, .name_premium, .user-name')) return NodeFilter.FILTER_REJECT;
                    if (!node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
                    // 🚀 核心修复：跳过已经被包裹在 span 中的文本节点，防止“显示更多”触发 AJAX 时重复处理
                    if (node.parentNode.classList && node.parentNode.classList.contains('video-title-translated')) return NodeFilter.FILTER_REJECT;
                    return NodeFilter.FILTER_ACCEPT;
                }
            });

            let textNode;
            while (textNode = walker.nextNode()) {
                if (textNode.__ms_done) continue;

                const text = textNode.nodeValue.trim();
                if (text.length < 2 || /[\u4e00-\u9fa5]/.test(text)) continue;

                if (!textNode.__origText) textNode.__origText = textNode.nodeValue;

                if (cache[text]) {
                    const span = document.createElement('span');
                    span.className = 'video-title-translated';
                    span.textContent = textNode.nodeValue.replace(text, cache[text]);
                    // 🚀 核心修复：将原始文本持久化到 data-* 属性，防止网站克隆 DOM 导致引用丢失
                    span.setAttribute('data-ht-orig', textNode.nodeValue);
                    textNode.parentNode.replaceChild(span, textNode);

                    textNode.__ms_replacedBy = span;
                    span.__ms_originalTextNode = textNode;
                    textNode.__ms_done = true;
                } else {
                    if (!nodesMap.has(text)) nodesMap.set(text, []);
                    nodesMap.get(text).push({ type: 'text', target: textNode });
                }
            }
        });

        // 5. 收集 title 和 alt 属性
        document.querySelectorAll(MS_TERRITORY_SELECTORS).forEach(el => {
            if (el.tagName === 'TITLE') return;

            const linkEl = el.closest('a[title]') || (el.hasAttribute('title') ? el : null);
            if (linkEl && !linkEl.classList.contains('ht-ms-attr-done')) {
                const attrText = linkEl.getAttribute('title').trim();
                if (attrText && attrText.length >= 2 && !/[\u4e00-\u9fa5]/.test(attrText)) {
                    if (!linkEl.__origAttr) linkEl.__origAttr = attrText;
                    if (cache[attrText]) {
                        linkEl.setAttribute('title', cache[attrText]);
                        linkEl.classList.add('ht-ms-attr-done');
                    } else {
                        if (!attrNodesMap.has(attrText)) attrNodesMap.set(attrText, []);
                        attrNodesMap.get(attrText).push({ el: linkEl, attr: 'title' });
                    }
                }
            }

            const imgEl = el.closest('a')?.querySelector('img[alt]') || (el.tagName === 'IMG' && el.hasAttribute('alt') ? el : null);
            if (imgEl && !imgEl.classList.contains('ht-ms-alt-done')) {
                const altText = imgEl.getAttribute('alt').trim();
                if (altText && altText.length >= 2 && !/[\u4e00-\u9fa5]/.test(altText)) {
                    if (!imgEl.__origAlt) imgEl.__origAlt = altText;
                    if (cache[altText]) {
                        imgEl.setAttribute('alt', cache[altText]);
                        imgEl.classList.add('ht-ms-alt-done');
                    } else {
                        if (!attrNodesMap.has(altText)) attrNodesMap.set(altText, []);
                        attrNodesMap.get(altText).push({ el: imgEl, attr: 'alt' });
                    }
                }
            }
        });

        // 🆕 v7.1：本轮所有待翻译目标先标记为「排队中」，用户立刻能看到哪些块在等待
        nodesMap.forEach((items, text) => items.forEach(it => markTarget(it, 'pending', text)));

        const allTexts = [...new Set([...nodesMap.keys(), ...attrNodesMap.keys()])];
        if (allTexts.length === 0) {
            refreshStatusStats();
            scheduleAutoRetry();
            return;
        }

        // 🚀 核心提速：带并发限制的 Promise 池 (限制同时最多 3 个请求，完美避开 Google 瞬间并发风控)
        const CONCURRENCY_LIMIT = 3;
        const executing = new Set();

        const runBatch = async (batch) => {
            // 🆕 v7.1：本批次进入「正在翻译」状态（波浪下划线 + 呼吸 + 转圈）
            batch.forEach(text => (nodesMap.get(text) || []).forEach(it => markTarget(it, 'working', text)));
            const protectedBatch = batch.map(text => protectBrands(text));
            const results = await msTranslateBatch(protectedBatch);
            
            for (let idx = 0; idx < batch.length; idx++) {
                const text = batch[idx];
                const raw = results[idx];
                
                // 🛡️ 第 0 层：API 失败（风控/网络/分隔符断裂）→ 不碰文本，标红等待重试
                if (raw === null || raw === undefined) {
                    // 🆕 v7.1：标记「翻译失败」并写明原因，用户可一眼定位失败区块
                    const reason = FAIL_REASON_TEXT[LAST_FAIL_REASON] || FAIL_REASON_TEXT.unknown;
                    (nodesMap.get(text) || []).forEach(it => markTarget(it, 'failed', text, reason));
                    continue;
                }
                
                let finalResult = restoreBrands(text, raw);
                
                // 1. 季集模式转换 (全自动)
                finalResult = applySeasonPatterns(finalResult);
                
                // 2. 残料二次翻译：抠出英文残料孤立重发谷歌 (全自动，零词库依赖)
                //    整句被拒译时，这里也会把整句拆成片段逐个抢救
                finalResult = await polishLeftovers(finalResult);
                finalResult = guardBrands(text, finalResult);
                
                if (finalResult === text) {
                    // 兜底 3：确认拒译 → 打上 ht-ms-same 标记，停止无限重试
                    (nodesMap.get(text) || []).forEach(item => {
                        if (item.type === 'el') item.target.classList.add('ht-ms-done', 'ht-ms-same');
                        else if (item.type === 'text') item.target.__ms_done = true;
                        // 🆕 v7.1：拒译 ≠ 失败，用灰色 ⊘ 标记，避免用户误以为出错
                        markTarget(item, 'same', text, '引擎判定无需翻译');
                    });
                    (attrNodesMap.get(text) || []).forEach(item => {
                        item.el.classList.add('ht-ms-' + item.attr + '-done');
                    });
                    continue;
                }
                
                cache[text] = finalResult;
                
                (nodesMap.get(text) || []).forEach(item => {
                    if (item.type === 'el') {
                        const span = document.createElement('span');
                        span.className = 'video-title-translated';
                        span.textContent = finalResult;
                        span.setAttribute('data-ht-orig', text);
                        item.target.innerHTML = '';
                        item.target.appendChild(span);
                        item.target.__ms_replacedBy = span;
                        span.__ms_originalParent = item.target;
                        item.target.classList.add('ht-ms-done');
                    } else if (item.type === 'doc-title') {
                        document.title = finalResult;
                        document.__ms_title_done = true;
                        setTimeout(() => {
                            if (document.__ms_title_done && document.title !== finalResult) {
                                if (/^[a-zA-Z0-9\-\/\.\?]+$/.test(document.title)) document.title = finalResult;
                            }
                        }, 500);
                    } else if (item.type === 'text') {
                        const span = document.createElement('span');
                        span.className = 'video-title-translated';
                        span.textContent = item.target.__origText.replace(text, finalResult);
                        span.setAttribute('data-ht-orig', item.target.nodeValue);
                        item.target.parentNode.replaceChild(span, item.target);
                        item.target.__ms_replacedBy = span;
                        span.__ms_originalTextNode = item.target;
                        item.target.__ms_done = true;
                    }
                });
                
                // 🆕 v7.1：译文已回写 → 撤掉状态标记，交回蓝粉白渐变表达「已完成」
                (nodesMap.get(text) || []).forEach(item => markTarget(item, 'done', text));

                (attrNodesMap.get(text) || []).forEach(item => {
                    item.el.setAttribute(item.attr, finalResult);
                    item.el.setAttribute('data-ht-orig-' + item.attr, text);
                    item.el.classList.add('ht-ms-' + item.attr + '-done');
                });
            }
        };

        // 🚀 流水线调度：保证天空中最多个只有 CONCURRENCY_LIMIT 个请求在飞
        for (let i = 0; i < allTexts.length; i += 50) {
            const batch = allTexts.slice(i, i + 50);
            
            const p = runBatch(batch)
                .then(() => executing.delete(p))
                .catch(e => {
                    console.warn('谷歌翻译批次失败:', e);
                    executing.delete(p);
                });
                
            executing.add(p);
            
            // 当并发数达到上限时，暂停循环，等待任意一个请求完成腾出位置
            if (executing.size >= CONCURRENCY_LIMIT) {
                await Promise.race(executing);
            }
        }
        
        // 等待最后剩下的请求全部完成
        await Promise.all(executing);
        
        // 🚀 IO 优化：全部完成后再统一写一次 localStorage，避免频繁写盘卡顿
        setMsCache(cache);

        // 🆕 v7.1：刷新状态总览，并为失败项安排自动重试
        refreshStatusStats();
        scheduleAutoRetry();
    }

    function restoreTitles() {
        // 🆕 v7.1：关闭汉化时清除全部状态标记与自动重试计划
        clearAllStatuses();
        clearTimeout(autoRetryTimer);
        autoRetryRound = 0;

        // 1. 还原普通元素文本 (支持被 span 包裹的元素，优先读取 data-ht-orig 防止 DOM 克隆导致引用丢失)
        document.querySelectorAll('.ht-ms-done').forEach(el => {
            if (el.__ms_replacedBy) {
                // 如果之前用 span 包裹过，优先从 span 的 data-* 读取原始文本，兜底使用 JS 引用
                const origText = el.__ms_replacedBy.getAttribute('data-ht-orig') || el.__origText;
                el.innerHTML = origText || '';
                delete el.__ms_replacedBy;
            } else if (el.__origText) {
                el.textContent = el.__origText;
            }
            el.removeAttribute('data-ht-orig');
            el.classList.remove('ht-ms-done', 'video-title-translated', 'ht-ms-same');
        });

        // 2. 🛡️ 还原文档标题
        if (document.__origTitle) {
            document.title = document.__origTitle;
            delete document.__ms_title_done;
        }

        // 3. 还原评论区被替换的 span (优先读取 data-ht-orig 兜底 JS 引用)
        document.querySelectorAll('.ajax-comments-col .block span.video-title-translated').forEach(span => {
            const origText = span.getAttribute('data-ht-orig') || (span.__ms_originalTextNode && span.__ms_originalTextNode.__origText);
            if (origText) {
                const newText = document.createTextNode(origText);
                span.parentNode.replaceChild(newText, span);
                delete span.__ms_originalTextNode;
            }
        });

        // 4. 还原属性 (优先读取 data-ht-orig-* 兜底 JS 引用)
        document.querySelectorAll('.ht-ms-attr-done').forEach(el => {
            const origAttr = el.getAttribute('data-ht-orig-title') || el.__origAttr;
            if (origAttr) el.setAttribute('title', origAttr);
            el.removeAttribute('data-ht-orig-title');
            el.classList.remove('ht-ms-attr-done');
        });
        document.querySelectorAll('.ht-ms-alt-done').forEach(el => {
            const origAlt = el.getAttribute('data-ht-orig-alt') || el.__origAlt;
            if (origAlt) el.setAttribute('alt', origAlt);
            el.removeAttribute('data-ht-orig-alt');
            el.classList.remove('ht-ms-alt-done');
        });

        // 🆕 v7.1：还原后刷新统计（此时应全部归零）
        refreshStatusStats();
    }

    // ════════════════════════════════════════════════════════════════════════
    // § 4.2 翻译状态可视化 (v7.1 新增)
    //      目标：让用户一眼看出「每一块内容」当前处于哪种翻译状态。
    //        ✔ 已翻译   → 蓝粉白渐变文字（沿用原有 .video-title-translated 效果）
    //        ◌ 正在翻译 → 蓝色波浪下划线 + 呼吸动画 + 旋转小圈
    //        … 排队中   → 淡蓝点状下划线 + 省略号
    //        ⚠ 翻译失败 → 玫红虚线描边 + 波浪下划线 + ⚠（可重试）
    //        ⊘ 引擎拒译 → 灰色点状下划线 + ⊘（判定无需翻译，保留原文）
    //
    //      设计原则（改代码前请先读）：
    //        1. 只写 class / data-* 与 ::after 伪元素，绝不插入真实 DOM 节点，
    //           因此不会污染 textContent，也不会被翻译引擎误当成待翻译文本。
    //        2. 不改 color / background，避免破坏网站原样式与渐变译文效果。
    //        3. 一个元素可能含多段文本（评论区），采用「最坏状态优先」聚合。
    //        4. 面板内的数字刷新不会触发翻译调度（见 § 9 的面板 mutation 过滤）。
    // ════════════════════════════════════════════════════════════════════════

    // 状态 → 装饰 class 映射
    const ST_CLASS = {
        pending: 'ht-st-pending',
        working: 'ht-st-working',
        failed:  'ht-st-failed',
        same:    'ht-st-same'
    };

    // 状态优先级：同一元素内多段文本时，最坏的状态决定整体外观
    const ST_RANK = { same: 1, pending: 2, working: 3, failed: 4 };

    // 悬浮提示用的中文状态名
    const ST_LABEL = {
        pending: '排队中',
        working: '正在翻译',
        failed:  '翻译失败',
        same:    '引擎拒译（保留原文）'
    };

    // 失败原因 → 人类可读文案（由 § 4.1 的 LAST_FAIL_REASON 提供）
    const FAIL_REASON_TEXT = {
        blocked: '触发谷歌风控，需人机验证',
        network: '网络请求失败',
        timeout: '请求超时',
        parse:   '返回数据解析失败',
        split:   '批量分隔符错位',
        unknown: '翻译接口异常'
    };

    const AUTO_RETRY_MAX = 3;          // 失败项自动重试的最大轮数
    let autoRetryTimer  = null;        // 自动重试定时器
    let autoRetryRound  = 0;           // 当前已自动重试轮数
    let docTitleStatus  = null;        // 浏览器标签页标题没有 DOM 容器，单独记账
    let statsTimer      = null;        // 统计刷新防抖定时器

    /** 取（或初始化）元素上的「翻译单元 → 状态」登记表 */
    function unitsOf(el) {
        if (!el.__htStUnits) el.__htStUnits = new Map();
        return el.__htStUnits;
    }

    /** 依据登记表重算元素的聚合状态，并同步 class 与 data-* */
    function applyAggregate(el) {
        if (!el || el.nodeType !== 1) return;
        const units = el.__htStUnits;
        let best = null, bestMsg = '';
        if (units) {
            units.forEach(v => {
                if (!best || ST_RANK[v.status] > ST_RANK[best]) { best = v.status; bestMsg = v.msg || ''; }
            });
        }
        Object.keys(ST_CLASS).forEach(k => el.classList.remove(ST_CLASS[k]));
        if (!best) {
            el.removeAttribute('data-ht-status');
            el.removeAttribute('data-ht-status-msg');
            return;
        }
        el.setAttribute('data-ht-status', best);
        if (bestMsg) el.setAttribute('data-ht-status-msg', bestMsg);
        else el.removeAttribute('data-ht-status-msg');
        // 开关关闭时只保留 data-*（统计仍可用），不加视觉装饰
        if (state.statusMarksEnabled) el.classList.add(ST_CLASS[best]);
    }

    /**
     * 登记/更新某个翻译单元的状态。
     * @param {Element} el      承载装饰的 DOM 元素
     * @param {string}  unitKey 翻译单元标识（这里用原文文本）
     * @param {string}  status  pending / working / failed / same / done
     * @param {string}  msg     附加说明（失败原因等）
     */
    function setUnitStatus(el, unitKey, status, msg) {
        if (!el || el.nodeType !== 1) return;
        const units = unitsOf(el);
        if (!status || status === 'done') units.delete(unitKey);   // 译完即撤标记，交回渐变文字表达
        else units.set(unitKey, { status: status, msg: msg || '' });
        applyAggregate(el);
    }

    /** 彻底清除单个元素的状态标记 */
    function clearStatus(el) {
        if (!el || el.nodeType !== 1) return;
        if (el.__htStUnits) el.__htStUnits.clear();
        applyAggregate(el);
    }

    /** 只摘掉装饰 class，保留 data-*（状态标记开关关闭时用） */
    function stripStatusClasses() {
        document.querySelectorAll('.ht-st-pending,.ht-st-working,.ht-st-failed,.ht-st-same')
            .forEach(el => Object.keys(ST_CLASS).forEach(k => el.classList.remove(ST_CLASS[k])));
    }

    /** 清除全页状态标记（关闭汉化 / 还原时调用） */
    function clearAllStatuses() {
        document.querySelectorAll('[data-ht-status]').forEach(clearStatus);
        // 兜底：网站克隆 DOM 会丢失 JS 引用，这里按 class 再扫一遍
        stripStatusClasses();
        docTitleStatus = null;
    }

    /** 状态标记开关打开时，按 data-* 重新贴回装饰 */
    function refreshStatusDecorations() {
        document.querySelectorAll('[data-ht-status]').forEach(applyAggregate);
    }

    /**
     * 把翻译引擎的目标对象映射到可标记的 DOM 元素。
     * el        → 元素自身
     * text      → 文本节点的父元素（评论区一段话就是若干文本节点）
     * doc-title → 无 DOM，只记账
     */
    function markTarget(item, status, unitKey, msg) {
        if (!item) return;
        if (item.type === 'el') {
            setUnitStatus(item.target, unitKey, status, msg);
        } else if (item.type === 'text') {
            // 成功回写后文本节点会被 span 取代而脱离文档，故事先缓存宿主元素
            let host = item.target.parentNode;
            if (host && host.nodeType === 1) item.target.__htHost = host;
            else host = item.target.__htHost;
            if (host && host.nodeType === 1) setUnitStatus(host, unitKey, status, msg);
        } else if (item.type === 'doc-title') {
            docTitleStatus = (status === 'done') ? null : status;
        }
        scheduleStatsRefresh();
    }

    /** 统计时排除面板自身与被视觉隐藏的原生播放列表（避免重复计数） */
    function visibleTargets(selector) {
        return Array.prototype.filter.call(
            document.querySelectorAll(selector),
            el => !el.closest('#ht-panel') && !el.closest('.pl-items')
        );
    }

    /** 汇总全页各状态数量 */
    function collectStats() {
        // 卡片若自带译文 span，已在 .video-title-translated 里计过，这里要去重
        const cardDone = visibleTargets('.ht-pl-card .title.ht-translated')
            .filter(el => !el.querySelector('.video-title-translated')).length;
        const s = {
            done:    visibleTargets('.video-title-translated').length + cardDone,
            working: visibleTargets('[data-ht-status="working"]').length,
            pending: visibleTargets('[data-ht-status="pending"]').length,
            failed:  visibleTargets('[data-ht-status="failed"]').length,
            same:    visibleTargets('[data-ht-status="same"]').length
        };
        if (docTitleStatus && s[docTitleStatus] !== undefined) s[docTitleStatus]++;
        return s;
    }

    /** 只在文本真正变化时写入，避免无意义的 DOM 变动 */
    function setText(el, v) {
        if (el && el.textContent !== String(v)) el.textContent = String(v);
    }

    /** 防抖刷新统计（翻译过程中会被高频调用） */
    function scheduleStatsRefresh() {
        clearTimeout(statsTimer);
        statsTimer = setTimeout(renderStats, 150);
    }
    function refreshStatusStats() { scheduleStatsRefresh(); }

    let failedRefs = [];
    function renderFailedList() {
        const box = document.getElementById('ht-st-failed-list');
        if (!box) return;
        failedRefs = visibleTargets('[data-ht-status="failed"]').slice(0, 40);
        box.textContent = '';
        if (!failedRefs.length) {
            const e = document.createElement('div');
            e.className = 'ht-fl-empty';
            e.textContent = '暂无失败区块';
            box.appendChild(e);
            return;
        }
        failedRefs.forEach((el, i) => {
            const sp = el.querySelector('span[data-ht-orig]');
            const label = ((sp && sp.getAttribute('data-ht-orig')) || el.getAttribute('data-ht-orig') ||
                           el.__origText || el.textContent || '').trim();
            const row = document.createElement('div'); row.className = 'ht-fl-row';
            const txt = document.createElement('span'); txt.className = 'ht-fl-txt';
            txt.textContent = label.length > 24 ? label.slice(0, 24) + '…' : (label || '(空)');
            txt.title = label;
            const btn = document.createElement('button');
            btn.type = 'button'; btn.className = 'ht-fl-btn';
            btn.dataset.idx = String(i); btn.textContent = '重试';
            row.appendChild(txt); row.appendChild(btn); box.appendChild(row);
        });
    }

    /** 把统计结果渲染到面板：数字、色块、重试按钮、说明文字、底部状态栏 */
    function renderStats() {
        if (!document.getElementById('ht-st-box')) return;
        const s = collectStats();
        const busy = s.working + s.pending;
        const blockedRecently = (Date.now() - lastBlockedAt) < 60000;

        setText(document.getElementById('ht-num-done'), s.done);
        setText(document.getElementById('ht-num-work'), busy);
        setText(document.getElementById('ht-num-fail'), s.failed);
        setText(document.getElementById('ht-num-same'), s.same);

        const workChip = document.getElementById('ht-chip-work');
        if (workChip) workChip.classList.toggle('busy', busy > 0);
        const failChip = document.getElementById('ht-chip-fail');
        if (failChip) failChip.classList.toggle('alert', s.failed > 0);

        // 重试按钮：无失败项时「变灰不可用」，而不是隐藏，保持界面稳定
        const retryBtn = document.getElementById('ht-retry-btn');
        if (retryBtn) {
            const disabled = (s.failed === 0) || !state.translationEnabled;
            retryBtn.disabled = disabled;
            retryBtn.classList.toggle('disabled', disabled);
            setText(retryBtn, '重试失败项');
        }


        // 底部状态栏联动
        const statusText = document.getElementById('ht-status-text');
        if (statusText) {
            if (!state.translationEnabled && !state.hideElementsEnabled) setText(statusText, '已暂停');
            else if (busy > 0) setText(statusText, '翻译中 ' + busy + ' 项');
            else               setText(statusText, '脚本运行中');
        }
        const dot = document.getElementById('ht-dot');
        if (dot) dot.classList.toggle('warn', false);

        // 🆕 v7.5：风控状态并入「人机验证」按钮自身表达
        const captchaBtn = document.getElementById('ht-captcha-btn');
        if (captchaBtn) {
            const blocked = (Date.now() - lastBlockedAt) < 60000;
            captchaBtn.classList.toggle('alert', blocked);
            captchaBtn.title = blocked ? '⚠ 谷歌风控触发，点此完成人机验证' : '手动打开人机验证窗口';
            setText(captchaBtn, blocked ? '⚠ 去验证' : '人机验证');
        }

        const total = s.done + busy + s.failed + s.same;
        const fill = document.getElementById('ht-st-bar-fill');
        if (fill) fill.style.width = (total ? Math.round(s.done / total * 100) : 0) + '%';
        const bar = document.getElementById('ht-st-bar');
        if (bar) bar.classList.toggle('busy', busy > 0);
        const fbtn = document.getElementById('ht-st-failed-btn');
        if (fbtn) fbtn.classList.toggle('on', !!state.statusFailedOpen);
        renderFailedList();

        syncPlaylistCards();
    }

    /**
     * 把原生播放列表标题的「译文 / 状态」同步到 § 15 重构出的卡片上。
     * 重构卡片是原生节点的镜像，翻译发生在重构之后时必须靠这里补齐。
     */
    function syncPlaylistCards() {
        const cards = document.querySelectorAll('.ht-pl-card .title');
        if (!cards.length) return;

        const byOrig = new Map();
        document.querySelectorAll('.playlist-widget .pl-items .title').forEach(n => {
            const span = n.querySelector('span[data-ht-orig]');
            const orig = (span && span.getAttribute('data-ht-orig')) ||
                         n.getAttribute('data-ht-orig') || n.__origText || '';
            if (orig) byOrig.set(String(orig).trim(), n);
        });

        cards.forEach(t => {
            // 1. 卡片自身已经译出中文（引擎直接翻的卡片）→ 只保留渐变，清掉状态
            if (/[\u4e00-\u9fa5]/.test(t.textContent)) {
                if (state.translationEnabled) t.classList.add('ht-translated');
                clearStatus(t);
                return;
            }
            // 2. 否则镜像原生标题的译文与状态
            const orig = (t.getAttribute('data-ht-orig') || '').trim();
            const n = byOrig.get(orig);
            if (!n) return;
            const span = n.querySelector('.video-title-translated');
            const translated = span ? span.textContent.trim() : '';
            if (translated && /[\u4e00-\u9fa5]/.test(translated)) {
                t.setAttribute('data-ht-translated-text', translated);
                if (state.translationEnabled) {
                    setText(t, translated);
                    t.classList.add('ht-translated');
                }
                clearStatus(t);
            } else {
                const st = n.getAttribute('data-ht-status');
                if (state.translationEnabled && st) setUnitStatus(t, 'pl', st, n.getAttribute('data-ht-status-msg') || '');
                else clearStatus(t);
                t.classList.remove('ht-translated');
            }
        });
    }

    /** 失败项自动重试（退避递增，最多 AUTO_RETRY_MAX 轮，之后交给手动按钮） */
    function scheduleAutoRetry() {
        clearTimeout(autoRetryTimer);
        if (!state.translationEnabled) { autoRetryRound = 0; return; }
        const failed = document.querySelectorAll('[data-ht-status="failed"]').length;
        if (failed === 0) { autoRetryRound = 0; return; }
        if (autoRetryRound >= AUTO_RETRY_MAX) return;
        autoRetryTimer = setTimeout(() => {
            if (!state.translationEnabled) return;
            // 上一轮还在飞就顺延，避免请求叠加加剧风控
            if (document.querySelector('[data-ht-status="working"]')) { scheduleAutoRetry(); return; }
            autoRetryRound++;
            translateTitlesAsync();
        }, 5000 * (autoRetryRound + 1));
    }

    /** 面板「重试失败项」按钮 */
    function retryFailedNow() {
        if (!state.translationEnabled) return;
        clearTimeout(autoRetryTimer);
        autoRetryRound = 0;
        document.querySelectorAll('[data-ht-status="failed"]').forEach(clearStatus);
        docTitleStatus = null;
        translateTitlesAsync();
        scheduleStatsRefresh();
    }

    /** 🆕 v7.4：真正的单块重试，只处理 host 内部的单元，绝不触发全页扫描 */
    async function retrySingle(host) {
        if (!state.translationEnabled || !host || !host.isConnected) return;
        const isTarget = el => el.matches &&
            (el.matches(MS_TERRITORY_SELECTORS) || el.matches('.ht-pl-card .title'));
        const origOf = el => {
            const sp = el.querySelector('span[data-ht-orig]');
            return ((sp && sp.getAttribute('data-ht-orig')) ||
                    el.getAttribute('data-ht-orig') || el.__origText || el.textContent || '').trim();
        };
        const elUnits = [];
        if (isTarget(host)) elUnits.push(host);
        else host.querySelectorAll('*').forEach(el => { if (isTarget(el)) elUnits.push(el); });
        const nodeUnits = [];
        if (!elUnits.length) {
            const w = document.createTreeWalker(host, NodeFilter.SHOW_TEXT, {
                acceptNode(n) {
                    if (!n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
                    const p = n.parentNode;
                    if (p.closest && p.closest('.name_normal,.name_premium,.user-name')) return NodeFilter.FILTER_REJECT;
                    if (p.classList && p.classList.contains('video-title-translated')) return NodeFilter.FILTER_REJECT;
                    return NodeFilter.FILTER_ACCEPT;
                }
            });
            let n; while ((n = w.nextNode())) {
                const t = n.nodeValue.trim();
                if (t.length < 2 || /[\u4e00-\u9fa5]/.test(t)) continue;
                nodeUnits.push(n);
            }
        }
        if (!elUnits.length && !nodeUnits.length) { clearStatus(host); scheduleStatsRefresh(); return; }
        setUnitStatus(host, '__single', 'working', '正在重试这一块…');
        const cache = getMsCache();
        let failed = 0;
        const translateOne = async (orig) => {
            if (cache[orig]) return cache[orig];
            const raw = (await msTranslateBatch([protectBrands(orig)]))[0];
            if (raw === null || raw === undefined) return null;
            let out = guardBrands(orig, restoreBrands(orig, raw));
            out = applySeasonPatterns(out);
            out = guardBrands(orig, await polishLeftovers(out));
            if (out && out !== orig && /[\u4e00-\u9fa5]/.test(out)) { cache[orig] = out; return out; }
            return null;
        };
        for (const el of elUnits) {
            const orig = origOf(el);
            if (!orig) continue;
            const result = await translateOne(orig);
            if (!result) { failed++; continue; }
            const sp = document.createElement('span');
            sp.className = 'video-title-translated';
            sp.textContent = result;
            sp.setAttribute('data-ht-orig', orig);
            el.innerHTML = '';
            el.appendChild(sp);
            el.__ms_replacedBy = sp;
            el.__origText = orig;
            el.classList.add('ht-ms-done');
            el.classList.remove('ht-ms-same');
            clearStatus(el);
        }
        for (const n of nodeUnits) {
            const orig = n.__origText || n.nodeValue;
            const key = orig.trim();
            if (!key) continue;
            const result = await translateOne(key);
            if (!result) { failed++; continue; }
            const sp = document.createElement('span');
            sp.className = 'video-title-translated';
            sp.textContent = orig.replace(key, result);
            sp.setAttribute('data-ht-orig', orig);
            n.parentNode.replaceChild(sp, n);
            n.__ms_done = true;
        }
        setMsCache(cache);
        clearStatus(host);
        if (failed) setUnitStatus(host, '__single', 'failed', '这一块重试仍失败（' + failed + ' 段）');
        scheduleStatsRefresh();
    }



    // ════════════════════════════════════════════════════════════════════════
    // § 5  页面精简
    //      通过动态注入 CSS 将广告、推广区块隐藏。
    //      相比直接 removeChild，CSS 隐藏可以随时撤销，且不会触发页面重新布局。
    // ════════════════════════════════════════════════════════════════════════

    // 需要隐藏的元素 CSS 选择器列表。
    // 如需隐藏更多区块，向数组追加选择器字符串即可。
    const hideSelectors = [
        '.network-sec',      // 顶部站点网络推广区
    ];

    // 对 <style> 元素保持引用，以便在"关闭净化"时直接移除整个标签。
    let hideStyle = null;

    /**
     * 根据 state.hideElementsEnabled 决定是否注入隐藏样式并修复布局。
     * - 开启净化：隐藏广告，替换标签，限制播放器高度，优化顶栏 UI。
     * - 关闭净化：还原标签，移除所有净化样式，恢复网页原貌。
     */
    function applyHideElements() {
        // 1. 清理旧的样式标签
        if (hideStyle) {
            hideStyle.remove();
            hideStyle = null;
        }

        // 2. 关闭净化时：安全还原 <main> 标签并退出
        if (!state.hideElementsEnabled) {
            if (window._ht_swapDone && window._ht_originalMain) {
                const asideEl = document.querySelector('aside.main-col.item-page');
                if (asideEl) {
                    // 将子节点安全移回原始 main（保留播放器状态）
                    while (asideEl.firstChild) {
                        window._ht_originalMain.appendChild(asideEl.firstChild);
                    }
                    asideEl.replaceWith(window._ht_originalMain);
                }
                window._ht_swapDone = false;
                window._ht_originalMain = null;
            }
            return;
        }

        // 3. 开启净化：注入隐藏广告 CSS + 播放器限制 CSS + 顶栏 UI 优化 CSS
        hideStyle = document.createElement('style');
        let cssRules = hideSelectors.map(s => s + '{display:none !important;}').join('');
        
        // 🎯 核心修复与 UI 优化集合
        cssRules += `
            /* --- A. 播放器高度限制 (确保控制栏在首屏) --- */
            body.page-video aside.main-col .inner-stage {
                padding-top: 0 !important; 
                max-height: 80vh !important; 
                aspect-ratio: 16 / 9 !important; 
                width: 100% !important;
                margin: 0 auto !important;
            }
            body.page-video aside.main-col .plyr {
                position: relative !important; 
                max-height: 80vh !important;
                width: 100% !important;
                height: 100% !important;
            }
            body.page-video aside.main-col video {
                width: 100% !important;
                height: 100% !important;
                object-fit: contain !important; 
            }

            /* --- B. 顶栏搜索框居中优化 (修复宽度问题) --- */
            #main-header .row {
                display: flex !important;
                align-items: center !important;
                flex-wrap: nowrap !important;
            }
            #main-header .search-col {
                flex: 1 1 auto !important; 
                display: flex !important;
                justify-content: center !important; 
                margin: 0 20px !important;
                min-width: 0 !important; 
            }
            #main-header .search-wrapper-container {
                width: 100% !important;
                max-width: 100% !important; /* 允许搜索栏占满其容器 */
                min-width: 600px !important; /* 防止在窄屏上过小 */
            }

            /* --- C. 用户名完整显示，防止截断 --- */
            #main-header .user-name,
            #main-header .ucp-select .inner-wrapper {
                max-width: none !important; 
                overflow: visible !important; 
                text-overflow: clip !important; 
                white-space: nowrap !important; 
            }
            #main-header .ucp-select {
                width: auto !important;
                max-width: none !important;
            }
        `;
        
        hideStyle.textContent = cssRules;
        document.head.appendChild(hideStyle);

        // 4. 安全替换 <main> 为 <aside>（不破坏内部视频播放器的 JS 绑定）
        if (!window._ht_swapDone) {
            const mainEl = document.querySelector('main.main-col.item-page');
            if (mainEl) {
                window._ht_originalMain = mainEl; 
                const asideEl = document.createElement('aside');

                for (const attr of mainEl.attributes) {
                    asideEl.setAttribute(attr.name, attr.value);
                }

                while (mainEl.firstChild) {
                    asideEl.appendChild(mainEl.firstChild);
                }

                mainEl.replaceWith(asideEl);
                window._ht_swapDone = true;
            }
        }
    }

    // ════════════════════════════════════════════════════════════════════════
    // § 6  控制面板样式
    //      所有 CSS 集中在这里一次性注入，主题色取自跨性别旗帜：
    //        蓝  #5BCEFA  ·  粉  #F5A9B8  ·  白  #FFFFFF
    // ════════════════════════════════════════════════════════════════════════

    STYLE(
        // ── 面板根容器：fixed 定位，坐标由 state.panelPosition 初始化 ──
        '#ht-panel{position:fixed;z-index:999999;left:' + state.panelPosition.left + 'px;bottom:' + state.panelPosition.bottom + 'px;width:300px;user-select:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;}' +
        
        // ── 卡片容器：圆角磨砂玻璃效果，深色半透明背景 ──
        '#ht-card{border-radius:20px;overflow:hidden;border:1.5px solid rgba(245,169,184,0.30);box-shadow:0 28px 56px rgba(0,0,0,0.60),0 0 0 1px rgba(255,255,255,0.07),inset 0 1px 0 rgba(255,255,255,0.12);background:linear-gradient(160deg,rgba(12,22,58,0.97) 0%,rgba(5,10,30,0.98) 100%);backdrop-filter:blur(28px);-webkit-backdrop-filter:blur(28px);}' +

        // ── 顶部彩条：跨性别旗帜五色渐变，纯装饰 ──
        '#ht-trans-stripe{height:5px;background:linear-gradient(90deg,#5BCEFA 0%,#5BCEFA 20%,#F5A9B8 20%,#F5A9B8 40%,#ffffff 40%,#ffffff 60%,#F5A9B8 60%,#F5A9B8 80%,#5BCEFA 80%,#5BCEFA 100%);opacity:0.92;}' +

        // ── 头部区：含 Logo、标题、最小化按钮、拖动手柄 ──
        '#ht-header{cursor:move;padding:14px 16px 13px;display:flex;align-items:center;gap:11px;border-bottom:1px solid rgba(245,169,184,0.18);background:linear-gradient(135deg,rgba(91,206,250,0.22) 0%,rgba(245,169,184,0.18) 55%,rgba(255,255,255,0.08) 100%);}' +

        // ── Logo 容器：白底圆角，overflow:hidden 裁剪 SVG 四角 ──
        '#ht-logo{flex-shrink:0;width:38px;height:38px;border-radius:10px;overflow:hidden;background:#ffffff;border:1.5px solid rgba(245,169,184,0.40);box-shadow:0 2px 10px rgba(0,0,0,0.35);display:flex;align-items:center;justify-content:center;padding:0;cursor:pointer;transition:box-shadow 0.2s,border-color 0.2s;}' +
        '#ht-logo:hover{border-color:rgba(91,206,250,0.60);box-shadow:0 2px 14px rgba(91,206,250,0.35);}' +

        // ── Logo 内的 SVG / img：铺满容器 ──
        '#ht-logo svg,#ht-logo img{width:100%;height:100%;display:block;object-fit:cover;}' +

        // ── 标题文字区 ──
        '#ht-title-wrap{flex:1;min-width:0;}' +

        // ── 主标题：蓝→白→粉渐变文字 ──
        '#ht-title{font-size:13px;font-weight:800;background:linear-gradient(90deg,#5BCEFA 0%,#c8e8ff 40%,#F5A9B8 100%);-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;letter-spacing:0.02em;line-height:1.2;white-space:nowrap;}' +
        
        // ─ 副标题：版本号等次要信息，低调粉色 ──
        '#ht-subtitle{font-size:10px;color:rgba(245,169,184,0.50);line-height:1.3;margin-top:2px;letter-spacing:0.03em;}' +

        // ── 最小化按钮：圆形，悬停时发光 ──
        '#ht-minimize-btn{flex-shrink:0;width:24px;height:24px;border-radius:50%;background:rgba(91,206,250,0.10);border:1.5px solid rgba(91,206,250,0.28);display:flex;align-items:center;justify-content:center;cursor:pointer;font-size:11px;line-height:1;color:rgba(91,206,250,0.70);transition:background 0.2s,color 0.2s,border-color 0.2s,box-shadow 0.2s;margin-right:2px;}' +
        '#ht-minimize-btn:hover{background:rgba(91,206,250,0.28);border-color:rgba(91,206,250,0.70);color:#fff;box-shadow:0 0 10px rgba(91,206,250,0.45);}' +

        // ── 拖动手柄：2×3 点阵，视觉提示此处可拖动 ──
        '#ht-grip{flex-shrink:0;display:grid;grid-template-columns:repeat(2,4px);gap:3px;opacity:0.28;}' +
        '#ht-grip span{display:block;width:3px;height:3px;border-radius:50%;background:rgba(245,169,184,0.80);}' +

        // ── 可折叠区域：通过 max-height + opacity 实现平滑展开/收起动画 ──
        '#ht-collapsible{overflow:hidden;transition:max-height 0.32s cubic-bezier(0.4,0,0.2,1),opacity 0.28s cubic-bezier(0.4,0,0.2,1);max-height:500px;opacity:1;}' +
        '#ht-collapsible.minimized{max-height:0;opacity:0;}' +

        // ── 面板主体：开关行的容器 ──
        '#ht-body{padding:11px 13px;}' +

        // ── 每一行开关：图标 + 文字 + Toggle ──
        '.ht-row{display:flex;align-items:center;gap:10px;padding:9px 10px;border-radius:13px;margin-bottom:5px;transition:background 0.2s;cursor:default;}' +
        '.ht-row:last-child{margin-bottom:0;}' +
        '.ht-row:hover{background:rgba(91,206,250,0.06);}' +

        // ── 行图标：圆角方块，开/关时背景色不同 ──
        '.ht-icon{flex-shrink:0;width:32px;height:32px;border-radius:10px;display:flex;align-items:center;justify-content:center;font-size:15px;transition:background 0.25s;}' +
        '.ht-icon-on-t{background:linear-gradient(135deg,rgba(91,206,250,0.30),rgba(91,206,250,0.12));}' +
        '.ht-icon-off-t{background:rgba(255,255,255,0.07);}' +
        '.ht-icon-on-h{background:linear-gradient(135deg,rgba(245,169,184,0.30),rgba(245,169,184,0.12));}' +
        '.ht-icon-off-h{background:rgba(255,255,255,0.07);}' +

        // ── 行文字标签 ──
        '.ht-label-wrap{flex:1;min-width:0;}' +
        '.ht-label{font-size:13px;font-weight:700;line-height:1.2;transition:color 0.25s;}' +
        '.ht-label-on{color:rgba(255,255,255,0.93);}' +
        '.ht-label-off{color:rgba(255,255,255,0.30);}' +
        '.ht-desc{font-size:10.5px;color:rgba(245,169,184,0.38);line-height:1.3;margin-top:1px;}' +

        // ── Toggle 开关外壳 ──
        '.ht-toggle{flex-shrink:0;position:relative;width:44px;height:25px;cursor:pointer;}' +
        '.ht-toggle input{opacity:0;width:0;height:0;position:absolute;}' +

        // ── 滑轨：开/关时背景色与阴影不同 ──
        '.ht-slider{position:absolute;inset:0;border-radius:999px;transition:background 0.3s,box-shadow 0.3s;}' +
        '.ht-slider-on-t{background:linear-gradient(90deg,#5BCEFA,#a8d8f0);box-shadow:0 0 12px rgba(91,206,250,0.55);}' +
        '.ht-slider-on-h{background:linear-gradient(90deg,#F5A9B8,#f0c0cc);box-shadow:0 0 12px rgba(245,169,184,0.55);}' +
        '.ht-slider-off{background:rgba(255,255,255,0.10);border:1px solid rgba(255,255,255,0.14);}' +

        // ── 滑块圆点：弹性动画，给用户明确的视觉反馈 ─
        '.ht-thumb{position:absolute;top:3.5px;width:18px;height:18px;border-radius:50%;background:#fff;box-shadow:0 1px 5px rgba(0,0,0,0.40);transition:left 0.25s cubic-bezier(.34,1.56,.64,1);}' +
        '.ht-thumb-on{left:22px;}' +
        '.ht-thumb-off{left:3px;}' +

        // ── 底部状态栏 ──
        '#ht-footer{margin:2px 13px 13px;padding:8px 13px;border-radius:11px;background:linear-gradient(135deg,rgba(91,206,250,0.06),rgba(245,169,184,0.06));border:1px solid rgba(245,169,184,0.12);display:flex;align-items:center;justify-content:space-between;}' +
        '#ht-status{display:flex;align-items:center;gap:7px;font-size:10.5px;color:rgba(255,255,255,0.42);}' +

        // ── 状态指示灯：active 时蓝色呼吸动画，inactive 时暗灰 ──
        '#ht-dot{width:7px;height:7px;border-radius:50%;transition:background 0.3s,box-shadow 0.3s;}' +
        '#ht-dot.active{background:#5BCEFA;box-shadow:0 0 8px rgba(91,206,250,0.90);animation:ht-pulse 2s infinite;}' +
        '#ht-dot.inactive{background:rgba(255,255,255,0.18);}' +
        '@keyframes ht-pulse{0%,100%{opacity:1;}50%{opacity:0.35;}}' +

        // ── 右侧操作提示文字 ──
        '#ht-hint{font-size:10px;color:rgba(245,169,184,0.30);}' +

        // ── 视频标题谷歌翻译渐变效果 ──
        '.video-title-translated{' +
            'background:linear-gradient(90deg,#5BCEFA 0%,#c8e8ff 40%,#F5A9B8 100%);' +
            '-webkit-background-clip:text;' +
            '-webkit-text-fill-color:transparent;' +
            'background-clip:text;' +
            'letter-spacing:0.02em;' +
        '}' +
        
        // ── 面板内版权页：独占面板空间，隐藏顶部标题栏 ──
        '#ht-about{display:none;padding:28px 20px 20px;text-align:center;height:100%;box-sizing:border-box;}' +
        '#ht-about.visible{display:flex;flex-direction:column;align-items:center;justify-content:center;}' +

        '#ht-about-logo{width:56px;height:56px;border-radius:14px;overflow:hidden;background:#fff;border:1.5px solid rgba(245,169,184,0.45);margin-bottom:14px;display:flex;align-items:center;justify-content:center;box-shadow:0 0 18px rgba(91,206,250,0.25),0 4px 14px rgba(0,0,0,0.30);}' +
        '#ht-about-logo svg,#ht-about-logo img{width:100%;height:100%;object-fit:cover;}' +

        '#ht-about-name{font-size:15px;font-weight:800;background:linear-gradient(90deg,#5BCEFA 0%,#c8e8ff 40%,#F5A9B8 100%);-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;line-height:1.3;margin-bottom:3px;}' +
        '#ht-about-ver{font-size:10px;color:rgba(245,169,184,0.45);letter-spacing:0.04em;margin-bottom:16px;}' +
        '#ht-about-divider{width:60%;height:1px;background:linear-gradient(90deg,transparent,rgba(245,169,184,0.25),transparent);margin-bottom:16px;}' +
        '#ht-about-author{font-size:12px;font-weight:700;color:rgba(255,255,255,0.80);margin-bottom:16px;letter-spacing:0.02em;}' +

        '#ht-about-link{display:inline-flex;align-items:center;gap:6px;padding:8px 24px;border-radius:9px;border:1.5px solid rgba(91,206,250,0.30);background:linear-gradient(135deg,rgba(91,206,250,0.08),rgba(245,169,184,0.08));color:#5BCEFA;font-size:11px;font-weight:700;text-decoration:none;transition:all 0.25s;letter-spacing:0.02em;}' +
        '#ht-about-link:hover{border-color:rgba(91,206,250,0.60);background:linear-gradient(135deg,rgba(91,206,250,0.20),rgba(245,169,184,0.15));color:#fff;box-shadow:0 0 14px rgba(91,206,250,0.30);transform:translateY(-1px);}' +
        '#ht-about-link::before{content:"🔗";font-size:10px;}' +

        '#ht-about-back{margin-top:18px;font-size:10px;color:rgba(255,255,255,0.25);cursor:pointer;transition:color 0.2s;letter-spacing:0.03em;}' +
        '#ht-about-back:hover{color:rgba(245,169,184,0.70);}' +
        
        // ── header 行整体启用 flex 垂直居中，确保占满全宽 ──
        '.box-container header.row{display:flex !important;align-items:center !important;width:100% !important;}' +
        
        // ── 标题列与内部容器同步启用 flex 垂直居中，占满剩余空间 ──
        '.box-container header.row .title-col{display:flex !important;align-items:center !important;flex:1 !important;width:100% !important;}' +
        '.box-container header.row .title-inner-col{display:flex !important;align-items:center !important;flex-wrap:nowrap !important;width:100% !important;}' +
        
        // ── h1 标题自身消除默认 margin，并利用 auto margin 将右侧按钮组推至最右边 ──
        '.box-container header.row .title-inner-col h1{margin:0 auto 0 0 !important;line-height:1 !important;}' +
        
        // ── filter-sm 列容器垂直居中，消除自身撑高 ──
        '.box-container header.row .filter-sm-col{display:flex !important;align-items:center !important;}' +
        '.box-container header.row .filter-sm-inner-col{display:flex !important;align-items:center !important;}' +
        
        // ── 强制 filter-sort 容器水平排列且垂直居中 ──
        '.box-container header.row .filter-sort{display:flex !important;flex-direction:row !important;align-items:center !important;gap:10px !important;}' +
        '.box-container header.row .filter-sort .fake-filter{margin:0 !important;}' +
        
        // ── fake-filter 下拉按钮自身垂直居中（消除 line-height 偏移）──
        '.box-container header.row .fake-selected{display:inline-flex !important;align-items:center !important;margin:0 !important;line-height:1 !important;}' +
        
        // ─ 播放列表实时排序下拉菜单（跨性别配色，水平排列）──
        '.ht-sort-wrapper{display:inline-flex;align-items:center;position:relative;}' +
        '.ht-sort-btn{background:linear-gradient(135deg,rgba(91,206,250,0.15),rgba(245,169,184,0.15));border:1.5px solid rgba(91,206,250,0.35);color:#fff;padding:8px 16px;border-radius:8px;cursor:pointer;font-size:13px;font-weight:600;transition:all 0.25s;display:flex;align-items:center;gap:8px;box-shadow:0 2px 8px rgba(91,206,250,0.15);}' +
        '.ht-sort-btn:hover{background:linear-gradient(135deg,rgba(91,206,250,0.30),rgba(245,169,184,0.25));border-color:#5BCEFA;box-shadow:0 4px 16px rgba(91,206,250,0.35);transform:translateY(-1px);}' +
        '.ht-sort-menu{display:none;position:absolute;top:100%;left:0;margin-top:8px;background:linear-gradient(160deg,rgba(12,22,58,0.98),rgba(5,10,30,0.99));border:1.5px solid rgba(245,169,184,0.30);border-radius:10px;box-shadow:0 8px 32px rgba(0,0,0,0.6),0 0 0 1px rgba(91,206,250,0.1);list-style:none;padding:6px 0;min-width:160px;z-index:1000;backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);}' +
        '.ht-sort-menu.show{display:block;}' +
        '.ht-sort-menu li{padding:10px 16px;color:rgba(255,255,255,0.85);font-size:13px;cursor:pointer;transition:all 0.15s;white-space:nowrap;text-align:left;}' +
        '.ht-sort-menu li:hover{background:linear-gradient(90deg,rgba(91,206,250,0.20),rgba(245,169,184,0.15));color:#fff;}' +
        '.ht-sort-menu li.active{color:#5BCEFA;background:linear-gradient(90deg,rgba(91,206,250,0.25),rgba(245,169,184,0.10));font-weight:700;border-left:3px solid #5BCEFA;padding-left:13px;}' +
        '.ht-sort-arrow{font-size:10px;opacity:0.7;transition:all 0.2s;}' +
        '.ht-sort-btn:hover .ht-sort-arrow{opacity:1;transform:rotate(180deg);}' +

        // ── § 15 播放列表重构专属样式 (最终修复版) ──
        // 1. 视觉隐藏原生 Owl Carousel (不锁死 display 属性，允许网站 JS 正常切换)
        '.playlist-widget.ht-rebuilt .pl-items{position:absolute !important;width:1px !important;height:1px !important;overflow:hidden !important;opacity:0 !important;pointer-events:none !important;margin:0 !important;padding:0 !important;border:0 !important;}' +
        
        // 2. 自定义横向滚动容器
        '.ht-custom-pl-items{display:flex;align-items:center;gap:10px;padding:10px 0;position:relative;}' +
        '.ht-pl-track-wrapper{flex:1;overflow-x:auto;overflow-y:hidden;scroll-behavior:smooth;scrollbar-width:none;-ms-overflow-style:none;}' +
        '.ht-pl-track-wrapper::-webkit-scrollbar{display:none;}' +
        '.ht-pl-track{display:flex;gap:10px;width:max-content;}' +
        
        // 3. 视频卡片样式 (增加 padding 防止高亮被裁)
        '.ht-pl-card{width:160px;flex-shrink:0;text-decoration:none;color:inherit;display:block;transition:all 0.2s;border-radius:8px;padding:4px;box-sizing:border-box;}' +
        '.ht-pl-card:hover{transform:translateY(-3px);background:rgba(255,255,255,0.05);}' +
        
        // 4. 高亮样式 (改用背景色+图片边框，确保显示完整)
        '.ht-pl-card.active{background:rgba(91,206,250,0.15);}' +
        '.ht-pl-card.active .thumb{border:2px solid #5BCEFA;box-shadow:0 0 10px rgba(91,206,250,0.5);}' +
        '.ht-pl-card .thumb{position:relative;width:100%;aspect-ratio:16/9;border-radius:6px;overflow:hidden;background:#000;transition:border 0.2s;box-sizing:border-box;}' +
        '.ht-pl-card .thumb img{width:100%;height:100%;object-fit:cover;display:block;}' +
        '.ht-pl-card .time{position:absolute;bottom:4px;right:4px;background:rgba(0,0,0,0.85);color:#fff;padding:2px 5px;border-radius:4px;font-size:11px;font-weight:bold;z-index:2;}' +
        
        // 5. 标题样式 (默认灰色，翻译后跨性别渐变，兼容内部 span)
        '.ht-pl-card .title{font-size:13px;margin-top:6px;line-height:1.3;color:#888 !important;font-weight:500;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;text-overflow:ellipsis;transition:all 0.3s;}' +
        '.ht-pl-card .title.ht-translated, .ht-pl-card .title.ht-translated .video-title-translated{color:transparent !important;background:linear-gradient(90deg,#5BCEFA 0%,#c8e8ff 40%,#F5A9B8 100%);-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;font-weight:700;}' +
        '.ht-pl-card.active .title{color:#fff !important;}' +
        '.ht-pl-card.active .title.ht-translated, .ht-pl-card.active .title.ht-translated .video-title-translated{font-weight:800;}' +
        
        // 6. 左右箭头按钮 (跨性别配色)
        '.ht-pl-btn{width:36px;height:36px;border-radius:50%;background:rgba(91,206,250,0.15);border:1px solid rgba(91,206,250,0.4);color:#5BCEFA;display:flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0;transition:all 0.2s;font-size:18px;}' +
        '.ht-pl-btn:hover{background:rgba(91,206,250,0.3);color:#fff;box-shadow:0 0 8px rgba(91,206,250,0.4);}' +

        // ── 🆕 v7.1 翻译状态标记（只加下划线/描边/伪元素，绝不动文字颜色与背景）──
        '.ht-st-pending{text-decoration-line:underline;text-decoration-style:dotted;text-decoration-color:rgba(91,206,250,0.45);text-decoration-thickness:1px;text-underline-offset:3px;}' +
        '.ht-st-pending::after{content:"…";font-size:0.85em;margin-left:4px;color:rgba(91,206,250,0.60);-webkit-text-fill-color:rgba(91,206,250,0.60);}' +

        '.ht-st-working{text-decoration-line:underline;text-decoration-style:wavy;text-decoration-color:rgba(91,206,250,0.85);text-decoration-thickness:1px;text-underline-offset:3px;animation:ht-st-breathe 1.4s ease-in-out infinite;}' +
        '.ht-st-working::after{content:"";display:inline-block;width:8px;height:8px;margin-left:6px;vertical-align:middle;border-radius:50%;border:2px solid rgba(91,206,250,0.30);border-top-color:#5BCEFA;animation:ht-st-spin .75s linear infinite;}' +

        '.ht-st-failed{text-decoration-line:underline;text-decoration-style:wavy;text-decoration-color:rgba(255,107,129,0.90);text-decoration-thickness:1px;text-underline-offset:3px;outline:1px dashed rgba(255,107,129,0.55);outline-offset:2px;border-radius:3px;}' +
        '.ht-st-failed::after{content:"⚠";font-size:0.85em;margin-left:5px;color:#FF6B81;-webkit-text-fill-color:#FF6B81;}' +

        '.ht-st-same{text-decoration-line:underline;text-decoration-style:dotted;text-decoration-color:rgba(255,255,255,0.28);text-decoration-thickness:1px;text-underline-offset:3px;}' +
        '.ht-st-same::after{content:"⊘";font-size:0.85em;margin-left:5px;color:rgba(255,255,255,0.38);-webkit-text-fill-color:rgba(255,255,255,0.38);}' +

        '@keyframes ht-st-spin{to{transform:rotate(360deg);}}' +
        '@keyframes ht-st-breathe{0%,100%{opacity:1;}50%{opacity:0.55;}}' +
        '@media (prefers-reduced-motion:reduce){.ht-st-working,.ht-st-working::after,.ht-chip-work.busy i{animation:none;}}' +
        '.ht-pl-card .title.ht-st-failed{outline-offset:1px;}' +

        // ── v7.6 状态总览（#ht-panel 提权，压过站点默认样式）──
        '#ht-panel #ht-collapsible{max-height:760px;}' +
        '#ht-panel #ht-st-box{position:relative;margin-top:10px;padding:11px 11px 12px;border-radius:14px;overflow:hidden;background:radial-gradient(120% 90% at 8% -10%,rgba(91,206,250,0.20),transparent 60%),radial-gradient(110% 90% at 100% 0%,rgba(245,169,184,0.18),transparent 62%),linear-gradient(168deg,#0C1533 0%,#080E24 62%,#0A1130 100%);border:1px solid rgba(150,196,255,0.16);box-shadow:0 10px 26px rgba(3,6,20,0.55),inset 0 1px 0 rgba(255,255,255,0.10),inset 0 -14px 26px rgba(91,206,250,0.05);}' +
        '#ht-panel #ht-st-box::before{content:"";position:absolute;inset:0;pointer-events:none;opacity:0.05;background-image:repeating-linear-gradient(0deg,rgba(255,255,255,0.9) 0 1px,transparent 1px 3px);}' +
        '#ht-panel #ht-st-head{position:relative;display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:9px;}' +
        '#ht-panel #ht-st-head .ht-st-h{font-size:11px;font-weight:800;letter-spacing:0.06em;background:linear-gradient(90deg,#5BCEFA,#FFFFFF 55%,#F5A9B8);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;}' +
        '#ht-panel .ht-st-tools{display:flex;gap:5px;flex-shrink:0;}' +
        '#ht-panel .ht-st-pill{font-size:9.5px;font-weight:700;line-height:1;padding:4px 8px;border-radius:999px;cursor:pointer;color:#9BDCFA;background:linear-gradient(180deg,rgba(91,206,250,0.20),rgba(91,206,250,0.07));border:1px solid rgba(91,206,250,0.34);box-shadow:inset 0 1px 0 rgba(255,255,255,0.14);transition:color .18s,background .18s,border-color .18s,transform .18s;}' +
        '#ht-panel .ht-st-pill:hover{color:#fff;border-color:rgba(91,206,250,0.75);transform:translateY(-1px);}' +
        '#ht-panel .ht-st-pill.on{color:#08122C;background:linear-gradient(180deg,#8FDCFF,#5BCEFA);border-color:#8FDCFF;}' +
        '#ht-panel #ht-st-bar{position:relative;height:5px;border-radius:999px;margin-bottom:9px;overflow:hidden;background:rgba(255,255,255,0.07);box-shadow:inset 0 1px 2px rgba(0,0,0,0.45);}' +
        '#ht-panel #ht-st-bar-fill{display:block;height:100%;width:0;border-radius:999px;background:linear-gradient(90deg,#5BCEFA,#FFFFFF 52%,#F5A9B8);box-shadow:0 0 10px rgba(91,206,250,0.55);transition:width .45s cubic-bezier(.4,0,.2,1);}' +
        '#ht-panel #ht-st-bar.busy::after{content:"";position:absolute;inset:0;background:linear-gradient(90deg,transparent,rgba(255,255,255,0.55),transparent);animation:ht-st-sheen 1.5s linear infinite;}' +
        '@keyframes ht-st-sheen{0%{transform:translateX(-100%);}100%{transform:translateX(100%);}}' +
        '#ht-panel #ht-st-chips{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;align-items:stretch;}' +
        '#ht-panel .ht-chip{height:40px;min-width:0;box-sizing:border-box;margin:0;padding:0;float:none;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;border-radius:10px;line-height:1;cursor:default;background:linear-gradient(180deg,rgba(255,255,255,0.09),rgba(255,255,255,0.02));border:1px solid rgba(255,255,255,0.10);box-shadow:inset 0 1px 0 rgba(255,255,255,0.12);transition:transform .2s,box-shadow .2s,border-color .2s,background .2s;}' +
        '#ht-panel .ht-chip:hover{transform:translateY(-2px);}' +
        '#ht-panel .ht-chip i{font-style:normal;font-size:9px;line-height:1;width:auto;font-family:inherit;font-variant-emoji:text;opacity:0.85;}' +
        '#ht-panel .ht-chip b{font-size:13px;font-weight:800;line-height:1;font-variant-numeric:tabular-nums;letter-spacing:0.01em;}' +
        '#ht-panel .ht-chip-done{color:#D6EEFF;border-color:rgba(91,206,250,0.42);background:linear-gradient(180deg,rgba(91,206,250,0.26),rgba(245,169,184,0.16));box-shadow:inset 0 1px 0 rgba(255,255,255,0.22),0 3px 12px rgba(91,206,250,0.16);}' +
        '#ht-panel .ht-chip-work{color:rgba(214,238,255,0.55);}' +
        '#ht-panel .ht-chip-work.busy{color:#8FDCFF;border-color:rgba(91,206,250,0.70);box-shadow:inset 0 1px 0 rgba(255,255,255,0.20),0 0 14px rgba(91,206,250,0.35);}' +
        '#ht-panel .ht-chip-work.busy i{display:inline-block;animation:ht-st-spin .9s linear infinite;}' +
        '#ht-panel .ht-chip-fail{color:rgba(255,196,206,0.55);}' +
        '#ht-panel .ht-chip-fail.alert{color:#FFB3C0;border-color:rgba(255,107,129,0.72);background:linear-gradient(180deg,rgba(255,107,129,0.30),rgba(255,107,129,0.10));box-shadow:inset 0 1px 0 rgba(255,255,255,0.18),0 0 14px rgba(255,107,129,0.32);}' +
        '#ht-panel .ht-chip-same{color:rgba(255,255,255,0.48);}' +
        '#ht-panel #ht-st-actions{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:8px;}' +
        '#ht-panel #ht-st-actions button{height:32px;margin:0;padding:0 6px;float:none;box-sizing:border-box;display:flex;align-items:center;justify-content:center;font-family:inherit;font-size:10.5px;font-weight:800;line-height:1;border-radius:9px;cursor:pointer;letter-spacing:0.02em;transition:transform .18s,box-shadow .18s,background .18s,color .18s,filter .18s;}' +
        '#ht-panel #ht-retry-btn{color:#FFC2CC;border:1px solid rgba(255,107,129,0.55);background:linear-gradient(180deg,rgba(255,107,129,0.32),rgba(255,107,129,0.12));box-shadow:inset 0 1px 0 rgba(255,255,255,0.18);}' +
        '#ht-panel #ht-retry-btn:hover:not(:disabled){color:#fff;transform:translateY(-1px);box-shadow:inset 0 1px 0 rgba(255,255,255,0.24),0 5px 16px rgba(255,107,129,0.34);}' +
        '#ht-panel #ht-retry-btn:disabled,#ht-panel #ht-retry-btn.disabled{opacity:0.34;filter:grayscale(1);cursor:not-allowed;transform:none;box-shadow:none;}' +
        '#ht-panel #ht-captcha-btn{color:#BFE9FF;border:1px solid rgba(91,206,250,0.55);background:linear-gradient(180deg,rgba(91,206,250,0.32),rgba(91,206,250,0.12));box-shadow:inset 0 1px 0 rgba(255,255,255,0.18);}' +
        '#ht-panel #ht-captcha-btn:hover{color:#fff;transform:translateY(-1px);box-shadow:inset 0 1px 0 rgba(255,255,255,0.24),0 5px 16px rgba(91,206,250,0.34);}' +
        '#ht-panel #ht-captcha-btn.alert{color:#08122C;border-color:#FFC46B;background:linear-gradient(180deg,#FFD79A,#FFC46B);animation:ht-st-breathe 1.5s ease-in-out infinite;}' +
        '#ht-panel #ht-st-failed{display:none;margin-top:9px;}' +
        '#ht-panel #ht-st-failed.show{display:block;}' +
        '#ht-panel #ht-st-failed-list{max-height:150px;overflow-y:auto;overscroll-behavior:contain;padding-right:4px;scrollbar-width:thin;scrollbar-color:rgba(91,206,250,0.55) rgba(255,255,255,0.06);}' +
        '#ht-panel #ht-st-failed-list::-webkit-scrollbar{width:6px;}' +
        '#ht-panel #ht-st-failed-list::-webkit-scrollbar-track{background:rgba(255,255,255,0.06);border-radius:999px;}' +
        '#ht-panel #ht-st-failed-list::-webkit-scrollbar-thumb{background:linear-gradient(180deg,#5BCEFA,#F5A9B8);border-radius:999px;}' +
        '#ht-panel #ht-st-failed-list::-webkit-scrollbar-thumb:hover{background:linear-gradient(180deg,#8FDCFF,#FFC2CC);}' +
        '#ht-panel .ht-fl-row{display:flex;align-items:center;gap:6px;padding:5px 6px;margin-bottom:4px;border-radius:8px;background:linear-gradient(90deg,rgba(255,107,129,0.14),rgba(255,107,129,0.04));border:1px solid rgba(255,107,129,0.22);}' +
        '#ht-panel .ht-fl-row:hover{border-color:rgba(255,107,129,0.55);}' +
        '#ht-panel .ht-fl-txt{flex:1;min-width:0;font-size:10px;color:rgba(255,255,255,0.78);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}' +
        '#ht-panel .ht-fl-btn{flex-shrink:0;height:20px;margin:0;padding:0 8px;font-family:inherit;font-size:9.5px;font-weight:800;line-height:1;border-radius:6px;cursor:pointer;color:#FFC2CC;border:1px solid rgba(255,107,129,0.55);background:rgba(255,107,129,0.20);}' +
        '#ht-panel .ht-fl-btn:hover{color:#fff;background:rgba(255,107,129,0.42);}' +
        '#ht-panel .ht-fl-empty{font-size:10px;color:rgba(255,255,255,0.35);text-align:center;padding:8px 0;}' +
        '#ht-panel #ht-st-legend{display:none;margin-top:9px;padding-top:8px;border-top:1px solid rgba(150,196,255,0.16);}' +
        '#ht-panel #ht-st-legend.show{display:block;}' +
        '#ht-panel .ht-lg-row{display:flex;align-items:center;gap:8px;font-size:10px;color:rgba(255,255,255,0.55);line-height:1.85;}' +
        '#ht-panel .ht-lg-demo{flex-shrink:0;width:36px;text-align:center;font-size:10px;font-weight:800;}' +
        '#ht-panel .ht-lg-done{background:linear-gradient(90deg,#5BCEFA,#FFFFFF 52%,#F5A9B8);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;}' +
        '#ht-panel .ht-lg-work{color:#8FDCFA;text-decoration:underline wavy rgba(91,206,250,0.85);}' +
        '#ht-panel .ht-lg-pending{color:rgba(91,206,250,0.70);text-decoration:underline dotted rgba(91,206,250,0.55);}' +
        '#ht-panel .ht-lg-fail{color:#FF8E9E;text-decoration:underline wavy rgba(255,107,129,0.90);}' +
        '#ht-panel .ht-lg-same{color:rgba(255,255,255,0.48);text-decoration:underline dotted rgba(255,255,255,0.38);}' +
        '#ht-panel #ht-dot.warn{background:#FF6B81;box-shadow:0 0 8px rgba(255,107,129,0.90);}'

    );


    // ════════════════════════════════════════════════════════════════════════
    // § 7  创建控制面板
    //      构建面板 DOM、绑定事件，以及 Logo SVG 占位符说明。
    // ════════════════════════════════════════════════════════════════════════

    // ── Logo SVG 占位符 ──────────────────────────────────────────────────
    // 将下方 LOGO_SVG 的内容替换为你自己的 SVG 代码即可。
    // 注意：你的 SVG 是白色背景 2048×2048，直接粘贴进来就好；
    //       容器已设置 overflow:hidden + border-radius:10px，
    //       四角会被自动圆角裁剪，背景色与 SVG 白底无缝融合。
    const LOGO_SVG =
        /* ↓↓↓ 把这段替换成你自己的 SVG ↓↓↓ */
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="2048" height="2048" viewBox="0 0 2048 2048">' +
        '</svg>';
        /* ↑↑↑ 替换到这里结束 ↑↑↑ */

    /**
     * 根据当前 state 同步控制面板所有 UI 元素的样式与文字。
     * 每次状态变更（切换开关、最小化、初始化）后都应调用此函数。
     */
    function syncUI() {
        // ── 翻译开关行 ──
        const tOn = state.translationEnabled;
        document.getElementById('ht-icon-t').className  = 'ht-icon ' + (tOn ? 'ht-icon-on-t'    : 'ht-icon-off-t');
        document.getElementById('ht-label-t').className = 'ht-label ' + (tOn ? 'ht-label-on'     : 'ht-label-off');
        document.getElementById('ht-slider-t').className = 'ht-slider ' + (tOn ? 'ht-slider-on-t' : 'ht-slider-off');
        document.getElementById('ht-thumb-t').className  = 'ht-thumb ' + (tOn ? 'ht-thumb-on'     : 'ht-thumb-off');

        // ── 净化开关行 ──
        const hOn = state.hideElementsEnabled;
        document.getElementById('ht-icon-h').className  = 'ht-icon ' + (hOn ? 'ht-icon-on-h'    : 'ht-icon-off-h');
        document.getElementById('ht-label-h').className = 'ht-label ' + (hOn ? 'ht-label-on'     : 'ht-label-off');
        document.getElementById('ht-slider-h').className = 'ht-slider ' + (hOn ? 'ht-slider-on-h' : 'ht-slider-off');
        document.getElementById('ht-thumb-h').className  = 'ht-thumb ' + (hOn ? 'ht-thumb-on'     : 'ht-thumb-off');

        // ── 🆕 v7.1 状态标记开关行 ──
        const sOn = state.statusMarksEnabled;
        document.getElementById('ht-icon-s').className   = 'ht-icon '   + (sOn ? 'ht-icon-on-t'   : 'ht-icon-off-t');
        document.getElementById('ht-label-s').className  = 'ht-label '  + (sOn ? 'ht-label-on'    : 'ht-label-off');
        document.getElementById('ht-slider-s').className = 'ht-slider ' + (sOn ? 'ht-slider-on-t' : 'ht-slider-off');
        document.getElementById('ht-thumb-s').className  = 'ht-thumb '  + (sOn ? 'ht-thumb-on'    : 'ht-thumb-off');
        const legendBox = document.getElementById('ht-st-legend');
        if (legendBox) legendBox.classList.toggle('show', !!state.statusLegendOpen);
        const flBox = document.getElementById('ht-st-failed');
        if (flBox) flBox.classList.toggle('show', !!state.statusFailedOpen);
        const flBtn = document.getElementById('ht-st-failed-btn');
        if (flBtn) flBtn.classList.toggle('on', !!state.statusFailedOpen);

        // ── 底部状态指示灯与文字 ──
        const anyOn = tOn || hOn;
        document.getElementById('ht-dot').className = anyOn ? 'active' : 'inactive';
        document.getElementById('ht-status-text').textContent = anyOn ? '脚本运行中' : '已暂停';

        // ── 最小化按钮图标与提示 ──
        const minBtn = document.getElementById('ht-minimize-btn');
        minBtn.textContent = state.minimized ? '▲' : '▼';
        minBtn.title       = state.minimized ? '展开面板' : '最小化面板';

        // ── 可折叠区域的 CSS class 控制展开/收起动画 ──
        const coll = document.getElementById('ht-collapsible');
        state.minimized ? coll.classList.add('minimized') : coll.classList.remove('minimized');

        // 🆕 v7.1：同步刷新翻译状态总览
        scheduleStatsRefresh();
    }

    /**
     * 创建整个控制面板并挂载到 <body>，然后绑定所有交互事件。
     *
     * 面板结构（从外到内）：
     *   #ht-panel
     *   └─ #ht-card
     *      ├─ #ht-trans-stripe   （顶部彩条）
     *      ├─ #ht-header         （Logo + 标题 + 按钮）
     *      └─ #ht-collapsible    （可折叠主体）
     *         ├─ #ht-body        （开关行）
     *         └─ #ht-footer      （状态栏）
     */
    function createPanel() {
        const panel = document.createElement('div');
        panel.id = 'ht-panel';

        // 一次性写入面板的完整 HTML 结构
        panel.innerHTML =
            '<div id="ht-card">' +
                '<div id="ht-trans-stripe"></div>' +
                '<div id="ht-header">' +
                    '<div id="ht-logo">' + LOGO_SVG + '</div>' +
                    '<div id="ht-title-wrap">' +
                        '<div id="ht-title">Hypnotube 简体中文化</div>' +
                        '<div id="ht-subtitle">2026.12.01-version7.6</div>' +
                    '</div>' +
                    '<div id="ht-minimize-btn" title="最小化面板">▼</div>' +
                    '<div id="ht-grip">' +
                        '<span></span><span></span><span></span><span></span><span></span><span></span>' +
                    '</div>' +
                '</div>' +
                '<div id="ht-collapsible">' +
                    // ── 版权/关于页（默认隐藏，显示时独占面板） ──
                    '<div id="ht-about">' +
                        '<div id="ht-about-logo">' + LOGO_SVG + '</div>' +
                        '<div id="ht-about-name">Hypnotube 简体中文化</div>' +
                        '<div id="ht-about-ver">2026.12.01-version7.6</div>' +
                        '<div id="ht-about-divider"></div>' +
                        '<div id="ht-about-author">作者：admin</div>' +
                        '<a id="ht-about-link" href="https://admin.com" target="_blank" rel="noopener">访问我的博客</a>' +
                        '<div id="ht-about-back">← 返回设置</div>' +
                    '</div>' +
                    '<div id="ht-body">' +

                        // ── 翻译开关行 ──
                        '<div class="ht-row">' +
                            '<div id="ht-icon-t" class="ht-icon ht-icon-on-t">🌐</div>' +
                            '<div class="ht-label-wrap">' +
                                '<div id="ht-label-t" class="ht-label ht-label-on">页面汉化</div>' +
                                '<div class="ht-desc">中英文即时切换</div>' +
                            '</div>' +
                            '<label class="ht-toggle">' +
                                '<input id="ht-translate" type="checkbox" checked>' +
                                '<div id="ht-slider-t" class="ht-slider ht-slider-on-t">' +
                                    '<div id="ht-thumb-t" class="ht-thumb ht-thumb-on"></div>' +
                                '</div>' +
                            '</label>' +
                        '</div>' +

                        // ── 净化开关行 ──
                        '<div class="ht-row">' +
                            '<div id="ht-icon-h" class="ht-icon ht-icon-on-h">🧹</div>' +
                            '<div class="ht-label-wrap">' +
                                '<div id="ht-label-h" class="ht-label ht-label-on">净化页面</div>' +
                                '<div class="ht-desc">隐藏广告推广区块</div>' +
                            '</div>' +
                            '<label class="ht-toggle">' +
                                '<input id="ht-hide" type="checkbox" checked>' +
                                '<div id="ht-slider-h" class="ht-slider ht-slider-on-h">' +
                                    '<div id="ht-thumb-h" class="ht-thumb ht-thumb-on"></div>' +
                                '</div>' +
                            '</label>' +
                        '</div>' +

                        // ── 🆕 v7.1 翻译状态标记开关行 ──
                        '<div class="ht-row">' +
                            '<div id="ht-icon-s" class="ht-icon ht-icon-on-t">🚦</div>' +
                            '<div class="ht-label-wrap">' +
                                '<div id="ht-label-s" class="ht-label ht-label-on">翻译状态标记</div>' +
                                '<div class="ht-desc">翻译中/失败一目了然</div>' +
                            '</div>' +
                            '<label class="ht-toggle">' +
                                '<input id="ht-status-marks" type="checkbox" checked>' +
                                '<div id="ht-slider-s" class="ht-slider ht-slider-on-t">' +
                                    '<div id="ht-thumb-s" class="ht-thumb ht-thumb-on"></div>' +
                                '</div>' +
                            '</label>' +
                        '</div>' +

                        // ── 🆕 v7.1 翻译状态总览：已完成 / 进行中 / 失败 / 拒译 ──
                        '<div id="ht-st-box">' +
                            '<div id="ht-st-head">' +
                                '<span class="ht-st-h">翻译状态总览</span>' +
                                '<span class="ht-st-tools">' +
                                    '<span id="ht-st-failed-btn" class="ht-st-pill" title="展开失败清单，可逐块重试">清单</span>' +
                                    '<span id="ht-st-legend-btn" class="ht-st-pill" title="展开颜色图例">图例</span>' +
                                '</span>' +
                            '</div>' +
                            '<div id="ht-st-bar"><i id="ht-st-bar-fill"></i></div>' +
                            '<div id="ht-st-chips">' +
                                '<span class="ht-chip ht-chip-done" title="已翻译：蓝粉白渐变文字"><i>✓</i><b id="ht-num-done">0</b></span>' +
                                '<span class="ht-chip ht-chip-work" id="ht-chip-work" title="正在翻译 / 排队中"><i>◌</i><b id="ht-num-work">0</b></span>' +
                                '<span class="ht-chip ht-chip-fail" id="ht-chip-fail" title="翻译失败，可重试"><i>⚠︎</i><b id="ht-num-fail">0</b></span>' +
                                '<span class="ht-chip ht-chip-same" title="引擎拒译，保留原文"><i>⊘</i><b id="ht-num-same">0</b></span>' +
                            '</div>' +
                            '<div id="ht-st-actions">' +
                                '<button id="ht-retry-btn" type="button" disabled>重试失败项</button>' +
                                '<button id="ht-captcha-btn" type="button">人机验证</button>' +
                            '</div>' +
                            '<div id="ht-st-failed"><div id="ht-st-failed-list"></div></div>' +
                            '<div id="ht-st-legend">' +
                                '<div class="ht-lg-row"><span class="ht-lg-demo ht-lg-done">渐变</span><span>已翻译完成</span></div>' +
                                '<div class="ht-lg-row"><span class="ht-lg-demo ht-lg-work">波浪</span><span>正在翻译（呼吸+转圈）</span></div>' +
                                '<div class="ht-lg-row"><span class="ht-lg-demo ht-lg-pending">点线</span><span>排队中，等待引擎</span></div>' +
                                '<div class="ht-lg-row"><span class="ht-lg-demo ht-lg-fail">⚠ 框</span><span>翻译失败（清单里逐块重试）</span></div>' +
                                '<div class="ht-lg-row"><span class="ht-lg-demo ht-lg-same">⊘</span><span>引擎拒译，保留原文</span></div>' +
                            '</div>' +
                        '</div>' +
                            '<div id="ht-st-chips">' +
                                '<span class="ht-chip ht-chip-done" title="已翻译：蓝粉白渐变文字"><i>✓</i><b id="ht-num-done">0</b></span>' +
                                '<span class="ht-chip ht-chip-work" id="ht-chip-work" title="正在翻译 / 排队中：蓝色波浪线+转圈"><i>◌</i><b id="ht-num-work">0</b></span>' +
                                '<span class="ht-chip ht-chip-fail" id="ht-chip-fail" title="翻译失败：玫红虚线框+⚠，可重试"><i>⚠</i><b id="ht-num-fail">0</b></span>' +
                                '<span class="ht-chip ht-chip-same" title="引擎拒译：灰色点线+⊘，保留原文"><i>⊘</i><b id="ht-num-same">0</b></span>' +
                            '</div>' +
                            '<div id="ht-st-legend">' +
                                '<div class="ht-lg-row"><span class="ht-lg-demo ht-lg-done">渐变</span><span>已翻译完成</span></div>' +
                                '<div class="ht-lg-row"><span class="ht-lg-demo ht-lg-work">波浪</span><span>正在翻译（呼吸+转圈）</span></div>' +
                                '<div class="ht-lg-row"><span class="ht-lg-demo ht-lg-pending">点线</span><span>排队中，等待引擎</span></div>' +
                                '<div class="ht-lg-row"><span class="ht-lg-demo ht-lg-fail">⚠ 框</span><span>翻译失败（悬停后点重试）</span></div>' +
                                '<div class="ht-lg-row"><span class="ht-lg-demo ht-lg-same">⊘</span><span>引擎拒译，保留原文</span></div>' +
                            '</div>' +
                            '<div id="ht-st-actions">' +
                                '<button id="ht-retry-btn" type="button" disabled>重试失败项</button>' +
                                '<button id="ht-captcha-btn" type="button">人机验证</button>' +
                                
                            '</div>' +
                        '</div>' +

                    '</div>' +
                    '<div id="ht-footer">' +
                        '<div id="ht-status">' +
                            '<div id="ht-dot" class="active"></div>' +
                            '<span id="ht-status-text">脚本运行中</span>' +
                        '</div>' +
                        '<div id="ht-hint">拖动标题栏移动</div>' +
                    '</div>' +
                '</div>' +
            '</div>';

        document.body.appendChild(panel);

        // 将 checkbox 的勾选状态与 state 同步（用户刷新页面后保持上次设置）
        document.getElementById('ht-translate').checked = state.translationEnabled;
        document.getElementById('ht-hide').checked      = state.hideElementsEnabled;

        // ── 翻译开关：切换时更新 state → 保存 → 刷新 UI → 重新翻译 ──
        document.getElementById('ht-translate').addEventListener('change', e => {
            state.translationEnabled = e.target.checked;
            saveSettings();
            syncUI();
            
            // 🚀 核心修复：同步更新重构后的播放列表卡片
            document.querySelectorAll('.ht-pl-card .title').forEach(el => {
                if (state.translationEnabled) {
                    // 开启汉化：只有真的译出中文才给渐变，否则交给状态标记表达
                    const tt = el.getAttribute('data-ht-translated-text') || el.textContent;
                    el.textContent = tt;
                    el.classList.toggle('ht-translated', /[\u4e00-\u9fa5]/.test(tt));
                } else {
                    // 关闭汉化：移除渐变 class，恢复原文和灰色
                    el.classList.remove('ht-translated');
                    el.textContent = el.getAttribute('data-ht-orig') || el.textContent;
                }
            });
            
            // 执行全局翻译/还原（处理页面上其他元素）
            translatePage();
        });

        // ── 净化开关：切换时更新 state → 保存 → 刷新 UI → 重新应用隐藏样式 ──
        document.getElementById('ht-hide').addEventListener('change', e => {
            state.hideElementsEnabled = e.target.checked;
            saveSettings();
            syncUI();
            applyHideElements();
        });

        // ── 🆕 v7.1 状态标记开关：只控制视觉装饰，不影响翻译本身 ──
        document.getElementById('ht-status-marks').checked = state.statusMarksEnabled;
        document.getElementById('ht-status-marks').addEventListener('change', e => {
            state.statusMarksEnabled = e.target.checked;
            saveSettings();
            syncUI();
            if (state.statusMarksEnabled) refreshStatusDecorations();
            else stripStatusClasses();
            scheduleStatsRefresh();
        });

        // ── 🆕 v7.1 图例展开/收起（展开状态记忆在 localStorage）──
        document.getElementById('ht-st-legend-btn').addEventListener('click', e => {
            e.stopPropagation();
            state.statusLegendOpen = !state.statusLegendOpen;
            saveSettings();
            document.getElementById('ht-st-legend').classList.toggle('show', state.statusLegendOpen);
            e.currentTarget.classList.toggle('on', state.statusLegendOpen);
        });

        // ── 🆕 v7.1 一键重试所有失败项（无失败项时按钮变灰不可点）──
        document.getElementById('ht-retry-btn').addEventListener('click', e => {
            e.stopPropagation();
            if (e.currentTarget.disabled) return;
            retryFailedNow();
        });

        // ── 🆕 v7.4 手动打开人机验证窗口（不受冷却期限制）──
        document.getElementById('ht-captcha-btn').addEventListener('click', e => {
            e.stopPropagation();
            openCaptchaOnce('https://www.google.com/sorry/index', true);
        });

        // ── v7.6 失败清单：展开 + 逐块重试 ──
        document.getElementById('ht-st-failed-btn').addEventListener('click', e => {
            e.stopPropagation();
            state.statusFailedOpen = !state.statusFailedOpen;
            saveSettings();
            document.getElementById('ht-st-failed').classList.toggle('show', state.statusFailedOpen);
            e.currentTarget.classList.toggle('on', state.statusFailedOpen);
            renderFailedList();
        });

        document.getElementById('ht-st-failed-list').addEventListener('click', e => {
            const b = e.target.closest('.ht-fl-btn');
            if (!b) return;
            e.stopPropagation();
            const el = failedRefs[parseInt(b.dataset.idx, 10)];
            if (!el) return;
            b.textContent = '…';
            retrySingle(el);
        });

        // ── 最小化按钮：阻止事件冒泡防止触发拖动，然后切换最小化状态 ──
        document.getElementById('ht-minimize-btn').addEventListener('click', e => {
            e.stopPropagation();
            state.minimized = !state.minimized;
            saveSettings();
            syncUI();
        });

        // ── Logo 点击进入版权页（记住最小化状态），返回时恢复原始状态 ──
        const aboutPage   = document.getElementById('ht-about');
        const bodyPage    = document.getElementById('ht-body');
        const footerBar   = document.getElementById('ht-footer');
        const headerBar   = document.getElementById('ht-header');
        const collapsible = document.getElementById('ht-collapsible');
        const minBtn      = document.getElementById('ht-minimize-btn');

        // 🚀 记录进入版权页前面板的原始最小化状态
        let wasMinimizedBeforeAbout = false;

        function showAbout() {
            // 记住当前是否处于最小化状态
            wasMinimizedBeforeAbout = state.minimized;

            // 如果面板处于最小化状态，先强制展开以显示版权页
            if (state.minimized) {
                state.minimized = false;
                collapsible.classList.remove('minimized');
                minBtn.textContent = '▼';
                minBtn.title = '最小化面板';
                // 注意：此处不 saveSettings()，因为这是临时展开，返回时要恢复
            }

            headerBar.style.display = 'none';
            bodyPage.style.display  = 'none';
            footerBar.style.display = 'none';
            aboutPage.classList.add('visible');
        }

        function showSettings() {
            aboutPage.classList.remove('visible');
            headerBar.style.display = '';
            bodyPage.style.display  = '';
            footerBar.style.display = '';

            // 🚀 核心修复：如果进入版权页前面板是最小化的，返回时恢复最小化状态
            if (wasMinimizedBeforeAbout) {
                state.minimized = true;
                collapsible.classList.add('minimized');
                minBtn.textContent = '▲';
                minBtn.title = '展开面板';
                saveSettings();
            }
            wasMinimizedBeforeAbout = false;
        }

        document.getElementById('ht-logo').addEventListener('click', e => {
            e.stopPropagation();
            showAbout();
        });
        document.getElementById('ht-about-back').addEventListener('click', showSettings);

        // 根据当前 state 同步一次初始 UI
        syncUI();

        // 为面板绑定拖动功能
        makeDraggable(panel);
    }


    // ════════════════════════════════════════════════════════════════════════
    // § 8  拖动逻辑
    //      实现面板在视口内的自由拖动，并在窗口大小改变时自动钳位，
    //      防止面板被拖出可视区域之外。
    // ════════════════════════════════════════════════════════════════════════

    /**
     * 将面板坐标钳位到视口范围内，确保面板始终完整可见。
     *
     * @param {number} left    期望的 left 值（px）
     * @param {number} bottom  期望的 bottom 值（px）
     * @param {number} panelW  面板当前宽度（px）
     * @param {number} panelH  面板当前高度（px）
     * @returns {{ left: number, bottom: number }}  合法的坐标
     */
    function clampPosition(left, bottom, panelW, panelH) {
        return {
            left:   Math.max(0, Math.min(window.innerWidth  - panelW, left)),
            bottom: Math.max(0, Math.min(window.innerHeight - panelH, bottom))
        };
    }

    /**
     * 为指定面板元素绑定鼠标拖动事件。
     *
     * 拖动策略：
     *  - 使用 bottom + left 定位（而非 top），与 CSS 保持一致。
     *  - mousedown 记录起始坐标；mousemove 实时计算偏移并更新样式；
     *    mouseup 保存最终坐标到 state。
     *  - 事件监听器挂在 document 而非 header 上，避免鼠标移动过快时丢失跟踪。
     *
     * @param {HTMLElement} panel  面板根元素
     */
    function makeDraggable(panel) {
        const header = panel.querySelector('#ht-header');
        let startMouseX = 0, startMouseY = 0;
        let startLeft   = 0, startBottom = 0;
        let isDragging  = false;

        header.addEventListener('mousedown', e => {
            // 最小化按钮上按下时不触发拖动
            if (e.target.id === 'ht-minimize-btn') return;

            isDragging  = true;
            startMouseX = e.clientX;
            startMouseY = e.clientY;
            startLeft   = panel.offsetLeft;

            // panel.style.bottom 可能为空字符串（初次加载），此时用 state 中的值兜底
            const parsedBottom = parseInt(panel.style.bottom, 10);
            startBottom = isNaN(parsedBottom) ? state.panelPosition.bottom : parsedBottom;

            // 阻止文字选中等默认行为
            e.preventDefault();

            // ── 鼠标移动：实时更新面板位置 ──
            function move(ev) {
                if (!isDragging) return;

                const dx = ev.clientX - startMouseX;
                const dy = ev.clientY - startMouseY;

                // Y 轴：鼠标向下移动（dy > 0）→ bottom 应减小（面板往下走）
                const { left, bottom } = clampPosition(
                    startLeft   + dx,
                    startBottom - dy,
                    panel.offsetWidth,
                    panel.offsetHeight
                );

                panel.style.left   = left   + 'px';
                panel.style.bottom = bottom + 'px';
                panel.style.top    = 'auto'; // 清除可能存在的 top 属性，避免与 bottom 冲突
            }

            // ── 鼠标抬起：结束拖动，保存最终坐标 ──
            function up() {
                if (!isDragging) return;
                isDragging = false;

                const parsedB = parseInt(panel.style.bottom, 10);
                state.panelPosition = {
                    left:   panel.offsetLeft,
                    bottom: isNaN(parsedB) ? 0 : parsedB
                };
                saveSettings();

                // 及时清理事件监听，避免内存泄漏
                document.removeEventListener('mousemove', move);
                document.removeEventListener('mouseup',   up);
            }

            document.addEventListener('mousemove', move);
            document.addEventListener('mouseup',   up);
        });

        // ── 窗口 resize：重新钳位，防止面板飞出屏幕 ──
        window.addEventListener('resize', () => {
            const { left, bottom } = clampPosition(
                panel.offsetLeft,
                parseInt(panel.style.bottom, 10) || state.panelPosition.bottom,
                panel.offsetWidth,
                panel.offsetHeight
            );

            panel.style.left   = left   + 'px';
            panel.style.bottom = bottom + 'px';
            panel.style.top    = 'auto';

            state.panelPosition = { left, bottom };
            saveSettings();
        });
    }


    // ════════════════════════════════════════════════════════════════════════
    // § 9  MutationObserver (DOM 动态监听与防抖调度)
    //      监听 AJAX 加载和 SPA 路由切换带来的 DOM 变化。
    //      采用“即时处理 + 防抖批处理”的双轨策略，兼顾响应速度与页面性能。
    // ════════════════════════════════════════════════════════════════════════

    /**
     * 对单个新增节点执行本地词库翻译。
     * 优先使用 requestIdleCallback 将任务推迟到浏览器空闲期，避免阻塞主线程影响交互。
     *
     * @param {Node} node  新增到 DOM 的节点
     */
    function processNode(node) {
        if (!state.translationEnabled) return;

        const run = () => walk(node);
        if ('requestIdleCallback' in window) requestIdleCallback(run);
        else setTimeout(run, 0);
    }

    // 防抖定时器：用于合并短时间内密集的 DOM 变化（如 SPA 切换时的连续渲染）
    let msTimer = null;

    // 创建观察器实例，回调在每批 DOM 变化后触发
    const observer = new MutationObserver(mutations => {
        // 1. 快速过滤：只处理有“新增节点”的变动，忽略纯属性或文本内容的修改
        let hasNewNodes = false;
        for (const m of mutations) {
            if (m.addedNodes.length === 0) continue;
            // 🆕 v7.1：面板自身的 DOM 变化（状态数字刷新等）不参与翻译调度，避免自激循环
            if (m.target && m.target.closest && m.target.closest('#ht-panel')) continue;
            hasNewNodes = true;
            break;
        }
        
        if (!hasNewNodes) return;

        // 2. 即时轨道：对新增节点执行本地词库翻译（利用空闲回调优化性能）
        if (state.translationEnabled) {
            mutations.forEach(m => m.addedNodes.forEach(processNode));
        }

        // 3. 防抖轨道：等待 800ms DOM 稳定后，统一执行重量级/异步模块
        // 目的：防止 SPA 切换页面时，DOM 频繁增删导致多个模块重复初始化或状态冲突
        clearTimeout(msTimer);
        msTimer = setTimeout(() => {
            // 🚀 异步谷歌翻译 (处理本地词库无法覆盖的长文本与动态领地)
            translateTitlesAsync();
            
            // 🚀 列表排序面板注入 (应对 SPA 切换分类或播放列表大厅)
            injectSortDropdown();
            
            // 🚀 播放器音量控制接管 (应对 SPA 切换视频导致 Plyr 实例重建)
            initVolumeEnhancer(); 
            
            // 🚀 播放列表物理重构 (应对 SPA 切换视频后列表 DOM 刷新)
            // 💡 注意：rebuildPlaylistWidget 内部有 .ht-rebuilt 类名防重入机制，
            // 因此这里安全地查询所有 .playlist-widget 进行状态同步，不会导致重复渲染。
            document.querySelectorAll('.playlist-widget').forEach(rebuildPlaylistWidget);
            
        }, 800);
    });

    // ════════════════════════════════════════════════════════════════════════
    // § 10 双引擎：1秒限制自动重试 & 搜索过期(Session丢失)自动恢复
    //      原理：采用 IIFE 立即执行，确保在页面加载瞬间接管错误页
    //      🚨 引擎 A：1秒频率限制 -> 等待 1.2s 后 reload
    //      🚨 引擎 B：搜索会话过期 -> fetch 预热 Session 后 reload
    // ════════════════════════════════════════════════════════════════════════
    (function fixSearchErrors() {
        const errorNode = document.querySelector('.notification.error');
        const errorText = errorNode?.textContent?.toLowerCase() || '';

        // ── 引擎 A：1秒频率限制 (Rate Limit) ──────────────────────────────
        // 触发词: "wait 1 second" / "等待 1 秒" / "请在翻页搜索之间等待 1 秒"
        if (errorText.includes('wait 1 second') || errorText.includes('等待 1 秒') || errorText.includes('请在翻页搜索之间等待 1 秒')) {
            console.warn('[HT-CN] 🚨 触发 1 秒限制！启动自动冷却刷新...');
            if (errorNode) {
                errorNode.innerHTML = '⏳ <b>脚本接管中</b>：操作过快触发服务器限制，正在自动冷却并重新加载 (1.2s)...';
                errorNode.style.cssText = 'background: rgba(91, 206, 250, 0.15); color: #5BCEFA; border: 1px solid #5BCEFA; padding: 15px; border-radius: 8px; text-align: center; font-weight: bold; margin: 20px 0;';
            }
            setTimeout(() => {
                window.location.reload();
            }, 1200);
            return; // 拦截后直接退出，不执行后续逻辑
        }

        // ── 引擎 B：搜索过期 (Search expired) 自动恢复模块 ─────────────────
        // 将错误特征词集中管理
        const ERROR_KEYWORDS = ['search expired', 'search error', 'please search again'];
        const isErrorPage = ERROR_KEYWORDS.some(keyword => errorText.includes(keyword));

        // 如果页面正常，清理之前的重试标记，防止误判 (保留原版有效的核心逻辑)
        if (!isErrorPage) {
            Object.keys(sessionStorage).forEach(key => {
                if (key.startsWith('ht_search_retry_')) sessionStorage.removeItem(key);
            });
            return;
        }

        console.log('[HT-CN] 🔍 检测到搜索过期，准备自动恢复...');

        // 防无限刷新机制 (防止服务器彻底宕机导致的死循环)
        const retryKey = 'ht_search_retry_' + window.location.pathname;
        let retries = parseInt(sessionStorage.getItem(retryKey) || '0');
        if (retries >= 2) {
            console.warn('[HT-CN] ⚠️ 自动恢复失败，已达到最大重试次数，停止刷新。');
            return;
        }
        sessionStorage.setItem(retryKey, retries + 1);

        // 仅从 URL 提取搜索词 (Query)
        let query = '';
        
        // 🚀 核心修复：兼容 /search/关键词/ 和 /search/分类/关键词/ 两种 URL 结构
        // (?:[^\/]+\/)? 会智能判断并跳过中间的分类名（如 playlists, members 等）
        const urlMatch = window.location.pathname.match(/\/search\/(?:[^\/]+\/)?([^\/]+)/);
        
        if (urlMatch && urlMatch[1]) {
            query = decodeURIComponent(urlMatch[1]);
        }

        if (!query) {
            console.warn('[HT-CN] ⚠️ 无法从 URL 提取搜索词，放弃自动恢复。');
            return;
        }

        console.log(`[HT-CN] 🚀 提取到搜索词: "${query}"，正在静默预热 Session...`);

        // 视觉反馈
        if (errorNode) {
            errorNode.innerHTML = `⏳ <b>脚本接管中</b>：搜索会话已过期，正在静默预热并恢复 "<b>${query}</b>" 的搜索结果...`;
            errorNode.style.cssText = 'background: rgba(91, 206, 250, 0.15); color: #5BCEFA; border: 1px solid #5BCEFA; padding: 15px; border-radius: 8px; text-align: center; font-weight: bold; margin: 20px 0;';
        }

        // 使用 Fetch 静默 POST 到 searchgate.php 预热 Session
        const formData = new URLSearchParams();
        formData.append('q', query);
        formData.append('type', ''); 

        fetch('/searchgate.php', {
            method: 'POST',
            body: formData,
            credentials: 'include', 
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded'
            }
        }).then(() => {
            console.log('[HT-CN] ✅ Session 预热成功，0.5秒后刷新当前页面...');
            setTimeout(() => {
                window.location.reload();
            }, 500);
        }).catch(err => {
            console.error('[HT-CN] ❌ Fetch 预热失败:', err);
        });

        // ── 辅助防线：视觉冷却 (降低触发引擎 A 的概率) ─────────────────────
        document.addEventListener('click', (e) => {
            const link = e.target.closest('a');
            if (!link) return;
            const href = link.getAttribute('href') || '';
            if (/page=|\/search\/|newest|rating|views|most-discussed/.test(href)) {
                const allLinks = document.querySelectorAll('a[href*="page="], a[href*="/search/"], a[href*="newest"], a[href*="rating"], a[href*="views"]');
                allLinks.forEach(l => {
                    l.style.pointerEvents = 'none';
                    l.style.opacity = '0.6';
                    l.style.transition = 'opacity 0.3s';
                });
                setTimeout(() => {
                    allLinks.forEach(l => {
                        l.style.pointerEvents = '';
                        l.style.opacity = '';
                    });
                }, 1050);
            }
        }, true);
    })();

    // ════════════════════════════════════════════════════════════════════════
    // § 11 列表实时排序 (双引擎：播放列表大厅 & 播放列表内视频列表)
    //      智能识别当前页面类型，动态生成对应的排序菜单与算法。
    //      支持无刷新实时重排，并完美记忆初始顺序以支持"默认/原始顺序"。
    // ════════════════════════════════════════════════════════════════════════

    function getPageType() {
        if (document.querySelector('.item-col.playlist-item')) return 'playlist-list';
        if (document.querySelector('.item-col.col .time')) return 'video-list';
        return null;
    }

    function getListContainer() {
        const rows = document.querySelectorAll('.box-container .inner-box-container > .row');
        for (const row of rows) {
            if (row.querySelector('.item-col.playlist-item') || row.querySelector('.item-col.col .time')) return row;
        }
        return null;
    }

    function parseCount(text) {
        if (!text) return 0;
        text = text.trim().toLowerCase().replace(/,/g, '');
        let multiplier = 1;
        if (text.includes('k')) multiplier = 1000;
        else if (text.includes('m')) multiplier = 1000000;
        const match = text.match(/([\d.]+)/);
        return match ? parseFloat(match[1]) * multiplier : 0;
    }

    // 🚀 新增：时长解析器 (兼容 MM:SS 与 HH:MM:SS)
    function parseDuration(text) {
        if (!text) return 0;
        const parts = text.trim().split(':').map(Number);
        if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
        if (parts.length === 2) return parts[0] * 60 + parts[1];
        return 0;
    }

    // --- 播放列表大厅 数据提取 ---
    function getVideoCount(item) {
        const el = item.querySelector('.amount b');
        return el ? parseInt(el.textContent.trim(), 10) || 0 : 0;
    }
    function getFavorites(item) {
        const details = item.querySelectorAll('.details');
        if (details.length > 0) {
            const el = details[0].querySelector('.pull-left');
            if (el) return parseCount(el.textContent.replace(/收藏/g, '').trim());
        }
        return 0;
    }
    function getPlaylistRating(item) {
        const details = item.querySelectorAll('.details');
        if (details.length > 0) {
            const el = details[0].querySelector('.pull-right');
            if (el) {
                const match = el.textContent.match(/(\d+)%/);
                return match ? parseInt(match[1], 10) : 0;
            }
        }
        return 0;
    }
    function getPlaylistViews(item) {
        const details = item.querySelectorAll('.details');
        if (details.length > 1) {
            const el = details[1].querySelector('.pull-right');
            if (el) return parseCount(el.textContent);
        }
        return 0;
    }

    // --- 视频列表 数据提取 ---
    function getDuration(item) {
        const el = item.querySelector('.time');
        return el ? parseDuration(el.textContent) : 0;
    }
    function getVideoRating(item) {
        const el = item.querySelector('.s-e-rate .sub-desc');
        if (el) {
            const match = el.textContent.match(/(\d+)%/);
            return match ? parseInt(match[1], 10) : 0;
        }
        return 0;
    }
    function getVideoViews(item) {
        const el = item.querySelector('.s-e-views .sub-desc');
        return el ? parseCount(el.textContent) : 0;
    }

    function sortList(type, pageType) {
        const container = getListContainer();
        if (!container) return;

        const selector = pageType === 'playlist-list' ? '.item-col.playlist-item' : '.item-col.col';
        const items = Array.from(container.querySelectorAll(selector));
        if (items.length === 0) return;

        // 🛡️ 首次排序时，打上原始索引烙印
        items.forEach((item, index) => {
            if (!item.hasAttribute('data-ht-orig-index')) {
                item.setAttribute('data-ht-orig-index', index);
            }
        });

        items.sort((a, b) => {
            switch (type) {
                case 'videos': return getVideoCount(b) - getVideoCount(a);
                case 'favorites': return getFavorites(b) - getFavorites(a);
                case 'duration-desc': return getDuration(b) - getDuration(a);
                case 'duration-asc': return getDuration(a) - getDuration(b);
                case 'views':
                    const viewsA = pageType === 'playlist-list' ? getPlaylistViews(a) : getVideoViews(a);
                    const viewsB = pageType === 'playlist-list' ? getPlaylistViews(b) : getVideoViews(b);
                    return viewsB - viewsA;
                case 'rating':
                    const rateA = pageType === 'playlist-list' ? getPlaylistRating(a) : getVideoRating(a);
                    const rateB = pageType === 'playlist-list' ? getPlaylistRating(b) : getVideoRating(b);
                    const vA = pageType === 'playlist-list' ? getPlaylistViews(a) : getVideoViews(a);
                    const vB = pageType === 'playlist-list' ? getPlaylistViews(b) : getVideoViews(b);
                    return rateB !== rateA ? rateB - rateA : vB - vA; // 好评率相同则按观看数
                case 'original':
                default:
                    return parseInt(a.getAttribute('data-ht-orig-index'), 10) - parseInt(b.getAttribute('data-ht-orig-index'), 10);
            }
        });

        // 🚀 使用 DocumentFragment 批量重排，避免引发多次重绘 (Reflow)
        const fragment = document.createDocumentFragment();
        items.forEach(item => fragment.appendChild(item));
        container.appendChild(fragment);
    }

    function injectSortDropdown() {
        const container = getListContainer();
        if (!container || document.querySelector('.ht-sort-wrapper')) return;

        const pageType = getPageType();
        if (!pageType) return;

        // 🔄 调换「最新」和「全部时间」的位置，实现: 全部时间 → 最新
        const filterCols = document.querySelectorAll('.box-container header.row .filter-sm-col');
        if (filterCols.length >= 2) {
            // filterCols[0] 是原始的“最新”，filterCols[1] 是原始的“全部时间”
            // 把“全部时间”节点插到“最新”之前
            filterCols[0].parentNode.insertBefore(filterCols[1], filterCols[0]);
        }

        // 🎯 重新找到当前的第一个 filter-sort 容器（由于调换，此时包含的是“全部时间”）
        const firstFilterSort = document.querySelector('.box-container header.row .filter-sort');
        if (!firstFilterSort) return;

        const wrapper = document.createElement('div');
        wrapper.className = 'ht-sort-wrapper';
        
        let menuHTML = '';
        let defaultLabel = '';
        let defaultSort = '';

        // 🧠 动态生成菜单：根据页面类型渲染不同的选项
        if (pageType === 'playlist-list') {
            defaultLabel = '排序: 视频数量';
            defaultSort = 'videos';
            menuHTML = `
                <li data-sort="original">原始顺序</li>
                <li data-sort="videos" class="active">视频数量</li>
                <li data-sort="views">观看次数</li>
                <li data-sort="favorites">收藏数量</li>
                <li data-sort="rating">好评率</li>
            `;
        } else if (pageType === 'video-list') {
            defaultLabel = '排序: 默认顺序';
            defaultSort = 'original';
            menuHTML = `
                <li data-sort="original" class="active">默认顺序</li>
                <li data-sort="duration-desc">时长由长到短</li>
                <li data-sort="duration-asc">时长由短到长</li>
                <li data-sort="views">观看次数</li>
                <li data-sort="rating">好评率</li>
            `;
        }

        wrapper.innerHTML = `
            <button class="ht-sort-btn">
                <span class="ht-sort-label">${defaultLabel}</span>
                <span class="ht-sort-arrow">▼</span>
            </button>
            <ul class="ht-sort-menu">
                ${menuHTML}
            </ul>
        `;
        
        // 🎯 插入到第一个 filter-sort 的最前面（左侧）
        // 这样最终顺序会变成：排序按钮 → 全部时间 → 最新
        firstFilterSort.insertBefore(wrapper, firstFilterSort.firstChild);

        const btn = wrapper.querySelector('.ht-sort-btn');
        const menu = wrapper.querySelector('.ht-sort-menu');
        const label = wrapper.querySelector('.ht-sort-label');
        const items = menu.querySelectorAll('li');

        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            menu.classList.toggle('show');
        });

        document.addEventListener('click', () => menu.classList.remove('show'));

        items.forEach(item => {
            item.addEventListener('click', (e) => {
                e.stopPropagation();
                const sortType = item.dataset.sort;
                items.forEach(i => i.classList.remove('active'));
                item.classList.add('active');
                label.textContent = '排序: ' + item.textContent;
                menu.classList.remove('show');
                sortList(sortType, pageType);
            });
        });

        // 🚀 核心：注入完成后，自动执行一次默认排序
        sortList(defaultSort, pageType);
    }

    // ════════════════════════════════════════════════════════════════════════
    // § 12 登录后智能返回 (兜底拦截方案)
    //      解决网站登录成功后强制跳转 /my-profile 的问题。
    //      通过 sessionStorage 记忆登录前的来源页面，实现无感折返。
    // ════════════════════════════════════════════════════════════════════════

    const LOGIN_RETURN_KEY = 'ht_login_return_url';

    /**
     * 全局监听登录动作，记录“返程车票”
     * 使用捕获阶段 (true) 确保能在网站原生 JS 阻止事件前拦截到
     */
    function listenForLoginTrigger() {
        document.addEventListener('click', (e) => {
            const target = e.target.closest('a, button, input[type="submit"]');
            if (!target) return;

            // 🎯 精准匹配 Hypnotube 的登录触发元素
            // 包括：顶部登录链接、登录弹窗里的提交按钮、文本包含 Login/登录 的元素
            const href = target.getAttribute('href') || '';
            const text = target.textContent.trim().toLowerCase();
            const isLoginTrigger = 
                href.includes('/login') || 
                target.classList.contains('login-btn') ||
                target.classList.contains('login-submit') ||
                text === 'login' || 
                text === '登录' ||
                text === 'log in';

            if (isLoginTrigger) {
                const currentPath = window.location.pathname;
                
                // 🛡️ 防守：如果当前已经在登录页或个人主页，就不记录，防止死循环
                if (!currentPath.includes('/login') && !currentPath.includes('/my-profile')) {
                    sessionStorage.setItem(LOGIN_RETURN_KEY, window.location.href);
                    console.log('[HT-CN] 📌 检测到登录动作，已发放返程车票:', window.location.href);
                }
            }
        }, true); // 注意这里的 true，使用捕获阶段
    }

    /**
     * 在 /my-profile 页面检查车票并执行折返
     */
    function handlePostLoginRedirect() {
        // 仅在 /my-profile 页面生效
        if (!window.location.pathname.includes('/my-profile')) return;

        const returnURL = sessionStorage.getItem(LOGIN_RETURN_KEY);

        if (returnURL) {
            // 🎫 核销车票：立刻删除，防止用户手动刷新 /my-profile 时再次触发跳转
            sessionStorage.removeItem(LOGIN_RETURN_KEY);

            // 🛡️ 终极防守：确保返程 URL 不是 /my-profile 本身
            if (!returnURL.includes('/my-profile')) {
                console.log('[HT-CN] 🚀 登录成功！正在为您返回原页面:', returnURL);
                
                // 可选：给用户一个极短的视觉提示（防止用户以为页面卡了）
                document.title = '登录成功，正在返回原页面...';
                
                // 延迟 400ms 跳转，确保网站的登录 Session 已经彻底写入 Cookie
                setTimeout(() => {
                    window.location.href = returnURL;
                }, 400);
            }
        }
    }

    // ════════════════════════════════════════════════════════════════════════
    // § 14 播放器音量精细控制 (1%步进 & 滚轮调节 & OSD提示)
    //      非全屏：仅当鼠标位于控件栏时响应滚轮
    //      全屏状态：任意位置均可调节音量
    // ════════════════════════════════════════════════════════════════════════

    function initVolumeEnhancer() {
        const plyrEl = document.querySelector('.plyr');
        if (!plyrEl) return;

        // 获取 Plyr 实例 (通过全局变量或 DOM 查找)
        let plyrInstance = window.plyr_player;
        if (!plyrInstance) {
            // 尝试从 DOM 获取
            const videoEl = plyrEl.querySelector('video');
            if (videoEl && videoEl.plyr) {
                plyrInstance = videoEl.plyr;
            }
        }

        // 1. 修改当前播放器滑块的步长为 1% (0.01)
        const volumeSlider = plyrEl.querySelector('input[data-plyr="volume"]');
        if (volumeSlider && volumeSlider.step !== '0.01') {
            volumeSlider.step = '0.01';
            volumeSlider.dispatchEvent(new Event('input', { bubbles: true }));
        }

        // 2. 注入 OSD (On-Screen Display) 提示框 (防止重复注入)
        let osdEl = plyrEl.querySelector('#ht-volume-osd');
        if (!osdEl) {
            osdEl = document.createElement('div');
            osdEl.id = 'ht-volume-osd';
            // 🎨 采用与面板一致的跨性别深色磨砂玻璃风格
            osdEl.style.cssText = `
                position: absolute; top: 20px; left: 20px;
                background: linear-gradient(135deg, rgba(12,22,58,0.85), rgba(5,10,30,0.9));
                color: #fff; padding: 8px 16px; border-radius: 8px;
                font-size: 14px; font-weight: 600; z-index: 99999;
                pointer-events: none; opacity: 0;
                transition: opacity 0.3s ease, transform 0.3s ease;
                transform: translateY(-5px);
                backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);
                border: 1px solid rgba(91,206,250,0.4);
                box-shadow: 0 4px 16px rgba(0,0,0,0.5), 0 0 10px rgba(91,206,250,0.2);
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
                display: flex; align-items: center; gap: 8px;
            `;
            const wrapper = plyrEl.querySelector('.plyr__video-wrapper') || plyrEl;
            wrapper.style.position = 'relative';
            wrapper.appendChild(osdEl);
        }

        // 3. 全局滚轮监听 (使用 document 委托，防止 SPA 切换导致重复绑定)
        if (document.__ht_volume_wheel_bound) return;
        document.__ht_volume_wheel_bound = true;

        let osdTimer = null;
        function showVolumeOSD(vol) {
            if (!osdEl) return;
            const percent = Math.round(vol * 100);
            let icon = '🔊', color = '#5BCEFA'; // 默认蓝色
            
            // 根据音量动态切换图标和主题色
            if (percent === 0) { icon = '🔇'; color = '#F5A9B8'; } // 静音时切换为粉色
            else if (percent < 30) { icon = '🔈'; }
            else if (percent < 70) { icon = '🔉'; }
            
            osdEl.innerHTML = `<span style="color:${color};font-size:16px;">${icon}</span> <span>音量: ${percent}%</span>`;
            osdEl.style.opacity = '1';
            osdEl.style.transform = 'translateY(0)';
            
            clearTimeout(osdTimer);
            osdTimer = setTimeout(() => {
                osdEl.style.opacity = '0';
                osdEl.style.transform = 'translateY(-5px)';
            }, 1200);
        }

        // 🎯 核心逻辑：判断是否应该响应滚轮事件
        document.addEventListener('wheel', (e) => {
            const currentPlyr = e.target.closest('.plyr');
            if (!currentPlyr) return;

            const currentVideo = currentPlyr.querySelector('video');
            const currentSlider = currentPlyr.querySelector('input[data-plyr="volume"]');
            if (!currentVideo) return;

            // 🔍 检测全屏状态
            const isFullscreen = plyrInstance ? plyrInstance.fullscreen.active : 
                                document.fullscreenElement === currentPlyr || 
                                document.webkitFullscreenElement === currentPlyr;

            // 🔍 检测鼠标是否在控件栏上
            const isInControls = e.target.closest('.plyr__controls') !== null;

            // 📋 决策逻辑：
            // - 全屏状态：任意位置都响应
            // - 非全屏状态：仅在控件栏上响应
            const shouldRespond = isFullscreen || isInControls;
            
            if (!shouldRespond) return;

            e.preventDefault(); // 阻止页面默认滚动
            const step = 0.01; // 1% 极致步长
            let newVol = currentVideo.volume;
            
            if (e.deltaY < 0) newVol = Math.min(1, newVol + step);
            else if (e.deltaY > 0) newVol = Math.max(0, newVol - step);
            else return;

            // 应用音量到 HTML5 Video
            currentVideo.volume = newVol;
            
            // 同步更新 Plyr 的滑块 UI
            if (currentSlider) {
                currentSlider.value = newVol;
                currentSlider.dispatchEvent(new Event('input', { bubbles: true }));
            }

            // 🛡️ 智能静音同步：降到 0 自动静音，从 0 恢复自动取消静音
            if (newVol > 0 && currentVideo.muted) {
                currentVideo.muted = false;
                const muteBtn = currentPlyr.querySelector('button[data-plyr="mute"]');
                if (muteBtn) muteBtn.setAttribute('aria-pressed', 'false');
            }
            if (newVol === 0 && !currentVideo.muted) {
                currentVideo.muted = true;
                const muteBtn = currentPlyr.querySelector('button[data-plyr="mute"]');
                if (muteBtn) muteBtn.setAttribute('aria-pressed', 'true');
            }

            // 触发 OSD 显示
            showVolumeOSD(newVol);
        }, { passive: false }); // 必须声明 passive: false 才能 preventDefault

        // 4. 监听鼠标拖动滑块，同步触发 OSD (增强体验)
        if (volumeSlider && !volumeSlider.__ht_osd_bound) {
            volumeSlider.__ht_osd_bound = true;
            volumeSlider.addEventListener('input', () => {
                showVolumeOSD(parseFloat(volumeSlider.value));
            });
        }
    }

    // ════════════════════════════════════════════════════════════════════════
    // § 15 播放列表物理重构 (彻底抛弃 Owl Carousel)
    //      提取原生数据，用原生 CSS scroll 重新渲染列表。
    //      从根源上拔除网站 URL 参数丢失的 Bug，并实现完美焦点居中。
    // ════════════════════════════════════════════════════════════════════════
    function rebuildPlaylistWidget(widget) {
        if (widget.classList.contains('ht-rebuilt')) return;
        
        const originalItems = widget.querySelector('.pl-items');
        if (!originalItems) return;
        
        // 标记已处理，防止 MutationObserver 重复执行
        widget.classList.add('ht-rebuilt');

        // 1. 构建我们自己的 DOM 结构
        const customContainer = document.createElement('div');
        customContainer.className = 'ht-custom-pl-items';

        const prevBtn = document.createElement('button');
        prevBtn.className = 'ht-pl-btn ht-pl-prev';
        prevBtn.innerHTML = '<i class="icon i-angle-left"></i>';
        
        const nextBtn = document.createElement('button');
        nextBtn.className = 'ht-pl-btn ht-pl-next';
        nextBtn.innerHTML = '<i class="icon i-angle-right"></i>';

        const trackWrapper = document.createElement('div');
        trackWrapper.className = 'ht-pl-track-wrapper';
        const track = document.createElement('div');
        track.className = 'ht-pl-track';

        let activeCardEl = null;
        const isTranslating = state.translationEnabled;

        // 2. 遍历原生节点，提取数据并直接生成自定义卡片 (去除了冗余的 cards 数组)
        const rawOwlItems = originalItems.querySelectorAll('.owl-item:not(.cloned)');
        rawOwlItems.forEach(item => {
            const link = item.querySelector('a.item');
            if (!link) return;
            
            const href = link.getAttribute('href');
            const thumbImg = link.querySelector('.thumb img');
            const src = thumbImg ? thumbImg.getAttribute('src') : '';
            const alt = thumbImg ? thumbImg.getAttribute('alt') : '';
            const time = link.querySelector('.time')?.textContent || '';
            const isActive = link.classList.contains('active');

            // 🚀 核心修复：深度提取标题，精准获取英文原文
            const titleEl = link.querySelector('.title');
            let titleText = '';
            let origTitle = '';
            
            if (titleEl) {
                // 1. 优先检查是否被谷歌翻译处理过（内部有 span[data-ht-orig]）
                const msSpan = titleEl.querySelector('span[data-ht-orig]');
                if (msSpan) {
                    origTitle = msSpan.getAttribute('data-ht-orig');
                    titleText = msSpan.textContent.trim();
                } else {
                    // 2. 尝试从外层元素获取原文
                    origTitle = titleEl.getAttribute('data-ht-orig') || '';
                    titleText = titleEl.textContent.trim();
                    
                    // 3. 尝试从文本节点的 __originalText 获取原文 (本地词库翻译的备份)
                    if (!origTitle && titleEl.childNodes.length > 0) {
                        const textNode = titleEl.childNodes[0];
                        if (textNode.nodeType === Node.TEXT_NODE && textNode.__originalText) {
                            origTitle = textNode.__originalText.trim();
                        }
                    }
                    
                    // 4. 兜底：如果实在拿不到原文，就记录当前文本（防止空白）
                    if (!origTitle) origTitle = titleText;
                }
            }

            const a = document.createElement('a');
            a.href = href;
            a.className = 'ht-pl-card' + (isActive ? ' active' : '');
            
            // 🆕 v7.1：只有真正译出中文才给渐变；未译出的用状态标记（排队/翻译中/失败）表达
            const displayTitle = isTranslating ? titleText : origTitle;
            const reallyTranslated = isTranslating && /[\u4e00-\u9fa5]/.test(titleText);
            const titleClass = 'title' + (reallyTranslated ? ' ht-translated' : '');

            // 🛡️ 安全渲染：先构建骨架，再填充文本，防止标题中的特殊字符（如 <, >, &）破坏 HTML 结构
            a.innerHTML = `
                <div class="thumb">
                    <img src="${src}" alt="${alt}">
                    <span class="time">${time}</span>
                </div>
                <div class="${titleClass}" data-ht-orig="${origTitle.replace(/"/g, '&quot;')}" data-ht-translated-text="${titleText.replace(/"/g, '&quot;')}"></div>
            `;
            
            // 使用 textContent 安全赋值标题文本
            const titleDiv = a.querySelector('.title');
            titleDiv.textContent = displayTitle;

            // 🆕 v7.1：未译出的卡片先继承原生标题的当前状态（无状态则视为排队中）
            if (isTranslating && !reallyTranslated && titleEl) {
                setUnitStatus(titleDiv, 'pl',
                    titleEl.getAttribute('data-ht-status') || 'pending',
                    titleEl.getAttribute('data-ht-status-msg') || '');
            }

            track.appendChild(a);
            if (isActive) activeCardEl = a;
        });

        trackWrapper.appendChild(track);
        customContainer.appendChild(prevBtn);
        customContainer.appendChild(trackWrapper);
        customContainer.appendChild(nextBtn);

        // 3. 挂载到页面上 (紧跟在原生 .pl-items 之后)
        originalItems.parentNode.insertBefore(customContainer, originalItems.nextSibling);

        // 4. 绑定左右箭头事件 (纯物理滚动，绝不触发网站 Bug)
        const scrollStep = trackWrapper.clientWidth * 0.8; 
        prevBtn.addEventListener('click', (e) => {
            e.preventDefault();
            trackWrapper.scrollBy({ left: -scrollStep, behavior: 'smooth' });
        });
        nextBtn.addEventListener('click', (e) => {
            e.preventDefault();
            trackWrapper.scrollBy({ left: scrollStep, behavior: 'smooth' });
        });

        // 5. 完美联动原生的“收起/展开”状态 (MutationObserver 监听法)
        const syncObserver = new MutationObserver(() => {
            const inlineDisplay = originalItems.style.display;
            customContainer.style.display = (inlineDisplay === 'none') ? 'none' : 'flex';
        });
        
        syncObserver.observe(originalItems, { 
            attributes: true, 
            attributeFilter: ['style', 'class'] 
        });

        // 🚀 初始状态同步
        const initialDisplay = originalItems.style.display;
        customContainer.style.display = (initialDisplay === 'none') ? 'none' : 'flex';

        // 6. 🚀 核心：自动聚焦到当前播放的视频 (居中显示)
        if (activeCardEl) {
            requestAnimationFrame(() => {
                const wrapperRect = trackWrapper.getBoundingClientRect();
                const cardRect = activeCardEl.getBoundingClientRect();
                const scrollOffset = (cardRect.left + cardRect.width / 2) - (wrapperRect.left + wrapperRect.width / 2);
                
                trackWrapper.scrollTo({
                    left: trackWrapper.scrollLeft + scrollOffset,
                    behavior: 'smooth'
                });
            });
        }
    }

    // ════════════════════════════════════════════════════════════════════════
    // § 16  启动入口
    //       所有初始化操作集中在 init() 中，保证执行顺序可控。
    //       根据 document.readyState 决定立即执行还是等待 DOMContentLoaded。
    // ════════════════════════════════════════════════════════════════════════

    /**
     * 脚本主入口：按顺序完成面板创建、首次翻译、净化样式注入、DOM 监听。
     */
    function init() {
        // 🚀 提取当前页面的用户名，供本地词库翻译时进行动态保护
        const usernameEl = document.querySelector('.profile-field-username .sub-desc');
        if (usernameEl) {
            const name = usernameEl.textContent.trim();
            if (name && name.length > 1) {
                window.__ht_current_username = name;
            }
        }
        
        // 1. 创建并挂载控制面板
        createPanel();

        // 2. 处理登录后的智能折返 (必须在翻译之前执行，以免翻译了标题又跳走)
        handlePostLoginRedirect();

        // 3. 对当前页面做一次全量翻译 (先翻译原生 DOM)
        translatePage();

        // 4. 注入广告隐藏样式
        applyHideElements();

        // 5. 挂载播放列表排序面板
        injectSortDropdown();

        // 6. 初始化播放器音量精细控制
        initVolumeEnhancer();

        // 7. 最后重构播放列表 (此时原生 DOM 已被翻译，能提取到准确的译文)
        document.querySelectorAll('.playlist-widget').forEach(rebuildPlaylistWidget);

        // 8. 开始监听后续动态加载的节点
        // 🚀 核心修复：增加 characterData 监听，捕获前端框架直接修改 nodeValue 的行为
        observer.observe(document.body, { 
            childList: true, 
            subtree: true,
            characterData: true, 
            characterDataOldValue: true 
        });

        console.log('Hypnotube 简体中文化 2026.12.01-version7.6 已启动');
    }

    // 🚀 尽早绑定登录监听器，确保不会漏掉任何弹窗登录的点击
    listenForLoginTrigger();

    // 若 DOM 尚未解析完毕，等到 DOMContentLoaded 后再执行；否则立即执行。
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();

})();
