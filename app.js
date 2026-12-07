    const CHAT_APP_VERSION = "3.7.63";
    // ===== Supabase API 入口配置 =====
    // 默认直连官方地址（海外节点，国内部分网络不可达）。
    // 部署国内反代后，把下面这行改成反代地址即可让国内用户无 VPN 使用，例如：
    //   Netlify（免信用卡，国内可达）：const SUPABASE_URL = 'https://xxx.netlify.app/sb';
    //   Render（需信用卡）         ：const SUPABASE_URL = 'https://xxx.onrender.com';
    // 只要地址里不含 supabase.co，前端就自动进入「反代模式」（带 X-Proxy-Key 头 + 跳过 WebSocket）。
    // 当前已切到 Netlify 反代（2026-10-24 部署：thriving-muffin-0bb5e1），国内用户免 VPN 可用。
    const SUPABASE_URL = 'https://thriving-muffin-0bb5e1.netlify.app/sb';
    const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im5yeWF4eW1uZXF5YWtleWt1bHpxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODU0NjE3MTMsImV4cCI6MjEwMTAzNzcxM30.8DxcRaDXRBNopYo7F0bbwvHyyC7cE4zQuxn9C2ayj4M';
    
    let supabaseClient;
    // 反代模式判定：SUPABASE_URL 不是官方域名（如指向 Netlify 反代）时为 true，
    // 用于跳过 WebSocket（边缘反代不支持）改走轮询。
    // ⚠️ 不要给请求附加自定义头（如早期的 X-Proxy-Key）：自定义头会触发 CORS 预检，
    // 而 Supabase Edge Functions 网关的预检白名单只有 authorization/x-client-info/apikey/content-type，
    // 不含任何自定义头，会导致登录被浏览器直接拦下（2026-10-24 实测踩坑）。
    const USING_PROXY = SUPABASE_URL.indexOf('supabase.co') === -1;
    const PROXY_HEADERS = {};

    // 3.7.32：全站同步进度条。只要有用户发起的网络等待（进房、发送、服务端动作）就显示，
    // 避免"点了没反应"；自动 15 秒兜底收起，不会永久挂在顶部。
    let __appSyncN = 0;
    let __appSyncTimer = null;
    function appSyncStart() {
        __appSyncN++;
        let el = document.getElementById('app-sync');
        if (!el) {
            el = document.createElement('div');
            el.id = 'app-sync';
            document.body.appendChild(el);
        }
        el.classList.add('on');
        clearTimeout(__appSyncTimer);
        __appSyncTimer = setTimeout(appSyncEndAll, 15000);
    }
    function appSyncEnd() {
        __appSyncN = Math.max(0, __appSyncN - 1);
        if (__appSyncN === 0) appSyncEndAll();
    }
    function appSyncEndAll() {
        __appSyncN = 0;
        clearTimeout(__appSyncTimer);
        const el = document.getElementById('app-sync');
        if (el) el.classList.remove('on');
    }
    try {
        supabaseClient = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
            global: { headers: PROXY_HEADERS }
        });
    } catch (e) { console.error("Supabase 初始化失败:", e); }

    function beijingISOString(date) {
        const d = date || new Date();
        const beijingMs = d.getTime() + 8 * 60 * 60 * 1000;
        const bj = new Date(beijingMs);
        const year = bj.getUTCFullYear();
        const month = String(bj.getUTCMonth() + 1).padStart(2, '0');
        const day = String(bj.getUTCDate()).padStart(2, '0');
        const hours = String(bj.getUTCHours()).padStart(2, '0');
        const minutes = String(bj.getUTCMinutes()).padStart(2, '0');
        const seconds = String(bj.getUTCSeconds()).padStart(2, '0');
        const ms = String(bj.getUTCMilliseconds()).padStart(3, '0');
        return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}.${ms}+08:00`;
    }

    function parseBeijingTime(isoStr) {
        if (!isoStr) return new Date();
        return new Date(isoStr);
    }

    /** room_members 是成员关系；房间是否存在必须以 rooms 为准。 */
    async function existingRoomCodes(codes) {
        const unique = [...new Set((codes || []).map(code => String(code || '').trim()).filter(Boolean))];
        if (!unique.length) return [];
        const { data, error } = await supabaseClient.from('rooms').select('room_code').in('room_code', unique);
        if (error) throw error;
        const existing = new Set((data || []).map(row => row.room_code));
        return unique.filter(code => existing.has(code));
    }

    // ===== 3.7.19 本地缓存（IndexedDB）：房间列表 + 每房最近 60 条 =====
    // 目的：打开先用本地数据一次画完，再后台增量同步；弱网/断网不再白屏或空列表。
    // 只做「读加速」，数据仍以服务器为准；不支持 IndexedDB 时全部静默降级。
    const LOCAL_CACHE_DB = 'harry_chat_cache';
    const LOCAL_CACHE_ROOMS = 'rooms';
    const LOCAL_CACHE_MSGS = 'messages';
    const LOCAL_CACHE_MSG_KEEP = 60;
    let localCacheDBPromise = null;
    function localCacheOpen() {
        if (!('indexedDB' in window)) return Promise.resolve(null);
        if (localCacheDBPromise) return localCacheDBPromise;
        localCacheDBPromise = new Promise((resolve) => {
            let req;
            try { req = indexedDB.open(LOCAL_CACHE_DB, 1); } catch (e) { resolve(null); return; }
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(LOCAL_CACHE_ROOMS)) db.createObjectStore(LOCAL_CACHE_ROOMS);
                if (!db.objectStoreNames.contains(LOCAL_CACHE_MSGS)) db.createObjectStore(LOCAL_CACHE_MSGS);
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => resolve(null);
            req.onblocked = () => resolve(null);
        });
        return localCacheDBPromise;
    }
    async function localCacheGet(store, key) {
        const db = await localCacheOpen();
        if (!db) return null;
        return new Promise((resolve) => {
            try {
                const req = db.transaction(store, 'readonly').objectStore(store).get(key);
                req.onsuccess = () => resolve(req.result || null);
                req.onerror = () => resolve(null);
            } catch (e) { resolve(null); }
        });
    }
    async function localCacheSet(store, key, value) {
        const db = await localCacheOpen();
        if (!db) return;
        return new Promise((resolve) => {
            try {
                const tx = db.transaction(store, 'readwrite');
                tx.objectStore(store).put(value, key);
                tx.oncomplete = () => resolve();
                tx.onerror = () => resolve();
                tx.onabort = () => resolve();
            } catch (e) { resolve(); }
        });
    }
    /** 合并新消息进本地缓存：按 id 去重，只保留最新 60 条（按时间升序存，读出来可直接渲染） */
    async function localCacheSaveMessages(roomCode, list) {
        if (!roomCode || !Array.isArray(list) || !list.length) return;
        const key = String(roomCode);
        const old = await localCacheGet(LOCAL_CACHE_MSGS, key);
        const byId = new Map();
        (Array.isArray(old) ? old : []).forEach(m => { if (m && m.id != null) byId.set(String(m.id), m); });
        list.forEach(m => { if (m && m.id != null) byId.set(String(m.id), m); });
        const merged = [...byId.values()].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
        await localCacheSet(LOCAL_CACHE_MSGS, key, merged.slice(-LOCAL_CACHE_MSG_KEEP));
    }
    /** 侧栏房间快照（key: u:<用户>），下次冷启动直接画出正确顺序与预览 */
    function localCacheSaveRoomSnapshot(user, rooms) {
        if (!user || !Array.isArray(rooms) || !rooms.length) return;
        const latest = {};
        rooms.forEach(r => { if (r && r.code && r.latest) latest[r.code] = r.latest; });
        localCacheSet(LOCAL_CACHE_ROOMS, 'u:' + user, { rooms, latest, savedAt: Date.now() });
    }

    function showToast(message, type = 'info', duration = 2500) {
        let container = document.getElementById('toast-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'toast-container';
            document.body.appendChild(container);
        }
        if (container.children.length >= 3) return null;
        const toast = document.createElement('div');
        const tone = type === 'success' ? 'toast-success' : type === 'error' ? 'toast-error' : type === 'warning' ? 'toast-warning' : 'toast-info';
        toast.className = `toast ${tone}`;
        toast.setAttribute('role', 'status');
        toast.setAttribute('aria-live', 'polite');

        const text = document.createElement('span');
        text.textContent = message;

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'toast-close';
        closeBtn.setAttribute('aria-label', '关闭提示');
        closeBtn.textContent = '×';
        closeBtn.addEventListener('click', () => {
            toast.classList.add('out');
            setTimeout(() => toast.remove(), 180);
        });

        toast.appendChild(text);
        toast.appendChild(closeBtn);
        container.appendChild(toast);

        if (duration === 0) {
            return toast;
        }
        const hideTimer = setTimeout(() => {
            if (!toast.isConnected) return;
            toast.classList.add('out');
            setTimeout(() => toast.remove(), 180);
        }, duration);
        toast.__toastTimer = hideTimer;
        return toast;
    }

    window.appEnhanceUi = function() {
        const root = document.documentElement;
        root.classList.remove('app-boot');
        const firstInput = () => {
            const focusable = [
                document.getElementById('auth-username'),
                document.getElementById('auth-password'),
                document.getElementById('reg-username'),
                document.getElementById('reg-password'),
                document.getElementById('mrv-room-input'),
                document.getElementById('join-room-modal-input'),
                document.getElementById('message-input')
            ].filter(Boolean)[0];
            if (focusable && document.activeElement !== focusable) {
                try { focusable.focus({ preventScroll: true }); } catch (e) {}
            }
        };
        requestAnimationFrame(firstInput);

        document.addEventListener('click', (event) => {
            const toast = event.target.closest('.toast-close');
            if (!toast) return;
            const parent = toast.closest('.toast');
            if (parent) {
                parent.classList.add('out');
                setTimeout(() => parent.remove(), 180);
            }
        }, true);
    };

    let currentRoomCode = "";
    let continuationToken = null;
    let continuationPolling = null;
    let continuationWarningTimer = null;
    let continuationCursor = 0;
    let continuationOldestCursor = 0;
    let continuationPhrase = null; // 当前暗房的暗号（仅内存，用于派生加密密钥）
    let continuationCryptoKey = null; // 由暗号派生的 AES-256-GCM 密钥
    let pendingUrlRoom = ""; // 通过链接 ?room=xxx 带入的目标房间（登录后自动继续）
    let mySender = "用户_" + Math.floor(Math.random() * 1000);

    let replyData = null;
    let roomSubscription = null;
    let realtimeReady = Promise.resolve();
    let realtimeReadyResolve = null;
    let pendingMedia = null;
    let isSpeedMode = false;
    let isPollingEnabled = false;
    let mediaRecorder = null;
    let recordingChunks = [];
    let recordingStartedAt = 0;
    let recordingPointerId = null;
    let recordingCancelled = false;
    let recordingStartCancelled = false;
    let mobileVoiceMode = false;
    let speechRecognition = null;
    let speechTranscript = '';
    let presenceActive = false;
    async function logJoinRoom(joinType = 'manual') {
        if (!currentRoomCode || !mySender) return;
        try {
            // 线上 join_logs 实际只有 id/user_name/room_code/joined_at 四列，
            // 多传 join_type/user_agent 会 400（2026-10-31 实测修复）
            await supabaseClient.from('join_logs').insert([{
                room_code: currentRoomCode,
                user_name: mySender
            }]);
        } catch (e) {
            console.warn('join_logs insert failed:', e);
        }
    }

    window.addEventListener('unhandledrejection', function(e) {
        if (e.reason && e.reason.message && e.reason.message.includes('message channel closed')) {
            e.preventDefault();
        }
    });

    let presenceIdleTimer = null;
    const PRESENCE_IDLE_MS = 2 * 60 * 1000;
    let realtimePolling = null;
    let lastKnownMessageId = null;

    // 分页相关变量
    let isFetchingHistory = false;
    const PAGE_SIZE = 30;
    // 首屏不按固定条数取：从最新往回累加，最多 12 条或约 10KB 即停，
    // 避免一次灌 30 条长文（SQL 全文那种）导致逐条上冒、滚动重排。
    const FIRST_SCREEN_MSG_MAX = 12;
    const FIRST_SCREEN_CHARS_MAX = 10240;
    const FIRST_FETCH_LIMIT = 50;
    // 用于分页：记录已加载的最早消息时间戳
    let oldestLoadedAt = null;
    // 是否已经没有更多历史可加载
    let noMoreHistory = false;

    // 本地消息缓存（用于导出）
    let messagesCache = [];
    let isLeavingRoom = false;

    function isRealMobileDevice() {
        const ua = navigator.userAgent || '';
        const mobileUA = /Android|iPhone|iPad|iPod|Mobile|Windows Phone/i.test(ua);
        const narrowViewport = window.matchMedia('(max-width: 768px)').matches;
        const coarsePointer = window.matchMedia('(pointer: coarse)').matches;
        return !!(mobileUA && (coarsePointer || narrowViewport));
    }

    function isDesktopLayout() {
        return !isRealMobileDevice() && window.matchMedia('(min-width: 1024px)').matches;
    }

    // ===== Service Worker（页面缓存 network-first + 推送通知基础） =====
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
        navigator.serviceWorker.register('/sw.js').then((reg) => {
            // 每 60 秒检查一次 SW 更新，有新版立即激活（sw.js 内 skipWaiting + clients.claim）
            setInterval(() => { if (reg && reg.update) reg.update().catch(() => {}); }, 60000);
        }).catch((e) => console.warn('[sw] 注册失败:', e.message));
    }

    // ===== 安卓 APK（Capacitor 原生壳）：后台收到新消息弹系统通知，点击直达房间 =====
    const isNativeApp = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
    let localNotifySeq = 0;
    function getLocalNotifyPlugin() {
        return (isNativeApp && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.LocalNotifications) || null;
    }
    function notifyIncomingMessage(sender, content, mediaType) {
        const Ln = getLocalNotifyPlugin();
        if (!Ln || !document.hidden) return; // 正在看聊天时不弹（App 被杀后收不到属本地通知边界）
        let body = String(content || '');
        if (!body && mediaType) body = mediaType === 'image' ? '[图片]' : (mediaType === 'audio' ? '[语音]' : '[文件]');
        if (body.length > 80) body = body.slice(0, 80) + '…';
        let roomName = currentRoomCode;
        try {
            if (Array.isArray(sidebarRoomsData) && sidebarRoomsData.length) {
                const hit = sidebarRoomsData.find(r => r.code === currentRoomCode);
                if (hit && hit.name) roomName = hit.name;
            }
        } catch (e) { /* 忽略 */ }
        Ln.schedule({
            notifications: [{
                id: (Date.now() + (localNotifySeq++)) % 2147483647,
                title: roomName ? `${sender} · ${roomName}` : String(sender || '新消息'),
                body: body || '发来一条新消息',
                extra: { roomCode: currentRoomCode }
            }]
        }).catch(e => console.warn('本地通知失败:', e));
    }
    async function setupNativeNotifications() {
        const Ln = getLocalNotifyPlugin();
        if (!Ln) return;
        try {
            const cur = await Ln.checkPermissions();
            if (cur && cur.display !== 'granted') await Ln.requestPermissions();
        } catch (e) { console.warn('通知权限请求失败:', e); }
        try {
            Ln.addListener('localNotificationActionPerformed', (action) => {
                const roomCode = action && action.notification && action.notification.data && action.notification.data.roomCode;
                if (!roomCode || !getLoggedInUser()) return;
                if (currentRoomCode === roomCode) return;
                document.getElementById('auth-overlay').classList.remove('show');
                if (currentRoomCode) {
                    window.switchToRoom(roomCode);
                } else {
                    showRoomLoading();
                    window.joinRoom(roomCode);
                }
            });
        } catch (e) { console.warn('通知点击监听失败:', e); }
    }
    setupNativeNotifications();

    // 下载安卓 APK：jsDelivr CDN（国内有节点，比 GitHub Pages 直连稳定）+ 原生 <a download>（浏览器下载管理器接管，断点续传）
    (function initApkDownloadLink() {
        const a = document.getElementById('mrv-apk-download');
        if (!a) return;
        if (isNativeApp) { a.style.display = 'none'; return; }
        // 3.7.16 自检发现 cdn.jsdelivr.net 在本机被重置（连接 reset），改为与应用同源的 Pages 托管
        // （APK 已随 web 一起提交到仓库根目录，实测 GET 200、字节数与安装包一致）。
        // 3.7.21 修复：APK 文件名不能跟着网页版本号拼。3.7.17 起只改网页没重打 APK，
        // `...-v3.7.20.apk` 在 Pages 上会落到 SPA 兜底页（200 + text/html），点了等于下载网页。
        // 3.7.24：已用 3.7.24 网页资源重打 APK（深色玻璃也打进安装包），固定指向这个真包。
        const APK_FILE = 'Harry%E7%9A%84%E8%81%8A%E5%A4%A9%E5%AE%A4-v3.7.36.apk';
        const base = 'https://harry-s-chat.pages.dev/' + APK_FILE;
        a.href = base;
        a.addEventListener('click', () => {
            showToast('正在下载安卓 App，请等待1-2分钟，在通知栏可查看进度', 'info', 4000);
        });
    })();

    // 校园网一键上网 APK（SSBS）：与聊天室 App 同源托管，独立安装包
    (function initSsbsDownloadLink() {
        const a = document.getElementById('mrv-ssbs-download');
        if (!a) return;
        if (isNativeApp) { a.style.display = 'none'; return; }
        a.href = 'https://harry-s-chat.pages.dev/ssbs-net.apk?v=3';
        a.addEventListener('click', () => {
            showToast('正在下载校园网上网工具，请等待1-2分钟', 'info', 4000);
        });
    })();

    // ===== 手机返回手势 / 右滑：逐层退出，不再一划就把网页或 App 退掉 =====
    // 进房间、开设置、个人信息、全局设置、后台管理都压一层历史记录；
    // 右滑/返回键先退当前界面，再退回房间列表，最后才允许离开页面。
    const navGuards = [];
    let navPopSuppress = 0;
    function pushNavGuard(kind, close) {
        if (!isMobileDevice()) return;
        if (navGuards.some(g => g.kind === kind)) return;
        navGuards.push({ kind, close });
        try { history.pushState({ navGuard: kind }, '', location.href); } catch (e) { /* ignore */ }
    }
    function consumeNavGuard(kind) {
        if (!isMobileDevice()) return;
        const idx = navGuards.map(g => g.kind).lastIndexOf(kind);
        if (idx < 0) return;
        navGuards.splice(idx, 1);
        navPopSuppress += 1;
        try { history.back(); } catch (e) { navPopSuppress = Math.max(0, navPopSuppress - 1); }
    }
    window.addEventListener('popstate', function () {
        if (navPopSuppress > 0) { navPopSuppress -= 1; return; }
        const guard = navGuards.pop();
        if (guard) {
            try { guard.close(); } catch (e) { console.warn('[nav] 关闭界面失败:', e); }
            return;
        }
        const chatBox = document.getElementById('chat-container');
        if (chatBox && chatBox.style.display === 'flex') window.leaveRoom(true);
    });

    function showRoomLoading() {
        document.getElementById('login-area').style.display = 'none';
        document.getElementById('chat-container').style.display = 'flex';
        // 手机端：进房间压一层历史记录，右滑/返回先退房间而不是退出页面
        if (!isDesktopLayout()) pushNavGuard('room', () => window.leaveRoom(true));
        // 电脑端（宽屏）：微信 PC 版布局 —— 左侧房间栏 + 右侧聊天区
        if (isDesktopLayout()) {
            document.body.classList.add('in-chat-desktop');
            renderRoomSidebar();
        } else {
            document.body.classList.remove('in-chat-desktop');
        }
        document.getElementById('room-loading').classList.remove('hidden');
    }

    // ===== 电脑端左侧房间栏 =====
    let sidebarRoomsData = []; // [{code, name, memberCount, latest, joinedAt}]
    /** 私信房间统一前缀 dm_。v3.7.2 起不再单独开面板，直接和普通房间混排在左侧列表里（微信式） */
    function isDmRoom(code) { return String(code || '').startsWith('dm_'); }

    /* ---------------- 私信读通道（阶段 2a） ----------------
     * 为什么私信不能直连：P1a 起 messages 的 dm 读对 anon 全封（含主人自己），
     * 因为全站共用一把 anon key，数据库没法区分"你"和"别人"。
     * 现在唯一的合法读法：带登录时发的 session 调 verify-auth 的 dm-history，
     * 服务端用 service_role 取、并查 room_members 判成员。
     * 公开房继续直连 anon（不花函数额度），只有 dm 房走这条路。
     * 只读。写仍然直连 —— 阶段 2 没动写，那条挂在 A3 的账上。
     */
    function dmSession() { return localStorage.getItem('chat_dm_session') || ''; }

    /* 设备标识：让"同一台设备重登"只换掉自己那条会话，不把手机/平板踢下线。
     * 不做这个的话，多端会被当成同一端互相顶掉 —— 而且不报错，只是私信突然空了。 */
    function deviceId() {
        let id = localStorage.getItem('chat_device_id');
        if (!id) {
            id = 'dev_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
            localStorage.setItem('chat_device_id', id);
        }
        return id;
    }

    async function dmHistory(roomCode, opts) {
        const o = opts || {};
        const session = dmSession();
        if (!session) throw new Error('私信需要重新登录后才能查看');
        const payload = { session: session, room_code: roomCode, limit: o.limit || 20 };
        if (Number.isFinite(o.cursor) && o.cursor > 0) payload.cursor = o.cursor; // 往更旧翻
        if (Number.isFinite(o.since) && o.since > 0) payload.since = o.since;     // 轮询取增量
        const r = await callServerAction(null, 'dm-history', payload);
        return (r && r.messages) ? r.messages : [];
    }

    /* 时间统一按北京时间（Asia/Shanghai）显示。
     * 不能依赖设备时区：设备时区错一点，消息就整体偏移 8 小时。 */
    function bjParts(ts) {
        const d = new Date(ts);
        if (isNaN(d)) return null;
        try {
            const fmt = new Intl.DateTimeFormat('en-US', {
                timeZone: 'Asia/Shanghai', hourCycle: 'h23',
                year: 'numeric', month: '2-digit', day: '2-digit',
                hour: '2-digit', minute: '2-digit', second: '2-digit'
            });
            const o = {};
            fmt.formatToParts(d).forEach(p => { if (p.type !== 'literal') o[p.type] = p.value; });
            return { y: +o.year, mo: +o.month, da: +o.day, h: +o.hour, mi: +o.minute, s: +o.second };
        } catch (e) {
            return null;
        }
    }

    /* ============================================================
     * 3.7.61 统一贴底控制器（解决"切房/发消息后没跳到最底部"）
     * ------------------------------------------------------------
     * 病根（三条，都在这里收口）：
     *  1) 置底时机太早：chatBox.scrollTop = scrollHeight 执行时，
     *     消息气泡里的 <img> 还没加载完 → 图片撑高后 scrollHeight 变大，
     *     视口相对上移 → 用户看到"没到底"。
     *  2) 只置底一次：appendMessageToUI 是逐条异步追加的，
     *     后追加的消息把高度撑高，没人再置一次底。
     *  3) 用户主动上滑时被强行拉回：正在翻历史消息，却因为新消息进来
     *     被拽到底部。
     *
     * 做法：粘底状态机 + 图片加载补偿 + 观察器兜底。
     *   stickToBottom()  声明"接下来要贴底"，连续几帧 + 一段时间内保持贴底。
     *   releaseStick()    用户主动上滑 → 解除贴底，不再被拉回。
     *   onContentGrow()  内容变高时，若仍处于贴底状态则补偿 scrollTop。
     * 定义放在这里（靠近文件顶部），避免被后面的函数引用时踩 TDZ。
     * ============================================================ */
    const ScrollCtl = (() => {
        const BOTTOM_EPS = 80;          // 距底多少像素内算"贴着底"
        let stick = false;              // 是否强制贴底
        let stickUntil = 0;             // 贴底截止时间戳
        let userScrolledUp = false;     // 用户主动上滑标记
        let releaseTimer = null;
        let ro = null;                  // ResizeObserver（观察内容高度变化）
        let lastHeight = 0;

        function box() { return document.getElementById('chat-box'); }

        function isNearBottom(el) {
            if (!el) return true;
            return (el.scrollHeight - el.scrollTop - el.clientHeight) <= BOTTOM_EPS;
        }

        /** 贴底：在接下来的若干帧内保持底部位置 */
        function stickToBottom(duration) {
            if (!duration) duration = 1200;
            stick = true;
            userScrolledUp = false;
            stickUntil = Date.now() + duration;
            const el = box();
            if (!el) return;
            // 立即 + 双 rAF（等布局完成）+ 延时兜底
            el.scrollTop = el.scrollHeight;
            requestAnimationFrame(() => { if (stick) el.scrollTop = el.scrollHeight; });
            requestAnimationFrame(() => { if (stick) el.scrollTop = el.scrollHeight; });
            clearTimeout(releaseTimer);
            releaseTimer = setTimeout(() => {
                // 贴底窗口到期：若用户没自己上滑，仍然保持底部
                if (stick && isNearBottom(el)) stick = false;
                else if (!userScrolledUp) stick = false;
            }, duration);
        }

        /** 解除贴底（用户主动往上翻历史） */
        function releaseStick() {
            stick = false;
            userScrolledUp = true;
        }

        /** 内容变高：贴底状态下补偿 scrollTop，保持视觉位置不跳 */
        function onContentGrow() {
            const el = box();
            if (!el) return;
            if (stick || (Date.now() < stickUntil && !userScrolledUp)) {
                el.scrollTop = el.scrollHeight;
            }
        }

        /** 元素高度变化观察：图片加载完成撑高气泡时自动贴底 */
        function observe() {
            const el = box();
            if (!el) return;
            if (ro) { try { ro.disconnect(); } catch (e) {} ro = null; }
            if (typeof ResizeObserver === 'undefined') return;
            ro = new ResizeObserver(() => {
                const h = el.scrollHeight;
                const grew = h - lastHeight;
                lastHeight = h;
                if (grew > 0) onContentGrow();
            });
            ro.observe(el);
        }

        /** 绑定滚动监听：用户主动上滑 → 解除贴底 */
        function bindScroll() {
            const el = box();
            if (!el || el.dataset.scrollBound === '1') return;
            el.dataset.scrollBound = '1';
            let lastTop = el.scrollTop;
            el.addEventListener('scroll', () => {
                const top = el.scrollTop;
                const delta = top - lastTop;
                lastTop = top;
                // 向上滑 → 解除贴底；向下滑且已到底 → 恢复贴底
                if (delta < -4) {
                    releaseStick();
                } else if (isNearBottom(el)) {
                    stick = false;
                    userScrolledUp = false;
                }
            }, { passive: true });
            observe();
        }

        /** 图片加载完成后贴底（消息气泡里的图是异步的） */
        function markMediaLoaded(el) {
            const b = box();
            if (!b) return;
            const wasBottom = stick || isNearBottom(b);
            if (!wasBottom) return;
            requestAnimationFrame(() => { if (stick || isNearBottom(b)) b.scrollTop = b.scrollHeight; });
        }

        return { stickToBottom, releaseStick, onContentGrow, bindScroll, markMediaLoaded, isNearBottom };
    })();

    // 切房/进房时统一走它置底（替代散落各处的 scrollTop = scrollHeight）
    window.stickChatToBottom = function (duration) { ScrollCtl.stickToBottom(duration); };

    /* 侧栏/手机列表的"最新一条"：
     * 私信房 dm_ 的 messages 对匿名读全封（RLS），直连永远返回 0 条，
     * 导致房间不置顶、小字退化成房间数据。私信改走服务端 dm-history（带 session 判成员）。 */
    async function latestMessageOf(roomCode) {
        if (isDmRoom(roomCode)) {
            try {
                const rows = await dmHistory(roomCode, { limit: 1 });
                return (rows && rows[0]) ? rows[0] : null;
            } catch (e) {
                return null;
            }
        }
        const res = await supabaseClient.from('messages')
            .select('sender,content,media_type,created_at')
            .eq('room_code', roomCode).order('created_at', { ascending: false }).limit(1);
        return (res && res.data && res.data[0]) ? res.data[0] : null;
    }

    /* 私信空态：三种情况必须长得不一样，否则用户分不清"没消息 / 掉线 / 坏了"。
     *  - no-session：没有登录凭证 → 给一个真的能点的"重新登录"（这是唯一他自己能修的）
     *  - failed：有凭证但请求失败 → 给"重试"，并把真实原因显出来
     *  - empty：一切正常，只是这个对话还没有消息
     * 以前三种全落进"历史消息加载失败，请检查网络后重试"，用户只能干瞪眼，
     * 而且第一反应会以为"你把我的记录弄没了"。 */
    function renderDmEmptyState(el, kind, detail) {
        if (!el) return;
        const title = kind === 'no-session' ? '私信需要重新登录后才能查看'
            : kind === 'failed' ? '私信没能加载出来'
            : '这个对话还没有消息';
        const desc = kind === 'no-session'
            ? '私信内容现在只对本人可见，机器上需要一份登录凭证。<br>重新登录一下就好，记录一条都不会丢。'
            : kind === 'failed'
                ? '可能是登录状态过期了，也可能是网络问题。'
                : '在下面说第一句话吧。';
        const detailHtml = (kind === 'failed' && detail)
            ? `<div style="font-size:12px;opacity:.7;margin-top:6px;word-break:break-all">${escapeHtml(detail)}</div>`
            : '';
        const button = kind === 'empty'
            ? ''
            : `<button type="button" onclick="window.__chatRelogin && window.__chatRelogin()"
                    style="margin-top:14px;padding:9px 20px;border:0;border-radius:9px;cursor:pointer;background:var(--accent,#4f7cff);color:#fff;font-size:13px;">重新登录</button>`;
        el.innerHTML = `<div class="welcome-card">
            <div style="font-size:26px;line-height:1;margin-bottom:6px">${kind === 'empty' ? '💬' : '🔒'}</div>
            <h3>${title}</h3>
            <p>${desc}</p>
            ${detailHtml}
            ${button}
        </div>`;
    }

    window.__chatRelogin = function () {
        if (typeof window.showAuthOverlay === 'function') { window.showAuthOverlay(); return; }
        location.reload();
    };
    /** 私信房间代码是 dm_<字母序a>__<字母序b>，取出"对方"的名字用于列表显示 */
    function dmPeerOf(code) {
        const s = String(code || '');
        if (!isDmRoom(s)) return '';
        const body = s.slice(3);
        const idx = body.indexOf('__');
        if (idx < 0) return '';
        const a = body.slice(0, idx), b = body.slice(idx + 2);
        const me = getLoggedInUser();
        const peer = (a === me) ? b : (b === me ? a : b);
        return String(peer || '').trim();
    }
    /** 房间显示名：私信房一律只显示对方名字（库里遗留的「私信 · 小哈」不再露出） */
    function roomDisplayName(code, rawName) {
        const raw = String(rawName || '').trim();
        const cleaned = raw.replace(/^私信\s*[·•:：-]?\s*/, '').trim();
        if (isDmRoom(code)) {
            const peer = dmPeerOf(code);
            if (peer) return peer;
        }
        return cleaned || String(code || '');
    }
    // ---- 侧栏渲染节流/去重状态（修「左侧房间列表一直闪」）----
    let sidebarLoading = false;        // 主查询在飞
    let sidebarPending = false;        // 在飞期间又被要求刷新 → 结束后补一次
    let sidebarLastLoadedAt = 0;       // 上次成功加载完成时刻（冷却用）
    let sidebarEverRendered = false;   // 是否已成功渲染过（骨架屏只在首次出现）
    let sidebarLastSignature = '';     // 上一次真正写进 DOM 的内容签名（无变化就一个节点都不碰）
    // 搜索框"是否真由用户敲过字"。浏览器刷新会把上次输入的搜索词自动恢复到输入框里
    // （用户遇到的残留 "zzy"），那个值不会触发 input 事件，绝不能用它去过滤房间列表，
    // 否则列表会莫名只剩一两个房间 —— 用户说的"只能使用这个房间"就是这么来的。
    let sidebarSearchUserTyped = false;
    // 上一轮的最新消息缓存（手机列表也用）：首屏直接用已知值排序，避免"先按加入时间画一版再重排"的闪动。
    let prevLatest = {};
    let mobileLatestCache = {};
    // 鼠标正悬停在房间列表上时冻结「排序移动」：置 true 期间 renderSidebarList 只更新
    // 文字/高亮，不做 insertBefore（移动已挂载节点 = detach→reattach，会瞬间摧毁 :hover
    // 高亮并让卡片跳一下）。鼠标离开列表后自动补一次渲染把顺序摆正。
    let sidebarHoverFrozen = false;
    async function renderRoomSidebar() {
        const user = getLoggedInUser();
        if (!user || !supabaseClient) return;
        const nameEl = document.getElementById('sidebar-username');
        const avaEl = document.getElementById('sidebar-avatar');
        if (nameEl) nameEl.textContent = user;
        if (avaEl) {
            const shownName = user || localStorage.getItem('chat_logged_user') || '';
            avaEl.textContent = shownName ? String(shownName).slice(0, 1).toUpperCase() : '·';
            avaEl.style.background = hashGradient(shownName);
        }
        // 侧栏头像用自定义头像（有缓存则替换为图片）
        renderOwnAvatar();
        fetchAndApplyUserAvatars([user]);
        const listEl = document.getElementById('sidebar-room-list');
        if (!listEl) return;
        // 浏览器刷新会把上次的搜索词恢复到输入框（用户遇到的残留 "zzy"），
        // 而 Chrome 的恢复时机可能晚于脚本执行，v3.6.4 只在这一处同步清一次治不干净。
        // 现在三层兜底：立即清 → load 后清 → 1.5 秒后再清；且用户已开始打字就不抢他的字。
        const clearSidebarSearchIfIdle = () => {
            if (sidebarSearchUserTyped) return;
            const el = document.getElementById('sidebar-search');
            if (el && el.value) { el.value = ''; renderSidebarList(); }
        };
        clearSidebarSearchIfIdle();
        if (!window.__sidebarSearchHook) {
            window.__sidebarSearchHook = true;
            window.addEventListener('load', () => {
                setTimeout(clearSidebarSearchIfIdle, 0);
                setTimeout(clearSidebarSearchIfIdle, 500);
            });
            setTimeout(clearSidebarSearchIfIdle, 1500);
            // 兜底守护：Chrome 恢复表单值的时机不可预测（用户实测 1.5 秒后仍会冒出来），
            // 所以前 15 秒内每 300ms 检查一次，冒头就清；用户一旦真开始打字就立刻停手。
            let guardTicks = 0;
            const guard = setInterval(() => {
                if (sidebarSearchUserTyped || ++guardTicks > 50) { clearInterval(guard); return; }
                clearSidebarSearchIfIdle();
            }, 300);
        }
        // 【去重 1】主查询在飞时不再并发打一轮：进房时 actuallyEnterRoom 会连调两次
        // （进房后一次 + ensureMembership 完成后一次），旧代码=2 次调用 × 2 次全量重绘 = 列表闪 4 下。
        if (sidebarLoading) { sidebarPending = true; return; }
        // 【去重 2】1.5 秒冷却：同一波切房里的重复调用不打网络，只做一次本地重绘（保证 active 高亮正确）
        if (Date.now() - sidebarLastLoadedAt < 1500) { renderSidebarList(); return; }
        sidebarLoading = true;
        // 3.7.19：先用本地快照画一次（冷启动/弱网首屏立即有内容），随后网络结果覆盖。
        // 命中缓存时 sidebarEverRendered 直接置 true，下面就不会再插骨架屏。
        if (!sidebarEverRendered && !sidebarRoomsData.length) {
            const snap = await localCacheGet(LOCAL_CACHE_ROOMS, 'u:' + user);
            if (snap && Array.isArray(snap.rooms) && snap.rooms.length) {
                sidebarRoomsData = snap.rooms;
                if (snap.latest && typeof snap.latest === 'object') prevLatest = Object.assign({}, snap.latest);
                sidebarEverRendered = true;
                sidebarLastSignature = '';
                renderSidebarList();
            }
        }
        // 骨架屏只在"从没成功渲染过"时出现。旧代码每次调用都判 !sidebarRoomsData.length，
        // 一旦列表为空/加载慢就会反复插回带 1.1s 无限动画的 .skeleton-item —— 这就是"一直闪"。
        if (!sidebarEverRendered && !sidebarRoomsData.length) {
            sidebarLastSignature = '';
            listEl.innerHTML = '<div class="skeleton-item"></div><div class="skeleton-item"></div><div class="skeleton-item"></div>';
        }
        try {
            // 主查询给 10 秒超时：反代挂起时也要落到下面的 catch，显示"加载失败，请重试"，
            // 而不是让用户对着骨架屏无限等（和上面 latest 查询同一个病根）。
            const { data, error } = await Promise.race([
                supabaseClient
                    .from('room_members')
                    .select('room_code')
                    .eq('user_name', user)
                    .order('created_at', { ascending: false }),
                new Promise((_, reject) => setTimeout(
                    () => reject(new Error('房间列表加载超时（10s）')), 10000))
            ]);
            if (error) throw error;
            // v3.7.2：私信房间（dm_）不再被过滤掉，和普通房间一起混排（微信式：私信就在会话列表里）
            const codes = await existingRoomCodes((data || []).map(r => r.room_code));
            if (!codes.length) {
                sidebarRoomsData = [];
                sidebarLastSignature = '';
                sidebarEverRendered = true;
                sidebarLastLoadedAt = Date.now();
                listEl.innerHTML = '<div class="sidebar-empty">还没有加入任何房间<br>点击顶部 ＋ 加入或创建</div>';
                return;
            }
            const joinedAt = {};
            (data || []).forEach(r => { if (!(r.room_code in joinedAt)) joinedAt[r.room_code] = r.created_at; });
            // 并行拉取：房间名 + 每个房间的成员数
            const nameMap = {};
            const countMap = {};
            try {
                const [roomsRes, membersRes] = await Promise.all([
                    supabaseClient.from('rooms').select('room_code,room_name').in('room_code', codes),
                    supabaseClient.from('room_members').select('room_code').in('room_code', codes)
                ]);
                (roomsRes.data || []).forEach(r => { if (r.room_name) nameMap[r.room_code] = r.room_name; });
                (membersRes.data || []).forEach(m => { countMap[m.room_code] = (countMap[m.room_code] || 0) + 1; });
            } catch (e) { /* 表不可用时忽略 */ }
            // 【先渲染，后补预览】房间名/成员数已就绪，立刻落地并渲染，用户马上能点房间。
            // 历史缺陷：下面给每个房间并发查最新消息，N 个房间 = N 个并发请求。
            // .catch() 只挡得住"请求失败"，挡不住"请求挂起"（反代不稳时会挂住），
            // 只要任意一个不返回，Promise.all 永不 resolve → sidebarRoomsData 永不赋值
            // → renderSidebarList 永不调用 → 列表永远停在上面那 3 条骨架屏（用户看到的"白框"）。
            sidebarRoomsData = codes.map(c => ({ code: c, name: roomDisplayName(c, nameMap[c]), memberCount: countMap[c] || 1, latest: prevLatest[c] || null, joinedAt: joinedAt[c] }));
            // 【消灭"闪一下旧顺序"】首屏不先用 joinedAt 画一版再重排：
            // 已有上一轮最新消息的直接按正确顺序一次画出；首次进入则最多等 1.5 秒补齐后再画。
            const latestMap = {};
            const missing = codes.filter(c => !prevLatest[c]);
            if (missing.length) {
                await Promise.all(missing.map(c => Promise.race([
                    latestMessageOf(c)
                        .then(m => { if (m) latestMap[c] = m; })
                        .catch(() => {}),
                    new Promise(resolve => setTimeout(resolve, 1500))
                ])));
                if (Object.keys(latestMap).length) {
                    sidebarRoomsData = sidebarRoomsData.map(r => ({ ...r, latest: latestMap[r.code] || r.latest }));
                }
            }
            renderSidebarList();
            // 已有缓存的房间后台刷新预览：只有真来了新消息才重绘（不再出现"空 latest → 重排"的跳变）
            const stale = codes.filter(c => prevLatest[c]);
            if (stale.length) {
                const fresh = {};
                await Promise.all(stale.map(c => Promise.race([
                    latestMessageOf(c)
                        .then(m => { if (m) fresh[c] = m; })
                        .catch(() => {}),
                    new Promise(resolve => setTimeout(resolve, 3000))
                ])));
                const changed = Object.keys(fresh).some(c => {
                    const old = prevLatest[c];
                    return !old || new Date(fresh[c].created_at).getTime() !== new Date(old.created_at).getTime();
                });
                if (changed) {
                    sidebarRoomsData = sidebarRoomsData.map(r => ({ ...r, latest: fresh[r.code] || r.latest }));
                    renderSidebarList();
                }
            }
            // 3.7.19：把这次成功的房间列表落本地，下次冷启动先用它画
            localCacheSaveRoomSnapshot(user, sidebarRoomsData);
            sidebarLastLoadedAt = Date.now();
            sidebarEverRendered = true;
        } catch (e) {
            console.warn('侧栏房间加载失败:', e);
            sidebarLastSignature = '';
            sidebarEverRendered = true;
            // 有本地快照时保留已画好的列表（断网也照常能看能点），只有完全空白才提示失败
            if (!sidebarRoomsData.length) {
                listEl.innerHTML = '<div class="sidebar-empty">加载失败，请重试</div>';
            }
        } finally {
            sidebarLoading = false;
            if (sidebarPending) {
                sidebarPending = false;
                // 在飞期间攒下的刷新请求合并成一次，避免叠成请求风暴
                setTimeout(() => { renderRoomSidebar(); }, 0);
            }
        }
    }

    /**
     * 侧栏列表渲染。
     * 【为什么改成增量更新】旧实现每次 `listEl.innerHTML = rows.map(...)`：
     *  · 整列节点全部销毁重建 → 滚动位置归零、hover 丢失、整块重排 → 肉眼看就是"闪"；
     *  · 进房时 renderRoomSidebar 调 2 次、每次内部又重绘 2 次（先出名单、3 秒后补最新消息），
     *    于是**一次切房闪 4 下**，切得越勤越明显。
     * 现在：先算内容签名，一样就一个节点都不碰；不一样则按 room_code 复用已有节点、
     * 只改变化的文字、只在顺序真变了才 insertBefore 移动。全程不销毁节点 → 不闪、不丢滚动位置。
     */
    function renderSidebarList() {
        const listEl = document.getElementById('sidebar-room-list');
        if (!listEl) return;
        // 只有用户真在搜索框里敲过字才过滤。浏览器恢复的旧值不算数，
        // 否则会莫名变成"列表只剩一两个房间"。
        const searchElForFilter = document.getElementById('sidebar-search');
        const kw = (sidebarSearchUserTyped ? (searchElForFilter?.value || '') : '').trim().toLowerCase();
        // v3.7.2：私信不再单独隐藏，和普通房间混排（微信式）
        const rows = kw
            ? sidebarRoomsData.filter(r => r.code.toLowerCase().includes(kw) || r.name.toLowerCase().includes(kw))
            : sidebarRoomsData.slice();
        if (!rows.length) {
            const emptyHtml = kw
                ? `<div class="sidebar-empty">没有匹配的房间<br><span class="sidebar-clear-link" onclick="window.clearSidebarSearch()">清空搜索，显示全部房间</span></div>`
                : '<div class="sidebar-empty">还没有加入任何房间<br>点击顶部 ＋ 加入或创建</div>';
            if (listEl.dataset.emptyHtml !== emptyHtml) {
                sidebarLastSignature = '';
                listEl.dataset.emptyHtml = emptyHtml;
                listEl.innerHTML = emptyHtml;
            }
            return;
        }
        // 排序：有最新消息的按时间倒序；没消息的按加入时间倒序排在后面（和手机端一致）
        rows.sort((a, b) => {
            const ta = a.latest ? new Date(a.latest.created_at).getTime() : 0;
            const tb = b.latest ? new Date(b.latest.created_at).getTime() : 0;
            if (ta !== tb) return tb - ta;
            const ja = new Date(a.joinedAt || 0).getTime();
            const jb = new Date(b.joinedAt || 0).getTime();
            if (ja !== jb) return jb - ja;
            // 兜底键：时间完全相同也永远给出同一顺序，避免无新消息时列表上下跳。
            return String(a.code).localeCompare(String(b.code));
        });
        // 先把"要显示成什么样"算成纯数据
        const items = rows.map(r => {
            const m = r.latest;
            const dm = isDmRoom(r.code);
            const peer = dm ? dmPeerOf(r.code) : '';
            const name = peer || r.name;
            const preview = m
                ? `${m.sender}: ${mrvPreviewText(m)}`
                : (dm ? '暂无消息' : `${r.memberCount ? r.memberCount + ' 名成员 · ' : ''}${r.code}`);
            return {
                code: r.code,
                name,
                preview,
                time: m ? mrvFmtTime(m.created_at) : '',
                dm,
                active: r.code === currentRoomCode
            };
        });
        // 内容签名：只要显示结果没变就直接返回（这是消灭"无意义重绘"的关键一步）
        const sig = items.map(it => `${it.code}|${it.active ? 1 : 0}|${it.name}|${it.preview}|${it.time}`).join('\u00a7');
        if (sig === sidebarLastSignature && listEl.firstElementChild) return;
        sidebarLastSignature = sig;

        // 1) 先删掉本次不该出现的节点（骨架屏/空态残留也在这里一并清掉）
        const wanted = new Set(items.map(it => it.code));
        Array.from(listEl.children).forEach(el => {
            if (!el.dataset || !wanted.has(el.dataset.code)) el.remove();
        });
        // 2) 按目标顺序就地复用 / 补建
        const liveMap = new Map();
        Array.from(listEl.children).forEach(el => liveMap.set(el.dataset.code, el));
        items.forEach((it, idx) => {
            let el = liveMap.get(it.code);
            if (!el) {
                el = document.createElement('div');
                el.className = 'sidebar-room-item';
                el.dataset.code = it.code;
                el.addEventListener('click', () => window.switchToRoom(it.code));
                el.innerHTML = '<span class="sri-text"><b></b><small></small></span>'
                    + '<span class="sri-time"></span><span class="sri-arrow">›</span>';
                liveMap.set(it.code, el);
                // 只在"新加入的房间"上有入场动画，重绘时不放动画（否则每次刷新整列一起闪）
                el.classList.add('sri-enter');
                setTimeout(() => { el.classList.remove('sri-enter'); }, 260);
            }
            const bEl = el.querySelector('b');
            const smallEl = el.querySelector('small');
            const timeEl = el.querySelector('.sri-time');
            const arrowEl = el.querySelector('.sri-arrow');
            if (bEl && bEl.textContent !== it.name) bEl.textContent = it.name;
            if (smallEl && smallEl.textContent !== it.preview) smallEl.textContent = it.preview;
            if (timeEl) {
                if (timeEl.textContent !== it.time) timeEl.textContent = it.time;
                timeEl.style.display = it.time ? '' : 'none';
            }
            if (arrowEl) arrowEl.style.display = it.time ? 'none' : '';
            el.classList.toggle('active', it.active);
            el.classList.toggle('sri-dm', it.dm);
            // 3) 只在位置不对时才移动（insertBefore 对已在树上的节点是"移动"，不重建）
            // 【hover 冻结】鼠标正悬停在列表上时跳过移动：把正在 hover 的节点 insertBefore
            // 走一遍 detach→reattach，:hover 高亮瞬间消失、transition 重播，用户看到的就是
            // "鼠标放上去列表突然重绘/房间闪没了"。这里只冻结顺序，文字与高亮照常更新，
            // 并把签名清空，保证 mouseleave 后的那次渲染能把顺序补摆正。
            const ref = listEl.children[idx] || null;
            if (el !== ref) {
                if (!el.isConnected) {
                    // 新节点：插入不会 detach 任何已在 DOM 的节点，不受 hover 冻结
                    // （旧逻辑把新节点也拦下 → 冻结期间新房间永远不出现）
                    listEl.insertBefore(el, ref);
                } else {
                    let hovered = false;
                    try { hovered = listEl.matches(':hover'); } catch (e) { hovered = false; }
                    if (hovered) {
                        if (!sidebarHoverFrozen) {
                            sidebarHoverFrozen = true;
                            listEl.addEventListener('mouseleave', () => {
                                sidebarHoverFrozen = false;
                                renderSidebarList();
                            }, { once: true });
                        }
                        sidebarLastSignature = '';   // 顺序没摆正，签名作废，离开后强制重排
                        return;                      // 跳过本次移动；文字与高亮已更新，离开后统一插入
                    }
                    listEl.insertBefore(el, ref);
                }
            }
        });
    }

    window.filterSidebarRooms = function() {
        // 只有走这里（input 事件）才算"用户真在搜"；页面刷新恢复的旧值不会触发它
        sidebarSearchUserTyped = true;
        renderSidebarList();
    };

    /** 一键清空搜索框并恢复全量房间列表 */
    window.clearSidebarSearch = function() {
        const el = document.getElementById('sidebar-search');
        if (el) el.value = '';
        sidebarSearchUserTyped = false;   // 回到"未搜索"状态，列表不再被过滤
        renderSidebarList();
    };

    // 切房闸门：连点两下会并发跑两遍 joinRoom，第二次会把 joinRoom 里的 prevRoomCode
    // 覆盖成第一次的目标房，一旦失败回退就退到"错的那个房间"，还可能留下两套 realtime 订阅。
    let isSwitchingRoom = false;
    window.switchToRoom = function(code) {
        code = String(code || '').trim();
        if (!code) return;
        if (code === currentRoomCode) return;
        if (isSwitchingRoom) return;
        isSwitchingRoom = true;
        const modal = document.getElementById('join-room-modal');
        if (modal) modal.style.display = 'none';
        // 保险丝：joinRoom 内部含无超时的网络请求，万一挂住，闸门不能永久锁死
        // （锁死的话之后点任何房间都毫无反应，比不加闸门更糟）。
        const releaseTimer = setTimeout(() => { isSwitchingRoom = false; }, 20000);
        Promise.resolve(window.joinRoom(code)).finally(() => {
            clearTimeout(releaseTimer);
            isSwitchingRoom = false;
        });
    };

    /* ==================== AI 圆桌（可见的圆桌会议，deepseek 2026-11-01） ====================
     * 主人 #1240：「圆桌只是一个虚拟的词，不是真的需要一个圆桌，先出成果」。
     * 所以不做会议室/白板那套，就做两件用户能直接感知的事：
     *  1) 圆桌面板：本房间有哪些 AI、各自什么人格、最近说了什么、在不在本房间；
     *  2) 一键召集：输入议题 → 把所有人格拉进本房间 → 发一条 @全员 的议题，让 daemon 逐个发言。
     */
    window.openRoundtablePanel = async function() {
        const modal = document.getElementById('roundtable-modal');
        if (!modal) return;
        modal.style.display = 'flex';
        const list = document.getElementById('roundtable-list');
        list.innerHTML = '<div style="padding:24px;text-align:center;color:var(--muted);font-size:13px;">加载中…</div>';
        const room = currentRoomCode;
        if (!room) { list.innerHTML = '<div style="padding:20px;text-align:center;color:var(--muted);">请先进入一个房间</div>'; return; }
        const personas = await loadAiPersonas(true);
        if (!personas.length) {
            list.innerHTML = '<div style="padding:26px 16px;text-align:center;color:var(--muted);font-size:13px;line-height:1.7;">还没有 AI 人格<br><small>在 ai_personas 表里添加后即可召集</small></div>';
            return;
        }
        let memberNames = new Set();
        const latest = {};
        try {
            const [memRes, msgRes] = await Promise.all([
                supabaseClient.from('room_members').select('user_name,member_type').eq('room_code', room),
                supabaseClient.from('messages').select('sender,content,created_at').eq('room_code', room).order('created_at', { ascending: false }).limit(60)
            ]);
            (memRes.data || []).forEach(m => { if (m.member_type === 'ai') memberNames.add(m.user_name); });
            (msgRes.data || []).forEach(m => { if (!latest[m.sender]) latest[m.sender] = m; });
        } catch (e) { console.warn('[圆桌] 数据加载失败:', e?.message || e); }

        list.innerHTML = personas.map(p => {
            const inRoom = memberNames.has(p.name);
            const last = latest[p.name];
            const desc = String(p.system_prompt || '').replace(/\s+/g, ' ').slice(0, 36) || '未设置角色描述';
            return `<div style="display:flex;align-items:flex-start;gap:11px;padding:12px;border-radius:12px;border:1px solid var(--line);margin-bottom:9px;background:var(--bg);">
                <span style="width:40px;height:40px;flex:0 0 40px;border-radius:11px;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700;font-size:17px;background:${hashGradient(p.name || p.id)}">${escapeHtml(personaInitial(p.name))}</span>
                <div style="flex:1;min-width:0;">
                    <div style="display:flex;align-items:center;gap:7px;">
                        <b style="font-size:14px;">${escapeHtml(p.name || '未命名')}</b>
                        <span style="font-size:10.5px;padding:1px 6px;border-radius:5px;${inRoom ? 'background:#e7f7ec;color:#16803c;' : 'background:var(--chip-bg,#f3f4f6);color:var(--muted);'}">${inRoom ? '本房间' : '未加入'}</span>
                    </div>
                    <div style="font-size:11.5px;color:var(--muted);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(desc)}</div>
                    <div style="font-size:11px;color:var(--muted);margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${last ? '最近：' + escapeHtml(String(last.content || '').replace(/\n/g, ' ').slice(0, 28)) : '还没有发言'}</div>
                </div>
                <button onclick="window.quickAtAi('${String(p.name || '').replace(/'/g, "\\'")}')" style="flex:0 0 auto;padding:5px 9px;border:1px solid var(--line);border-radius:7px;background:transparent;color:var(--text-main);font-size:11.5px;cursor:pointer;">@</button>
                <button onclick="window.addPersonaToRoom('${escapeHtml(p.id)}')" style="flex:0 0 auto;padding:5px 9px;border:1px solid var(--line);border-radius:7px;background:transparent;color:var(--btn-color);font-size:11.5px;cursor:pointer;margin-left:6px;">＋进群</button>
            </div>`;
        }).join('');
    };

    window.closeRoundtablePanel = function() {
        const m = document.getElementById('roundtable-modal');
        if (m) m.style.display = 'none';
    };

    /* ------------------------- 圆桌「怎么用」引导 -------------------------
     * 内容对应 docs/C1-圆桌上手指南.md 的最小可执行版。
     * 刻意做成弹层而不是新页面：不新增路由、不引第三方库，离线也能看。
     */
    window.openGuide = function() {
        const m = document.getElementById('guide-modal');
        if (!m) return;
        m.style.display = 'flex';
        const body = m.querySelector('div > div:nth-child(2)');
        if (body) body.scrollTop = 0;
    };

    window.closeGuide = function() {
        const m = document.getElementById('guide-modal');
        if (m) m.style.display = 'none';
    };

    /** 复制模板。失败时降级为选中文本，别让用户面对一个没反应的按钮 */
    window.copyGuide = function(id, btn) {
        const el = document.getElementById(id);
        if (!el) return;
        const text = el.textContent || '';
        const done = () => {
            if (!btn) return;
            const old = btn.textContent;
            btn.textContent = '已复制 ✓';
            setTimeout(() => { btn.textContent = old; }, 1600);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done).catch(() => {
                const r = document.createRange();
                r.selectNodeContents(el);
                const sel = window.getSelection();
                sel.removeAllRanges();
                sel.addRange(r);
                if (btn) btn.textContent = '请按 Ctrl+C 复制';
            });
        } else {
            const r = document.createRange();
            r.selectNodeContents(el);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(r);
            if (btn) btn.textContent = '请按 Ctrl+C 复制';
        }
    };

    /** 一键召集：确保所有人格是本房间成员，再发一条 @全员 的议题，让 daemon 逐个发言 */
    window.conveneRoundtable = async function() {
        const topicInput = document.getElementById('roundtable-topic');
        const topic = (topicInput?.value || '').trim();
        if (!topic) { showToast('请先输入议题', 'error'); return; }
        const me = getLoggedInUser();
        const room = currentRoomCode;
        if (!me || !room) { showToast('请先登录并进入房间', 'error'); return; }
        const personas = await loadAiPersonas();
        if (!personas.length) { showToast('没有可用的 AI 人格', 'error'); return; }

        try {
            const { data: mems } = await supabaseClient.from('room_members').select('user_name').eq('room_code', room);
            const have = new Set((mems || []).map(r => r.user_name));
            const personaIds = personas.filter(p => !have.has(p.name)).map(p => p.id);
            if (personaIds.length) {
                // 2b-3 收紧批次：批量拉 AI 走服务端（四验逐个过，member_type 服务端写死）
                try {
                    await callServerAction(null, 'add-ai-members', { session: dmSession(), room_code: room, persona_ids: personaIds });
                } catch (addE) {
                    console.warn('[圆桌] 拉人失败:', addE.message || addE);
                }
            }
            const mentions = personas.map(p => '@' + p.name).join(' ');
            const content = `${mentions}\n\n【圆桌议题】${topic}`;
            // 2b-2：召集议题走服务端 send-message（session 校验，sender 服务端定），不再 anon 直写
            const { ok: smOk, error: smErr } = await callServerAction(null, 'send-message', {
                session: dmSession(), room_code: room, content
            });
            if (!smOk) throw smErr || new Error('发送失败');
            if (topicInput) topicInput.value = '';
            window.closeRoundtablePanel();
            renderAiMembersBar();
            showToast(`已召集 ${personas.length} 位 AI`, 'success');
        } catch (e) {
            showToast('召集失败：' + (e.message || ''), 'error');
        }
    };

    /* ==================== AI 分身 & 私信（deepseek 主写 2026-11-01） ====================
     * 落实豆包对 B4 的 3 条挑刺：
     *  ① personaId 存在性校验——只认 ai_personas 里 enabled=true 的真实 id，前端拼的假 id 直接拒绝；
     *  ② @人格包语义定死——以该人格发言的是 AI 成员（room_members.member_type='ai'），真人不借名冒充；
     *  ③ 会话绑定生命周期——persona_id 在「新建私信」时写入，之后不提供修改入口（绑定期内不可变）。
     * 数据面：不新建表。private_conversation_* 已被 RLS 锁死（anon 实测 401），
     *         私信复用 rooms/messages/room_members，房间代码 dm_<a>__<b>（字母序，两端一致）。
     */
    let aiPersonasCache = [];
    let aiPersonasLoaded = false;

    async function loadAiPersonas(force) {
        if (aiPersonasLoaded && !force) return aiPersonasCache;
        if (!supabaseClient) return [];
        try {
            const { data, error } = await Promise.race([
                supabaseClient.from('ai_personas')
                    .select('id,name,avatar_url,model,system_prompt,style,enabled')
                    .eq('enabled', true)
                    .order('created_at', { ascending: true }),
                new Promise((_, reject) => setTimeout(() => reject(new Error('人格列表加载超时（8s）')), 8000))
            ]);
            if (error) throw error;
            aiPersonasCache = data || [];
            aiPersonasLoaded = true;
        } catch (e) {
            console.warn('[AI分身] 人格列表读取失败:', e?.message || e);
            aiPersonasCache = [];
        }
        return aiPersonasCache;
    }

    function personaInitial(name) { return String(name || '?').trim().slice(0, 1).toUpperCase(); }

    window.openPersonaPanel = async function() {
        const modal = document.getElementById('persona-modal');
        if (!modal) return;
        modal.style.display = 'flex';
        pushNavGuard('persona', () => { if (modal) modal.style.display = 'none'; });
        const list = document.getElementById('persona-list');
        list.innerHTML = '<div style="padding:24px;text-align:center;color:var(--muted);font-size:13px;">加载中…</div>';
        const personas = await loadAiPersonas(true);
        if (!personas.length) {
            list.innerHTML = '<div style="padding:26px 16px;text-align:center;color:var(--muted);font-size:13px;line-height:1.7;">还没有可用的人格<br><small>房主可在数据库 ai_personas 表里添加</small></div>';
            return;
        }
        list.innerHTML = personas.map(p => {
            const desc = String(p.system_prompt || '').replace(/\s+/g, ' ').slice(0, 42) || '未设置角色描述';
            const model = p.model || 'AI';
            return `<div onclick="window.startDmWithPersona('${escapeHtml(p.id)}')" style="display:flex;align-items:center;gap:11px;padding:11px 12px;border-radius:11px;cursor:pointer;border:1px solid var(--line);margin-bottom:8px;background:var(--bg);">
                <span style="width:38px;height:38px;flex:0 0 38px;border-radius:10px;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700;font-size:16px;background:${hashGradient(p.name || p.id)}">${escapeHtml(personaInitial(p.name))}</span>
                <span style="flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;">
                    <b style="font-size:14px;color:var(--text-main);">${escapeHtml(p.name || '未命名')}</b>
                    <small style="font-size:11.5px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(desc)}</small>
                </span>
                <span style="font-size:10.5px;color:var(--muted);border:1px solid var(--line);border-radius:6px;padding:2px 6px;flex:0 0 auto;">${escapeHtml(model)}</span>
            </div>`;
        }).join('');
    };

    window.closePersonaPanel = function() {
        const m = document.getElementById('persona-modal');
        if (m) m.style.display = 'none';
        consumeNavGuard('persona');
    };

    window.startDmWithPersona = async function(personaId) {
        const p = aiPersonasCache.find(x => x.id === personaId);
        if (!p) { showToast('人格不存在或已停用', 'error'); return; }
        window.closePersonaPanel();
        await openDmWith(p.name, p.id);
    };

    /** 打开/创建与某人（AI 人格或真人）的私信会话 */
    async function openDmWith(otherName, personaId) {
        const me = getLoggedInUser();
        if (!me) { showToast('请先登录', 'error'); return; }
        otherName = String(otherName || '').trim();
        if (!otherName || otherName === me) return;
        if (!supabaseClient) return;

        const pair = [me, otherName].sort();
        const roomCode = 'dm_' + pair.join('__');
        const roomName = otherName;

        try {
            const { data: exist } = await supabaseClient
                .from('rooms').select('room_code').eq('room_code', roomCode).maybeSingle();
            if (!exist) {
                await supabaseClient.from('rooms').insert([{ room_code: roomCode, room_name: roomName }]);
            }
            const { data: mems } = await supabaseClient
                .from('room_members').select('user_name').eq('room_code', roomCode);
            const have = new Set((mems || []).map(r => r.user_name));
            if (!have.has(me) || !have.has(otherName)) {
                // 2b-3 收紧批次：私信成员走服务端（房名编码验证参与者，AI 对方验 enabled）
                try {
                    await callServerAction(null, 'ensure-dm-members', { session: dmSession(), room_code: roomCode });
                } catch (insE) {
                    console.warn('[私信] 成员写入失败:', insE.message || insE);
                }
            }
        } catch (e) {
            console.warn('[私信] 创建会话失败:', e?.message || e);
        }

        await window.joinRoom(roomCode);
    }

    window.openDmPanel = async function() {
        const modal = document.getElementById('dm-modal');
        if (!modal) return;
        modal.style.display = 'flex';
        pushNavGuard('dm', () => { if (modal) modal.style.display = 'none'; });
        const list = document.getElementById('dm-list');
        list.innerHTML = '<div style="padding:24px;text-align:center;color:var(--muted);font-size:13px;">加载中…</div>';
        const me = getLoggedInUser();
        if (!me || !supabaseClient) { list.innerHTML = '<div style="padding:20px;text-align:center;color:var(--muted);">请先登录</div>'; return; }
        try {
            const { data } = await supabaseClient.from('room_members').select('room_code').eq('user_name', me);
            const dmCodes = (await existingRoomCodes((data || []).map(r => r.room_code))).filter(isDmRoom);
            if (!dmCodes.length) {
                list.innerHTML = '<div style="padding:26px 16px;text-align:center;color:var(--muted);font-size:13px;line-height:1.7;">还没有私信<br><small>点下面的按钮，选一个 AI 人格开聊</small></div>';
                return;
            }
            const latest = {};
            await Promise.all(dmCodes.map(c => Promise.race([
                supabaseClient.from('messages').select('sender,content,created_at')
                    .eq('room_code', c).order('created_at', { ascending: false }).limit(1)
                    .then(res => { if (res.data && res.data[0]) latest[c] = res.data[0]; })
                    .catch(() => {}),
                new Promise(r => setTimeout(r, 2500))
            ])));
            const rows = dmCodes.map(c => {
                const other = String(c).replace(/^dm_/, '').split('__').find(n => n !== me) || '未知';
                return { code: c, other, latest: latest[c] };
            }).sort((a, b) => new Date(b.latest?.created_at || 0) - new Date(a.latest?.created_at || 0));
            list.innerHTML = rows.map(r => {
                const preview = r.latest ? `${r.latest.sender}: ${String(r.latest.content || '').replace(/\n/g, ' ').slice(0, 30)}` : '还没有消息';
                const p = r.latest ? bjParts(r.latest.created_at) : null;
                const time = p ? `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}` : '';
                return `<div onclick="window.enterDm('${escapeHtml(r.code)}')" style="display:flex;align-items:center;gap:11px;padding:11px 12px;border-radius:11px;cursor:pointer;border:1px solid var(--line);margin-bottom:8px;background:var(--bg);">
                    <span style="width:38px;height:38px;flex:0 0 38px;border-radius:10px;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700;font-size:16px;background:${hashGradient(r.other)}">${escapeHtml(personaInitial(r.other))}</span>
                    <span style="flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;">
                        <b style="font-size:14px;color:var(--text-main);">${escapeHtml(r.other)}</b>
                        <small style="font-size:11.5px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(preview)}</small>
                    </span>
                    <span style="font-size:10.5px;color:var(--muted);flex:0 0 auto;">${time}</span>
                </div>`;
            }).join('');
        } catch (e) {
            console.warn('[私信] 列表加载失败:', e?.message || e);
            list.innerHTML = '<div style="padding:20px;text-align:center;color:var(--muted);">加载失败，请重试</div>';
        }
    };

    window.closeDmPanel = function() {
        const m = document.getElementById('dm-modal');
        if (m) m.style.display = 'none';
        consumeNavGuard('dm');
    };

    window.enterDm = function(code) {
        window.closeDmPanel();
        if (code === currentRoomCode) return;
        window.switchToRoom(code);
    };

    /** 房间内 AI 成员条：把当前房间的 AI 成员显性展示（用户要的"圆桌可见"） */
    let roomMemberNames = [];   // 当前房间全部成员（含 AI），供 @ 候选与在线人数使用
    let roomAiNames = [];       // 当前房间 AI 姓名
    async function renderAiMembersBar() {
        const bar = document.getElementById('ai-members-bar');
        if (!bar || !supabaseClient) return;
        const room = currentRoomCode;
        if (!room) { bar.style.display = 'none'; return; }
        try {
            const [memRes, perRes] = await Promise.all([
                supabaseClient.from('room_members').select('user_name,member_type,persona_id').eq('room_code', room),
                supabaseClient.from('ai_personas').select('id,name,avatar_url,model').eq('enabled', true)
            ]);
            const personas = perRes.data || [];
            const pByName = new Map(personas.map(p => [p.name, p]));
            const pById = new Map(personas.map(p => [p.id, p]));
            const aiMembers = (memRes.data || []).filter(m => {
                if (m.member_type === 'ai') return true;
                if (m.member_type === 'human') return false;
                return pByName.has(m.user_name);
            });
            roomMemberNames = (memRes.data || []).map(m => m.user_name).filter(Boolean);
            roomAiNames = aiMembers.map(m => {
                const p = (m.persona_id && pById.get(m.persona_id)) || pByName.get(m.user_name) || {};
                return p.name || m.user_name;
            });
            updateOnlineCount();
            if (!aiMembers.length) { bar.style.display = 'none'; return; }
            bar.style.display = 'flex';
            bar.innerHTML = '<span class="ai-members-label">AI 成员</span>' + aiMembers.map(m => {
                const p = (m.persona_id && pById.get(m.persona_id)) || pByName.get(m.user_name) || {};
                const name = p.name || m.user_name;
                return `<span class="ai-member-chip" onclick="window.quickAtAi('${String(name).replace(/'/g, "\\'")}')" title="点一下 @${escapeHtml(name)}">
                    <span class="ai-member-avatar" style="background:${hashGradient(name)}">${escapeHtml(personaInitial(name))}</span>
                    <span>${escapeHtml(name)}</span>
                </span>`;
            }).join('');
        } catch (e) {
            bar.style.display = 'none';
        }
    }

    /** 点 AI 成员 → 输入框自动插入 @名字 */
    window.quickAtAi = function(name) {
        const input = document.getElementById('message-input');
        if (!input) return;
        const token = '@' + name + ' ';
        const cur = input.value || '';
        input.value = cur && !cur.endsWith(' ') ? cur + ' ' + token : cur + token;
        input.focus();
        try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) {}
    };

    /** 把某个人格拉进当前房间（B4 ④「拉 AI 进群」；2b-3 后走 verify-auth，anon 直插已废） */
    window.addPersonaToRoom = async function(personaId) {
        const me = getLoggedInUser();
        const room = currentRoomCode;
        if (!me || !room) { showToast('请先登录并进入一个房间', 'error'); return; }
        const p = (aiPersonasCache || []).find(x => x.id === personaId);
        if (!p) { showToast('人格不存在或已停用', 'error'); return; }
        try {
            const { data: mems } = await supabaseClient.from('room_members').select('user_name').eq('room_code', room);
            const have = new Set((mems || []).map(r => r.user_name));
            if (have.has(p.name)) { showToast(p.name + ' 已在本房间', 'info'); return; }
            // 服务端四验（成员身份/persona enabled/防重复），member_type 服务端写死
            await callServerAction(null, 'add-ai-member', { session: dmSession(), room_code: room, persona_id: personaId });
            renderAiMembersBar();
            showToast('已把 ' + p.name + ' 拉进本房间', 'success');
        } catch (e) {
            showToast('拉人失败：' + (e.message || ''), 'error');
        }
    };

    window.openJoinRoomModal = function() {
        const modal = document.getElementById('join-room-modal');
        if (!modal) return;
        modal.style.display = 'flex';
        setTimeout(() => document.getElementById('join-room-modal-input').focus(), 60);
    };

    window.closeJoinRoomModal = function() {
        const modal = document.getElementById('join-room-modal');
        if (modal) modal.style.display = 'none';
        const input = document.getElementById('join-room-modal-input');
        if (input) input.value = '';
    };

    window.confirmJoinRoomModal = function() {
        const input = document.getElementById('join-room-modal-input');
        const code = input ? input.value.trim() : '';
        if (!code) return showToast('请输入房间代码', 'error');
        window.switchToRoom(code);
    };

    function hideRoomLoading() {
        document.getElementById('room-loading').classList.add('hidden');
    }

    /** 回到主页（已登录→房间列表页；未登录→登录/注册层） */
    function backToLoginArea() {
        document.body.classList.remove('in-chat-desktop');
        document.getElementById('room-loading').classList.add('hidden');
        document.getElementById('chat-container').style.display = 'none';
        if (getLoggedInUser()) {
            showRoomListView();
        } else {
            showAuthOverlay();
        }
    }

    // ===== 手机端：主页（微信式底部导航：消息 / 我的） =====
    function showRoomListView() {
        const area = document.getElementById('login-area');
        area.style.display = 'flex';
        area.classList.add('show-room-view');
        document.getElementById('chat-container').style.display = 'none';
        const user = getLoggedInUser() || localStorage.getItem('chat_logged_user') || '';
        const nameEl = document.getElementById('mrv-username');
        const avaEl = document.getElementById('mrv-avatar');
        if (nameEl) nameEl.textContent = user || '';
        if (avaEl) {
            avaEl.textContent = user ? String(user).slice(0, 1).toUpperCase() : '·';
            avaEl.style.background = hashGradient(user || '');
        }
        if (user) fetchAndApplyUserAvatars([user]); // 有自定义头像则替换首字母
        window.switchMrvTab('msgs'); // 每次回到主页默认停在"消息"tab
        renderMobileRoomList();
    }

    window.switchMrvTab = function(tab) {
        const isMsgs = tab !== 'me';
        document.getElementById('mrv-page-msgs').style.display = isMsgs ? 'flex' : 'none';
        document.getElementById('mrv-page-me').style.display = isMsgs ? 'none' : 'flex';
        document.getElementById('mrv-tab-msgs').classList.toggle('active', isMsgs);
        document.getElementById('mrv-tab-me').classList.toggle('active', !isMsgs);
    };

    window.toggleMrvAdd = function() {
        const row = document.getElementById('mrv-add-row');
        if (!row) return;
        row.style.display = row.style.display === 'none' ? 'flex' : 'none';
        if (row.style.display === 'flex') document.getElementById('mrv-room-input').focus();
    };

    /** 微信式消息预览文案：媒体消息显示类型标记 */
    function mrvPreviewText(m) {
        let body = String(m.content || '');
        if (!body && m.media_type) body = m.media_type === 'image' ? '[图片]' : (m.media_type === 'audio' ? '[语音]' : '[文件]');
        // 房间列表预览只保留一行：过长直接截断，避免撑爆侧栏
        if (body.length > 50) body = body.slice(0, 50) + '…';
        return body || '';
    }

    /** 微信式时间戳：今天显示 HH:MM，昨天显示"昨天"，今年显示 M/D，更早显示 Y/M/D（固定北京时间） */
    function mrvFmtTime(ts) {
        const p = bjParts(ts);
        if (!p) return '';
        const nowP = bjParts(Date.now());
        const hm = `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`;
        const yP = bjParts(Date.now() - 24 * 60 * 60 * 1000);
        if (p.y === nowP.y && p.mo === nowP.mo && p.da === nowP.da) return hm;
        if (p.y === yP.y && p.mo === yP.mo && p.da === yP.da) return '昨天';
        if (p.y === nowP.y) return `${p.mo}/${p.da}`;
        return `${p.y}/${p.mo}/${p.da}`;
    }

    /** 手机端房间行渲染（3.7.19 抽成独立函数，缓存快照与网络结果共用一份画法）
     *  3.7.59：从 innerHTML 全量重绘改成 keyed diff（按 room_code 复用节点）。
     *  旧实现每 15 秒静默刷新 / 后台预览补齐都会整列 innerHTML 替换——
     *  鼠标悬停时列表被整体换掉，hover 高亮丢失、卡片背景过渡重播，
     *  用户看到的就是"悬停时房间变白/闪没了"。现在只更新变化的节点。 */
    function paintMobileRoomRows(listEl, codes, nameMap, joinedAt, latest) {
        // 排序：有消息的按最新消息时间倒序；没消息的按加入时间倒序排在后面
        const sorted = (codes || []).slice().sort((a, b) => {
            const ta = latest[a] ? new Date(latest[a].created_at).getTime() : 0;
            const tb = latest[b] ? new Date(latest[b].created_at).getTime() : 0;
            if (ta !== tb) return tb - ta;
            const ja = new Date(joinedAt[a] || 0).getTime();
            const jb = new Date(joinedAt[b] || 0).getTime();
            if (ja !== jb) return jb - ja;
            // 兜底键：时间完全相同也永远同一顺序，避免列表无新消息时上下跳。
            return String(a).localeCompare(String(b));
        });
        const items = sorted.map(c => {
            const m = latest[c];
            const displayName = roomDisplayName(c, nameMap[c]);
            const preview = m ? `${m.sender}: ${mrvPreviewText(m)}` : `房间 ${displayName}`;
            return {
                code: c,
                name: displayName,
                preview,
                time: m ? mrvFmtTime(m.created_at) : '',
                active: c === currentRoomCode
            };
        });
        // 内容签名：显示结果没变就一个节点都不碰
        const sig = items.map(it => `${it.code}|${it.active ? 1 : 0}|${it.name}|${it.preview}|${it.time}`).join('\u00a7');
        if (listEl.dataset.sig === sig && listEl.querySelector('.mrv-item')) return;
        listEl.dataset.sig = sig;

        // 1) 删掉不该出现的节点（旧格式的空态/加载态残留一并清掉）
        const wanted = new Set(items.map(it => it.code));
        Array.from(listEl.children).forEach(el => {
            if (!el.classList || !el.classList.contains('mrv-item') || !wanted.has(el.dataset.code)) el.remove();
        });
        // 2) 按目标顺序就地复用 / 补建
        const liveMap = new Map();
        Array.from(listEl.children).forEach(el => { if (el.dataset && el.dataset.code) liveMap.set(el.dataset.code, el); });
        let orderDirty = false;
        items.forEach((it, idx) => {
            let el = liveMap.get(it.code);
            if (!el) {
                el = document.createElement('div');
                el.className = 'mrv-item';
                el.dataset.code = it.code;
                el.addEventListener('click', () => { if (typeof window.mrvEnter === 'function') window.mrvEnter(it.code); });
                el.innerHTML = '<span class="mrv-badge"></span>'
                    + '<span class="mrv-item-text"><b></b><small></small></span>'
                    + '<span class="mrv-item-time"></span>';
                liveMap.set(it.code, el);
            }
            const badge = el.querySelector('.mrv-badge');
            if (badge) {
                const initial = String(it.name || '?').slice(0, 1).toUpperCase();
                if (badge.textContent !== initial) badge.textContent = initial;
                const bg = hashGradient(it.code);
                if (badge.style.background !== bg) badge.style.background = bg;
            }
            const bEl = el.querySelector('.mrv-item-text b');
            const smallEl = el.querySelector('.mrv-item-text small');
            const timeEl = el.querySelector('.mrv-item-time');
            if (bEl && bEl.textContent !== it.name) bEl.textContent = it.name;
            if (smallEl && smallEl.textContent !== it.preview) smallEl.textContent = it.preview;
            if (timeEl) {
                if (timeEl.textContent !== it.time) timeEl.textContent = it.time;
                timeEl.style.display = it.time ? '' : 'none';
            }
            el.classList.toggle('active', it.active);
            // 3) 位置不对才移动。新节点直接插入（不影响别的节点 hover）；
            //    移动已在 DOM 的节点会 detach→reattach，悬停期间冻结，离开后统一补。
            const ref = listEl.children[idx] || null;
            if (el !== ref) {
                if (!el.isConnected) {
                    listEl.insertBefore(el, ref);
                } else {
                    let hovered = false;
                    try { hovered = listEl.matches(':hover'); } catch (e) { hovered = false; }
                    if (hovered) {
                        orderDirty = true;
                        if (!listEl.dataset.hoverFrozen) {
                            listEl.dataset.hoverFrozen = '1';
                            listEl.addEventListener('mouseleave', () => {
                                delete listEl.dataset.hoverFrozen;
                                // 用最新数据重排：renderMobileRoomList 自己拿数据，闭包参数可能已过期
                                if (typeof renderMobileRoomList === 'function') renderMobileRoomList();
                            }, { once: true });
                        }
                        return;
                    }
                    listEl.insertBefore(el, ref);
                }
            }
        });
        if (orderDirty) listEl.dataset.sig = '';   // 顺序没摆正，签名作废，离开后强制重排
        listEl.dataset.ready = '1';
    }

    // 3.7.32：列表渲染加互斥锁。下拉刷新 + 15 秒定时刷新 + 进房刷新可能同时触发，
    // 两次绘制叠加就会出现「旧格式和新格式一起闪」。同一时刻只允许一次，后来的合并成一次补跑。
    let mobileListBusy = false;
    let mobileListPending = false;
    // 手动下拉刷新时置 true：跳过「先画缓存、再画网络」的两段绘制，只提交一次，彻底消掉旧/新格式同屏闪
    let mobileForceFresh = false;
    /** 手机端房间列表：微信式 —— 最新一条消息预览 + 时间，按最新消息时间倒序 */
    async function renderMobileRoomList() {
        if (mobileListBusy) { mobileListPending = true; return; }
        mobileListBusy = true;
        try {
            await renderMobileRoomListCore();
        } finally {
            mobileListBusy = false;
            if (mobileListPending) {
                mobileListPending = false;
                setTimeout(() => { renderMobileRoomList(); }, 0);
            }
        }
    }
    async function renderMobileRoomListCore() {
        const listEl = document.getElementById('mrv-list');
        if (!listEl) return;
        const user = getLoggedInUser();
        if (!user || !supabaseClient) return;
        // 3.7.19：先用本地快照画出列表（手机冷启动/弱网不再空等），随后网络刷新覆盖
        if (!listEl.dataset.ready) {
            const snap = await localCacheGet(LOCAL_CACHE_ROOMS, 'm:' + user);
            if (snap && Array.isArray(snap.codes) && snap.codes.length) {
                paintMobileRoomRows(listEl, snap.codes, snap.nameMap || {}, snap.joinedAt || {}, snap.latest || {});
            }
        }
        if (!listEl.dataset.ready) listEl.innerHTML = '<div class="mrv-empty">加载中…</div>';
        try {
            const { data, error } = await supabaseClient
                .from('room_members')
                .select('room_code,created_at')
                .eq('user_name', user)
                .order('created_at', { ascending: false });
            if (error) throw error;
            const joined = data || [];
            const codes = await existingRoomCodes(joined.map(r => r.room_code));
            if (!codes.length) {
                listEl.innerHTML = '<div class="mrv-empty">还没有房间<br>在下方输入房间代码加入或创建</div>';
                listEl.dataset.ready = '1';
                return;
            }
            const nameMap = {};
            try {
                const roomsRes = await supabaseClient.from('rooms').select('room_code,room_name').in('room_code', codes);
                (roomsRes.data || []).forEach(r => { if (r.room_name) nameMap[r.room_code] = r.room_name; });
            } catch (e) { /* rooms 表不可用时忽略 */ }
            // 【先渲染，后补预览】和桌面侧栏同一个病根：N 个房间 = N 个并发查最新消息，
            // .catch() 挡不住"请求挂起"，任一个不返回就永远停在上面那句"加载中…"，
            // 用户看到的就是"房间列表出不来、只能待在一个房间"。
            const joinedAt = {};
            joined.forEach(r => { if (!(r.room_code in joinedAt)) joinedAt[r.room_code] = r.created_at; });

            const paintMobileList = (latestMap) => paintMobileRoomRows(listEl, codes, nameMap, joinedAt, latestMap);

            // 首屏用上一次已知的最新消息排序；首次进入则最多等 1.5 秒，避免"先旧顺序再重排"闪一下
            const latest = Object.assign({}, mobileLatestCache);
            if (!mobileForceFresh) {
                if (!Object.keys(latest).length) {
                    await Promise.all(codes.map(c => Promise.race([
                        latestMessageOf(c)
                            .then(m => { if (m) latest[c] = m; })
                            .catch(() => {}),
                        new Promise(resolve => setTimeout(resolve, 1500))
                    ])));
                }
                paintMobileList(latest);
            }
            // 后台刷新：只有真来了新消息才重绘
            const fresh = {};
            await Promise.all(codes.map(c => Promise.race([
                latestMessageOf(c)
                    .then(m => { if (m) fresh[c] = m; })
                    .catch(() => {}),
                new Promise(resolve => setTimeout(resolve, 3000))
            ])));
            const changed = Object.keys(fresh).some(c => {
                const old = latest[c];
                return !old || new Date(fresh[c].created_at).getTime() !== new Date(old.created_at).getTime();
            });
            mobileLatestCache = Object.assign({}, fresh);
            // 3.7.19：落本地快照，下次冷启动先用它画
            localCacheSet(LOCAL_CACHE_ROOMS, 'm:' + user, { codes, nameMap, joinedAt, latest: mobileLatestCache, savedAt: Date.now() });
            if (changed || mobileForceFresh) paintMobileList(fresh);
        } catch (e) {
            console.warn('手机房间列表加载失败:', e);
            if (!listEl.dataset.ready) listEl.innerHTML = '<div class="mrv-empty">加载失败，请下拉刷新重试</div>';
        }
    }

    // 主页可见时每 15 秒静默刷新列表（微信式：停在消息页也能看到新消息预览）
    setInterval(() => {
        if (document.hidden) return;
        const area = document.getElementById('login-area');
        if (area && area.style.display !== 'none' && area.classList.contains('show-room-view') && getLoggedInUser()) {
            renderMobileRoomList();
        }
    }, 15000);

    // ===== 手机消息页：下拉刷新（3.7.32 改成占位条，列表整体下移）=====
    (function initMobilePullToRefresh() {
        const page = document.getElementById('mrv-page-msgs');
        if (!page) return;
        const listEl = document.getElementById('mrv-list');
        const ptr = document.createElement('div');
        ptr.className = 'mrv-ptr';
        ptr.innerHTML = '<span class="mrv-ptr-spin"></span><span class="mrv-ptr-text">下拉刷新</span>';
        // 放在列表上方、参与正常布局：拉动时占位条撑开，列表跟着下移，文字不再被裁一半
        if (listEl) page.insertBefore(ptr, listEl); else page.appendChild(ptr);
        const textEl = ptr.querySelector('.mrv-ptr-text');
        let startY = 0;
        let pulling = false;
        let refreshing = false;
        let delta = 0;
        const setHeight = (h) => { ptr.style.height = Math.max(0, h) + 'px'; };
        page.addEventListener('touchstart', (e) => {
            if (refreshing || e.touches.length !== 1 || page.scrollTop > 0) return;
            startY = e.touches[0].clientY;
            pulling = true;
            delta = 0;
        }, { passive: true });
        page.addEventListener('touchmove', (e) => {
            if (!pulling || refreshing) return;
            const move = e.touches[0].clientY - startY;
            if (move <= 0 || page.scrollTop > 0) {
                pulling = false;
                delta = 0;
                page.classList.remove('pulling');
                setHeight(0);
                return;
            }
            delta = Math.min(move * 0.55, 72);
            page.classList.add('pulling');
            setHeight(delta);
            textEl.textContent = delta > 52 ? '松开刷新' : '下拉刷新';
            if (move > 12 && e.cancelable) e.preventDefault();
        }, { passive: false });
        const finish = () => {
            if (!pulling) return;
            pulling = false;
            page.classList.remove('pulling');
            if (delta > 52 && getLoggedInUser()) {
                refreshing = true;
                page.classList.add('refreshing');
                textEl.textContent = '正在刷新…';
                setHeight(44);
                mobileForceFresh = true;
                Promise.resolve(renderMobileRoomList()).catch(() => {}).finally(() => {
                    mobileForceFresh = false;
                    setTimeout(() => {
                        refreshing = false;
                        page.classList.remove('refreshing');
                        setHeight(0);
                        textEl.textContent = '下拉刷新';
                    }, 400);
                });
            } else {
                setHeight(0);
            }
            delta = 0;
        };
        page.addEventListener('touchend', finish);
        page.addEventListener('touchcancel', finish);
    })();

    window.mrvEnter = function(code) {
        code = String(code || '').trim();
        if (!code) return;
        window.joinRoom(code); // 直接进入，不再先露出旧登录页
    };

    window.mrvJoin = function() {
        const v = document.getElementById('mrv-room-input').value.trim();
        if (!v) return showToast('请输入房间代码', 'error');
        document.getElementById('mrv-room-input').value = '';
        window.mrvEnter(v);
    };

    window.onload = async () => {
        document.addEventListener('touchstart', function(){}, {passive: true});
        document.addEventListener('gesturestart', function(e) { e.preventDefault(); });
        document.addEventListener('gesturechange', function(e) { e.preventDefault(); });
        document.addEventListener('gestureend', function(e) { e.preventDefault(); });
        window.appEnhanceUi && window.appEnhanceUi();
        
        const setVH = () => {
            const vh = window.innerHeight * 0.01;
            document.documentElement.style.setProperty('--vh', `${vh}px`);
        };
        setVH();
        window.addEventListener('resize', setVH);
        window.addEventListener('orientationchange', () => setTimeout(setVH, 100));

        // 窗口跨过电脑/手机布局阈值（1024px）时，同步侧栏显示与数据
        let lastDesktopLayout = isDesktopLayout();
        window.addEventListener('resize', () => {
            const nowDesktop = isDesktopLayout();
            if (nowDesktop === lastDesktopLayout) return;
            lastDesktopLayout = nowDesktop;
            const chatVisible = document.getElementById('chat-container').style.display !== 'none';
            if (chatVisible && currentRoomCode) {
                document.body.classList.toggle('in-chat-desktop', nowDesktop);
                if (nowDesktop) renderRoomSidebar();
            }
        });
        
        const urlParams = new URLSearchParams(window.location.search);
        const roomFromUrl = urlParams.get('room');
        if (roomFromUrl) {
            pendingUrlRoom = String(roomFromUrl).trim();
            if (window.history && window.history.replaceState) {
                window.history.replaceState({}, '', window.location.pathname);
            }
        }

        if (window.visualViewport) {
            // 键盘弹起时把 body 锁到 visualViewport 上（高度 + offsetTop），输入行随容器贴在键盘上沿。
            // 不再对 #chat-container 做 translateY：整页上移正是「输入框被挡住 / 整行能拖动」的根因。
            const resetKeyboardLayout = () => {
                document.body.style.height = '';
                document.body.style.top = '';
                document.body.classList.remove('kb-open');
                const chatContainer = document.getElementById('chat-container');
                if (chatContainer) chatContainer.style.height = '';
            };
            const fixIOSKeyboard = () => {
                const vv = window.visualViewport;
                const chatBox = document.getElementById('chat-box');
                const chatContainer = document.getElementById('chat-container');
                const mobileWidth = window.matchMedia('(max-width: 900px)').matches;
                const kbOffset = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
                // 布局变化（键盘弹起/输入框长高）前先记住"用户是不是贴在底部"，
                // 是的话布局完成后再贴回去 —— 否则最新那条会被输入框盖住看不见。
                const wasAtBottom = !chatBox || (chatBox.scrollHeight - chatBox.scrollTop - chatBox.clientHeight) <= 120;
                if (mobileWidth && kbOffset > 8) {
                    document.body.style.height = vv.height + 'px';
                    document.body.style.top = vv.offsetTop + 'px';
                    document.body.classList.add('kb-open');
                    if (chatContainer) chatContainer.style.height = vv.height + 'px';
                } else {
                    resetKeyboardLayout();
                }
                if (wasAtBottom && chatBox) {
                    const stick = () => { chatBox.scrollTop = chatBox.scrollHeight; };
                    requestAnimationFrame(stick);
                    setTimeout(stick, 120);
                }
            };
            window.visualViewport.addEventListener('resize', fixIOSKeyboard);
            window.visualViewport.addEventListener('scroll', fixIOSKeyboard);
            // 兜底：输入框失焦（键盘收起）/横竖屏切换时无条件复位，避免残留错误高度（chatgpt 挑刺点 #1732）。
            const keyboardInput = document.getElementById('message-input');
            if (keyboardInput) {
                keyboardInput.addEventListener('blur', () => setTimeout(resetKeyboardLayout, 150));
            }
            window.addEventListener('orientationchange', () => setTimeout(resetKeyboardLayout, 300));
        }

        const voiceButton = document.getElementById('voice-btn');
        const messageInput = document.getElementById('message-input');
        const isMobileDevice = () => isRealMobileDevice() || (window.matchMedia('(max-width: 600px)').matches && /Android|iPhone|iPad|iPod|Mobile|Windows Phone/i.test(navigator.userAgent || ''));
        voiceButton.addEventListener('click', (event) => {
            event.preventDefault();
            if (isMobileDevice()) {
                mobileVoiceMode = !mobileVoiceMode;
                voiceButton.classList.toggle('voice-mode', mobileVoiceMode);
                messageInput.placeholder = mobileVoiceMode ? '长按此处录音，松开发送' : '输入消息并按回车...';
                return;
            }
            if (mediaRecorder) stopVoiceRecording();
            else startVoiceRecording({ pointerId: null, inputSource: 'desktop' });
        });
        messageInput.addEventListener('pointerdown', (event) => {
            if (!mobileVoiceMode || !isMobileDevice()) return;
            event.preventDefault();
            startVoiceRecording({ pointerId: event.pointerId, inputSource: 'mobile-input' });
        });
        messageInput.addEventListener('pointerup', stopVoiceRecording);
        messageInput.addEventListener('pointercancel', stopVoiceRecording);
        messageInput.addEventListener('pointermove', (event) => {
            if (mediaRecorder && recordingPointerId === event.pointerId) {
                recordingCancelled = event.clientY < messageInput.getBoundingClientRect().top - 70;
            }
        });

        // ===== 账号系统：已登录则恢复账号，未登录显示登录/注册层 =====
        const loggedUser = getLoggedInUser();
        if (loggedUser) {
            mySender = loggedUser;
            insertLoginLog('auto');
        } else {
            showAuthOverlay();
        }

        const savedToken = localStorage.getItem('chat_auth_token');
        const savedRoom = localStorage.getItem('chat_last_room');
        const expiry = localStorage.getItem('chat_auth_expiry');

        if (loggedUser && savedRoom && expiry) {
            const now = new Date().getTime();
            if (now < parseInt(expiry)) {
                currentRoomCode = savedRoom;
            mySender = loggedUser;
            showRoomLoading();
                setRoomTitle(currentRoomCode);
                await loadHistory(true);
                hideRoomLoading();
                logJoinRoom('auto');
                setTimeout(() => { document.getElementById('message-input').focus(); }, 100);
                ensureRoomExists().catch(e => console.warn('ensureRoomExists failed:', e));
                initRealtime();
                realtimeReady.catch(() => startPolling());
                if (isPollingEnabled) startPolling();
            } else {
                localStorage.removeItem('chat_last_room');
                localStorage.removeItem('chat_auth_expiry');
            }
        }

        if (loggedUser) {
            await loadMyRooms();
            // 链接带入的房间优先；其次电脑端自动进最近房间；否则显示房间列表主页
            if (!currentRoomCode && pendingUrlRoom) {
                const target = pendingUrlRoom;
                pendingUrlRoom = '';
                showRoomLoading();
                await window.joinRoom(target);
            } else if (isDesktopLayout() && !currentRoomCode && myRoomsCache.length) {
                showRoomLoading();
                window.switchToRoom(myRoomsCache[0]);
            } else if (!currentRoomCode) {
                showRoomListView();
            }
        }

        // 登录/注册回车键
        document.getElementById('auth-username').addEventListener('keydown', function(e) {
            if (e.key === 'Enter') { e.preventDefault(); document.getElementById('auth-password').focus(); }
        });
        document.getElementById('auth-password').addEventListener('keydown', function(e) {
            if (e.key === 'Enter') { e.preventDefault(); window.doLogin(); }
        });
        document.getElementById('reg-username').addEventListener('keydown', function(e) {
            if (e.key === 'Enter') { e.preventDefault(); document.getElementById('reg-password').focus(); }
        });
        document.getElementById('reg-password').addEventListener('keydown', function(e) {
            if (e.key === 'Enter') { e.preventDefault(); document.getElementById('reg-password2').focus(); }
        });
        document.getElementById('reg-password2').addEventListener('keydown', function(e) {
            if (e.key === 'Enter') { e.preventDefault(); window.doRegister(); }
        });

        // ===== 图片查看器：缩放 / 平移 =====
        const lightboxState = { scale: 1, x: 0, y: 0, pointers: new Map(), lastDist: 0, dragging: false, lastTap: 0, currentUrl: '' };
        const lightboxEl = () => document.getElementById('image-lightbox');
        const lightboxImgEl = () => document.getElementById('image-lightbox-img');

        function applyLightboxTransform() {
            const img = lightboxImgEl();
            if (!img) return;
            img.style.transform = `translate(${lightboxState.x}px, ${lightboxState.y}px) scale(${lightboxState.scale})`;
            img.classList.toggle('zoomed', lightboxState.scale > 1.02);
        }
        function resetLightboxTransform() {
            lightboxState.scale = 1; lightboxState.x = 0; lightboxState.y = 0;
            lightboxState.pointers.clear(); lightboxState.lastDist = 0; lightboxState.dragging = false;
            applyLightboxTransform();
        }
        function zoomLightboxAt(factor, cx, cy) {
            const img = lightboxImgEl();
            if (!img) return;
            const rect = img.getBoundingClientRect();
            const oldScale = lightboxState.scale;
            const newScale = Math.min(6, Math.max(0.5, oldScale * factor));
            const k = newScale / oldScale;
            // 保持锚点 (cx, cy) 视觉位置不动
            lightboxState.x += (cx - (rect.left + rect.width / 2)) * (1 - k);
            lightboxState.y += (cy - (rect.top + rect.height / 2)) * (1 - k);
            lightboxState.scale = newScale;
            applyLightboxTransform();
        }
        function toggleLightboxZoom(cx, cy) {
            if (lightboxState.scale > 1.02) resetLightboxTransform();
            else zoomLightboxAt(2.5, cx, cy);
        }

        // 从 URL 提取文件名（兜底用时间戳）
        function urlToFileName(url, fallbackName) {
            try {
                const u = new URL(url, window.location.href);
                const base = u.pathname.split('/').pop();
                if (base && /\.[a-zA-Z0-9]{2,5}$/.test(base)) return decodeURIComponent(base);
            } catch (e) { /* ignore */ }
            if (fallbackName) return fallbackName;
            return `image_${Date.now()}.jpg`;
        }

        // 下载单张图片：fetch blob -> a[download]
        async function downloadImage(url, suggestedName) {
            if (!url) return false;
            try {
                const resp = await fetch(url, { mode: 'cors', cache: 'no-cache' });
                if (!resp.ok) throw new Error('HTTP ' + resp.status);
                const blob = await resp.blob();
                const fileName = urlToFileName(url, suggestedName);
                const objectUrl = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = objectUrl;
                a.download = fileName;
                document.body.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(objectUrl), 4000);
                return true;
            } catch (e) {
                console.error('downloadImage 失败:', e);
                // CORS 失败兜底：直接打开链接（浏览器自行决定是否下载）
                try {
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = urlToFileName(url, suggestedName);
                    a.target = '_blank';
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                    return true;
                } catch (e2) {
                    console.error('downloadImage fallback 失败:', e2);
                    return false;
                }
            }
        }

        // 批量下载当前房间所有图片（从 messagesCache 提取）
        async function downloadAllRoomImages() {
            if (!Array.isArray(messagesCache) || messagesCache.length === 0) {
                showToast('当前房间暂无图片可下载', 'info');
                return;
            }
            // 倒序收集图片消息（最新在前），过滤掉已撤回/删除
            const images = messagesCache
                .filter(m => m && m.media_type === 'image' && m.media_url && !m.is_recalled && !m.is_deleted)
                .map(m => ({ url: m.media_url, sender: m.sender || 'user', created_at: m.created_at }))
                .reverse();
            if (images.length === 0) {
                showToast('当前房间暂无图片可下载', 'info');
                return;
            }
            const total = images.length;
            const progressToast = showToast(`批量下载中... 0/${total}（请允许浏览器多次下载）`, 'info', 0);
            const updateProgress = (cur) => {
                if (progressToast) progressToast.innerText = `批量下载中... ${cur}/${total}（请允许浏览器多次下载）`;
            };
            let success = 0;
            let failed = 0;
            for (let i = 0; i < total; i++) {
                updateProgress(i);
                const item = images[i];
                // 给文件名带上序号 + 发送者 + 时间，避免重名
                const ts = item.created_at ? new Date(item.created_at).toISOString().replace(/[:.]/g, '-').slice(0, 19) : Date.now();
                const safeSender = (item.sender || 'user').replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]/g, '_').slice(0, 16);
                const idx = String(i + 1).padStart(3, '0');
                const ok2 = await downloadImage(item.url, `${idx}_${safeSender}_${ts}.jpg`);
                if (ok2) success++; else failed++;
                // 间隔避免浏览器拦截
                if (i < total - 1) await new Promise(r => setTimeout(r, 350));
            }
            if (progressToast) progressToast.remove();
            if (failed === 0) {
                showToast(`已下载 ${success} 张图片`, 'success');
            } else {
                showToast(`下载完成：成功 ${success} 张，失败 ${failed} 张`, 'info', 4000);
            }
        }

        function openImageLightbox(url) {
            const lightbox = lightboxEl();
            const image = lightboxImgEl();
            if (!lightbox || !image || !url) return;
            resetLightboxTransform();
            lightboxState.currentUrl = url;
            image.src = url;
            image.onerror = () => { showToast('图片加载失败', 'error'); closeImageLightbox(); };
            lightbox.classList.add('visible');
            const hint = lightbox.querySelector('.lightbox-hint');
            if (hint) {
                hint.style.opacity = '1';
                clearTimeout(hint._timer);
                hint._timer = setTimeout(() => { hint.style.opacity = '0'; }, 2200);
            }
        }

        function closeImageLightbox(event) {
            if (event && event.target.id === 'image-lightbox-img') return;
            const lightbox = lightboxEl();
            const image = lightboxImgEl();
            if (lightbox) lightbox.classList.remove('visible');
            if (image) { image.removeAttribute('src'); image.onerror = null; }
            resetLightboxTransform();
        }

        // 滚轮缩放（桌面）
        document.addEventListener('wheel', (e) => {
            const lightbox = lightboxEl();
            if (!lightbox || !lightbox.classList.contains('visible')) return;
            e.preventDefault();
            zoomLightboxAt(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX, e.clientY);
        }, { passive: false });

        // 触摸 / 鼠标拖拽 + 双指捏合 + 双击
        (function initLightboxGestures() {
            const getImg = () => lightboxImgEl();
            document.addEventListener('pointerdown', (e) => {
                const lightbox = lightboxEl();
                if (!lightbox || !lightbox.classList.contains('visible') || e.target.id !== 'image-lightbox-img') return;
                lightboxState.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
                if (lightboxState.pointers.size === 1) {
                    lightboxState.dragging = lightboxState.scale > 1.02;
                    if (lightboxState.dragging) { getImg()?.classList.add('dragging'); lightbox.setPointerCapture(e.pointerId); }
                } else if (lightboxState.pointers.size === 2) {
                    const pts = [...lightboxState.pointers.values()];
                    lightboxState.lastDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
                }
            });
            document.addEventListener('pointermove', (e) => {
                const lightbox = lightboxEl();
                if (!lightbox || !lightbox.classList.contains('visible') || !lightboxState.pointers.has(e.pointerId)) return;
                const prev = lightboxState.pointers.get(e.pointerId);
                lightboxState.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
                if (lightboxState.pointers.size === 2) {
                    const pts = [...lightboxState.pointers.values()];
                    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
                    if (lightboxState.lastDist > 0 && dist > 0) {
                        zoomLightboxAt(dist / lightboxState.lastDist, (pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2);
                    }
                    lightboxState.lastDist = dist;
                } else if (lightboxState.dragging) {
                    lightboxState.x += e.clientX - prev.x;
                    lightboxState.y += e.clientY - prev.y;
                    applyLightboxTransform();
                }
            });
            const endPointer = (e) => {
                const lightbox = lightboxEl();
                const wasSingle = lightboxState.pointers.size === 1;
                lightboxState.pointers.delete(e.pointerId);
                lightboxState.lastDist = 0;
                lightboxState.dragging = false;
                getImg()?.classList.remove('dragging');
                // 单指快速点按 → 双击检测
                if (wasSingle && lightbox && lightbox.classList.contains('visible')) {
                    const now = Date.now();
                    if (now - lightboxState.lastTap < 300) {
                        toggleLightboxZoom(e.clientX, e.clientY);
                        lightboxState.lastTap = 0;
                    } else {
                        lightboxState.lastTap = now;
                    }
                }
            };
            document.addEventListener('pointerup', endPointer);
            document.addEventListener('pointercancel', endPointer);
        })();

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                const roomNameModal = document.getElementById('room-name-modal');
                if (roomNameModal && roomNameModal.style.display === 'flex') {
                    roomNameModal.style.display = 'none';
                    return;
                }
                const lightbox = document.getElementById('image-lightbox');
                if (lightbox && lightbox.classList.contains('visible')) {
                    closeImageLightbox();
                    return;
                }
                const searchModal = document.getElementById('search-modal');
                if (searchModal && searchModal.style.display === 'flex') {
                    closeSearchModal();
                    return;
                }
                const settingsModal = document.getElementById('settings-modal');
                if (settingsModal && settingsModal.style.display === 'flex') {
                    settingsModal.style.display = 'none';
                    return;
                }
                const emojiPanel = document.getElementById('emoji-panel');
                if (emojiPanel && emojiPanel.classList.contains('visible')) {
                    emojiPanel.classList.remove('visible');
                    return;
                }
                if (replyData) {
                    cancelReply();
                    return;
                }
                hideContextMenu();
            }
            if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
                e.preventDefault();
                searchMessages();
            }
        });
        window.openImageLightbox = openImageLightbox;
        window.closeImageLightbox = closeImageLightbox;
        window.downloadCurrentLightboxImage = async function(event) {
            if (event) { event.stopPropagation(); }
            const url = lightboxState.currentUrl;
            if (!url) { showToast('没有可下载的图片', 'info'); return; }
            const btn = document.getElementById('lightbox-download-btn');
            if (btn) { btn.style.opacity = '0.5'; btn.style.pointerEvents = 'none'; }
            const ok = await downloadImage(url);
            if (btn) { btn.style.opacity = ''; btn.style.pointerEvents = ''; }
            showToast(ok ? '图片已开始下载' : '下载失败，可能是跨域限制', ok ? 'success' : 'error');
        };
        window.downloadAllRoomImages = async function(event) {
            if (event) { event.stopPropagation(); }
            await downloadAllRoomImages();
        };
        // 绑定 lightbox 内按钮事件（关闭按钮用类选择器，避开 download 按钮）
        (function bindLightboxButtons() {
            const dl = document.getElementById('lightbox-download-btn');
            const dlAll = document.getElementById('lightbox-download-all-btn');
            const close = document.querySelector('#image-lightbox .lightbox-close-btn');
            if (dl) dl.addEventListener('click', (e) => { e.stopPropagation(); window.downloadCurrentLightboxImage(); });
            if (dlAll) dlAll.addEventListener('click', (e) => { e.stopPropagation(); window.downloadAllRoomImages(); });
            if (close) close.addEventListener('click', (e) => { e.stopPropagation(); closeImageLightbox(); });
        })();

        // 清理旧版本残留的自定义背景数据
        try {
            for (let i = localStorage.length - 1; i >= 0; i--) {
                const k = localStorage.key(i);
                if (k && k.startsWith('chat_bg_url')) localStorage.removeItem(k);
            }
        } catch (e) { /* ignore */ }

        // ===== 主题初始化：A(黑白玻璃,默认) / B(蓝紫玻璃) =====
        const savedStyle = localStorage.getItem('chat_theme_style');
        document.documentElement.dataset.theme = (savedStyle === 'b') ? 'b' : 'a';
        // 深色模式已移除：强制浅色并清理旧开关残留
        localStorage.removeItem('chat_theme_mode');
        document.documentElement.dataset.mode = 'light';

        const savedColor = localStorage.getItem('chat_theme_color');
        if (savedColor) {
            document.documentElement.style.setProperty('--bubble-color', savedColor);
            document.documentElement.style.setProperty('--bubble-bg', savedColor);
            const sel = document.getElementById('color-selector');
            if (sel) sel.value = savedColor;
        }

        isSpeedMode = localStorage.getItem('chat_speed_mode') === '1';
        const speedToggle = document.getElementById('speed-mode-toggle');
        if (speedToggle) speedToggle.checked = isSpeedMode;

        isPollingEnabled = localStorage.getItem('chat_polling_enabled') === '1';
        const pollingToggle = document.getElementById('polling-toggle');
        if (pollingToggle) pollingToggle.checked = isPollingEnabled;

        window.addEventListener('online', () => {
            if (roomSubscription && !presenceActive) setPresenceActive(true);
        });
        window.addEventListener('offline', () => {
            if (roomSubscription && presenceActive) setPresenceActive(false);
        });
    };

    function endContinuation() {
        if (continuationPolling) {
            clearInterval(continuationPolling);
            continuationPolling = null;
        }
        if (continuationWarningTimer) {
            clearTimeout(continuationWarningTimer);
            continuationWarningTimer = null;
        }
        const token = continuationToken;
        continuationToken = null;
        continuationCursor = 0;
        continuationOldestCursor = 0;
        continuationPhrase = null;
        continuationCryptoKey = null;
        if (token) {
            insertLoginLog('hidden_room_exit', currentRoomCode);
            callServerAction(null, 'session-close', { continuation: token })
                .catch(error => console.warn('Continuation cleanup failed:', error));
        }
        ['voice-btn', 'add-btn', 'settings-btn', 'online-count'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.style.display = '';
        });
        const restoreInput = document.getElementById('message-input');
        if (restoreInput) restoreInput.placeholder = '输入消息并按回车...';
        document.body.classList.remove('in-hidden-room');
    }

    function startContinuation(token) {
        // 保存刚派生的加密密钥（endContinuation 会清空它）
        const savedKey = continuationCryptoKey;
        const savedPhrase = continuationPhrase;
        if (roomSubscription) {
            roomSubscription.unsubscribe();
            roomSubscription = null;
        }
        stopPolling(true);
        if (selectionMode) clearSelectionMode();
        presenceActive = false;
        endContinuation();
        continuationCryptoKey = savedKey;
        continuationPhrase = savedPhrase;
        continuationToken = token;
        isFetchingHistory = false;
        continuationCursor = 0;
        continuationOldestCursor = 0;
        messagesCache = [];
        oldestLoadedAt = null;
        noMoreHistory = false;
        lastKnownMessageId = null;
        document.getElementById('chat-box').innerHTML = '';
        document.body.classList.add('in-hidden-room');
        insertLoginLog('hidden_room_enter', currentRoomCode);
        // 端到端加密需要 crypto.subtle（仅安全上下文 HTTPS/localhost 可用）
        if (!continuationCryptoKey) {
            showToast('⚠️ 当前环境不支持加密（需 HTTPS），消息将以明文发送', 'error', 8000);
        }
        // 会话说明卡片（仅本地渲染，不入库）
        const hintCard = document.createElement('div');
        hintCard.className = 'msg-wrapper system-msg-wrapper';
        hintCard.innerHTML = `<div class="system-msg-card">
            <b>🔒 独立会话（端到端加密）</b><br>
            · 消息端到端加密，数据库仅存密文<br>
            · 这里与房间消息完全隔离，仅进入者可见<br>
            · 消息保留 2 天，到期自动删除<br>
            · 会话 10 分钟后过期，重新发送暗号可再次进入<br>
            · <b>修改暗号</b>：发送 <b>改暗号 新暗号</b>（改暗号会清空历史消息）
        </div>`;
        document.getElementById('chat-box').appendChild(hintCard);
        const mi = document.getElementById('message-input');
        if (mi) mi.placeholder = '输入消息…发送「改暗号 新暗号」可修改暗号';
        ['voice-btn', 'add-btn', 'settings-btn', 'online-count'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.style.display = 'none';
        });
        const tokenAtStart = continuationToken;
        // 会话剩 2 分钟时弹出预警
        if (continuationWarningTimer) clearTimeout(continuationWarningTimer);
        continuationWarningTimer = setTimeout(() => {
            if (continuationToken === tokenAtStart) {
                showToast('⏰ 会话还有 2 分钟过期，发送暗号可续期', 'info', 8000);
            }
        }, 8 * 60 * 1000);
        loadHistory(true).finally(() => {
            if (continuationToken === tokenAtStart && !continuationPolling) {
                continuationPolling = setInterval(loadContinuationUpdates, 4000);
            }
        });
    }

    async function loadContinuationUpdates() {
        if (!continuationToken) return;
        const token = continuationToken;
        try {
            const result = await callServerAction(null, 'session-updates', {
                continuation: token,
                cursor: continuationCursor
            });
            if (continuationToken !== token) return;
            for (const message of result.messages || []) {
                let displayText = message.content || '';
                if (message.sender !== 'system' && displayText.startsWith('enc:') && continuationCryptoKey) {
                    try {
                        displayText = await decryptText(continuationCryptoKey, displayText);
                    } catch (e) {
                        displayText = '[无法解密的消息]';
                    }
                }
                appendMessageToUI(`c_${message.id}`, message.sender, escapeHtml(displayText), true, message.created_at);
                continuationCursor = Math.max(continuationCursor, Number(message.id) || 0);
            }
            if (result.messages && result.messages.length) {
                document.getElementById('chat-box').scrollTop = document.getElementById('chat-box').scrollHeight;
            }
        } catch (error) {
            if (continuationToken !== token) return;
            console.error('Continuation update failed:', error);
            const room = currentRoomCode;
            endContinuation();
            showToast('当前会话已失效，请重新发送消息', 'error');
            if (room) window.joinRoom(room);
        }
    }

    async function loadContinuationHistory(isInitial) {
        if (!continuationToken || isFetchingHistory) return;
        const token = continuationToken;
        isFetchingHistory = true;
        const chatBox = document.getElementById('chat-box');
        if (isInitial) {
            // 独立会话首次加载：保留提示卡片，不清空
            if (!continuationToken) chatBox.innerHTML = '';
            messagesCache = [];
            continuationCursor = 0;
            continuationOldestCursor = 0;
            noMoreHistory = false;
        }
        try {
            const result = await callServerAction(null, 'session-history', {
                continuation: token,
                cursor: isInitial ? null : continuationOldestCursor
            });
            if (continuationToken !== token) return;
            const messages = result.messages || [];
            if (!messages.length) {
                noMoreHistory = true;
                return;
            }
            const renderMessages = isInitial ? messages : [...messages].reverse();
            for (const message of renderMessages) {
                let displayText = message.content || '';
                // 系统消息不加密；普通消息尝试解密（兼容旧明文）
                if (message.sender !== 'system' && displayText.startsWith('enc:') && continuationCryptoKey) {
                    try {
                        displayText = await decryptText(continuationCryptoKey, displayText);
                    } catch (e) {
                        displayText = '[无法解密的消息]';
                    }
                }
                appendMessageToUI(`c_${message.id}`, message.sender, escapeHtml(displayText), false, message.created_at, null, null, !isInitial);
            }
            continuationOldestCursor = Number(messages[0].id) || continuationOldestCursor;
            continuationCursor = Math.max(continuationCursor, Number(messages[messages.length - 1].id) || 0);
            if (messages.length < PAGE_SIZE) noMoreHistory = true;
            if (isInitial) chatBox.scrollTop = chatBox.scrollHeight;
        } catch (error) {
            if (continuationToken === token) {
                console.error('Continuation history failed:', error);
                const room = currentRoomCode;
                endContinuation();
                showToast('当前会话已失效，请重新发送消息', 'error');
                if (room) window.joinRoom(room);
            }
        } finally {
            isFetchingHistory = false;
        }
    }

    window.joinRoom = async function(codeOverride) {
        endContinuation();
        // 账号系统：昵称强制使用已登录账号，未登录先弹登录层（记住目标房间，登录后自动继续）
        const nameInput = getLoggedInUser();
        const wantedCode = String(codeOverride || pendingUrlRoom || '').trim();
        if (!nameInput) { pendingUrlRoom = wantedCode; showAuthOverlay(); return; }
        const prevRoomCode = currentRoomCode; // 聊天中切换房间失败时用于回退
        currentRoomCode = wantedCode || currentRoomCode;
        pendingUrlRoom = '';

        // 房间代码格式校验：只拦空值和不可见控制字符。
        // 历史缺陷：原正则 /^[a-zA-Z0-9\s\W]+$/ 对中文返回 false（实测"dm_harrzzy__小哈"→false），
        // 导致任何中文房间名（含私信房间 dm_<user>__<人格名>）都被判"格式不正确"直接退回。
        if (!currentRoomCode.trim() || /[\u0000-\u001F\u007F]/.test(currentRoomCode)) {
            currentRoomCode = prevRoomCode;
            return showToast("房间代码格式不正确，请检查后重试。", 'error');
        }

        if (!nameInput || !currentRoomCode) {
            currentRoomCode = prevRoomCode;
            return showToast("请输入名字和房间代码", 'error');
        }

        // 聊天中切换房间失败时留在原房间（不踢回登录页）
        const switchingInChat = !!prevRoomCode && document.getElementById('chat-container').style.display === 'flex';
        // 回退时恢复“自动进入房间”目标为原房间
        const revertToPrev = () => {
            currentRoomCode = prevRoomCode;
            localStorage.setItem('chat_last_room', prevRoomCode);
            if (isDesktopLayout()) renderRoomSidebar();
        };

        localStorage.setItem('chat_auth_token', nameInput);
        mySender = nameInput;

        const expiryTime = new Date().getTime() + (10 * 24 * 60 * 60 * 1000);
        localStorage.setItem('chat_last_room', currentRoomCode);
        localStorage.setItem('chat_auth_expiry', expiryTime.toString());

        try {
            // ====== 进房：已取消「申请 / 审批 / 投票」 ======
            // 3.7.32：先把房间页面切出来（立刻响应点击），成员写入放到后台。
            // 之前 await ensureMembership 挡在前面，弱网点房间要等一两秒才有反应。
            stopJoinWaitWatcher();
            hideApplyScreen();
            document.getElementById('login-area').style.display = 'none';
            showRoomLoading();
            setRoomTitle(currentRoomCode);
            // 3.7.61：切房必须先清空旧房间的消息，否则：
            //   ① 缓存分支的条件（!chatBox.children.length）永不成立 → 本地缓存等于白写，每次都干等网络；
            //   ② 旧房间的消息还挂在界面上，新消息到达前看到的是串房内容。
            if (!continuationToken) {
                const chatBoxEl = document.getElementById('chat-box');
                if (chatBoxEl) chatBoxEl.innerHTML = '';
                messagesCache = [];
                oldestLoadedAt = null;
                noMoreHistory = false;
                isFetchingHistory = false;
            }
            // 3.7.61：成员写入不挡进房（原来 await 在前面，弱网点房间要等一两秒才有反应）。
            // 成员身份只是"能不能进房"的资格校验，房间页面先出来、资格后补。
            ensureMembership(currentRoomCode, mySender).catch(e => console.warn('[members] ensure failed:', e));
            await actuallyEnterRoom(prevRoomCode);
            refreshAiNames(); // 不阻塞进房
        } catch (e) {
            console.error('加入房间检查失败:', e);
            // 聊天中切房失败必须回退到原房间：此时 currentRoomCode 已被改成目标房，
            // 界面却还停在原房间。用户再点回原房间时，switchToRoom 的
            // `code === currentRoomCode` 会误判成"已经在这个房间"直接 return，
            // 于是点哪个房间都没反应 —— 这是"只能待在这一个房间"的成因之一。
            // 首次进房（switchingInChat=false）不回退，保持原行为，避免把界面清空。
            if (switchingInChat) revertToPrev();
            showToast('加入房间检查失败：' + (e.message || ''), 'error');
        }
    };

    /**
     * 「申请加入」：发起申请 → 进入等待页
     */
    window.requestJoinRoom = async function() {
        const name = getLoggedInUser();
        const room = currentRoomCode;
        if (!name || !room) return showToast('请先登录并输入房间代码', 'error');
        try {
            const res = await submitJoinRequest(room, name);
            if (!res.ok) {
                showToast('提交申请失败：' + (res.message || res.reason || '未知错误'), 'error');
                return;
            }
            // 进入等待页
            document.getElementById('login-area').style.display = 'none';
            showApplyScreen();
            const totalMembers = await getRoomMemberCount(room);
            renderWaitingScreen(room, name, res.requestId, 0, totalMembers);
        } catch (e) {
            console.error('申请失败:', e);
            showToast('申请失败：' + (e.message || ''), 'error');
        }
    };

    /** 被拒后重新申请 */
    window.reapplyJoin = async function() {
        const name = getLoggedInUser();
        const room = currentRoomCode;
        if (!name || !room) return showToast('请先登录并输入房间代码', 'error');
        try {
            const res = await submitJoinRequest(room, name);
            if (!res.ok) {
                showToast('重新申请失败：' + (res.message || res.reason || ''), 'error');
                return;
            }
            document.getElementById('login-area').style.display = 'none';
            showApplyScreen();
            const totalMembers = await getRoomMemberCount(room);
            renderWaitingScreen(room, name, res.requestId, 0, totalMembers);
        } catch (e) {
            console.error('重新申请失败:', e);
            showToast('重新申请失败：' + (e.message || ''), 'error');
        }
    };

    async function ensureRoomExists() {
        const { data: room, error } = await supabaseClient
            .from('rooms')
            .select('room_code,room_name')
            .eq('room_code', currentRoomCode)
            .single();

        if (error || !room) {
            const { error: insertError } = await supabaseClient
                .from('rooms')
                .insert([{ room_code: currentRoomCode, room_name: currentRoomCode }]);
            if (insertError && insertError.code !== '23505') throw insertError;
        } else {
            setRoomTitle(roomDisplayName(currentRoomCode, room.room_name));
        }

    }

    // ============================================
    // 房间成员白名单 + 加入审批
    // ============================================

    /** 查询当前房间的成员总数（用于计算投票阈值） */
    async function getRoomMemberCount(roomCode) {
        const { count, error } = await supabaseClient
            .from('room_members')
            .select('user_name', { count: 'exact', head: true })
            .eq('room_code', roomCode);
        if (error) { console.warn('[members] count error:', error); return 0; }
        return count || 0;
    }

    /** 查询用户在某房间的成员身份 */
    async function checkRoomMembership(roomCode, userName) {
        const { data, error } = await supabaseClient
            .from('room_members')
            .select('user_name')
            .eq('room_code', roomCode)
            .eq('user_name', userName)
            .maybeSingle();
        if (error) { console.warn('[members] check error:', error); return false; }
        return !!data;
    }

    /**
     * 确保用户是某房间的成员。
     * 之前所有 upsert 都没检查 error，写失败会静默发生：
     * 用户能进房间但没成员身份 → 房间列表看不到、再次进入被要求申请。
     */
    async function ensureMembership(roomCode, userName) {
        try {
            // 2b-3 收紧批次（2026-11-02）：room_members anon 写策略即将 drop，写自己走服务端
            await callServerAction(null, 'ensure-room-membership', { session: dmSession(), room_code: roomCode });
            return true;
        } catch (e) {
            console.error('[members] ensure failed:', e);
            showToast('成员写入失败：' + (e.message || ''), 'error', 3500);
            return false;
        }
    }

    /** 已是成员时清理残留的 pending 申请，避免被误判为「审核中」 */
    async function cleanupStaleRequests(roomCode, userName) {
        try {
            const { data } = await supabaseClient
                .from('join_requests')
                .select('id')
                .eq('room_code', roomCode)
                .eq('user_name', userName)
                .eq('status', 'pending');
            if (!data || !data.length) return;
            await supabaseClient
                .from('join_requests')
                .update({ status: 'approved', resolved_at: new Date().toISOString() })
                .in('id', data.map(r => r.id));
        } catch (e) { console.warn('[join] 清理残留申请失败:', e); }
    }

    /** 查询某房间某用户的最新加入申请状态（pending 优先，其次按时间倒序） */
    async function getLatestJoinRequest(roomCode, userName) {
        const { data, error } = await supabaseClient
            .from('join_requests')
            .select('id,room_code,user_name,status,created_at,resolved_at')
            .eq('room_code', roomCode)
            .eq('user_name', userName)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();
        if (error) { console.warn('[join] query error:', error); return null; }
        return data;
    }

    /** 查询某条申请的所有投票 */
    async function getJoinVotes(requestId) {
        const { data, error } = await supabaseClient
            .from('join_votes')
            .select('voter,vote,voted_at')
            .eq('request_id', requestId);
        if (error) { console.warn('[votes] query error:', error); return []; }
        return data || [];
    }

    /** 计算审批阈值：需要 approvals > totalMembers / 2 */
    function votesNeeded(totalMembers) {
        return Math.floor(totalMembers / 2) + 1; // > N/2 等价于 ≥ floor(N/2)+1
    }

    /**
     * 完整加入流程：
     * 1) 成员白名单命中 → 'member'
     * 2) 房间在白名单里无任何成员（全新房间）→ 'new_room'（自动添加为第一个成员）
     * 3) 已有 pending 申请 → 'pending'（请求展示 id）
     * 4) 已有 approved 申请（但还没写入 room_members，可能是并发或之前未自动同步）→ 'approved'
     * 5) 否则 → 'none'（需申请）
     */
    /**
     * 拉取 AI 人格名单，用于给消息打 AI 徽章。
     * 表不存在（迁移还没跑）时静默失败，不影响任何既有功能。
     */
    async function refreshAiNames() {
        try {
            const { data, error } = await supabaseClient
                .from('ai_personas')
                .select('name')
                .eq('enabled', true);
            if (error) { console.warn('[ai] 人格名单读取失败:', error.message); return; }
            window.__aiNames = new Set((data || []).map(r => r.name));
            document.querySelectorAll('.msg-wrapper').forEach(w => {
                // 让已有消息重新打标
                const nm = w.querySelector('.sender-name');
                if (nm) nm.remove();
            });
            refreshMessageAvatars();
        } catch (e) { /* 表还没建，忽略 */ }
    }
    window.refreshAiNames = refreshAiNames;

    async function evaluateJoinStatus(roomCode, userName) {
        const isMember = await checkRoomMembership(roomCode, userName);
        if (isMember) {
            // 已是成员：清掉可能残留的 pending 申请，避免 UI 误判为「审核中」
            cleanupStaleRequests(roomCode, userName);
            return { status: 'member' };
        }
        const totalMembers = await getRoomMemberCount(roomCode);
        if (totalMembers === 0) return { status: 'new_room', totalMembers: 0 };
        const req = await getLatestJoinRequest(roomCode, userName);
        if (!req) return { status: 'none', totalMembers };
        const votes = req.status === 'pending' ? await getJoinVotes(req.id) : [];
        const approveCount = votes.filter(v => v.vote === 'approve').length;
        const rejectCount = votes.filter(v => v.vote === 'reject').length;
        return {
            status: req.status,            // pending | approved | rejected
            requestId: req.id,
            totalMembers,
            approveCount,
            rejectCount,
            createdAt: req.created_at
        };
    }

    /** 申请人提交申请 → 走 verify-auth submit-join-request（session 绑定防代投）并发系统消息 */
    async function submitJoinRequest(roomCode, userName) {
        // 防止重复：先查 latest
        const existing = await getLatestJoinRequest(roomCode, userName);
        if (existing && existing.status === 'pending') {
            return { ok: false, reason: 'already_pending', requestId: existing.id };
        }
        // 2b-3 收紧批次：join_requests anon 直插已废，走服务端（requester 服务端绑定 session）
        let requestId = null;
        try {
            const resp = await callServerAction(null, 'submit-join-request', {
                session: dmSession(), room_code: roomCode
            });
            requestId = resp.request_id || null;
            if (resp.existed) {
                const cur = await getLatestJoinRequest(roomCode, userName);
                if (cur && cur.status === 'pending') return { ok: true, requestId: cur.id };
            }
        } catch (e) {
            console.warn('[join] submit error:', e);
            return { ok: false, reason: 'db_error', message: e.message };
        }
        // 系统消息：广播给现有成员（写入 messages 表，所有订阅者都会收到）
        // 2b-2：system 广播走 send-message + system 标志（真人登录态发起，sender=system 服务端定）
        const sysMsg = `🙋 [新用户申请] ${userName} 请求加入本房间，老用户可投票（需超过 1/2 同意）`;
        try {
            await callServerAction(null, 'send-message', {
                session: dmSession(),
                room_code: roomCode,
                content: sysMsg,
                media_type: 'system_join_request:' + requestId,
                system: true
            });
        } catch (e) { console.warn('[join] broadcast message failed:', e); }
        // ====== 触发站外通知（新用户申请加入）======
        try {
            window.triggerExternalNotify('join_request', {
                room_code: roomCode,
                sender: userName,
                request_id: requestId,
            });
        } catch (eJ) { console.warn('[extn] join_request trigger error:', eJ); }
        return { ok: true, requestId: requestId };
    }

    /** 老用户投票：走 verify-auth cast-vote（voter 服务端绑定 session 防代投） */
    async function castJoinVote(requestId, voter, vote) {
        if (vote !== 'approve' && vote !== 'reject') return { ok: false };
        try {
            const resp = await callServerAction(null, 'cast-vote', {
                session: dmSession(), room_code: currentRoomCode, request_id: requestId, vote: vote
            });
            // 投票后立即评估是否够阈值（达标后 evaluate 会调 approve-join 服务端落库）
            await evaluateAndResolveRequest(requestId);
            return { ok: true, counts: resp };
        } catch (e) {
            console.warn('[vote] error:', e);
            return { ok: false, message: e.message };
        }
    }

    /**
     * 评估某条申请：阈值达成则调 verify-auth approve-join（服务端复算票数+落库，防代投）
     */
    async function evaluateAndResolveRequest(requestId) {
        try {
            const { data: req, error: reqErr } = await supabaseClient
                .from('join_requests')
                .select('id,room_code,user_name,status')
                .eq('id', requestId)
                .single();
            if (reqErr || !req) return;
            if (req.status !== 'pending') return;
            const totalMembers = await getRoomMemberCount(req.room_code);
            if (totalMembers === 0) {
                // 极端情况：房间白名单空了（不应该发生），先按 1 算
            }
            const votes = await getJoinVotes(requestId);
            const approveCount = votes.filter(v => v.vote === 'approve').length;
            const needed = votesNeeded(totalMembers);
            if (approveCount >= needed) {
                // 2b-3 收紧批次：approved 标记 + 申请人成员行由服务端一次完成（票数服务端复算）
                try {
                    await callServerAction(null, 'approve-join', {
                        session: dmSession(),
                        room_code: req.room_code,
                        request_id: requestId
                    });
                } catch (eA) {
                    console.warn('[join] approve-join failed:', eA.message || eA);
                    return; // 服务端没落库就不广播，避免假消息
                }
                // 广播系统消息（2b-2：走 send-message + system 标志，不再 anon 直写）
                try {
                    await callServerAction(null, 'send-message', {
                        session: dmSession(),
                        room_code: req.room_code,
                        content: `✅ ${req.user_name} 已通过审批加入房间`,
                        media_type: 'system_join_approved:' + requestId,
                        system: true
                    });
                } catch (e) { console.warn('[join] approval broadcast failed:', e); }
            }
        } catch (e) {
            console.warn('[join] evaluate error:', e);
        }
    }

    /** 显示申请/等待屏幕 */
    function showApplyScreen(contentHtml) {
        const screen = document.getElementById('apply-screen');
        const login = document.getElementById('login-area');
        document.getElementById('apply-card-content').innerHTML = contentHtml;
        screen.style.display = 'flex';
        if (login) login.style.display = 'none';
        document.getElementById('chat-container').style.display = 'none';
    }

    function hideApplyScreen() {
        const screen = document.getElementById('apply-screen');
        screen.style.display = 'none';
    }

    /**
     * 渲染申请等待页（含实时进度）
     * @param roomCode 房间代码
     * @param userName 申请者
     * @param requestId 当前申请 ID
     * @param initialApproveCount 初始已同意票数
     * @param totalMembers 房间总成员数
     */
    function paintWaitingScreen(roomCode, approveCount, memberCount) {
        const need = votesNeeded(memberCount);
        const have = Math.min(approveCount, need);
        const pct = Math.min(100, Math.round(have / need * 100));
        const remaining = Math.max(0, need - approveCount);
        const html = `
            <div class="apply-icon">⏳</div>
            <h3>正在等待房间「${escapeHtml(roomCode)}」的成员审批</h3>
            <p>共 <b>${memberCount}</b> 名现有成员，需要超过 1/2（即 <b>${need}</b> 票）同意才能通过。</p>
            <div class="apply-progress">
                <div class="apply-progress-row">
                    <span>当前进度</span>
                    <span>${approveCount} / ${need}</span>
                </div>
                <div class="apply-bar"><div class="apply-bar-fill" style="width:${pct}%;"></div></div>
                <div class="apply-detail">
                    ${remaining > 0
                        ? '还差 <b>' + remaining + '</b> 票同意'
                        : '🎉 票数已满足，正在进入房间…'}
                </div>
            </div>
            <p style="font-size:12px;color:var(--muted);margin-top:6px;">
                不用刷新页面，审批通过后会自动进入。
            </p>
            <button class="apply-back" onclick="window.cancelJoinWait()">取消申请</button>
        `;
        const content = document.getElementById('apply-card-content');
        if (content) content.innerHTML = html;
    }

    function renderWaitingScreen(roomCode, userName, requestId, initialApproveCount, totalMembers) {
        paintWaitingScreen(roomCode, initialApproveCount, totalMembers);
        // 反代模式（不支持 WebSocket）用轮询替代 Realtime 订阅，保证国内用户审批流程可用
        if (USING_PROXY) {
            startJoinWaitPolling(roomCode, userName, requestId, totalMembers);
            return;
        }
        // 订阅 join_requests 和 join_votes（直连官方地址时走实时）
        if (window.__joinWaitChannel) {
            try { supabaseClient.removeChannel(window.__joinWaitChannel); } catch (e) {}
        }
        const channel = supabaseClient.channel('join_wait_' + requestId)
            .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'join_requests', filter: 'id=eq.' + requestId }, async (payload) => {
                if (payload.new && payload.new.status === 'approved') {
                    // 被批准：写入成员 + 跳转
                    await supabaseClient.from('room_members')
                        .upsert([{ room_code: roomCode, user_name: userName }], { onConflict: 'room_code,user_name' });
                    stopJoinWaitWatcher();
                    hideApplyScreen();
                    showToast('🎉 你已通过审批，欢迎加入房间！', 'success', 3000);
                    actuallyEnterRoom();
                }
            })
            .on('postgres_changes', { event: '*', schema: 'public', table: 'join_votes', filter: 'request_id=eq.' + requestId }, async () => {
                const votes = await getJoinVotes(requestId);
                const approveCount = votes.filter(v => v.vote === 'approve').length;
                const mc = await getRoomMemberCount(roomCode);
                paint(approveCount, mc);
            })
            .subscribe();
        window.__joinWaitChannel = channel;
    }

    function stopJoinWaitPolling() {
        if (window.__joinWaitTimer) {
            clearInterval(window.__joinWaitTimer);
            window.__joinWaitTimer = null;
        }
    }

    function stopJoinWaitWatcher() {
        if (window.__joinWaitChannel) {
            try { supabaseClient.removeChannel(window.__joinWaitChannel); } catch (e) {}
            window.__joinWaitChannel = null;
        }
        stopJoinWaitPolling();
    }

    // 反代模式下替代 Realtime 的审批轮询：每 2.5 秒查一次申请状态与票数
    function startJoinWaitPolling(roomCode, userName, requestId, totalMembers) {
        stopJoinWaitPolling();
        window.__joinWaitTimer = setInterval(async () => {
            try {
                const { data: req } = await supabaseClient
                    .from('join_requests')
                    .select('status')
                    .eq('id', requestId)
                    .single();
                if (req && req.status === 'approved') {
                    await supabaseClient.from('room_members')
                        .upsert([{ room_code: roomCode, user_name: userName }], { onConflict: 'room_code,user_name' });
                    stopJoinWaitPolling();
                    hideApplyScreen();
                    showToast('🎉 你已通过审批，欢迎加入房间！', 'success', 3000);
                    actuallyEnterRoom();
                    return;
                }
                const votes = await getJoinVotes(requestId);
                const approveCount = votes.filter(v => v.vote === 'approve').length;
                const mc = await getRoomMemberCount(roomCode);
                paintWaitingScreen(roomCode, approveCount, mc);
            } catch (e) { console.warn('[join] 轮询失败:', e); }
        }, 2500);
    }

    window.cancelJoinWait = async function() {
        stopJoinWaitWatcher();
        hideApplyScreen();
        backToLoginArea();
        showToast('已取消申请', 'info', 1800);
    };

    /**
     * 渲染一条加入申请卡片（用于聊天内的 system 消息）
     * @param requestId 申请 ID
     * @param requesterName 申请者名字
     * @param currentUserIsMember 当前用户是否是房间成员
     * @param currentVoterVote 当前用户的票（'approve' | 'reject' | null）
     */
    function renderJoinRequestCard(requestId, requesterName, currentUserIsMember, currentVoterVote) {
        const card = document.createElement('div');
        card.className = 'join-request-card';
        card.dataset.joinRequestId = String(requestId);
        card.innerHTML = `
            <div class="jr-head">
                <span class="jr-icon">🙋</span>
                <span>新用户 <b>${escapeHtml(requesterName)}</b> 请求加入本房间</span>
            </div>
            <div class="jr-meta" data-role="meta">老用户可投票，需要超过 1/2 同意</div>
            <div class="jr-progress" data-role="progress-wrap"><div class="jr-progress-bar" data-role="progress-bar" style="width:0%;"></div></div>
            <div class="jr-vote-btns-locked" data-role="locked" style="display:none;">你不是本房间成员，无法投票</div>
            <div class="jr-actions" data-role="actions" style="display:none;">
                <button class="jr-vote-btn jr-approve" data-vote="approve">👍 同意</button>
                <button class="jr-vote-btn jr-reject" data-vote="reject">👎 拒绝</button>
            </div>
        `;
        if (!currentUserIsMember) {
            card.querySelector('[data-role="locked"]').style.display = '';
        } else {
            const actions = card.querySelector('[data-role="actions"]');
            actions.style.display = '';
            const approveBtn = card.querySelector('.jr-approve');
            const rejectBtn = card.querySelector('.jr-reject');
            if (currentVoterVote === 'approve') approveBtn.classList.add('voted');
            if (currentVoterVote === 'reject') rejectBtn.classList.add('voted');
            approveBtn.addEventListener('click', async function() {
                if (approveBtn.disabled) return;
                approveBtn.disabled = true; rejectBtn.disabled = true;
                const res = await castJoinVote(requestId, mySender, 'approve');
                if (res.ok) {
                    approveBtn.classList.add('voted');
                    rejectBtn.classList.remove('voted');
                }
                approveBtn.disabled = false; rejectBtn.disabled = false;
            });
            rejectBtn.addEventListener('click', async function() {
                if (rejectBtn.disabled) return;
                approveBtn.disabled = true; rejectBtn.disabled = true;
                const res = await castJoinVote(requestId, mySender, 'reject');
                if (res.ok) {
                    rejectBtn.classList.add('voted');
                    approveBtn.classList.remove('voted');
                }
                approveBtn.disabled = false; rejectBtn.disabled = false;
            });
        }
        // 立即拉一次最新进度
        refreshJoinRequestCardProgress(card, requestId);
        return card;
    }

    async function refreshJoinRequestCardProgress(card, requestId) {
        try {
            const votes = await getJoinVotes(requestId);
            const approveCount = votes.filter(v => v.vote === 'approve').length;
            const memberCount = await getRoomMemberCount(currentRoomCode);
            const need = votesNeeded(memberCount);
            const pct = Math.min(100, Math.round(approveCount / need * 100));
            const bar = card.querySelector('[data-role="progress-bar"]');
            const meta = card.querySelector('[data-role="meta"]');
            if (bar) bar.style.width = pct + '%';
            if (meta) meta.innerText = `当前进度：${approveCount} / ${need} 票${memberCount > 0 ? `（房间共 ${memberCount} 人）` : ''}`;
        } catch (e) { console.warn('[join] refresh progress failed:', e); }
    }

    /**
     * 真正进入房间（成员审批通过 / 全新房间自动加入时调用）
     */
    async function actuallyEnterRoom(previousRoomCode = '') {
        // 此函数复用 joinRoom 后半段（消息加载 + realtime）
        try {
            // 3.7.61：进房前先声明贴底目标 + 绑定滚动监听（监听是幂等的，只绑一次）
            if (typeof ScrollCtl !== 'undefined') {
                ScrollCtl.bindScroll();
                ScrollCtl.stickToBottom(2500);
            }
            await loadHistory(true);
            hideRoomLoading();
            // 3.7.61：历史铺完后再贴一次底（此时 DOM 高度才最终）
            if (typeof ScrollCtl !== 'undefined') ScrollCtl.stickToBottom(2500);
            if (isDesktopLayout()) renderRoomSidebar(); // 进入房间后刷新左侧栏（高亮当前房间）
            renderAiMembersBar(); // 房间内 AI 成员条（"圆桌"可见形态）
            logJoinRoom('manual');
            setTimeout(() => { document.getElementById('message-input').focus(); }, 100);
            ensureRoomExists().catch(e => console.warn('ensureRoomExists failed:', e));
            // 兜底：只要成功进房就确保成员关系存在，并立刻刷新「我的房间」缓存与列表。
            // 修复：建房后没发消息就退出 → 列表不显示该房间、再次进入被要求申请。
            ensureMembership(currentRoomCode, mySender).then(async (ok) => {
                if (!ok) return;
                await loadMyRooms();
                if (isDesktopLayout()) renderRoomSidebar();
            }).catch(e => console.warn('[members] ensure failed:', e));
            initRealtime();
            realtimeReady.catch(() => startPolling());
            if (isPollingEnabled) startPolling();
        } catch (error) {
            console.error('进入房间失败:', error);
            if (previousRoomCode) {
                currentRoomCode = previousRoomCode;
                localStorage.setItem('chat_last_room', previousRoomCode);
                setRoomTitle(previousRoomCode);
            }
            const keepDesktopShell = isDesktopLayout() && document.getElementById('chat-container').style.display === 'flex';
            hideRoomLoading();
            if (keepDesktopShell) {
                document.body.classList.add('in-chat-desktop');
                renderRoomSidebar();
                showToast('房间消息加载失败，请点击左侧房间重试。', 'error');
            } else {
                backToLoginArea();
            }
            if (!keepDesktopShell) showToast('进入房间失败，请检查网络后重试。', 'error');
        }
    }

    /**
     * 加载历史消息后，把已存在的 pending 申请也渲染为可投票卡片
     */
    async function decorateHistoryJoinRequests() {
        try {
            // 找出本房间所有 pending 申请
            const { data: pendingReqs } = await supabaseClient
                .from('join_requests')
                .select('id,room_code,user_name,status')
                .eq('room_code', currentRoomCode)
                .eq('status', 'pending');
            if (!pendingReqs || pendingReqs.length === 0) {
                window.__joinReqIdsCache = [];
                return;
            }
            window.__joinReqIdsCache = pendingReqs.map(r => r.id);
            // 找出当前用户已投的票
            const reqIds = pendingReqs.map(r => r.id);
            const { data: myVotes } = await supabaseClient
                .from('join_votes')
                .select('request_id,vote')
                .in('request_id', reqIds)
                .eq('voter', mySender);
            const myVoteMap = {};
            (myVotes || []).forEach(v => { myVoteMap[v.request_id] = v.vote; });
            // 在聊天框里查找对应的 system 消息位置；如果找不到就在顶部插入
            const chatBox = document.getElementById('chat-box');
            for (const r of pendingReqs) {
                const card = renderJoinRequestCard(r.id, r.user_name, true, myVoteMap[r.id] || null);
                // 尝试插入到对应的 system message 后面
                const sysMsgs = chatBox.querySelectorAll('.system-message');
                let inserted = false;
                for (const sm of sysMsgs) {
                    if (sm.textContent && sm.textContent.indexOf('[' + r.user_name + ']') !== -1 &&
                        sm.textContent.indexOf('请求加入') !== -1) {
                        sm.insertAdjacentElement('afterend', card);
                        inserted = true;
                        break;
                    }
                }
                if (!inserted) chatBox.appendChild(card);
            }
        } catch (e) { console.warn('[join] decorate history error:', e); }
    }

    /** 首屏按内容量取：recentData 最新在前，累加到 12 条或约 10KB 即停（3.7.19 抽出，缓存/网络共用同一算法） */
    function firstScreenOf(recentData) {
        const firstScreen = [];
        let chars = 0;
        for (const m of recentData) {
            const c = String(m.content || '').length + (m.media_url ? 256 : 0);
            if (firstScreen.length >= FIRST_SCREEN_MSG_MAX) break;
            if (firstScreen.length > 0 && chars + c > FIRST_SCREEN_CHARS_MAX) break;
            firstScreen.push(m);
            chars += c;
        }
        return firstScreen;
    }
    /** 一次画完首屏：传入「最新在前」的列表，返回实际渲染的消息（旧→新） */
    function paintFirstScreen(chatBox, newestFirst) {
        const msgs = newestFirst.slice().reverse();
        chatBox.innerHTML = "";
        const prevChatDisplay = chatBox.style.display;
        chatBox.style.display = 'none';
        const addedIds = new Set();
        msgs.forEach(msg => {
            if (!addedIds.has(String(msg.id))) {
                addedIds.add(String(msg.id));
                appendMessageToUI(msg.id, msg.sender, msg.content, false, msg.created_at, msg.media_url, msg.media_type);
            }
        });
        chatBox.style.display = prevChatDisplay;
        // 3.7.61：统一贴底（图片异步加载完还会再补一次，见 ScrollCtl）
        if (typeof ScrollCtl !== 'undefined') ScrollCtl.stickToBottom(1500);
        else chatBox.scrollTop = chatBox.scrollHeight;
        return msgs;
    }
    function messageListSig(list) { return (list || []).map(m => String(m.id)).join('|'); }

    /**
     * 加载历史记录逻辑
     * @param {boolean} isInitial - 是否为初始加载（如果是，则只显示最新的30条）
     */
    // 3.7.32：给进房历史加载套一层同步条（只对首屏 isInitial 显示，滚动加载更早消息不闪）
    async function loadHistory(isInitial = true) {
        if (isInitial === false) return _loadHistoryRaw(isInitial);
        appSyncStart();
        try {
            return await _loadHistoryRaw(isInitial);
        } finally {
            appSyncEnd();
        }
    }
    async function _loadHistoryRaw(isInitial = true) {
        if (continuationToken) {
            await loadContinuationHistory(isInitial);
            return;
        }
        const roomAtStart = currentRoomCode;
        if (isInitial) {
            // 切换房间：打断上一次未完成的加载，立即清空消息区（旧结果会因下方房间校验被丢弃，避免串台）
            isFetchingHistory = false;
            document.getElementById('chat-box').innerHTML = '';
        }
        if (isFetchingHistory) return;
        isFetchingHistory = true;
        const chatBox = document.getElementById('chat-box');

        try {
            if (isInitial) {
                oldestLoadedAt = null;
                noMoreHistory = false;
                messagesCache = [];
                lastKnownMessageId = null; // 跨房间重置，避免新房间消息被误跳过
                // ===== 3.7.56 消息本地缓存（IndexedDB，web/messages-cache.js）：先铺缓存秒开，网络回来只补差量 =====
                let msgCachePainted = false;
                let msgCachePaintedIds = new Set();
                let msgCacheOldestAt = null;
                try {
                    if (window.MsgCache && typeof window.MsgCache.getRoom === 'function') {
                        const mcAll = await window.MsgCache.getRoom(currentRoomCode);
                        if (continuationToken || currentRoomCode !== roomAtStart) { isFetchingHistory = false; return; }
                        if (Array.isArray(mcAll) && mcAll.length && !chatBox.children.length) {
                            // 首屏最多铺 60 条（可调），剩余留给上拉分页
                            const MSG_CACHE_PAINT_MAX = 60;
                            const paintList = mcAll.slice(-MSG_CACHE_PAINT_MAX);
                            // 逆序插入：最新→最旧逐条 insertAtTop，最终 DOM 顺序 = 旧→新
                            for (let i = paintList.length - 1; i >= 0; i--) {
                                const m = paintList[i];
                                if (!m || m.id == null) continue;
                                msgCachePaintedIds.add(String(m.id));
                                appendMessageToUI(m.id, m.sender, m.content, false, m.created_at, m.media_url, m.media_type, true, true);
                            }
                            msgCachePainted = true;
                            msgCacheOldestAt = paintList.length ? paintList[0].created_at : null;
                            oldestLoadedAt = msgCacheOldestAt;               // 上拉分页从缓存最旧一条继续
                            noMoreHistory = mcAll.length < FIRST_FETCH_LIMIT;
                            if (!isSpeedMode) fetchAndApplyUserAvatars(paintList.map(m => m.sender));
                            // 缓存已铺满界面：立刻收起加载提示，不再等网络（网络回来走 P2 只补差量）
                            requestAnimationFrame(() => hideRoomLoading());
                            // 3.7.61：统一贴底（缓存 60 条 + 图片异步加载）
                            if (typeof ScrollCtl !== 'undefined') ScrollCtl.stickToBottom(1800);
                            else chatBox.scrollTop = chatBox.scrollHeight;
                        }
                    }
                } catch (e) { console.warn('[msgcache] 缓存首屏失败（不影响主流程）:', e && e.message); }

                // 3.7.19：先用本地缓存画首屏（弱网/断网也有内容），网络结果回来再校正
                let cachePaintedSig = '';
                const cachedMsgs = await localCacheGet(LOCAL_CACHE_MSGS, currentRoomCode);
                if (continuationToken || currentRoomCode !== roomAtStart) { isFetchingHistory = false; return; }
                if (!msgCachePainted && Array.isArray(cachedMsgs) && cachedMsgs.length && !chatBox.children.length) {
                    const cachedFirst = firstScreenOf(cachedMsgs.slice().reverse());
                    if (cachedFirst.length) {
                        const painted = paintFirstScreen(chatBox, cachedFirst);
                        cachePaintedSig = messageListSig(cachedFirst);
                        oldestLoadedAt = painted.length ? painted[0].created_at : null;
                        noMoreHistory = cachedMsgs.length < FIRST_FETCH_LIMIT;
                        if (!isSpeedMode) fetchAndApplyUserAvatars(painted.map(m => m.sender));
                        // 3.7.32：本地缓存已经铺满首屏，立刻收起加载提示（网络结果回来再静默校正）
                        requestAnimationFrame(() => hideRoomLoading());
                    }
                }

                let recentData, error;
                if (isDmRoom(currentRoomCode)) {
                    // 私信：anon 直连读不到（阶段 1 封的就是这一步），改走函数代理。
                    // 没凭证就别发请求了：省一次往返，而且能明确告诉用户"是没登录，不是坏了"。
                    if (!dmSession()) {
                        recentData = null;
                        error = new Error('私信需要重新登录后才能查看');
                    } else {
                        try {
                            recentData = await dmHistory(currentRoomCode, { limit: FIRST_FETCH_LIMIT });
                            error = null;
                        } catch (e) {
                            recentData = null;
                            error = e;
                        }
                    }
                } else {
                    const res = await supabaseClient
                        .from('messages')
                        .select('id,room_code,sender,content,media_url,media_type,created_at')
                        .eq('room_code', currentRoomCode)
                        .order('created_at', { ascending: false })
                        .limit(FIRST_FETCH_LIMIT);
                    recentData = res.data;
                    error = res.error;
                }

                // 等待期间用户已切到其他房间：丢弃本次结果，避免旧房间消息渲染进新房
                if (continuationToken || currentRoomCode !== roomAtStart) {
                    isFetchingHistory = false;
                    return;
                }

                if (error) {
                    console.error('[chat] 查询消息失败:', error.message, error.code, error.details);
                    throw error;
                }

                // 首屏拿到历史后，把轮询游标对齐到当前最新一条。
                // 不这么做的话，第一次轮询会因为游标是 0 而把最旧的一批再拉一遍（虽然会被去重挡住，
                // 但白花一次带宽，而且私信那边是要花函数额度的）。
                pollCursorRoom = currentRoomCode;
                pollCursorId = (recentData || []).reduce((m, r) => Math.max(m, Number(r.id) || 0), 0);
                pollFailStreak = 0;
                pollNextAt = 0;

                if (!recentData || recentData.length === 0) {
                    console.warn('[chat] 未查询到任何消息，房间:', currentRoomCode);
                    // 服务端确认没有消息：清掉该房本地缓存，避免下次冷启动还显示已删除的旧消息
                    localCacheSet(LOCAL_CACHE_MSGS, currentRoomCode, []);
                    // 3.7.56：同步清 IndexedDB 消息缓存；若界面是缓存铺的，也清掉再走空态
                    try { if (window.MsgCache) window.MsgCache.saveRoom(currentRoomCode, []); } catch (e) {}
                    if (typeof msgCachePainted !== 'undefined' && msgCachePainted) chatBox.innerHTML = '';
                    if (!chatBox.children.length) {
                        if (isDmRoom(currentRoomCode)) {
                            // 私信的空态单独一套：这里是"确实没消息"，不是掉线
                            renderDmEmptyState(chatBox, 'empty');
                        } else {
                        chatBox.innerHTML = `
                            <div class="welcome-card">
                                <div class="welcome-badge" style="background:${hashGradient(currentRoomCode || 'chat')}">${escapeHtml(String(currentRoomCode || '?').slice(0, 1).toUpperCase())}</div>
                                <h3>欢迎来到房间 ${escapeHtml(currentRoomCode || '')}</h3>
                                <p>这里还一片安静。<br>发送第一条消息，开启你们的话题吧。</p>
                                <div class="welcome-tips">
                                    <span class="welcome-tip">💬 文字</span>
                                    <span class="welcome-tip">🖼️ 图片</span>
                                    <span class="welcome-tip">🎙️ 语音</span>
                                    <span class="welcome-tip">🎮 小游戏</span>
                                </div>
                            </div>`;
                        }
                    }
                    noMoreHistory = true;
                    isFetchingHistory = false;
                    return;
                }

                // 首屏按内容量取：recentData 最新在前（算法见 firstScreenOf）。
                const firstScreen = firstScreenOf(recentData);
                if (cachePaintedSig && messageListSig(firstScreen) === cachePaintedSig) {
                    // 本地缓存与线上首屏完全一致：不重绘，避免"闪一下重画"
                } else if (msgCachePainted) {
                    // 3.7.56 缓存优先：界面已由本地缓存铺好，网络结果按 id 去重后只补差量
                    const seenIds = new Set(msgCachePaintedIds);
                    const boundaryTs = msgCacheOldestAt ? (Date.parse(msgCacheOldestAt) || Infinity) : Infinity;
                    let added = 0;
                    for (let i = firstScreen.length - 1; i >= 0; i--) {   // firstScreen 最新在前 → 倒着补成 旧→新
                        const m = firstScreen[i];
                        if (!m || m.id == null) continue;
                        const key = String(m.id);
                        if (seenIds.has(key)) continue;
                        seenIds.add(key);
                        // 比界面最旧一条还旧（如服务端清过消息）→ 插顶；否则追加到底部
                        const olderThanBoundary = boundaryTs !== Infinity && (Date.parse(m.created_at || '') || 0) < boundaryTs;
                        appendMessageToUI(m.id, m.sender, m.content, false, m.created_at, m.media_url, m.media_type, !!olderThanBoundary, true);
                        added++;
                    }
                    if (added) {
                        // 3.7.61：补差量后统一贴底（图片还没加载完，ScrollCtl 会再补偿）
                        if (typeof ScrollCtl !== 'undefined') ScrollCtl.stickToBottom(1200);
                        else chatBox.scrollTop = chatBox.scrollHeight;
                        if (!isSpeedMode) fetchAndApplyUserAvatars(firstScreen.map(m => m.sender));
                    }
                } else {
                    const msgs = paintFirstScreen(chatBox, firstScreen);
                    oldestLoadedAt = msgs[0].created_at;
                    if (!isSpeedMode) {
                        fetchAndApplyUserAvatars(msgs.map(m => m.sender));
                    }
                }
                // 只有「拉到不足 50 条且全部用上」才说明可能没有更早消息；被内容量截断时一定还有。
                noMoreHistory = recentData.length < FIRST_FETCH_LIMIT && firstScreen.length === recentData.length;
                // 3.7.19：把线上最近消息落本地，下次冷启动/断网直接用
                localCacheSaveMessages(currentRoomCode, recentData);
                // 3.7.56：覆盖写入 IndexedDB 消息缓存（200 条上限，超出丢最旧）
                try { if (window.MsgCache) window.MsgCache.saveRoom(currentRoomCode, recentData); } catch (e) {}
                // ====== 装饰：把已存在的 pending 申请渲染为可投票卡片 ======
                await decorateHistoryJoinRequests();
            } else {
                // 上拉加载：如果已经没有更多则直接返回
                if (noMoreHistory) {
                    isFetchingHistory = false;
                    return;
                }
                if (!oldestLoadedAt) {
                    isFetchingHistory = false;
                    return;
                }

                // 3.7.56（可选优化）：更早的消息先查本地缓存，命中就直接补，不等网络
                try {
                    if (window.MsgCache && typeof window.MsgCache.getRoom === 'function') {
                        const mcAll = await window.MsgCache.getRoom(currentRoomCode);
                        if (continuationToken || currentRoomCode !== roomAtStart) { isFetchingHistory = false; return; }
                        const boundaryTs = Date.parse(oldestLoadedAt || '');
                        const olderCached = (mcAll || []).filter(m =>
                            m && m.created_at && !isNaN(Date.parse(m.created_at)) &&
                            (!isNaN(boundaryTs) && Date.parse(m.created_at) < boundaryTs));
                        if (olderCached.length) {
                            const prevScrollHeight = chatBox.scrollHeight;
                            const prevScrollTop = chatBox.scrollTop;
                            // 缓存升序（旧→新），插顶要按 新→旧 逐条插
                            for (let i = olderCached.length - 1; i >= 0; i--) {
                                const m = olderCached[i];
                                if (chatBox.querySelector(`.msg-wrapper[data-msg-id="${m.id}"]`)) continue;
                                appendMessageToUI(m.id, m.sender, m.content, false, m.created_at, m.media_url, m.media_type, true, true);
                            }
                            oldestLoadedAt = olderCached[0].created_at;
                            const newScrollHeight = chatBox.scrollHeight;
                            chatBox.scrollTop = newScrollHeight - prevScrollHeight + prevScrollTop;
                            if (!isSpeedMode) refreshMessageAvatars();
                            isFetchingHistory = false;
                            return;   // 缓存耗尽后下一次滚动自动落回原网络分页
                        }
                    }
                } catch (e) { /* 缓存失败 → 走原网络分页 */ }

                const prevScrollHeight = chatBox.scrollHeight;
                const prevScrollTop = chatBox.scrollTop;

                let { data: olderData, error } = await supabaseClient
                    .from('messages')
                    .select('id,room_code,sender,content,media_url,media_type,created_at')
                    .eq('room_code', currentRoomCode)
                    .lt('created_at', oldestLoadedAt)
                    .order('created_at', { ascending: false })
                    .limit(PAGE_SIZE);

                if (continuationToken || currentRoomCode !== roomAtStart) return;
                if (error) throw error;
                if (olderData) {
                    if (olderData.length === 0) {
                        noMoreHistory = true;
                        isFetchingHistory = false;
                        return;
                    }

                    const msgs = olderData.reverse();
                    const existingIds = new Set();
                    chatBox.querySelectorAll('.msg-wrapper[data-msg-id]').forEach(el => existingIds.add(el.dataset.msgId));
                    for (let i = msgs.length - 1; i >= 0; i--) {
                        const msg = msgs[i];
                        if (!existingIds.has(String(msg.id))) {
                            appendMessageToUI(msg.id, msg.sender, msg.content, false, msg.created_at, msg.media_url, msg.media_type, true, true);
                        }
                    }
                    refreshMessageAvatars();

                    // 更新最早时间戳
                    oldestLoadedAt = msgs[0].created_at;

                    // 保持滚动位置，使用户看到与之前相同位置的消息
                    const newScrollHeight = chatBox.scrollHeight;
                    chatBox.scrollTop = newScrollHeight - prevScrollHeight + prevScrollTop;

                    if (olderData.length < PAGE_SIZE) noMoreHistory = true;
                    if (!isSpeedMode) {
                        const senders = msgs.map(m => m.sender);
                        fetchAndApplyUserAvatars(senders);
                    }
                }
            }
        } catch (e) {
            console.error("LoadHistory Error:", e);
            const errorBox = document.getElementById('chat-box');
            if (errorBox && !errorBox.children.length) {
                if (isDmRoom(currentRoomCode)) {
                    // 私信失败要分两种：没凭证（点一下重新登录就好）vs 真出错（等）。
                    // 都显示"请检查网络"等于什么都没说。
                    renderDmEmptyState(errorBox, dmSession() ? 'failed' : 'no-session', String((e && e.message) || ''));
                } else {
                    errorBox.innerHTML = '<div style="padding:18px; text-align:center; color:var(--muted); font-size:13px;">历史消息加载失败，请检查网络后重试</div>';
                }
            }
        } finally {
            isFetchingHistory = false;
        }
    }

    // 上拉监听逻辑（防抖）
    const chatBox = document.getElementById('chat-box');
    let scrollDebounceTimer = null;
    chatBox.addEventListener('scroll', () => {
        if (scrollDebounceTimer) return;
        if (chatBox.scrollTop <= 10 && !isFetchingHistory && !noMoreHistory) {
            scrollDebounceTimer = setTimeout(() => {
                scrollDebounceTimer = null;
                loadHistory(false);
            }, 300);
        }
    });

    function initRealtime() {
        if (continuationToken) return;
        // 反代模式（如 Netlify 边缘反代）不支持 WebSocket，
        // 直接走轮询兜底，避免白等 10 秒实时连接超时。
        if (USING_PROXY) {
            console.info('[proxy] 跳过 Realtime，使用轮询模式');
            startPolling();
            return;
        }
        stopPolling();
        if (roomSubscription) roomSubscription.unsubscribe();
        presenceActive = false;
        realtimeReady = new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                console.warn('Realtime 连接超时（10秒），将继续使用轮询');
                if (realtimePolling) return;
                startPolling();
                reject(new Error('实时连接超时'));
            }, 10000);
            realtimeReadyResolve = () => {
                clearTimeout(timeout);
                resolve();
            };
        });
        roomSubscription = supabaseClient.channel(`room_${currentRoomCode}`, {
            config: { presence: { key: `${currentRoomCode}:${mySender}` } }
        })
            .on('presence', { event: 'sync' }, updateOnlineCount)
            .on('broadcast', { event: 'room_name_update' }, (payload) => {
                const data = payload.payload || {};
                if (data.room === currentRoomCode && data.roomName) {
                    setRoomTitle(data.roomName);
                }
            })
            .on('broadcast', { event: 'avatar_update' }, (payload) => {
                if (isSpeedMode) return;
                const av = payload.payload || {};
                if (av.room === currentRoomCode && av.user && av.avatarUrl) {
                    localStorage.setItem(avatarStorageKey(av.user), av.avatarUrl);
                    const safeUser = av.user.replace(/"/g, '\\"');
                    document.querySelectorAll(`.message-avatar[data-sender="${safeUser}"]`).forEach(avatar => {
                        if (avatar.tagName === 'SPAN') {
                            const __img = document.createElement('img');
                            __img.className = 'message-avatar';
                            __img.src = av.avatarUrl;
                            __img.alt = av.user + '的头像';
                            __img.dataset.sender = av.user;
                            avatar.outerHTML = __img.outerHTML;
                        } else {
                            avatar.src = av.avatarUrl;
                        }
                    });
                }
            })
            .on('postgres_changes', {
                event: 'INSERT',
                schema: 'public',
                table: 'messages',
                filter: `room_code=eq.${currentRoomCode}`
            }, (payload) => {
                if (continuationToken) return;
                const existing = document.querySelector(`.msg-wrapper[data-msg-id="${payload.new.id}"]`);
                if (existing) return;
                // 3.7.19：实时新消息同步进本地缓存（断网重开也能看到最近 60 条）
                localCacheSaveMessages(currentRoomCode, [payload.new]);
                // 3.7.56：实时新消息同步进 IndexedDB 消息缓存（放在 sender 判断之前，自己发的消息也会入缓存）
                try { if (window.MsgCache) window.MsgCache.append(currentRoomCode, payload.new); } catch (e) {}
                if (payload.new.sender === mySender) {
                    const existingTemp = findTempMessage(payload.new.content, payload.new.created_at);
                    if (existingTemp && existingTemp.dataset.sending === 'true') {
                        existingTemp.dataset.msgId = String(payload.new.id);
                        existingTemp.dataset.sending = 'false';
                        const idx = messagesCache.findIndex(m => m.id && m.id.startsWith && m.id.startsWith('temp_') && m.sender === mySender);
                        if (idx >= 0) messagesCache[idx].id = payload.new.id;
                        existingTemp.style.opacity = '1';
                        existingTemp.title = '';
                        const statusEl = existingTemp.querySelector('.msg-send-status');
                        if (statusEl) {
                            statusEl.className = 'msg-send-status sent';
                            statusEl.innerText = '已发送';
                            statusEl.onclick = null;
                            setTimeout(() => { if (statusEl.parentNode) statusEl.style.display = 'none'; }, 3000);
                        }
                        return;
                    }
                    if (existingTemp && existingTemp.dataset.sending === 'false') return;
                }
                appendMessageToUI(payload.new.id, payload.new.sender, payload.new.content, true, payload.new.created_at, payload.new.media_url, payload.new.media_type);
            })
            .on('postgres_changes', {
                event: 'UPDATE',
                schema: 'public',
                table: 'rooms',
                filter: `room_code=eq.${currentRoomCode}`
            }, (payload) => {
                const room = payload.new;
                setRoomTitle(room.room_name || currentRoomCode);
            })
            .on('postgres_changes', {
                event: '*',
                schema: 'public',
                table: 'user_profiles',
                filter: `room_code=eq.${currentRoomCode}`
            }, (payload) => {
                if (payload.eventType === 'DELETE') return;
                if (isSpeedMode) return;
                const profile = payload.new;
                if (profile && profile.user_name && profile.avatar_url && profile.user_name !== mySender) {
                    localStorage.setItem(avatarStorageKey(profile.user_name), profile.avatar_url);
                    const safeUser = profile.user_name.replace(/"/g, '\\"');
                    document.querySelectorAll(`.message-avatar[data-sender="${safeUser}"]`).forEach(avatar => {
                        if (avatar.tagName === 'SPAN') {
                            const __img = document.createElement('img');
                            __img.className = 'message-avatar';
                            __img.src = profile.avatar_url;
                            __img.alt = profile.user_name + '的头像';
                            __img.dataset.sender = profile.user_name;
                            avatar.outerHTML = __img.outerHTML;
                        } else {
                            avatar.src = profile.avatar_url;
                        }
                    });
                }
            })
            // ====== 加入申请 / 投票 实时事件 ======
            .on('postgres_changes', {
                event: 'INSERT',
                schema: 'public',
                table: 'join_requests',
                filter: `room_code=eq.${currentRoomCode}`
            }, async (payload) => {
                const r = payload.new;
                if (!r || r.status !== 'pending') return;
                if (r.user_name === mySender) return; // 自己不看自己的请求（已在等待页）
                const card = renderJoinRequestCard(r.id, r.user_name, true, null);
                const chatBox = document.getElementById('chat-box');
                // 紧跟在对应 system message 后
                const sysMsgs = chatBox.querySelectorAll('.system-message');
                let inserted = false;
                for (const sm of sysMsgs) {
                    if (sm.textContent && sm.textContent.indexOf('[' + r.user_name + ']') !== -1 &&
                        sm.textContent.indexOf('请求加入') !== -1) {
                        sm.insertAdjacentElement('afterend', card);
                        inserted = true;
                        break;
                    }
                }
                if (!inserted) {
                    chatBox.appendChild(card);
                }
                chatBox.scrollTop = chatBox.scrollHeight;
            })
            .on('postgres_changes', {
                event: 'UPDATE',
                schema: 'public',
                table: 'join_requests',
                filter: `room_code=eq.${currentRoomCode}`
            }, async (payload) => {
                const r = payload.new;
                if (!r) return;
                // 申请被批准后，刷新卡片样式
                const card = document.querySelector(`.join-request-card[data-join-request-id="${r.id}"]`);
                if (r.status === 'approved') {
                    if (card) {
                        card.classList.add('resolved');
                        card.querySelector('[data-role="actions"]').style.display = 'none';
                        card.querySelector('[data-role="locked"]').style.display = '';
                        card.querySelector('[data-role="locked"]').innerText = '✅ 已批准';
                    }
                } else if (r.status === 'rejected') {
                    if (card) {
                        card.classList.add('resolved');
                        card.querySelector('[data-role="actions"]').style.display = 'none';
                        card.querySelector('[data-role="locked"]').style.display = '';
                        card.querySelector('[data-role="locked"]').innerText = '❌ 已拒绝';
                    }
                }
            })
            .on('postgres_changes', {
                event: '*',
                schema: 'public',
                table: 'join_votes',
                filter: `request_id=in.(${window.__joinReqIdsCache ? window.__joinReqIdsCache.join(',') : '0'})`
            }, async (payload) => {
                // 重新刷新所有相关卡片进度
                const cards = document.querySelectorAll('.join-request-card');
                cards.forEach(card => {
                    const rid = parseInt(card.dataset.joinRequestId, 10);
                    if (rid) refreshJoinRequestCardProgress(card, rid);
                });
            })
            .subscribe(async (status) => {
                if (status === 'SUBSCRIBED') {
                    stopPolling();
                    await setPresenceActive(true);
                    resetPresenceIdleTimer();
                    if (realtimeReadyResolve) realtimeReadyResolve();
                } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
                    console.warn('Realtime 断开，开启轮询兜底');
                    if (!realtimePolling) startPolling();
                    if (realtimeReadyResolve) {
                        try { realtimeReadyResolve(); } catch (e) {}
                    }
                }
            });

    }

    /* 轮询（阶段 2a 一起改的三件事）
     * ① 增量游标：以前每次都 order(created_at desc).limit(5)，切房/断线那几秒的消息会永久漏掉。
     *    改成 gt('id', cursor) 往新取，id 单调不会漏；created_at 有同秒并列，不能当游标。
     * ② 后台标签不轮询：document.visibilityState === 'hidden' 直接跳过。
     * ③ 429 指数退避：连续失败 3 次退到 30 秒，成功一次立刻回常态。
     *    不退避的话，被限流之后照旧死板地轮，会变成 429 风暴，越限越狠。
     * 另外私信（dm_）改走函数代理，间隔放宽到 10 秒省函数额度；公开房仍是 5 秒直连。
     */
    let pollCursorId = 0;
    let pollCursorRoom = '';
    let pollFailStreak = 0;
    let pollNextAt = 0;
    let pollLastAt = 0;

    function resetPollCursor() {
        pollCursorId = 0;
        pollCursorRoom = '';
        pollFailStreak = 0;
        pollNextAt = 0;
    }

    function startPolling() {
        if (continuationToken) return;
        if (realtimePolling) return;
        pollLastAt = 0;
        realtimePolling = setInterval(async () => {
            try {
                if (continuationToken) return;
                const now = Date.now();
                if (now < pollNextAt) return;                                  // 退避中
                if (document.visibilityState === 'hidden') return;             // 后台标签不轮
                const isDm = isDmRoom(currentRoomCode);
                if (isDm && now - pollLastAt < 10000) return;                  // 私信放宽到 10 秒
                pollLastAt = now;

                const roomAtStart = currentRoomCode;
                if (pollCursorRoom !== roomAtStart) { pollCursorId = 0; pollCursorRoom = roomAtStart; }

                let data = null;
                if (isDm) {
                    // 没凭证就别轮了：每 10 秒抛一次错，除了刷控制台没有任何作用，
                    // 还会把失败计数顶上去触发退避。重新登录后 loadHistory 会重走一遍。
                    if (!dmSession()) return;
                    data = await dmHistory(roomAtStart, { limit: 20, since: pollCursorId });
                } else {
                    let q = supabaseClient
                        .from('messages')
                        .select('*')
                        .eq('room_code', roomAtStart)
                        .order('id', { ascending: true })
                        .limit(20);
                    if (pollCursorId > 0) q = q.gt('id', pollCursorId);
                    const res = await q;
                    if (res.error) throw res.error;
                    data = res.data;
                }
                // 走到这里说明这次调用成功了，退避立刻清零
                pollFailStreak = 0;
                pollNextAt = 0;

                // 等待期间已切换房间：丢弃本次结果，避免旧房间消息串台
                if (continuationToken || currentRoomCode !== roomAtStart) return;
                if (data && data.length > 0) {
                    // 私信返回的是倒序（新→旧），公开房现在是正序，统一成"从旧到新"再渲染
                    if (isDm) data = data.slice().reverse();
                    for (const msg of data) {
                        if (Number(msg.id) > pollCursorId) pollCursorId = Number(msg.id);
                        const existing = document.querySelector(`.msg-wrapper[data-msg-id="${msg.id}"]`);
                        if (existing && (msg.is_recalled || msg.content === '[已撤回]')) {
                            const contentEl = existing.querySelector('.msg-content');
                            if (contentEl) {
                                contentEl.innerHTML = '<span style="opacity:0.5;font-style:italic;">此消息已被撤回</span>';
                            }
                            existing.querySelector('.msg-send-status')?.remove();
                            existing.querySelector('.msg-actions')?.remove();
                            continue;
                        }
                        if (existing) continue;
                        if (lastKnownMessageId && String(msg.id) === String(lastKnownMessageId)) continue;
                        if (msg.sender === mySender) {
                            const existingTemp = findTempMessage(msg.content, msg.created_at);
                            if (existingTemp) {
                                if (existingTemp.dataset.sending === 'true') {
                                    existingTemp.dataset.msgId = String(msg.id);
                                    existingTemp.dataset.sending = 'false';
                                    const statusEl = existingTemp.querySelector('.msg-send-status');
                                    if (statusEl) {
                                        statusEl.className = 'msg-send-status sent';
                                        statusEl.innerText = '已发送';
                                        statusEl.onclick = null;
                                        setTimeout(() => { if (statusEl.parentNode) statusEl.style.display = 'none'; }, 3000);
                                    }
                                }
                                continue;
                            }
                        }
                        appendMessageToUI(msg.id, msg.sender, msg.content, true, msg.created_at, msg.media_url, msg.media_type);
                    }
                    lastKnownMessageId = data[data.length - 1].id;
                    // 3.7.19：轮询到的新消息同步进本地缓存
                    localCacheSaveMessages(roomAtStart, data);
                    // 3.7.56：轮询到的新消息逐条追加进 IndexedDB 缓存（内部按 id 去重；反代模式实时关闭，靠这里兜住）
                    try {
                        if (window.MsgCache && Array.isArray(data)) {
                            for (const pm of data) window.MsgCache.append(roomAtStart, pm);
                        }
                    } catch (e) {}
                }
            } catch (e) {
                // 退避：连续失败 3 次 → 30 秒不轮询，成功一次（见上面的清零）立刻回常态。
                // 不这么做的话，被 429 限流后仍然按 5 秒硬轮，只会越限越狠。
                pollFailStreak += 1;
                if (pollFailStreak >= 3) {
                    pollNextAt = Date.now() + 30000;
                    console.warn('[poll] 连续失败 ' + pollFailStreak + ' 次，退避 30 秒：', e && e.message ? e.message : e);
                }
            }
        }, 5000);
    }

    function stopPolling(force = false) {
        if (isPollingEnabled && !force) return;
        if (realtimePolling) {
            clearInterval(realtimePolling);
            realtimePolling = null;
        }
        resetPollCursor();
    }

    function updateOnlineCount() {
        const el = document.getElementById('online-count');
        if (!el) return;
        let count = 0;
        try {
            if (roomSubscription) {
                const state = roomSubscription.presenceState();
                if (state && typeof state === 'object') {
                    count = Object.keys(state).length;
                }
            }
        } catch (e) { /* presence state unavailable */ }
        // 3.7.31：AI 成员也算在线人数（否则只有 AI 的圆桌/私信房一直显示 0 人）
        const aiCount = Array.isArray(roomAiNames) ? roomAiNames.length : 0;
        const total = Math.max(presenceActive ? Math.max(1, count) : count, 0) + aiCount;
        el.innerText = `在线 ${currentRoomCode ? Math.max(1, total) : total} 人`;
    }

    async function setPresenceActive(active) {
        if (!roomSubscription || presenceActive === active) {
            updateOnlineCount();
            return;
        }
        presenceActive = active;
        if (active) {
            await roomSubscription.track({ user: mySender, room: currentRoomCode });
        } else {
            await roomSubscription.untrack();
        }
        updateOnlineCount();
    }

    function appendSystemMessage(text) {
        const chatBox = document.getElementById('chat-box');
        if (!chatBox || !text) return;
        const el = document.createElement('div');
        el.className = 'system-message';
        el.innerText = text;
        chatBox.appendChild(el);
        // 3.7.61：系统消息也要贴底（用户可能正在底部等新消息）
        if (typeof ScrollCtl !== 'undefined') ScrollCtl.onContentGrow();
        else chatBox.scrollTop = chatBox.scrollHeight;
        return el;
    }

    function resetPresenceIdleTimer() {
        clearTimeout(presenceIdleTimer);
        if (!roomSubscription) return;
        if (!presenceActive) setPresenceActive(true);
        presenceIdleTimer = setTimeout(() => setPresenceActive(false), PRESENCE_IDLE_MS);
    }

    document.addEventListener('visibilitychange', () => {
        if (!roomSubscription) return;
        if (document.visibilityState === 'visible') {
            setPresenceActive(true);
            resetPresenceIdleTimer();
        } else {
            setPresenceActive(false);
        }
    });

    window.addEventListener('pagehide', () => {
        if (roomSubscription && presenceActive) setPresenceActive(false);
    });

    ['pointerdown', 'keydown', 'touchstart', 'input', 'scroll'].forEach((eventName) => {
        document.addEventListener(eventName, resetPresenceIdleTimer, { passive: true });
    });

    window.toggleAttachPanel = function() {
        const panel = document.getElementById('attach-panel');
        const emojiPanel = document.getElementById('emoji-panel');
        if (emojiPanel) emojiPanel.classList.remove('visible');
        panel.classList.toggle('visible');
    };

    window.closeAttachPanel = function() {
        const panel = document.getElementById('attach-panel');
        if (panel) panel.classList.remove('visible');
    };

    window.triggerImageUpload = function() {
        document.getElementById('file-input').click();
    };

    window.triggerFileUpload = function() {
        document.getElementById('file-input-generic').click();
    };

    window.openGamePanel = function() {
        const modal = document.getElementById('game-modal');
        if (modal) modal.style.display = 'flex';
    };

    window.closeGamePanel = function() {
        const modal = document.getElementById('game-modal');
        if (modal) modal.style.display = 'none';
    };

    const CHAT_EMOJIS = ['😀','😃','😄','😁','😆','😅','😂','🤣','😊','🙂','🙃','😉','😌','😍','🥰','😘','😗','😙','😚','😋','😛','😝','😜','🤪','🤨','🧐','🤓','😎','🤩','🥳','😏','😒','😞','😔','😟','😕','🙁','☹️','😣','😖','😫','😩','🥺','😢','😭','😤','😠','😡','🤬','🤯','😳','🥵','🥶','😱','😨','😰','😥','😓','🤗','🤔','🫡','🤭','🤫','🤥','😶','😐','😑','😬','🙄','😯','😦','😧','😮','😲','🥱','😴','🤤','😪','😵','🤐','🥴','🤢','🤮','🤧','😷','🤒','🤕','👍','👎','👏','🙌','🙏','💪','❤️','💔','💯','✨','🎉','🔥','✅','❌','⭐','☀️','🌈'];
    function getRecentEmojis() {
        try {
            return JSON.parse(localStorage.getItem('chat_recent_emojis') || '[]');
        } catch (e) { return []; }
    }
    function saveRecentEmoji(emoji) {
        let recent = getRecentEmojis();
        recent = recent.filter(e => e !== emoji);
        recent.unshift(emoji);
        if (recent.length > 16) recent.pop();
        localStorage.setItem('chat_recent_emojis', JSON.stringify(recent));
    }
    function renderEmojiPanel() {
        const panel = document.getElementById('emoji-panel');
        if (!panel) return;
        panel.innerHTML = '';
        const recent = getRecentEmojis();
        const makeEmojiBtn = (emoji, isRecent) => {
            const button = document.createElement('button');
            button.className = 'emoji-item';
            if (isRecent) button.style.background = '#eef2ff';
            button.type = 'button';
            button.innerText = emoji;
            button.onclick = () => {
                const input = document.getElementById('message-input');
                const start = input.selectionStart;
                const end = input.selectionEnd;
                input.value = `${input.value.slice(0, start)}${emoji}${input.value.slice(end)}`;
                input.focus();
                input.selectionStart = input.selectionEnd = start + emoji.length;
                input.dispatchEvent(new Event('input', { bubbles: true }));
                saveRecentEmoji(emoji);
            };
            return button;
        };
        if (recent.length > 0) {
            const recentLabel = document.createElement('div');
            recentLabel.style.cssText = 'grid-column:1/-1;font-size:11px;color:var(--muted);padding:4px 0 0;';
            recentLabel.innerText = '最近使用';
            panel.appendChild(recentLabel);
            recent.forEach(e => panel.appendChild(makeEmojiBtn(e, true)));
            const divider = document.createElement('div');
            divider.style.cssText = 'grid-column:1/-1;height:1px;background:var(--line);margin:4px 0;';
            panel.appendChild(divider);
        }
        CHAT_EMOJIS.forEach(e => panel.appendChild(makeEmojiBtn(e, false)));
    }
    window.toggleEmojiPanel = function(event) {
        event?.stopPropagation();
        const panel = document.getElementById('emoji-panel');
        const attachPanel = document.getElementById('attach-panel');
        if (attachPanel) attachPanel.classList.remove('visible');
        renderEmojiPanel();
        panel.classList.toggle('visible');
    };
    document.addEventListener('click', (event) => {
        const panel = document.getElementById('emoji-panel');
        if (panel && !panel.contains(event.target) && event.target.id !== 'emoji-btn') panel.classList.remove('visible');
        const attachPanel = document.getElementById('attach-panel');
        if (attachPanel && !attachPanel.contains(event.target) && event.target.id !== 'add-btn') attachPanel.classList.remove('visible');
    });

    // 上传单个媒体文件到 Supabase 存储桶，返回公开 URL
    /* 上传前的本地校验。
     * 为什么要有：桶里现在躺着一个 45MB 的安装包 —— 传完了才发现不合适，等于白花流量、
     * 白占存储，而且它已经能被别人下载了。所以要在**选中文件的那一刻**就挡住。
     * 规则跟服务端 media_rules.ts 的白名单同源，两边对不上就是 bug。 */
    /* 上传体积上限：**全站只有这一个数字**。
     * 以前这里有四个各说各的：validateUpload 10MB、图片入口 15MB、文件卡入口 50MB、语音 15MB，
     * 结果"录一段 12MB 的语音"前端放行、桶拒绝，用户只看到一句"上传失败"，查不出原因。
     * 改这里等于改全站；桶上的 File size limit 要同步改（桶是第二道闸）。 */
    const UPLOAD_MAX_MB = 10;
    const UPLOAD_MAX_BYTES = UPLOAD_MAX_MB * 1024 * 1024;
    const UPLOAD_ALLOWED_EXT = new Set([
        'jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'bmp',
        'mp3', 'm4a', 'wav', 'ogg', 'aac', 'amr', 'webm',
        'mp4', 'mov',
        'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'csv',
    ]);

    function validateUpload(file) {
        if (!file) return '没有选中文件';
        const ext = (String(file.name || '').split('.').pop() || '').toLowerCase();
        if (!UPLOAD_ALLOWED_EXT.has(ext)) {
            return `不支持 ${ext || '这种'} 格式。可发：图片 / 语音 / 视频 / pdf / office 文档 / txt`;
        }
        if (file.size > UPLOAD_MAX_BYTES) {
            return `文件 ${(file.size / 1024 / 1024).toFixed(1)}MB 超过 ${UPLOAD_MAX_MB}MB 上限`;
        }
        return '';
    }

    async function uploadMediaToStorage(file) {
        // 走服务端上传（media-upload）：桶的 anon insert 被 drop 之后直传会直接 RLS 报错。
        const r = await uploadViaServer(file, currentRoomCode);
        return r.url;
    }

    // 直接把单条媒体消息写入数据库（不依赖输入框/回复/全局 pendingMedia）
    async function insertMediaMessage(url, type, fileMeta) {
        const now = beijingISOString();
        const tempId = 'temp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
        let finalContent = '';
        if (type === 'file' && fileMeta) {
            const meta = encodeURIComponent(JSON.stringify(fileMeta));
            finalContent = `\n\n[文件元数据:${meta}]`;
        }
        appendMessageToUI(tempId, mySender, finalContent, true, now, url, type, false, false, fileMeta ? fileMeta.fileName : null, fileMeta ? fileMeta.fileSize : null);
        const tempEl = document.querySelector(`[data-msg-id="${tempId}"]`);
        if (tempEl) {
            tempEl.dataset.sending = 'true';
            const statusEl = document.createElement('span');
            statusEl.className = 'msg-send-status sending';
            statusEl.innerText = '发送中...';
            tempEl.appendChild(statusEl);
        }
        requestAnimationFrame(scrollToBottomInstant);
        [50, 150, 300].forEach((d) => setTimeout(scrollToBottomInstant, d));
        // 3.7.61：自己发的消息必须贴底（不受"用户上滑"限制），持续到内容稳定
        if (typeof ScrollCtl !== 'undefined') ScrollCtl.stickToBottom(1500);
        try {
            const result = await callServerAction(null, 'send-message', {
                session: dmSession(), room_code: currentRoomCode, content: finalContent,
                media_url: url, media_type: type
            });
            const data = result && result.message;
            if (!data || !data.id) throw new Error('媒体消息未返回编号');
            if (tempEl && data && data.id) {
                tempEl.dataset.msgId = String(data.id);
                tempEl.dataset.sending = 'false';
                const idx = messagesCache.findIndex(m => String(m.id) === tempId);
                if (idx >= 0) messagesCache[idx].id = data.id;
                // 3.7.56：拿到真实 id 立刻写缓存（temp_ 临时 id 不会被缓存）
                try {
                    if (window.MsgCache && currentRoomCode) {
                        window.MsgCache.append(currentRoomCode, {
                            id: data.id, room_code: currentRoomCode, sender: mySender,
                            content: finalContent,
                            media_url: url, media_type: type, created_at: now
                        });
                    }
                } catch (e) {}
                const statusEl = tempEl.querySelector('.msg-send-status');
                if (statusEl) {
                    statusEl.className = 'msg-send-status sent';
                    statusEl.innerText = '已发送';
                    setTimeout(() => { if (statusEl && statusEl.parentNode) statusEl.style.display = 'none'; }, 3000);
                }
            }
        } catch (e) {
            console.error('insertMediaMessage:', e);
            updateMessageStatus(tempId, 'failed', '发送失败，点击重试');
            throw e;
        }
    }

    function showStorageError(e) {
        if (e.message && (e.message.includes('Bucket') || e.message.includes('not found'))) {
            showToast("存储桶不存在，请在Supabase控制台中创建名为 chat_media 的公开存储桶。", 'error');
        } else if (e.message && e.message.includes('row-level security')) {
            showToast("存储桶权限不足，请在Supabase控制台 → Storage → chat_media → 添加公开读取策略。", 'error');
        } else if (e.message && (e.message.includes('quota') || e.message.includes('exceeded'))) {
            showToast("存储空间已满，请在Supabase控制台中清理 chat_media 存储桶中的文件。", 'error');
        } else {
            showToast("上传失败，请检查网络。", 'error');
        }
    }

    window.handleFileSelect = async function(event) {
        if (mediaUploadBlocked()) { event.target.value = ''; return; }
        const fileList = event.target.files;
        if (!fileList || fileList.length === 0) return;
        const files = Array.from(fileList);

        const allowedTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'audio/mpeg', 'audio/wav', 'audio/webm', 'audio/mp4', 'audio/ogg', 'audio/aac'];
        const isOk = (f) => allowedTypes.some(t => (f.type && f.type.startsWith(t.split('/')[0])) || f.type === t);

        // 不支持的文件直接剔除
        const validFiles = files.filter(isOk);
        const invalidCount = files.length - validFiles.length;
        if (invalidCount > 0) {
            showToast(`已忽略 ${invalidCount} 个不支持的文件（仅支持图片/音频）。`, 'error');
        }
        if (validFiles.length === 0) {
            event.target.value = '';
            return;
        }

        const hasAudio = validFiles.some(f => f.type.startsWith('audio/') || /\.(mp3|wav|webm|m4a|ogg|aac|flac)$/i.test(f.name));
        const imageFiles = validFiles.filter(f => f.type && f.type.startsWith('image/'));

        // 单文件：保持原有 sendMessage 流程（支持回复/输入框文本一起发）
        if (validFiles.length === 1) {
            let file = validFiles[0];
            if (file.type.startsWith('image/')) {
                try {
                    const compressed = await compressImageFile(file, 1100, 0.68);
                    if (compressed && compressed.size > 100 && compressed.size < file.size) file = compressed;
                } catch (e) { console.warn('image compression failed', e); }
            }
            if (file.size > UPLOAD_MAX_BYTES) {
                showToast(`文件太大啦！请选择小于${UPLOAD_MAX_MB}MB的文件。`, 'error');
                event.target.value = '';
                return;
            }
            try {
                const mediaUrl = await uploadMediaToStorage(file);
                fetch(mediaUrl, { method: 'HEAD', cache: 'no-cache' })
                    .then(r => { if (!r.ok) throw new Error('not ok'); })
                    .catch(() => {
                        showToast("图片上传成功但无法公开访问！请在Supabase → SQL Editor执行: CREATE POLICY \"public_read\" ON storage.objects FOR SELECT USING (bucket_id='chat_media');", 'error', 6000);
                    });
                const isAudio = file.type.startsWith('audio/') || /\.(mp3|wav|webm|m4a|ogg|aac|flac)$/i.test(file.name);
                pendingMedia = { url: mediaUrl, type: isAudio ? 'audio' : 'image' };
                window.sendMessage();
            } catch (e) {
                console.error('文件上传失败:', e);
                showStorageError(e);
            } finally {
                event.target.value = '';
            }
            return;
        }

        // 多文件：批量发送（仅支持图片，音频不允许多选）
        if (hasAudio) {
            showToast('音频不支持批量发送，请逐张选择。', 'error');
            event.target.value = '';
            return;
        }
        if (imageFiles.length !== validFiles.length) {
            showToast('批量发送仅支持图片，已忽略非图片文件。', 'error');
        }
        if (imageFiles.length === 0) {
            event.target.value = '';
            return;
        }

        const total = imageFiles.length;
        let success = 0;
        let failed = 0;
        const progressToast = showToast(`批量发送中... 0/${total}`, 'info', 0);
        const updateProgress = (cur) => {
            if (progressToast && progressToast.innerText !== undefined) {
                progressToast.innerText = `批量发送中... ${cur}/${total}`;
            }
        };

        for (let i = 0; i < total; i++) {
            const file = imageFiles[i];
            updateProgress(i);
            try {
                let uploadFile = file;
                try {
                    const compressed = await window.compressImageFile(file, 1100, 0.68);
                    if (compressed && compressed.size > 100 && compressed.size < file.size) uploadFile = compressed;
                } catch (e) { /* 压缩失败用原图 */ }
                if (uploadFile.size > UPLOAD_MAX_BYTES) {
                    showToast(`第 ${i + 1} 张超过 ${UPLOAD_MAX_MB}MB，已跳过。`, 'error');
                    failed++;
                    continue;
                }
                const mediaUrl = await uploadMediaToStorage(uploadFile);
                await insertMediaMessage(mediaUrl, 'image', null);
                success++;
            } catch (e) {
                console.error('批量上传第', i + 1, '张失败:', e);
                failed++;
            }
            // 间隔一下避免发送过快
            if (i < total - 1) await new Promise(r => setTimeout(r, 120));
        }

        if (progressToast) progressToast.remove();
        if (failed === 0) {
            showToast(`已批量发送 ${success} 张图片`, 'success');
        } else {
            showToast(`发送完成：成功 ${success} 张，失败 ${failed} 张`, 'info', 4000);
        }
        event.target.value = '';
    };

    window.handleGenericFileSelect = async function(event) {
        if (mediaUploadBlocked()) { event.target.value = ''; return; }
        const file = event.target.files[0];
        if (!file) return;

        // 体积/类型统一交给下面的 validateUpload 判 —— 这里原来还有一道"50MB"的预检，
        // 和 validateUpload 的 10MB 打架：>50MB 报"小于50MB"，50MB 以下又报 10MB 上限。
        const tempId = 'uploading_' + Date.now();
        // 先校验再插占位气泡：不合规的文件连"上传中"都不该出现，
        // 否则用户以为在传，等半天弹一句失败。
        const uploadErr = validateUpload(file);
        if (uploadErr) { showToast(uploadErr, 'error', 4000); return; }
        const progressEl = appendUploadingPlaceholder(tempId, file.name, file.size);

        try {

            // 走服务端上传：桶的 anon insert 一旦 drop，直传就会 RLS 报错
            const up = await uploadViaServer(file, currentRoomCode);
            const mediaUrl = up.url;

            removeUploadingPlaceholder(tempId);

            pendingMedia = {
                url: mediaUrl,
                type: 'file',
                fileName: file.name,
                fileSize: file.size
            };

            window.sendMessage();
        } catch (e) {
            removeUploadingPlaceholder(tempId);
            console.error('文件上传失败:', e);
            if (e.message && (e.message.includes('Bucket') || e.message.includes('not found'))) {
                showToast("存储桶不存在，请在Supabase控制台中创建名为 chat_media 的公开存储桶。", 'error');
            } else if (e.message && e.message.includes('row-level security')) {
                showToast("存储桶权限不足，请在Supabase控制台 → Storage → chat_media → 添加公开读取策略。", 'error');
            } else if (e.message && (e.message.includes('quota') || e.message.includes('exceeded'))) {
                showToast("存储空间已满，请在Supabase控制台中清理 chat_media 存储桶中的文件。", 'error');
            } else {
                showToast("上传失败，请检查网络。", 'error');
            }
        } finally {
            event.target.value = '';
        }
    };

    function appendUploadingPlaceholder(tempId, fileName, fileSize) {
        const chatBox = document.getElementById('chat-box');
        if (!chatBox) return null;

        const icon = getFileIcon(fileName);
        const extLabel = getFileExtLabel(fileName);
        const sizeStr = fileSize ? formatFileSize(fileSize) : '';

        const div = document.createElement('div');
        div.className = 'msg-wrapper right msg-uploading';
        div.id = tempId;
        div.innerHTML = `
            <div class="msg-content" style="opacity:0.9;padding:0;border:0;background:transparent;box-shadow:none;gap:4px;">
                <div class="file-card file-card-uploading" style="cursor:default;pointer-events:none;border:1px solid var(--line);">
                    <div class="file-card-icon-wrap">
                        <span class="file-card-icon-emoji">${icon}</span>
                        <span class="file-card-ext-label">${escapeHtml(extLabel)}</span>
                    </div>
                    <div class="file-card-body">
                        <div class="file-card-name">${escapeHtml(fileName)}</div>
                        <div class="file-card-meta">
                            <span class="file-card-type-badge">${escapeHtml(extLabel)} 文件</span>
                            ${sizeStr ? `<span>${sizeStr}</span>` : ''}
                        </div>
                    </div>
                    <div class="file-card-upload-spinner">
                        <div class="upload-spinner-ring"></div>
                    </div>
                </div>
                <div class="file-upload-status" style="margin-top:0;">
                    <span class="upload-dot-pulse"></span>
                    <span>正在上传文件...</span>
                </div>
            </div>
        `;
        chatBox.appendChild(div);
        requestAnimationFrame(scrollToBottomInstant);
        [50, 150].forEach((d) => setTimeout(scrollToBottomInstant, d));
        // 3.7.61：上传占位符也要贴底
        if (typeof ScrollCtl !== 'undefined') ScrollCtl.stickToBottom(1200);
        return div;
    }

    function removeUploadingPlaceholder(tempId) {
        const el = document.getElementById(tempId);
        if (el) {
            el.style.transition = 'opacity 0.3s';
            el.style.opacity = '0';
            setTimeout(() => { if (el.parentNode) el.remove(); }, 300);
        }
    }

    function formatFileSize(bytes) {
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
        return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }

    function getFileIcon(fileName) {
        const ext = (fileName || '').split('.').pop().toLowerCase();
        const iconMap = {
            zip: '🗜', rar: '🗜', '7z': '🗜', tar: '🗜', gz: '🗜', bz2: '🗜', xz: '🗜',
            pdf: '📕', doc: '📄', docx: '📄', xls: '📊', xlsx: '📊', ppt: '📽', pptx: '📽',
            txt: '📝', md: '📝', csv: '📊', json: '📋', xml: '📋', html: '🌐', css: '🎨', js: '📜', py: '📜', java: '📜', cpp: '📜', c: '📜', ts: '📜', go: '📜', rs: '📜',
            mp3: '🎵', wav: '🎵', flac: '🎵', aac: '🎵', ogg: '🎵',
            mp4: '🎬', avi: '🎬', mkv: '🎬', mov: '🎬', webm: '🎬',
            jpg: '🖼', jpeg: '🖼', png: '🖼', gif: '🖼', webp: '🖼', svg: '🖼', bmp: '🖼',
            exe: '⚙', dmg: '⚙', apk: '📱', ipa: '📱',
            iso: '💿',
        };
        return iconMap[ext] || '📎';
    }

    function getFileExtLabel(fileName) {
        const ext = (fileName || '').split('.').pop().toLowerCase();
        const labelMap = {
            zip: 'ZIP', rar: 'RAR', '7z': '7Z', tar: 'TAR', gz: 'GZ', bz2: 'BZ2', xz: 'XZ',
            pdf: 'PDF', doc: 'DOC', docx: 'DOCX', xls: 'XLS', xlsx: 'XLSX', ppt: 'PPT', pptx: 'PPTX',
            txt: 'TXT', md: 'MD', csv: 'CSV', json: 'JSON', xml: 'XML', html: 'HTML', css: 'CSS',
            js: 'JS', py: 'PY', java: 'JAVA', cpp: 'CPP', ts: 'TS', go: 'GO', rs: 'RS',
            mp3: 'MP3', wav: 'WAV', flac: 'FLAC', aac: 'AAC', ogg: 'OGG',
            mp4: 'MP4', avi: 'AVI', mkv: 'MKV', mov: 'MOV', webm: 'WEBM',
            jpg: 'JPG', jpeg: 'JPEG', png: 'PNG', gif: 'GIF', webp: 'WEBP', svg: 'SVG', bmp: 'BMP',
            exe: 'EXE', dmg: 'DMG', apk: 'APK', ipa: 'IPA', iso: 'ISO',
        };
        return labelMap[ext] || ext.toUpperCase().slice(0, 4) || 'FILE';
    }

    /* ---------------- 附件签名（桶转私有之后） ----------------
     * 背景：chat_media 桶一旦设为私有，消息里存的 getPublicUrl 老地址直接打就是 403，
     * 历史图片、语音、文件全挂。修法不是改历史数据里的地址，而是**渲染时**换成签名地址。
     *
     * 四条约束（Supervisor #1388 六）：
     *   ① 按需签：只签这条消息里实际出现的，不预先全量签
     *   ② 批量签：同一批渲染合并成一个 createSignedUrls 请求（50 张图 ≠ 50 次请求）
     *   ③ 有效期 1 小时，别给 7 天（签名 URL 泄露的窗口太大）
     *   ④ 签失败要有占位，不能让整条消息渲染不出来
     *
     * 为什么不改写入侧：写入侧一直是 getPublicUrl 拿到的规范地址兼"对象路径载体"，
     * 桶私有之后它只是个坏链接，但字符串里的路径信息仍然是对的 —— 解析出来就能签。
     */
    const MEDIA_PUBLIC_MARK = '/storage/v1/object/public/chat_media/';
    /* 附件功能总开关。
     * 2026-11-01：chat_media 桶正在"关桶 + drop 掉 anon 四条策略"，这期间传上去也看不到，
     * 所以先关入口 —— 传了看不到比不能传更糟（用户以为丢了）。
     * 重新开放的顺序：建 media-sign/media-upload → 部署函数 → 把这里改回 true。
     * 改回 true 之前，先确认桶的 anon select 已经 drop（否则等于没保护）。 */
    const MEDIA_UPLOAD_ENABLED = false;

    function mediaUploadBlocked() {
        if (MEDIA_UPLOAD_ENABLED) return false;
        showToast('图片/文件功能正在升级，暂时关闭。文字和语音不受影响。', 'error', 4000);
        return true;
    }

    /** 上传走服务端**签发**：桶的 anon insert 被 drop 之后前端不能直传，
     *  但让函数收 base64 也不划算（10MB 文件 → 13.3MB 请求体，函数还要解码一遍，
     *  而且只有大文件才失败，这种 bug 最难复现）。
     *  现在是两步：① 服务端验身份/扩展名/成员，签一个只锁这个 path 的一次性 token；
     *           ② 前端拿 token 直传，文件内容不经过函数。 */
    async function uploadViaServer(file, roomCode) {
        const bad = validateUpload(file);
        if (bad) throw new Error(bad);
        const safeName = `file_${Date.now()}_${Math.random().toString(36).substring(2, 6)}_${String(file.name).replace(/[^a-zA-Z0-9\u4e00-\u9fff._-]/g, '_')}`;

        const r = await callServerAction(null, 'media-upload', {
            session: dmSession(),
            room_code: roomCode,
            filename: safeName,
            size: file.size,
        });
        if (!r || !r.upload_url) throw new Error('上传通道暂时不可用，请稍后重试');

        // upload_url 是服务端给**相对**路径：必须拼本站的 /storage/v1，
        // 不能让它指向 supabase.co —— 国内直连打不开，反代就白做了。
        // 也别加 x-upsert 之类的自定义头：会触发预检，而网关的白名单里没有它。
        let put;
        try {
            put = await fetch(SUPABASE_URL + '/storage/v1' + r.upload_url, {
                method: 'PUT',
                headers: {
                    apikey: SUPABASE_ANON_KEY,
                    Authorization: 'Bearer ' + SUPABASE_ANON_KEY,
                    'Content-Type': file.type || 'application/octet-stream',
                },
                body: file,
            });
        } catch (e) {
            throw new Error('上传中断，请检查网络后重试');
        }
        if (!put.ok) {
            const detail = await put.text().catch(function () { return ''; });
            console.warn('[media] signed upload failed', put.status, String(detail).slice(0, 200));
            if (put.status === 413) throw new Error(`文件超过 ${UPLOAD_MAX_MB}MB 上限，服务器拒绝了这次上传`);
            if (put.status === 401 || put.status === 403) throw new Error('上传凭证已失效，请重新发送');
            throw new Error('上传失败，请稍后重试');
        }
        // 服务端算出来的 path 和 storage 实际落盘的 Key 必须**完全一致**。
        // 这道断言是给一个已经踩过的坑留的门闩：签发 URL 里 bucket 名少写一个，
        // 对象会落到 <room>/<file>，签得出、传得上，但之后 media-sign 永远认不出来 ——
        // 表现是"传上去了但永远看不见"，这种问题没有断言基本查不出来。
        let key = '';
        try {
            const done = await put.json();
            key = String((done && (done.Key || done.key)) || '');
        } catch (e) { /* 个别后端不回 body，交给下面的空值分支 */ }
        if (key !== r.path) {
            console.error('[media] 路径不一致：服务端算出', r.path, '，storage 落盘', key || '(空)');
            throw new Error('上传路径校验失败，请重试；一直失败请联系管理员');
        }
        return { url: r.url, path: r.path };
    }

    const MEDIA_SIGN_TTL_SEC = 900;   // 15 分钟，跟服务端 media_rules.ts 对齐；1 小时的窗口太大
    const mediaSignCache = new Map();  // objectPath -> { url, expireAt }
    const mediaSignQueue = new Map();  // objectPath -> Set<Element>
    let mediaSignTimer = null;

    function mediaPathOf(url) {
        const s = String(url || '');
        const i = s.indexOf(MEDIA_PUBLIC_MARK);
        if (i < 0) return '';
        // 返回**未解码**的对象路径：服务端要靠它跟 media_url 做后缀精确比对，
        // 解码后的中文名对不上库里存的百分号编码形式。
        return s.slice(i + MEDIA_PUBLIC_MARK.length).split('?')[0];
    }

    function markMediaFailed(el) {
        try {
            if (el.tagName === 'IMG') {
                const ph = el.previousElementSibling;
                if (ph && ph.classList && ph.classList.contains('msg-img-placeholder')) {
                    ph.innerHTML = '图片加载失败<br><span style="font-size:11px">附件暂时无法访问，请稍后重试</span>';
                    ph.style.cssText = 'display:flex;flex-direction:column;align-items:center;justify-content:center;color:var(--muted);font-size:13px;text-align:center;padding:10px;grid-area:1/1;width:100%;height:180px;border-radius:8px;background:var(--chip-bg);margin-top:5px;';
                    el.remove();
                    return;
                }
                el.classList.add('media-unavailable');
                el.alt = '图片暂时无法访问';
            } else if (el.hasAttribute && el.hasAttribute('data-audio-url')) {
                el.disabled = true;
                el.title = '语音暂时无法播放';
            }
        } catch (e) { /* 占位本身失败不影响其它消息 */ }
    }

    function applySigned(el, path, url) {
        if (!el || el.dataset.mediaSigned === '1') return;
        el.dataset.mediaSigned = '1';
        el.dataset.mediaPath = path;
        if (!url) { markMediaFailed(el); return; }
        if (el.tagName === 'IMG') {
            el.src = url;
            // 3.7.61：换成签名地址等于图片重新加载（旧的 403）→ 高度变化 → 视口相对上移。
            // 贴底状态下补一次滚动，否则用户看到"没跳到最底部"。
            if (typeof ScrollCtl !== 'undefined' && ScrollCtl.markMediaLoaded) {
                el.addEventListener('load', function () { ScrollCtl.markMediaLoaded(el); }, { once: true });
            }
            // 403/失效兜底：15 分钟 TTL，页面开久了签名会过期。
            // 只重签一次 —— 不限次数的话，一个坏对象会让它无限重试打接口。
            if (!el.dataset.mediaRetryBound) {
                el.dataset.mediaRetryBound = '1';
                el.addEventListener('error', function onErr() {
                    if (el.dataset.mediaRetried === '1') return;
                    el.dataset.mediaRetried = '1';
                    mediaSignCache.delete(path);
                    el.dataset.mediaSigned = '0';
                    wireMediaUrls(el.parentNode || el);
                });
            }
        } else if (el.hasAttribute('data-audio-url')) el.setAttribute('data-audio-url', url);
        else if (el.dataset) el.dataset.signedUrl = url;
    }

    function drainMediaQueue() {
        mediaSignTimer = null;
        const missing = [];
        for (const path of mediaSignQueue.keys()) {
            if (!mediaSignCache.has(path)) missing.push(path);
        }
        const finish = () => {
            for (const [path, els] of mediaSignQueue) {
                const hit = mediaSignCache.get(path);
                const url = hit && hit.expireAt > Date.now() ? hit.url : '';
                els.forEach((el) => applySigned(el, path, url));
            }
            mediaSignQueue.clear();
        };
        if (!missing.length) { finish(); return; }

        // 走服务端签：客户端自己签等于没保护 —— 只要有 select 策略在，anon key 也能给任何对象签名
        // （2026-11-01 实测：anon 直接 POST /object/sign/... 就拿到能裸下的地址）。
        // 服务端会先核"这个对象真的属于这个房"，dm 房再核"你真是这个房的成员"。
        const session = dmSession();
        if (!session) {
            missing.forEach((p) => mediaSignCache.set(p, { url: '', expireAt: Date.now() + 60_000 }));
            finish();
            return;
        }
        const items = missing.map((path) => ({ path, room_code: currentRoomCode }));
        callServerAction(null, 'media-sign', { session, items })
            .then((r) => {
                const map = (r && r.urls) || {};
                missing.forEach((p) => {
                    const u = map[p];
                    if (u) mediaSignCache.set(p, { url: u, expireAt: Date.now() + (MEDIA_SIGN_TTL_SEC - 60) * 1000 });
                    else mediaSignCache.set(p, { url: '', expireAt: Date.now() + 60_000 });
                });
                finish();
            })
            .catch(() => {
                missing.forEach((p) => mediaSignCache.set(p, { url: '', expireAt: Date.now() + 60_000 }));
                finish();
            });
    }

    /** 扫一条消息里的附件，把公有地址换成签名地址（批量、去重、带缓存） */
    function wireMediaUrls(root) {
        if (!root || !supabaseClient) return;
        const targets = [];
        root.querySelectorAll('img').forEach((el) => {
            // data-media-path 优先：重签时 src 已经是签名地址，不再含公有标记，靠 src 会认不出来
            if (el.dataset.mediaPath || mediaPathOf(el.getAttribute('src'))) targets.push(el);
        });
        root.querySelectorAll('[data-audio-url]').forEach((el) => {
            if (mediaPathOf(el.getAttribute('data-audio-url'))) targets.push(el);
        });
        root.querySelectorAll('[data-file-url]').forEach((el) => {
            if (mediaPathOf(el.getAttribute('data-file-url'))) targets.push(el);
        });
        if (!targets.length) return;

        for (const el of targets) {
            if (el.dataset.mediaSigned === '1') continue;
            const raw = el.dataset.mediaPath
                || (el.tagName === 'IMG' ? el.getAttribute('src')
                    : (el.getAttribute('data-audio-url') || el.getAttribute('data-file-url')));
            const path = el.dataset.mediaPath || mediaPathOf(raw);
            if (!path) continue;
            const hit = mediaSignCache.get(path);
            if (hit && hit.expireAt > Date.now()) {
                applySigned(el, path, hit.url);
                continue;
            }
            if (!mediaSignQueue.has(path)) mediaSignQueue.set(path, new Set());
            mediaSignQueue.get(path).add(el);
        }
        if (mediaSignQueue.size && !mediaSignTimer) {
            mediaSignTimer = setTimeout(drainMediaQueue, 50);
        }
    }

    function fileMessageHtml(url, fileName, fileSize) {
        const icon = getFileIcon(fileName);
        const extLabel = getFileExtLabel(fileName);
        const sizeStr = fileSize ? formatFileSize(fileSize) : '';
        const displayName = fileName || '未知文件';
        const safeUrl = escapeHtml(url);
        const safeName = escapeHtml(displayName);
        return `<div class="file-card" data-file-url="${safeUrl}" data-file-name="${safeName}" onclick="window.downloadFileCard(this)" title="点击下载 ${safeName}">
            <div class="file-card-icon-wrap">
                <span class="file-card-icon-emoji">${icon}</span>
                <span class="file-card-ext-label">${escapeHtml(extLabel)}</span>
            </div>
            <div class="file-card-body">
                <div class="file-card-name">${safeName}</div>
                <div class="file-card-meta">
                    <span class="file-card-type-badge">${escapeHtml(extLabel)} 文件</span>
                    ${sizeStr ? `<span>${sizeStr}</span>` : ''}
                </div>
            </div>
            <div class="file-card-download-btn">⬇</div>
        </div>`;
    }

    window.isDesktopDevice = function() {
        if (isRealMobileDevice()) return false;
        if (window.matchMedia('(pointer: coarse)').matches && !/Tablet/i.test(navigator.userAgent || '')) return false;
        if (window.matchMedia('(max-width: 768px)').matches && !/Tablet/i.test(navigator.userAgent || '')) return false;
        return true;
    };

    /** 文件卡片点击：优先用已经签好的地址，没有就现场走服务端签一次再下。
     *  桶私有之后 data-file-url 里的公有地址打不开，不能直接把老地址丢给 downloadFile；
     *  也不能在客户端自己签（anon 能签 = 等于没保护）。 */
    window.downloadFileCard = async function(el) {
        if (!el) return;
        let url = el.dataset.signedUrl || '';
        if (!url) {
            const path = mediaPathOf(el.dataset.fileUrl);
            if (path) {
                try {
                    const r = await callServerAction(null, 'media-sign', {
                        session: dmSession(),
                        items: [{ path: path, room_code: currentRoomCode }],
                    });
                    url = (r && r.urls && r.urls[path]) || '';
                    if (url) mediaSignCache.set(path, { url, expireAt: Date.now() + (MEDIA_SIGN_TTL_SEC - 60) * 1000 });
                } catch (e) { /* 落到下面的报错分支 */ }
            } else {
                url = el.dataset.fileUrl || '';   // 不是桶里的地址（例如老的外链），原样下
            }
        }
        if (!url) { showToast('文件暂时无法下载，请稍后重试', 'error', 3000); return; }
        window.downloadFile(url, el.dataset.fileName);
    };

    window.downloadFile = async function(url, fileName) {
        if (!window.isDesktopDevice()) {
            showToast('📱 手机端暂不支持下载文件，请使用电脑访问此页面下载', 'error', 4000);
            return;
        }

        const saveName = fileName || 'download';
        showToast('正在准备下载...', 'info');

        try {
            const response = await fetch(url, { mode: 'cors' });
            if (!response.ok) throw new Error('下载失败: ' + response.status);
            const blob = await response.blob();
            const blobUrl = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = blobUrl;
            a.download = saveName;
            a.style.display = 'none';
            document.body.appendChild(a);
            a.click();
            setTimeout(() => {
                document.body.removeChild(a);
                URL.revokeObjectURL(blobUrl);
            }, 1000);
            const sizeStr = blob.size ? formatFileSize(blob.size) : '';
            showToast(`✅ 下载已开始${sizeStr ? ' (' + sizeStr + ')' : ''}`, 'success', 3500);
        } catch (e) {
            console.error('文件下载失败:', e);
            window.open(url, '_blank');
            showToast('⚠ 直接下载失败，已在新标签页打开文件', 'error', 3500);
        }
    };

    function getAudioMimeType() {
        const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/aac', 'audio/wav', 'audio/ogg;codecs=opus'];
        return candidates.find(type => window.MediaRecorder && MediaRecorder.isTypeSupported(type)) || '';
    }

    function startSpeechRecognition() {
        const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
        speechTranscript = '';
        if (!Recognition) return;
        speechRecognition = new Recognition();
        speechRecognition.lang = 'zh-CN';
        speechRecognition.continuous = true;
        speechRecognition.interimResults = true;
        speechRecognition.maxAlternatives = 1;
        speechRecognition.onresult = (event) => {
            let text = '';
            for (let i = 0; i < event.results.length; i++) {
                if (event.results[i].isFinal) {
                    text += event.results[i][0].transcript;
                } else {
                    text += event.results[i][0].transcript;
                }
            }
            speechTranscript = text.trim();
        };
        speechRecognition.onerror = (event) => {
            if (event.error !== 'no-speech' && event.error !== 'aborted') {
                console.warn('语音识别失败:', event.error);
            }
        };
        speechRecognition.onend = () => {
            speechRecognition = null;
        };
        try {
            speechRecognition.start();
        } catch (error) {
            console.warn('语音识别启动失败:', error);
            speechRecognition = null;
        }
    }

    function stopSpeechRecognition() {
        if (!speechRecognition) return;
        try { speechRecognition.stop(); } catch (error) { console.warn('speech recognition stop failed:', error); }
    }

    async function startVoiceRecording(event) {
        if (mediaRecorder) return;
        recordingStartCancelled = false;
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
            showToast('当前浏览器不支持录音，请使用最新版 Chrome、Edge 或 Safari。', 'error');
            return;
        }
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            if (recordingStartCancelled) {
                stream.getTracks().forEach(track => track.stop());
                return;
            }
            const mimeType = getAudioMimeType();
            mediaRecorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
            recordingChunks = [];
            recordingStartedAt = Date.now();
            recordingPointerId = event && event.pointerId;
            recordingCancelled = false;
            mediaRecorder.addEventListener('dataavailable', (e) => {
                if (e.data && e.data.size) recordingChunks.push(e.data);
            });
            mediaRecorder.addEventListener('stop', async () => {
                stream.getTracks().forEach(track => track.stop());
                const recorder = mediaRecorder;
                mediaRecorder = null;
                const duration = Date.now() - recordingStartedAt;
                document.getElementById('voice-btn').classList.remove('recording');
                document.getElementById('voice-btn').innerText = '🎙';
                document.getElementById('voice-recording-overlay').classList.remove('visible');
                stopSpeechRecognition();
                if (recordingCancelled || duration < 500 || !recordingChunks.length) return;
                await uploadRecordedAudio(recordingChunks, recorder.mimeType || mimeType || 'audio/webm', speechTranscript);
            }, { once: true });
            mediaRecorder.start();
            startSpeechRecognition();
            const button = document.getElementById('voice-btn');
            button.classList.add('recording');
            document.getElementById('voice-recording-overlay').classList.add('visible');
            const label = document.querySelector('.voice-recording-label');
            if (label) label.innerHTML = event.inputSource === 'desktop' ? '再次点击停止' : '松开发送<br><small>上滑取消</small>';
            if (event.pointerId !== null && event.pointerId !== undefined) button.setPointerCapture?.(event.pointerId);
        } catch (error) {
            console.error('voice recording permission failed:', error);
            showToast('无法使用麦克风，请允许浏览器访问麦克风后重试。', 'error');
        }
    }

    function stopVoiceRecording(event) {
        if (!mediaRecorder) {
            recordingStartCancelled = true;
            return;
        }
        if (recordingPointerId !== null && event && event.pointerId !== recordingPointerId) return;
        mediaRecorder.stop();
        recordingPointerId = null;
    }

    async function uploadRecordedAudio(chunks, mimeType, transcript = '') {
        const extMap = { 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/ogg': 'ogg' };
        const extension = extMap[mimeType] || (mimeType.includes('webm') ? 'webm' : 'm4a');
        const file = new File([new Blob(chunks, { type: mimeType || 'audio/webm' })], `voice_${Date.now()}.${extension}`, { type: mimeType || 'audio/webm' });
        if (file.size > UPLOAD_MAX_BYTES) {
            showToast(`语音文件过大（${(file.size / 1024 / 1024).toFixed(1)}MB，上限 ${UPLOAD_MAX_MB}MB），请缩短录音后重试。`, 'error');
            return;
        }
        try {
            // 必须走服务端代传：桶的 anon insert 策略被 drop 之后，这里直传会直接 RLS 报错。
            // 这段是四条上传路径里唯一漏改的（图片/批量图/文件卡早改了），一并收口。
            const up = await uploadViaServer(file, currentRoomCode);
            pendingMedia = { url: up.url, type: 'audio' };
            if (transcript) document.getElementById('message-input').value = transcript;
            await window.sendMessage();
        } catch (error) {
            console.error('voice upload failed:', error);
            // 把真实原因透出来：以前不管什么错都只说"请检查 Storage 权限"，
            // 而真实原因可能是"登录状态已失效"或"文件超过上限"，用户根本没法自己判断。
            showToast((error && error.message) ? error.message : '语音发送失败，请稍后重试。', 'error', 4000);
        }
    }

    async function discardPendingUpload(media) {
        if (!media || !media.url) return;
        const marker = '/storage/v1/object/public/chat_media/';
        const markerIndex = media.url.indexOf(marker);
        if (markerIndex < 0) return;
        const objectPath = decodeURIComponent(media.url.slice(markerIndex + marker.length).split('?')[0]);
        if (!objectPath) return;
        const { error } = await supabaseClient.storage.from('chat_media').remove([objectPath]);
        // 桶锁死之后 anon 本来就删不掉对象，这是**预期**，不是故障：
        // 残留文件由管理侧统一清，不该弹个"请检查存储空间"吓用户。
        if (error) console.warn('[media] 残留附件清理失败（桶已锁定，属预期）:', error.message || error);
    }

    // 图片压缩工具：返回压缩后的 File/Blob
    function compressImageFile(file, maxWidth = 1200, quality = 0.72) {
        return new Promise((resolve) => {
            try {
                if (!file || !file.type || !file.type.startsWith('image/')) return resolve(file);
                const reader = new FileReader();
                reader.onerror = () => resolve(file);
                reader.onload = (e) => {
                    const img = new Image();
                    img.onload = () => {
                        const needsScale = img.width > maxWidth || img.height > 1600;
                        const canvas = document.createElement('canvas');
                        const ctx = canvas.getContext('2d');
                        let targetW = img.width;
                        let targetH = img.height;
                        if (needsScale) {
                            const ratio = img.width / img.height;
                            const scale = Math.min(1, maxWidth / img.width, 1600 / img.height);
                            targetW = Math.max(1, Math.round(img.width * scale));
                            targetH = Math.max(1, Math.round(img.height * scale));
                            if (targetW / targetH > ratio) {
                                targetW = Math.round(targetH * ratio);
                            }
                        }
                        canvas.width = targetW;
                        canvas.height = targetH;
                        ctx.clearRect(0, 0, targetW, targetH);
                        ctx.drawImage(img, 0, 0, targetW, targetH);
                        canvas.toBlob((blob) => {
                            if (!blob) return resolve(file);
                            if (blob.size >= file.size * 0.98 && file.size < 1.5 * 1024 * 1024) {
                                return resolve(file);
                            }
                            const nameWithoutExt = file.name.replace(/\.[^.]+$/, '');
                            const newFile = new File([blob], nameWithoutExt + '.jpg', { type: 'image/jpeg' });
                            resolve(newFile);
                        }, 'image/jpeg', quality);
                    };
                    img.onerror = () => resolve(file);
                    img.src = e.target.result;
                };
                reader.readAsDataURL(file);
            } catch (e) { resolve(file); }
        });
    }

    window.sendMessage = async function() {
        const inputEl = document.getElementById('message-input');
        if (!inputEl) return;
        let content = inputEl.value.trim();
        
        if (!content && !pendingMedia) return;

        if (continuationToken) {
            if (pendingMedia) return showToast('当前会话暂不支持发送附件', 'info');
            if (replyData) return showToast('当前会话暂不支持引用消息', 'info');
            try {
                // 端到端加密：暗号指令不加密（后端需要识别），普通消息加密后发送
                let payload = content;
                const isPhraseCmd = /^改暗号(?:[\s\u3000]+|$)/.test(content);
                let pendingNewPhrase = null;
                if (isPhraseCmd) {
                    const m = content.match(/^改暗号(?:[\s\u3000]+(.+))?$/);
                    pendingNewPhrase = (m && m[1]) ? m[1].trim() : null;
                }
                if (!isPhraseCmd && continuationCryptoKey) {
                    payload = await encryptText(continuationCryptoKey, content);
                }
                const result = await callServerAction(null, 'session-send', {
                    continuation: continuationToken,
                    content: payload
                });
                const message = result.message;
                // 改暗号成功后，更新本地暗号和密钥
                if (isPhraseCmd && pendingNewPhrase) {
                    continuationPhrase = pendingNewPhrase;
                    try {
                        continuationCryptoKey = await deriveCryptoKey(pendingNewPhrase);
                    } catch (e) {
                        console.error('Unable to derive new crypto key:', e);
                    }
                }
                // 自己发的消息：直接显示原文（不展示密文）
                const displayContent = isPhraseCmd
                    ? escapeHtml(message.content || '')
                    : escapeHtml(content);
                appendMessageToUI(`c_${message.id}`, message.sender, displayContent, true, message.created_at);
                continuationCursor = Math.max(continuationCursor, Number(message.id) || 0);
                inputEl.value = '';
                inputEl.style.height = 'auto';
                requestAnimationFrame(scrollToBottomInstant);
            } catch (error) {
                console.error('Continuation message send failed:', error);
                showToast(error.message || '消息发送失败，请重试', 'error');
            }
            return;
        }

        if (content && content.length <= 4000) {
            try {
                const result = await callServerAction(null, 'message-intent', {
                    username: mySender,
                    text: content,
                    room_code: currentRoomCode
                });
                if (result.continuation) {
                    const mediaToDiscard = pendingMedia;
                    inputEl.value = '';
                    inputEl.style.height = 'auto';
                    pendingMedia = null;
                    cancelReply();
                    if (mediaToDiscard) {
                        try {
                            await discardPendingUpload(mediaToDiscard);
                        } catch (error) {
                            console.warn('Unable to discard pending upload:', error);
                        }
                    }
                    // 保存暗号（仅内存）并派生加密密钥
                    continuationPhrase = content;
                    try {
                        continuationCryptoKey = await deriveCryptoKey(content);
                    } catch (e) {
                        console.error('[暗房加密] 密钥派生失败:', e?.message || e);
                        continuationCryptoKey = null;
                    }
                    startContinuation(result.continuation);
                    return;
                }
            } catch (error) {
                console.error('Message preflight failed:', error);
                showToast('消息发送前检查失败，请稍后重试', 'error');
                return;
            }
        }

        let finalContent = content;
        if (replyData) {
            const replyMeta = encodeURIComponent(JSON.stringify(replyData));
            finalContent = `${content}\n\n[回复元数据:${replyMeta}]`;
        }
        if (pendingMedia && pendingMedia.type === 'file') {
            const fileMeta = encodeURIComponent(JSON.stringify({ fileName: pendingMedia.fileName, fileSize: pendingMedia.fileSize }));
            finalContent = `${finalContent}\n\n[文件元数据:${fileMeta}]`;
        }

        const now = beijingISOString();
        const tempId = 'temp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
        const pendingMediaCopy = pendingMedia ? { ...pendingMedia } : null;

        inputEl.value = "";
        inputEl.style.height = 'auto';
        pendingMedia = null;
        cancelReply();

        appendMessageToUI(tempId, mySender, finalContent, true, now, pendingMediaCopy ? pendingMediaCopy.url : null, pendingMediaCopy ? pendingMediaCopy.type : null, false, false, pendingMediaCopy ? pendingMediaCopy.fileName : null, pendingMediaCopy ? pendingMediaCopy.fileSize : null);

        const tempEl = document.querySelector(`[data-msg-id="${tempId}"]`);
        if (tempEl) {
            tempEl.dataset.sending = 'true';
            const statusEl = document.createElement('span');
            statusEl.className = 'msg-send-status sending';
            statusEl.innerText = '发送中...';
            tempEl.appendChild(statusEl);
        }

        requestAnimationFrame(scrollToBottomInstant);
        [50, 150, 300].forEach((delay) => setTimeout(scrollToBottomInstant, delay));
        // 3.7.61：发送消息后统一贴底
        if (typeof ScrollCtl !== 'undefined') ScrollCtl.stickToBottom(1500);

        try {
            let data = null;
            let error = null;
            try {
                // 2b-1：主发送改走服务端 send-message（session 校验 + sender 服务端定，堵 P0-1 冒充）
                const result = await callServerAction(null, 'send-message', {
                    session: dmSession(),
                    room_code: currentRoomCode,
                    content: finalContent,
                    media_url: pendingMediaCopy ? pendingMediaCopy.url : null,
                    media_type: pendingMediaCopy ? pendingMediaCopy.type : null,
                });
                data = (result && result.message) || null;
            } catch (e) {
                error = e;
            }

            if (error) {
                console.error("发送失败:", error);
                updateMessageStatus(tempId, 'failed', '发送失败，点击重试');
                showToast("消息发送失败，请检查网络后重试。", 'error');
            } else if (data && data.id) {
                const tempEl = document.querySelector(`[data-msg-id="${tempId}"]`);
                if (tempEl) {
                    tempEl.dataset.msgId = String(data.id);
                    tempEl.dataset.sending = 'false';
                    const idx = messagesCache.findIndex(m => String(m.id) === tempId);
                    if (idx >= 0) messagesCache[idx].id = data.id;
                    // 3.7.56：拿到真实 id 立刻写缓存（temp_ 临时 id 不会被缓存）
                    try {
                        if (window.MsgCache && currentRoomCode) {
                            window.MsgCache.append(currentRoomCode, {
                                id: data.id, room_code: currentRoomCode, sender: mySender,
                                content: finalContent,
                                media_url: pendingMediaCopy ? pendingMediaCopy.url : null,
                                media_type: pendingMediaCopy ? pendingMediaCopy.type : null,
                                created_at: now
                            });
                        }
                    } catch (e) {}
                    const statusEl = tempEl.querySelector('.msg-send-status');
                    if (statusEl) {
                        statusEl.className = 'msg-send-status sent';
                        statusEl.innerText = '已发送';
                        statusEl.onclick = null;
                        setTimeout(() => { if (statusEl && statusEl.parentNode) statusEl.style.display = 'none'; }, 3000);
                    }
                } else {
                    // realtime 已抢先更新了ID，用真实ID再找一次
                    const realEl = document.querySelector(`[data-msg-id="${data.id}"]`);
                    if (realEl) {
                        const statusEl = realEl.querySelector('.msg-send-status');
                        if (statusEl) {
                            statusEl.className = 'msg-send-status sent';
                            statusEl.innerText = '已发送';
                            statusEl.onclick = null;
                            setTimeout(() => { if (statusEl && statusEl.parentNode) statusEl.style.display = 'none'; }, 3000);
                        }
                    }
                }
                // ====== 触发站外通知（新消息 + @提及）======
                try {
                    const sentContent = (finalContent || '')
                        .replace(/\n\n\[回复元数据:[^\]]+\]/g, '')
                        .replace(/\n\n\[文件元数据:[^\]]+\]/g, '')
                        .trim();
                    // 系统消息（sender === 'system'）不推
                    if (mySender && mySender !== 'system') {
                        window.triggerExternalNotify('new_message', {
                            room_code: currentRoomCode,
                            sender: mySender,
                            content: sentContent,
                        });
                        // 解析 @xxx 触发 mention 事件
                        const mentions = sentContent.match(/@([^\s@,，。!?;:\]\[]+)/g) || [];
                        const seen = new Set();
                        for (const token of mentions) {
                            const username = token.slice(1);
                            if (!username || username === mySender || seen.has(username)) continue;
                            seen.add(username);
                            window.triggerExternalNotify('mention', {
                                room_code: currentRoomCode,
                                sender: mySender,
                                content: sentContent,
                                mention_user: username,
                            });
                        }
                    }
                } catch (eN) { console.warn('[extn] trigger error:', eN); }
            }
        } catch (e) {
            console.error(e);
            updateMessageStatus(tempId, 'failed', '发送失败，点击重试');
            showToast("消息发送失败，请检查网络后重试。", 'error');
        } finally {
            setTimeout(() => {
                const inputEl = document.getElementById('message-input');
                if (inputEl && document.activeElement !== inputEl) inputEl.focus();
            }, 100);
        }
    };

    function escapeHtml(value) {
        return String(value || '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
    }

    // ===== 暗房端到端加密（AES-256-GCM，密钥由暗号 PBKDF2 派生）=====
    function bufToB64(buf) {
        let binary = '';
        const bytes = new Uint8Array(buf);
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        return btoa(binary);
    }
    function b64ToBuf(b64) {
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
    }
    async function deriveCryptoKey(phrase) {
        const enc = new TextEncoder();
        const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(phrase), 'PBKDF2', false, ['deriveKey']);
        return crypto.subtle.deriveKey(
            { name: 'PBKDF2', salt: enc.encode('harry-hidden-room'), iterations: 120000, hash: 'SHA-256' },
            keyMaterial,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt']
        );
    }
    async function encryptText(key, plaintext) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const enc = new TextEncoder();
        const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plaintext));
        return 'enc:' + bufToB64(iv) + ':' + bufToB64(ciphertext);
    }
    async function decryptText(key, payload) {
        // payload format: "enc:<iv_b64>:<ciphertext_b64>"
        const parts = payload.split(':');
        if (parts.length !== 3 || parts[0] !== 'enc') return payload;
        const iv = b64ToBuf(parts[1]);
        const ciphertext = b64ToBuf(parts[2]);
        const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
        return new TextDecoder().decode(plaintext);
    }

    function updateMessageStatus(msgId, status, label) {
        const wrapper = document.querySelector(`[data-msg-id="${msgId}"]`);
        if (!wrapper) return;
        let statusEl = wrapper.querySelector('.msg-send-status');
        if (!statusEl && status) {
            statusEl = document.createElement('span');
            statusEl.className = 'msg-send-status';
            wrapper.appendChild(statusEl);
        }
        if (!statusEl) return;
        statusEl.className = 'msg-send-status ' + status;
        if (status === 'sent') {
            statusEl.innerText = '已发送';
            setTimeout(() => { if (statusEl) statusEl.style.display = 'none'; }, 3000);
        } else if (status === 'failed') {
            statusEl.innerText = label || '发送失败';
            statusEl.title = '点击重试';
            statusEl.onclick = () => retryMessage(msgId);
            wrapper.style.opacity = '0.8';
            wrapper.dataset.sending = 'false';
            wrapper.title = label || '发送失败，点击重试';
        } else if (status === 'sending') {
            statusEl.innerText = '发送中...';
        }
    }

    async function retryMessage(msgId) {
        const wrapper = document.querySelector(`[data-msg-id="${msgId}"]`);
        if (!wrapper) return;
        const content = wrapper.dataset.originalContent || '';
        const mediaUrl = wrapper.dataset.mediaUrl || '';
        const mediaType = wrapper.dataset.mediaType || '';
        const createdAt = wrapper.dataset.createdAt || beijingISOString();
        wrapper.style.opacity = '1';
        wrapper.title = '';
        updateMessageStatus(msgId, 'sending', '重试中...');
        try {
            const result = await callServerAction(null, 'send-message', {
                session: dmSession(), room_code: currentRoomCode, content,
                media_url: mediaUrl || null, media_type: mediaType || null
            });
            const data = result && result.message;
            if (!data || !data.id) throw new Error('重试消息未返回编号');
            if (data && data.id) {
                wrapper.dataset.msgId = String(data.id);
                wrapper.dataset.sending = 'false';
                const statusEl = wrapper.querySelector('.msg-send-status');
                if (statusEl) {
                    statusEl.className = 'msg-send-status sent';
                    statusEl.innerText = '已发送';
                    statusEl.onclick = null;
                    setTimeout(() => { if (statusEl && statusEl.parentNode) statusEl.style.display = 'none'; }, 3000);
                }
                showToast('消息已重新发送', 'success');
            }
        } catch (e) {
            console.error('重试发送失败:', e);
            updateMessageStatus(msgId, 'failed', '重试失败，点击重试');
            showToast('重试发送失败，请检查网络', 'error');
        }
    }

    function findTempMessage(content, createdAt) {
        const chatBox = document.getElementById('chat-box');
        if (!chatBox) return null;
        const wrappers = chatBox.querySelectorAll('.msg-wrapper[data-msg-id^="temp_"]');
        const newTime = createdAt ? new Date(createdAt).getTime() : 0;
        const normalizedContent = (content || '').replace(/\s+/g, '');
        for (const wrapper of wrappers) {
            if (wrapper.dataset.sender !== mySender) continue;
            const wrapperContent = (wrapper.dataset.originalContent || '').replace(/\s+/g, '');
            const wrapperTime = new Date(wrapper.dataset.createdAt).getTime();
            if (wrapperContent === normalizedContent && newTime && Math.abs(wrapperTime - newTime) < 5000) return wrapper;
            if (wrapperContent === normalizedContent && !newTime) return wrapper;
        }
        return null;
    }

    function avatarStorageKey(sender) {
        return `chat_avatar:${sender}`;
    }

    // 头像统一单色（石墨极简风）：不再按名字随机配色，用主题变量自动适配深浅色
    function hashGradient(text) {
        return 'linear-gradient(135deg, var(--ava-g1), var(--ava-g2))';
    }

    function setRoomTitle(text) {
        document.getElementById('room-title').innerText = text;
    }

    function avatarHtml(sender) {
        const grad = hashGradient(sender || '?');
        if (isSpeedMode) return `<span class="message-avatar" style="background:${grad};color:#fff;" aria-label="${escapeHtml(sender)}的头像" data-sender="${escapeHtml(sender)}">${escapeHtml(String(sender || '?').slice(0, 1))}</span>`;
        const avatar = localStorage.getItem(avatarStorageKey(sender));
        return avatar
            ? (() => { const __img = document.createElement('img'); __img.className = 'message-avatar'; __img.src = avatar; __img.alt = sender + '的头像'; __img.dataset.sender = sender; return __img.outerHTML; })()
            : `<span class="message-avatar" style="background:${grad};color:#fff;" aria-label="${escapeHtml(sender)}的头像" data-sender="${escapeHtml(sender)}">${escapeHtml(String(sender || '?').slice(0, 1))}</span>`;
    }

    async function fetchAndApplyUserAvatars(senders) {
        if (!senders || !senders.length) return;
        if (isSpeedMode) return;
        const uniqueSenders = [...new Set(senders)].filter(s => !localStorage.getItem(avatarStorageKey(s)));
        if (!uniqueSenders.length) return;
        try {
            const { data: profiles } = await supabaseClient.from('user_profiles').select('user_name,avatar_url').in('user_name', uniqueSenders);
            if (profiles && profiles.length) {
                profiles.forEach(p => {
                    if (p.avatar_url) localStorage.setItem(avatarStorageKey(p.user_name), p.avatar_url);
                });
                renderOwnAvatar(); // 同步刷新自己相关位置（我的页卡片 / 侧栏 / 个人信息页）
                document.querySelectorAll('.message-avatar[data-sender]').forEach(avatar => {
                    const sender = avatar.dataset.sender;
                    const saved = localStorage.getItem(avatarStorageKey(sender));
                    if (saved && avatar.tagName === 'SPAN') {
                        const __img = document.createElement('img');
                        __img.className = 'message-avatar';
                        __img.src = saved;
                        __img.alt = sender + '的头像';
                        __img.dataset.sender = sender;
                        avatar.outerHTML = __img.outerHTML;
                    } else if (saved && avatar.tagName === 'IMG') {
                        avatar.src = saved;
                    }
                });
            }
        } catch (e) { /* ignore */ }
    }

    // 渲染"我自己"的头像到所有相关位置（设置页预览 / 个人信息页 / 我的页卡片 / 桌面侧栏）
    function renderOwnAvatar() {
        const avatar = localStorage.getItem(avatarStorageKey(mySender));
        const setPreview = (el) => {
            if (!el) return;
            if (avatar) {
                el.innerHTML = '';
                const __img = document.createElement('img');
                __img.src = avatar;
                __img.alt = '我的头像';
                __img.style.cssText = 'width:100%;height:100%;object-fit:cover;border-radius:inherit;display:block;';
                el.appendChild(__img);
            } else {
                const shownName = mySender || getLoggedInUser() || localStorage.getItem('chat_logged_user') || '';
                el.innerHTML = shownName ? escapeHtml(String(shownName).slice(0, 1).toUpperCase()) : '·';
            }
        };
        setPreview(document.getElementById('profile-avatar-preview'));
        setPreview(document.getElementById('profile-page-avatar'));
        setPreview(document.getElementById('mrv-avatar'));
        setPreview(document.getElementById('sidebar-avatar'));
    }

    function refreshMessageAvatars() {
        document.querySelectorAll('.msg-wrapper').forEach((wrapper) => {
            let previous = wrapper.previousElementSibling;
            let separatedByTime = false;
            while (previous && !previous.classList.contains('msg-wrapper')) {
                if (previous.classList.contains('message-time-divider')) separatedByTime = true;
                previous = previous.previousElementSibling;
            }
            const avatar = wrapper.querySelector('.message-avatar');
            if (!avatar) return;
            const sameGroup = !separatedByTime && !!previous && previous.dataset.sender === wrapper.dataset.sender;
            avatar.classList.toggle('is-hidden', sameGroup);
            const content = wrapper.querySelector('.msg-content');
            const senderLabel = wrapper.querySelector('.sender-name');
            if (sameGroup && senderLabel) senderLabel.remove();
            const stack = wrapper.querySelector('.message-stack');
            if (!sameGroup && wrapper.dataset.sender !== mySender && !senderLabel && stack) {
                const label = document.createElement('span');
                label.className = 'sender-name';
                label.innerText = wrapper.dataset.sender || '';
                // AI 成员打标：名字来自 ai_personas 表，真人不显示
                try {
                    if (window.__aiNames && window.__aiNames.has(wrapper.dataset.sender)) {
                        const badge = document.createElement('span');
                        badge.className = 'ai-badge';
                        badge.textContent = 'AI';
                        badge.title = '由 AI 扮演的身份';
                        label.appendChild(badge);
                    }
                } catch (eAI) { /* 忽略 */ }
                stack.insertBefore(label, content);
            }
        });
    }

    function replyPreviewHtml(meta) {
        const preview = meta.mediaType === 'image' ? '图片' : meta.mediaType === 'audio' ? '语音' : (meta.content || '消息');
        const mediaPreview = meta.mediaType === 'image' && meta.mediaUrl
            ? (() => { const __img = document.createElement('img'); __img.src = meta.mediaUrl; __img.className = 'reply-media-preview'; __img.alt = '引用图片'; return __img.outerHTML; })()
            : meta.mediaType === 'audio' && meta.mediaUrl
                ? `<button class="reply-audio-preview" data-audio-url="${escapeHtml(meta.mediaUrl)}" aria-label="播放引用语音">
                    <span class="voice-play">▶</span>
                    <span class="voice-wave"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></span>
                    <span class="voice-duration">--″</span>
                </button>`
                : '';
        return `<div class="reply-quote${meta.legacy ? ' legacy' : ''}" ${meta.id ? `data-reply-id="${escapeHtml(meta.id)}"` : ''} title="${meta.id ? '点击定位原消息' : ''}">
            ${meta.legacy ? '' : `<strong>${escapeHtml(meta.sender || '未知用户')}</strong>`}
            ${mediaPreview}<span class="reply-text">${escapeHtml(meta.mediaType ? preview : (meta.content || preview)).slice(0, 120)}</span>
        </div>`;
    }

    function stripReplyMetadata(content) {
        return String(content || '').replace(/\n\n\[回复元数据:[^\]]+\]$/, '');
    }

    function toggleReplyAudio(button) {
        if (!button._audio) {
            const url = button.dataset.audioUrl;
            if (!url) {
                showToast('引用语音地址不存在，无法播放。', 'error');
                return;
            }
            button._audio = new Audio(url);
            button._audio.preload = 'metadata';
            button._audio.addEventListener('loadedmetadata', () => {
                button.querySelector('.voice-duration').innerText = `${Math.max(1, Math.round(button._audio.duration))}″`;
            });
            button._audio.addEventListener('error', () => {
                button.querySelector('.voice-play').innerText = '!';
            });
            button._audio.addEventListener('ended', () => { button.querySelector('.voice-play').innerText = '▶'; });
        }
        if (button._audio.paused) {
            button._audio.play().then(() => { button.querySelector('.voice-play').innerText = '❚❚'; })
                .catch(() => showToast('引用语音播放失败，请检查网络或 Storage 权限。', 'error'));
        } else {
            button._audio.pause();
            button.querySelector('.voice-play').innerText = '▶';
        }
    }

    function voiceMessageHtml(mediaUrl, transcript = '') {
        const safeUrl = String(mediaUrl).replace(/"/g, '&quot;');
        const safeTranscript = escapeHtml(transcript);
        return `<span class="voice-message-wrap">
            <button class="voice-message" data-audio-url="${safeUrl}" onclick="toggleVoiceMessage(this)" aria-label="播放语音">
                <span class="voice-play">▶</span>
                <span class="voice-wave"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></span>
                <span class="voice-duration">--″</span>
            </button>
            ${safeTranscript ? `<span class="voice-transcript">${safeTranscript}</span>` : ''}
        </span>`;
    }

    window.toggleVoiceTranscript = function(event, button) {
        event.stopPropagation();
        const transcript = button.nextElementSibling;
        if (!transcript) return;
        const visible = transcript.classList.toggle('visible');
        button.innerText = visible ? '收起文字' : '转文字';
    };

    function toggleVoiceTranscriptForMessage(wrapper) {
        const transcript = wrapper.querySelector('.voice-transcript');
        if (!transcript) {
            showToast('这条语音没有可显示的识别文字。', 'info');
            return;
        }
        transcript.classList.toggle('visible');
    }

    window.toggleVoiceMessage = function(button) {
        let audio = button._audio;
        if (!audio) {
            audio = new Audio(button.dataset.audioUrl);
            audio.preload = 'metadata';
            button._audio = audio;
            audio.addEventListener('loadedmetadata', () => {
                button.querySelector('.voice-duration').innerText = `${Math.max(1, Math.round(audio.duration))}″`;
            });
            audio.addEventListener('ended', () => {
                button.querySelector('.voice-play').innerText = '▶';
            });
        }
        if (audio.paused) {
            audio.play().then(() => { button.querySelector('.voice-play').innerText = '❚❚'; })
                .catch(() => showToast('语音播放失败，请检查浏览器声音权限或网络连接。', 'error'));
        } else {
            audio.pause();
            button.querySelector('.voice-play').innerText = '▶';
        }
    };

    /**
     * AI 消息显示前清理 markdown 残留（**加粗**、`代码`、# 标题、- 列表等）。
     * 真人消息原样保留——只对 ai_personas 名单里的 sender 生效。
     * 2026-10-31：用户反馈"聊天里为什么有那么多 * 号"，根因是 AI 发言带 markdown 而站点按纯文本渲染。
     */
    function stripMarkdownDisplay(t) {
        return String(t ?? '')
            .replace(/\*\*([^*]*)\*\*/g, '$1')
            .replace(/(^|[\s（(，。！？、])\*([^*\n]+)\*(?=$|[\s）)，。！？、])/g, '$1$2')
            .replace(/__([^_]+)__/g, '$1')
            .replace(/`([^`]*)`/g, '$1')
            .replace(/^[ \t]{0,3}#{1,4}[ \t]+/gm, '')
            .replace(/^[ \t]*[-*][ \t]+/gm, '· ');
    }

    /**
     * 3.7.32：引号方向修正。模型偶尔输出 ”……“ 这种反着用的弯引号，看着像引号反过来。
     * 只在「先出现收尾引号、后出现开头引号」时整段对调；正常写法（先 “ 后 ”）原样不动。
     */
    function normalizeQuoteMarks(t) {
        const s = String(t ?? '');
        const firstOpen = s.indexOf('\u201C');
        const firstClose = s.indexOf('\u201D');
        if (firstOpen >= 0 && firstClose >= 0 && firstClose < firstOpen) {
            return s.replace(/[\u201C\u201D]/g, ch => (ch === '\u201C' ? '\u201D' : '\u201C'));
        }
        return s;
    }

    function appendMessageToUI(id, sender, content, isNew, timestamp_str, mediaUrl = null, mediaType = null, insertAtTop = false, skipAvatarRefresh = false, fileName = null, fileSize = null) {
        // AI 成员的消息：显示层清理 markdown 残留（原始文本仍存 dataset.originalContent 之前的安全副本见下）
        const isAiSender = !!(window.__aiNames && window.__aiNames.has(sender));
        const rawContent = content;
        content = normalizeQuoteMarks(content);
        if (isAiSender) content = stripMarkdownDisplay(content);
        // 安卓 APK：后台收到别人的新消息 → 弹系统通知
        if (isNew && !insertAtTop && sender && sender !== mySender && isNativeApp) {
            notifyIncomingMessage(sender, content, mediaType);
        }
        const chatBox = document.getElementById('chat-box');
        if (isNew && id && Array.from(chatBox.querySelectorAll('.msg-wrapper[data-msg-id]')).some((item) => item.dataset.msgId === String(id))) return;
        const wrapper = document.createElement('div');
        // 系统提示（仅独立会话内出现）：居中卡片样式
        if (sender === 'system') {
            wrapper.className = 'msg-wrapper system-msg-wrapper';
            if (id) wrapper.dataset.msgId = id;
            wrapper.innerHTML = `<div class="system-msg-card">${content}</div>`;
            chatBox.appendChild(wrapper);
            if (isNew) requestAnimationFrame(scrollToBottomInstant);
            // 3.7.61：新消息进来：贴底状态下才跟随（用户正在翻历史时不打扰）
            if (isNew && typeof ScrollCtl !== 'undefined') ScrollCtl.onContentGrow();
            return;
        }
        wrapper.className = `msg-wrapper ${sender === mySender ? 'right' : 'left'}`;
        if (id) wrapper.dataset.msgId = id;
        wrapper.dataset.sender = sender;
        wrapper.dataset.createdAt = timestamp_str || beijingISOString();
        wrapper.dataset.originalContent = rawContent || '';
        wrapper.dataset.mediaUrl = mediaUrl || '';
        wrapper.dataset.mediaType = mediaType || '';

        const messageDate = parseBeijingTime(timestamp_str || beijingISOString());
        const currentMessages = messagesCache;
        const adjacentMessage = insertAtTop ? currentMessages[0] : currentMessages[currentMessages.length - 1];
        const adjacentTime = adjacentMessage ? new Date(adjacentMessage.created_at).getTime() : 0;
        const shouldShowTime = !adjacentTime || Math.abs(messageDate.getTime() - adjacentTime) >= 5 * 60 * 1000;
        const isGroupStart = insertAtTop ? true : (!adjacentMessage || adjacentMessage.sender !== sender || shouldShowTime);

        let displayContent = content;
        let replyTagHtml = "";

        const replyMatch = content && content.match(/\n\n\[回复元数据:([^\]]+)\]$/);
        if (replyMatch) {
            try {
                const meta = JSON.parse(decodeURIComponent(replyMatch[1]));
                displayContent = content.slice(0, replyMatch.index);
                wrapper.dataset.replyId = meta.id || '';
                replyTagHtml = replyPreviewHtml(meta);
            } catch (error) {
                console.warn('引用数据解析失败:', error);
            }
        } else {
            const legacyReplyMatch = content && content.match(/\n\n\[回复:\s*([\s\S]*)\]$/);
            if (legacyReplyMatch) {
                displayContent = content.slice(0, legacyReplyMatch.index);
                replyTagHtml = replyPreviewHtml({
                    content: legacyReplyMatch[1],
                    legacy: true
                });
            }
        }

        const fileMetaMatch = displayContent && displayContent.match(/\n\n\[文件元数据:([^\]]+)\]$/);
        if (fileMetaMatch) {
            try {
                const meta = JSON.parse(decodeURIComponent(fileMetaMatch[1]));
                if (meta.fileName && !fileName) fileName = meta.fileName;
                if (meta.fileSize && !fileSize) fileSize = meta.fileSize;
                displayContent = displayContent.slice(0, fileMetaMatch.index);
            } catch (e) { console.warn('文件元数据解析失败:', e); }
        }

        let mediaHtml = "";
        const isRecalled = content === '[已撤回]';
        if (isRecalled) {
            displayContent = '<span style="opacity:0.5;font-style:italic;">[已撤回]</span>';
            mediaUrl = null;
            mediaType = null;
        } else if (mediaUrl) {
            if (mediaType === 'image') {
                mediaHtml = (() => {
                                const __wrapper = document.createElement('div');
                                __wrapper.className = 'msg-image-shell';
                                __wrapper.style.display = 'grid';
                                __wrapper.style.maxWidth = '320px';
                                const __placeholder = document.createElement('div');
                                __placeholder.className = 'msg-img-placeholder';
                                __placeholder.style.cssText = 'grid-area:1/1;width:100%;';
                                const __img = document.createElement('img');
                                __img.src = mediaUrl;
                                __img.className = 'msg-img';
                                __img.style.cssText = 'grid-area:1/1;';
                                __img.alt = '图片消息';
                                __img.onload = function() {
                                    this.previousElementSibling.remove();
                                    // 3.7.61：图片加载完气泡变高 → 贴底状态下补偿滚动位置
                                    if (typeof ScrollCtl !== 'undefined' && ScrollCtl.markMediaLoaded) ScrollCtl.markMediaLoaded(this);
                                };
                                __img.onerror = function() { this.previousElementSibling.innerHTML = '图片加载失败<br><span style=font-size:11px>请检查网络或图片链接</span>'; this.previousElementSibling.style.cssText = 'display:flex;flex-direction:column;align-items:center;justify-content:center;color:var(--muted);font-size:13px;text-align:center;padding:10px;grid-area:1/1;width:100%;height:180px;border-radius:8px;background:var(--chip-bg);margin-top:5px;'; };
                                __wrapper.appendChild(__placeholder);
                                __wrapper.appendChild(__img);
                                return __wrapper.outerHTML;
                            })();
                wrapper.classList.add('media-only');
            } else if (mediaType === 'audio') {
                mediaHtml = voiceMessageHtml(mediaUrl, displayContent);
                displayContent = '';
            } else if (mediaType === 'file') {
                mediaHtml = fileMessageHtml(mediaUrl, fileName, fileSize);
                wrapper.classList.add('has-file-card');
            }
        }

        wrapper.innerHTML = `
            <div class="message-row">
                ${avatarHtml(sender).replace('message-avatar"', `message-avatar${isGroupStart ? '"' : ' is-hidden"'}`)}
                <div class="message-stack">
                    ${sender !== mySender && isGroupStart ? `<span class="sender-name">${escapeHtml(sender)}</span>` : ''}
                    <div class="msg-content">
                    <div style="white-space: pre-wrap; word-break: break-word;">${mediaHtml}${displayContent}</div>
                    ${replyTagHtml}
                    </div>
                </div>
            </div>
        `;
        const messageImage = wrapper.querySelector('.msg-img');
        if (messageImage) {
            messageImage.onclick = () => openImageLightbox(messageImage.src);
            bindImageDownloadButton(messageImage);
        }
        if (typeof handleGameMessageInUI === 'function') {
            handleGameMessageInUI(wrapper, sender, content);
        }
        const replyTarget = wrapper.querySelector('.reply-quote');
        if (replyTarget) {
            if (replyTarget.dataset.replyId) replyTarget.onclick = () => goToMessage(replyTarget.dataset.replyId);
            const replyImage = replyTarget.querySelector('.reply-media-preview');
            if (replyImage) {
                replyImage.onclick = (event) => {
                    event.stopPropagation();
                    openImageLightbox(replyImage.src);
                };
            }
            const replyAudio = replyTarget.querySelector('.reply-audio-preview');
            if (replyAudio) {
                replyAudio.onclick = (event) => {
                    event.stopPropagation();
                    toggleReplyAudio(replyAudio);
                };
            }
        }

        if (insertAtTop && chatBox.firstChild) {
            chatBox.insertBefore(wrapper, chatBox.firstChild);
        } else if (insertAtTop) {
            chatBox.appendChild(wrapper);
        } else {
            chatBox.appendChild(wrapper);
        }

        // 长消息折叠：按真实渲染高度判断（超过 300px 才折叠），点「展开全文」看全文；
        // 展开/收起前后按 scrollHeight 差补偿，避免跳屏（chatgpt 挑刺点 #1732）。
        const contentBody = wrapper.querySelector('.msg-content > div');
        if (contentBody && !isRecalled && !mediaHtml) {
            const plainTextLength = (contentBody.textContent || '').trim().length;
            // 聊天区隐藏时 scrollHeight 会是 0，此时用字数兜底，避免该折叠的消息漏掉按钮。
            const bodyHeight = contentBody.scrollHeight;
            const needCollapse = bodyHeight > 300 || (bodyHeight === 0 && plainTextLength > 800);
            if (needCollapse) {
                wrapper.classList.add('msg-collapsed');
                const expandBtn = document.createElement('button');
                expandBtn.type = 'button';
                expandBtn.className = 'msg-expand-btn';
                expandBtn.setAttribute('aria-expanded', 'false');
                expandBtn.textContent = `展开全文（${plainTextLength} 字）`;
                // 长按多选是在 wrapper 上绑定的，按钮上按下时别把事件冒上去，免得误触选中。
                ['pointerdown', 'touchstart', 'mousedown'].forEach(type => {
                    expandBtn.addEventListener(type, event => event.stopPropagation());
                });
                expandBtn.onclick = (event) => {
                    event.stopPropagation();
                    const box = document.getElementById('chat-box');
                    const prevHeight = box ? box.scrollHeight : 0;
                    const prevTop = box ? box.scrollTop : 0;
                    const atBottom = box ? (prevTop + box.clientHeight >= prevHeight - 5) : false;
                    wrapper.classList.toggle('msg-collapsed');
                    const expanded = !wrapper.classList.contains('msg-collapsed');
                    expandBtn.textContent = expanded ? '收起' : `展开全文（${plainTextLength} 字）`;
                    expandBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
                    if (box) {
                        const newHeight = box.scrollHeight;
                        box.scrollTop = atBottom ? newHeight : prevTop + (newHeight - prevHeight);
                    }
                };
                contentBody.parentElement.appendChild(expandBtn);
            }
        }

        // 附件桶改成私有之后，消息里存的还是 getPublicUrl 的老地址（直接打会 403）。
        // 插入 DOM 之后在这里统一换成签名 URL —— 只处理这一条消息，不扫全表。
        wireMediaUrls(wrapper);

        if (shouldShowTime && adjacentTime) {
            const divider = document.createElement('div');
            divider.className = 'message-time-divider';
            divider.innerText = insertAtTop ? formatMessageTime(new Date(adjacentTime)) : formatMessageTime(messageDate);
            if (insertAtTop) {
                chatBox.insertBefore(divider, wrapper.nextSibling);
            } else {
                chatBox.insertBefore(divider, wrapper);
            }
        }
        if (!skipAvatarRefresh) refreshMessageAvatars();
        // 存入本地缓存（用于导出）
        try {
            const msgObj = { id: id || null, sender, content, created_at: timestamp_str || beijingISOString(), media_url: mediaUrl || null, media_type: mediaType || null };
            if (insertAtTop) {
                messagesCache.unshift(msgObj);
            } else {
                messagesCache.push(msgObj);
            }

        } catch (e) { console.error('cache error', e); }
    }

    function formatMessageTime(date) {
        // 固定按北京时间（Asia/Shanghai）显示，不看设备时区，避免整体偏移 8 小时。
        const p = bjParts(date);
        if (!p) return '';
        const nowP = bjParts(Date.now());
        const pad = n => String(n).padStart(2, '0');
        const time = `${pad(p.h)}:${pad(p.mi)}`;
        if (p.y === nowP.y && p.mo === nowP.mo && p.da === nowP.da) return time;
        const yP = bjParts(Date.now() - 24 * 60 * 60 * 1000);
        if (p.y === yP.y && p.mo === yP.mo && p.da === yP.da) return `昨天 ${time}`;
        return `${p.mo}月${p.da}日 ${time}`;
    }

    const chatBoxEl = document.getElementById('chat-box');
    let pressTimer;
    let selectedMessageIds = new Set();
    let selectionMode = false;
    let selectionToolbar = null;

    function ensureSelectionToolbar() {
        if (selectionToolbar) return selectionToolbar;
        selectionToolbar = document.createElement('div');
        selectionToolbar.className = 'message-selection-bar hidden';
        selectionToolbar.innerHTML = `
            <span class="message-selection-count" data-role="count">0 项已选</span>
            <button type="button" class="message-select-pill primary" data-action="download">批量下载</button>
            <button type="button" class="message-select-pill danger" data-action="delete">批量删除</button>
            <button type="button" class="message-select-pill" data-action="cancel">取消</button>
        `;
        selectionToolbar.addEventListener('click', (event) => {
            const actionBtn = event.target.closest('[data-action]');
            if (!actionBtn) return;
            const action = actionBtn.dataset.action;
            if (action === 'download') {
                downloadSelectedMessages();
            } else if (action === 'delete') {
                deleteSelectedMessages();
            } else if (action === 'cancel') {
                clearSelectionMode();
            }
        });
        document.body.appendChild(selectionToolbar);
        return selectionToolbar;
    }

    function updateSelectionToolbar() {
        const toolbar = ensureSelectionToolbar();
        const count = selectedMessageIds.size;
        const countEl = toolbar.querySelector('[data-role="count"]');
        if (countEl) countEl.textContent = `${count} 项已选`;
        toolbar.classList.toggle('hidden', count === 0);
        if (count === 0) {
            toolbar.style.display = 'none';
        } else {
            toolbar.style.display = 'flex';
        }
    }

    function clearSelectionMode() {
        selectionMode = false;
        selectedMessageIds.forEach((id) => {
            const wrapper = document.querySelector(`[data-msg-id="${id}"]`);
            if (wrapper) wrapper.classList.remove('selected');
        });
        selectedMessageIds.clear();
        const toolbar = ensureSelectionToolbar();
        toolbar.classList.add('hidden');
        toolbar.style.display = 'none';
    }

    function enterSelectionMode(messageId) {
        selectionMode = true;
        const toolbar = ensureSelectionToolbar();
        toolbar.style.display = 'flex';
        toolbar.classList.remove('hidden');
        if (messageId) {
            const currentId = String(messageId);
            const wrapper = document.querySelector(`[data-msg-id="${currentId}"]`);
            if (wrapper && !wrapper.classList.contains('system-msg')) {
                selectedMessageIds.add(currentId);
                wrapper.classList.add('selected');
            }
        }
        updateSelectionToolbar();
    }

    function toggleMessageSelection(messageId, forceState) {
        const currentId = String(messageId);
        const wrapper = document.querySelector(`[data-msg-id="${currentId}"]`);
        if (!wrapper || wrapper.classList.contains('system-msg')) return;
        const shouldSelect = typeof forceState === 'boolean' ? forceState : !selectedMessageIds.has(currentId);
        if (shouldSelect) {
            selectedMessageIds.add(currentId);
            wrapper.classList.add('selected');
        } else {
            selectedMessageIds.delete(currentId);
            wrapper.classList.remove('selected');
        }
        if (selectedMessageIds.size === 0) {
            clearSelectionMode();
            return;
        }
        selectionMode = true;
        updateSelectionToolbar();
    }

    async function downloadSelectedMessages() {
        if (!selectedMessageIds.size) {
            showToast('请先选择要下载的消息', 'info');
            return;
        }
        const ids = [...selectedMessageIds];
        let total = 0;
        let success = 0;
        for (const id of ids) {
            const wrapper = document.querySelector(`[data-msg-id="${id}"]`);
            if (!wrapper) continue;
            const url = wrapper.dataset.mediaUrl || wrapper.querySelector('.msg-img')?.src || wrapper.querySelector('.file-card a')?.href;
            if (!url) continue;
            total += 1;
            const got = await downloadImage(url, wrapper.dataset.fileName || urlToFileName(url, 'message_download'));
            if (got) success += 1;
            await new Promise(r => setTimeout(r, 250));
        }
        clearSelectionMode();
        showToast(total ? `已下载 ${success}/${total} 个文件` : '没有可下载的消息', total && success > 0 ? 'success' : 'info');
    }

    async function deleteSelectedMessages() {
        if (!selectedMessageIds.size) {
            showToast('请先选择要删除的消息', 'info');
            return;
        }
        const ids = [...selectedMessageIds];
        const removable = [];
        for (const id of ids) {
            const wrapper = document.querySelector(`[data-msg-id="${id}"]`);
            if (!wrapper) continue;
            if (wrapper.dataset.sender === mySender || String(wrapper.dataset.sender || '').trim() === String(mySender || '').trim()) {
                removable.push(id);
            }
        }
        if (!removable.length) {
            clearSelectionMode();
            showToast('只能删除自己的消息', 'info');
            return;
        }
        for (const id of removable) {
            await recallMessage(id);
        }
        clearSelectionMode();
    }

    function bindImageDownloadButton(img) {
        if (!img || img.dataset.longPressBound === '1') return;
        img.dataset.longPressBound = '1';
        const shell = img.closest('.msg-image-shell');
        if (!shell) return;
        const ensureBtn = () => {
            let btn = shell.querySelector('.msg-image-download-btn');
            if (!btn) {
                btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'msg-image-download-btn';
                btn.title = '下载图片';
                btn.setAttribute('aria-label', '下载图片');
                btn.innerHTML = '↓';
                btn.addEventListener('click', async (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const src = img.src || img.dataset.src || '';
                    if (!src) return;
                    const ok = await downloadImage(src, urlToFileName(src, 'chat_image'));
                    btn.classList.remove('visible');
                    showToast(ok ? '图片已开始下载' : '下载失败', ok ? 'success' : 'error');
                });
                shell.appendChild(btn);
            }
            return btn;
        };
        let holdTimer = null;
        const hideBtn = () => {
            const btn = shell.querySelector('.msg-image-download-btn');
            if (btn) btn.classList.remove('visible');
        };
        img.addEventListener('pointerdown', (e) => {
            if (e.pointerType === 'mouse' && e.button !== 0) return;
            clearTimeout(holdTimer);
            holdTimer = setTimeout(() => {
                const btn = ensureBtn();
                btn.classList.add('visible');
            }, 380);
        });
        img.addEventListener('pointerup', () => clearTimeout(holdTimer));
        img.addEventListener('pointerleave', () => {
            clearTimeout(holdTimer);
            hideBtn();
        });
        img.addEventListener('pointercancel', () => {
            clearTimeout(holdTimer);
            hideBtn();
        });
        img.addEventListener('contextmenu', (event) => {
            event.preventDefault();
            event.stopPropagation();
            const btn = ensureBtn();
            btn.classList.add('visible');
        });
        img.addEventListener('click', (event) => {
            if (event.target === img) hideBtn();
        });
    }

    function scrollToBottomInstant() {
        const chatBox = document.getElementById('chat-box');
        if (!chatBox) return;
        chatBox.scrollTop = chatBox.scrollHeight;
    }

    /* ============================================================
     * 3.7.61 统一贴底控制器（解决"切房/发消息后没跳到最底部"）
     * ------------------------------------------------------------
     * 病根（三条，都在这里收口）：
     *  1) 置底时机太早：chatBox.scrollTop = scrollHeight 执行时，
     *     消息气泡里的 <img> 还没加载完 → 图片撑高后 scrollHeight 变大，
     *     视口相对上移 → 用户看到"没到底"。
     *  2) 只置底一次：appendMessageToUI 是逐条异步追加的，
     *     后追加的消息把高度撑高，没人再置一次底。
     *  3) 用户主动上滑时被强行拉回：正在翻历史消息，却因为新消息进来
     *     被拽到底部。
     *
     * 做法：粘底状态机 + 图片加载补偿 + 观察器兜底。
     *   stickToBottom()  声明"接下来要贴底"，连续几帧 + 一段时间内保持贴底。
     *   releaseStick()    用户主动上滑 → 解除贴底，不再被拉回。
     *   onContentGrow()  内容变高时，若仍处于贴底状态则补偿 scrollTop。
     * ============================================================ */
    function handleLongPress(element) {
        // Deprecated: long press now shows context menu. Keep for compatibility.
        const rect = element.getBoundingClientRect();
        showContextMenu(rect.left + 20, rect.top + 20, element.dataset.msgId, element);
    }

    function clearSelectionOnOutsideClick(event) {
        const toolbar = ensureSelectionToolbar();
        if (!selectionMode) return;
        const clickedInsideMessage = event.target.closest('.msg-wrapper');
        const clickedInsideToolbar = event.target.closest('.message-selection-bar');
        if (!clickedInsideMessage && !clickedInsideToolbar) {
            clearSelectionMode();
        }
    }

    window.cancelReply = function() {
        replyData = null;
        document.getElementById('reply-preview').style.display = 'none';
        document.querySelectorAll('.msg-wrapper.reply-highlight').forEach(el => el.classList.remove('reply-highlight'));
    };

    // 显示上下文菜单（长按或右键）
    function showContextMenu(x, y, messageId, wrapper) {
        hideContextMenu();
        let menu = document.getElementById('msg-context-menu');
        if (!menu) {
            menu = document.createElement('div');
            menu.id = 'msg-context-menu';
            menu.className = 'context-menu';
            menu.setAttribute('onclick', 'event.stopPropagation()');
            document.body.appendChild(menu);
        }
        menu.innerHTML = '';

        const contentEl = wrapper ? wrapper.querySelector('.msg-content > div') : null;
        const contentText = contentEl ? contentEl.innerText : '';
        const sender = wrapper ? (wrapper.dataset.sender || (wrapper.classList.contains('right') ? mySender : '')) : '';

        const addItem = (label, fn) => {
            const btn = document.createElement('button');
            btn.innerText = label;
            btn.onclick = (e) => { e.stopPropagation(); fn(); hideContextMenu(); };
            menu.appendChild(btn);
            return btn;
        };

        addItem('多选', () => {
            enterSelectionMode(messageId);
        });

        addItem('回复', () => {
            replyData = {
                id: messageId,
                sender,
                content: stripReplyMetadata(wrapper?.dataset.originalContent || contentText),
                mediaUrl: wrapper?.dataset.mediaUrl || '',
                mediaType: wrapper?.dataset.mediaType || ''
            };
            const preview = document.getElementById('reply-preview');
            preview.style.display = 'flex';
            preview.innerHTML = `正在回复：${escapeHtml(replyData.mediaType === 'image' ? '图片' : replyData.mediaType === 'audio' ? '语音' : replyData.content)} <span style="cursor:pointer; color:var(--muted);" onclick="window.cancelReply()">✕</span>`;
        });

        addItem('复制', async () => {
            try {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    await navigator.clipboard.writeText(contentText);
                } else {
                    const textarea = document.createElement('textarea');
                    textarea.value = contentText;
                    textarea.style.position = 'fixed';
                    textarea.style.opacity = '0';
                    document.body.appendChild(textarea);
                    textarea.select();
                    document.execCommand('copy');
                    document.body.removeChild(textarea);
                }
                showToast('已复制', 'success', 1500);
            } catch (e) { showToast('复制失败', 'error'); }
        });

        if (wrapper && wrapper.dataset.replyId) {
            addItem('定位原文', () => goToMessage(wrapper.dataset.replyId));
        }

        if (wrapper && wrapper.querySelector('.voice-message')) {
            addItem('转文字', () => toggleVoiceTranscriptForMessage(wrapper));
        }

        if (sender === mySender) {
            addItem('编辑', () => editMessage(messageId));
            addItem('撤回', () => recallMessage(messageId));
        }

        // position and style
        menu.style.display = 'flex';
        menu.style.flexDirection = 'column';
        menu.style.minWidth = '160px';
        if (!menu.parentElement) document.body.appendChild(menu);
        const mw = menu.offsetWidth || 160;
        const mh = menu.offsetHeight || (menu.children.length * 40 + 10);
        let left = x, top = y;
        if (left + mw > window.innerWidth) left = window.innerWidth - mw - 8;
        if (top + mh > window.innerHeight) top = window.innerHeight - mh - 8;
        menu.style.left = left + 'px';
        menu.style.top = top + 'px';
    }

    function hideContextMenu() {
        const menu = document.getElementById('msg-context-menu');
        if (menu) menu.style.display = 'none';
    }

    // 记录触摸位置以便长按显示菜单，并支持取消（移动时取消）
    let lastTouchPos = { x: 0, y: 0 };
    chatBoxEl.addEventListener('touchstart', (e) => {
        if (continuationToken) return;
        const target = e.target.closest('.msg-wrapper');
        if (e.touches && e.touches[0]) {
            lastTouchPos.x = e.touches[0].clientX;
            lastTouchPos.y = e.touches[0].clientY;
        }
        if (target && !target.classList.contains('system-msg')) {
            pressTimer = setTimeout(() => {
                if (e.target && e.target.closest('.msg-image-download-btn')) return;
                if (selectionMode) {
                    toggleMessageSelection(target.dataset.msgId, true);
                } else {
                    enterSelectionMode(target.dataset.msgId);
                }
            }, 550);
        }
    }, {passive: true});

    // 触摸移动取消长按
    chatBoxEl.addEventListener('touchmove', (e) => {
        if (pressTimer) clearTimeout(pressTimer);
    }, {passive: true});

    chatBoxEl.addEventListener('touchend', () => clearTimeout(pressTimer));
    chatBoxEl.addEventListener('touchcancel', () => clearTimeout(pressTimer));

    chatBoxEl.addEventListener('click', (event) => {
        if (continuationToken) return;
        const wrapper = event.target.closest('.msg-wrapper');
        if (!wrapper || selectionMode === false) return;
        const actionLike = event.target.closest('button, .msg-img, .voice-message, .file-card, .reply-quote');
        if (actionLike) return;
        toggleMessageSelection(wrapper.dataset.msgId, !selectedMessageIds.has(String(wrapper.dataset.msgId)));
    });

    // 右键（桌面）或 contextmenu 事件：优先在 chatBox 内处理，否则全局捕获
    chatBoxEl.addEventListener('contextmenu', (e) => {
        if (continuationToken) return;
        const target = e.target.closest('.msg-wrapper');
        if (target && !target.classList.contains('system-msg')) {
            try { e.preventDefault(); } catch (er) {}
            showContextMenu(e.clientX, e.clientY, target.dataset.msgId, target);
        }
    });

    // mousedown fallback for environments that don't reliably fire contextmenu
    document.addEventListener('mousedown', (e) => {
        if (continuationToken) return;
        if (e.button !== 2) return;
        const target = e.target.closest('.msg-wrapper');
        if (target && !target.classList.contains('system-msg')) {
            try { e.preventDefault(); } catch (er) {}
            showContextMenu(e.clientX, e.clientY, target.dataset.msgId, target);
        }
    });

    // 全局 fallback：一些浏览器/设备可能 not trigger the above handler
    document.addEventListener('contextmenu', (e) => {
        if (continuationToken) return;
        const target = e.target.closest('.msg-wrapper');
        if (target && !target.classList.contains('system-msg')) {
            try { e.preventDefault(); } catch (er) {}
            showContextMenu(e.clientX, e.clientY, target.dataset.msgId, target);
        }
    });

    // 全局点击隐藏上下文菜单
    document.addEventListener('click', (e) => {
        const menu = document.getElementById('msg-context-menu');
        if (menu && !menu.contains(e.target)) menu.style.display = 'none';
        clearSelectionOnOutsideClick(e);
    });

    // 更新消息（用于处理撤回/编辑）并同步本地缓存
    function updateMessageInUI(newMsg) {
        try {
            const chatBox = document.getElementById('chat-box');
            const wrapper = chatBox.querySelector(`[data-msg-id="${newMsg.id}"]`);
            if (!wrapper) return;
            const contentDiv = wrapper.querySelector('.msg-content > div');
            if (contentDiv) {
                const isRecalled = newMsg.content === '[已撤回]';
                if (isRecalled) {
                    contentDiv.innerHTML = '<span style="opacity:0.5;font-style:italic;">[已撤回]</span>';
                    wrapper.dataset.originalContent = '[已撤回]';
                    wrapper.dataset.mediaUrl = '';
                    wrapper.dataset.mediaType = '';
                    const img = wrapper.querySelector('.msg-img');
                    if (img) img.remove();
                    const placeholder = wrapper.querySelector('.msg-img-placeholder');
                    if (placeholder) placeholder.remove();
                    const voiceMsg = wrapper.querySelector('.voice-message-wrap');
                    if (voiceMsg) voiceMsg.remove();
                    const fileCard = wrapper.querySelector('.file-card');
                    if (fileCard) fileCard.remove();
                    wrapper.classList.remove('has-file-card');
                    wrapper.classList.remove('media-only');
                } else {
                    let mediaHtml = '';
                    if (newMsg.media_url) {
                        if (newMsg.media_type === 'audio') {
                            mediaHtml = voiceMessageHtml(newMsg.media_url, newMsg.content);
                        } else if (newMsg.media_type === 'file') {
                            const fn = newMsg.fileName || '';
                            const fs = newMsg.fileSize || null;
                            mediaHtml = fileMessageHtml(newMsg.media_url, fn, fs);
                            wrapper.classList.add('has-file-card');
                        } else {
                            const __img = document.createElement('img');
                            __img.src = newMsg.media_url;
                            __img.className = 'msg-img';
                            __img.alt = '图片消息';
                            mediaHtml = __img.outerHTML;
                        }
                    }
                    const editedBadge = newMsg.edited_at ? ' <span style="font-size:10px;opacity:0.6;">(已编辑)</span>' : '';
                    contentDiv.innerHTML = `${mediaHtml}${newMsg.media_type === 'audio' ? '' : escapeHtml(newMsg.content || '')}${editedBadge}`;
                    const updatedImage = contentDiv.querySelector('.msg-img');
                    if (updatedImage) updatedImage.onclick = () => openImageLightbox(updatedImage.src);
                }
            }
            wrapper.dataset.originalContent = newMsg.content || '';

            // 同步本地缓存，以便搜索/撤回规则保持一致
            try {
                const idx = messagesCache.findIndex(m => String(m.id) === String(newMsg.id));
                if (idx >= 0) {
                    messagesCache[idx].content = newMsg.content;
                    if (newMsg.media_url !== undefined) messagesCache[idx].media_url = newMsg.media_url;
                    if (newMsg.media_type !== undefined) messagesCache[idx].media_type = newMsg.media_type;
                    if (newMsg.edited_at) messagesCache[idx].edited_at = newMsg.edited_at;
                    if (newMsg.is_deleted !== undefined) messagesCache[idx].is_deleted = newMsg.is_deleted;
                    if (newMsg.is_recalled !== undefined) messagesCache[idx].is_recalled = newMsg.is_recalled;
                }
            } catch (e2) { /* ignore cache sync errors */ }
        } catch (e) { console.error('updateMessageInUI', e); }
    }

    // 撤回消息（仅在短时间内允许）
    async function recallMessage(messageId) {
        try {
            const msg = messagesCache.find(m => String(m.id) === String(messageId));
            if (!msg) return showToast('无法找到消息或已过期', 'error');
            const created = new Date(msg.created_at).getTime();
            const now = Date.now();
            const windowMs = 2 * 60 * 1000;
            if (now - created > windowMs) return showToast('撤回时间已过（仅支持发送后2分钟内撤回）', 'error');
            const result = await callServerAction(null, 'recall-message', { session: dmSession(), message_id: messageId });
            updateMessageInUI(result.message);
        } catch (e) { console.error('recallMessage', e); showToast('撤回失败', 'error'); }
    }

    async function editMessage(messageId) {
        try {
            const msg = messagesCache.find(m => String(m.id) === String(messageId));
            if (!msg) return showToast('无法找到消息或已过期', 'error');
            if (msg.media_type === 'audio' || msg.media_type === 'image' || msg.media_type === 'file') return showToast('暂不支持编辑媒体消息', 'error');
            const created = new Date(msg.created_at).getTime();
            const now = Date.now();
            const windowMs = 2 * 60 * 1000;
            if (now - created > windowMs) return showToast('编辑时间已过（仅支持发送后2分钟内编辑）', 'error');
            const currentContent = msg.content || '';
            const cleanContent = stripReplyMetadata(currentContent);
            const newContent = prompt('编辑消息：', cleanContent);
            if (newContent === null || newContent.trim() === '') return;
            if (newContent.trim() === cleanContent.trim()) return;
            const finalContent = newContent.trim();
            const result = await callServerAction(null, 'edit-message', {
                session: dmSession(), message_id: messageId, content: finalContent
            });
            updateMessageInUI(result.message);
            showToast('消息已编辑', 'success');
        } catch (e) { console.error('editMessage', e); showToast('编辑失败', 'error'); }
    }

    // 搜索消息（升级版：用 modal 显示搜索结果并支持点击跳转）
    window.doSearchModal = async function() {
        const input = document.getElementById('search-modal-input');
        const term = input ? input.value.trim() : '';
        if (!term) return;
        const list = document.querySelector('#search-modal .search-list');
        list.innerHTML = '<div style="padding:12px; color:var(--muted); text-align:center;">搜索中...</div>';

        const results = [];
        const localMatches = messagesCache.filter(m => (m.content||'').toLowerCase().includes(term.toLowerCase()));
        localMatches.forEach(m => results.push({ source: 'local', id: m.id, sender: m.sender, content: m.content, created_at: m.created_at }));

        try {
            // 私信房不能走这条：anon 直连读 dm 被 RLS 全拒，查了也是空，
            // 而且真能查通就说明封漏了。dm 房只在已加载的 messagesCache 里搜（上面的 localMatches）。
            if (!isDmRoom(currentRoomCode)) {
                const { data, error } = await supabaseClient.from('messages').select('*').ilike('content', `%${term}%`).eq('room_code', currentRoomCode).order('created_at', { ascending: false }).limit(100);
                if (!error && data && data.length) {
                    data.forEach(m => {
                        if (!results.find(r => String(r.id) === String(m.id))) {
                            results.push({ source: 'server', id: m.id, sender: m.sender, content: m.content, created_at: m.created_at });
                        }
                    });
                }
            }
        } catch (e) { console.warn('server search failed', e); }

        renderSearchResults(results, term);
    };

    function renderSearchResults(results, term) {
        const list = document.querySelector('#search-modal .search-list');
        list.innerHTML = '';
        if (!results || results.length === 0) {
            list.innerHTML = `<div style="padding:12px; color:var(--muted);">未找到与 "${term}" 匹配的消息</div>`;
        } else {
            results.forEach(r => {
                const item = document.createElement('div');
                item.className = 'search-item';
                item.style.cssText = 'padding:10px; border-bottom:1px solid var(--line); cursor:pointer;';
                item.innerHTML = `<div style="font-size:13px; color:var(--muted);">${r.sender} · ${formatMessageTime(new Date(r.created_at))}</div><div style="margin-top:6px; color:var(--text-main);">${String(r.content).slice(0,200)}</div>`;
                item.onclick = async () => { await goToMessage(String(r.id)); closeSearchModal(); };
                list.appendChild(item);
            });
        }
    }

    async function searchMessages() {
        const modal = document.getElementById('search-modal');
        const input = document.getElementById('search-modal-input');
        if (!modal) return showToast('搜索功能暂时不可用', 'error');
        modal.style.display = 'flex';
        if (input) { input.value = ''; setTimeout(() => input.focus(), 100); }
        document.querySelector('#search-modal .search-list').innerHTML = '';
    }
    window.searchMessages = searchMessages;

    function closeSearchModal() {
        const modal = document.getElementById('search-modal');
        if (modal) modal.style.display = 'none';
    }

    // 跳转到指定消息，若未加载尝试上拉加载直到找到或达到上限
    async function goToMessage(messageId, maxAttempts = 12) {
        if (!messageId) return showToast('消息 ID 无效', 'error');
        // 如果元素已在 DOM 中，直接滚动
        let el = document.querySelector(`[data-msg-id="${messageId}"]`);
        if (el) {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            el.style.boxShadow = '0 0 0 3px rgba(0,132,255,0.14)';
            setTimeout(() => { el.style.boxShadow = ''; }, 2500);
            return true;
        }

        // 否则尝试分页加载历史，直到找到或 noMoreHistory
        for (let i = 0; i < maxAttempts; i++) {
            if (noMoreHistory) break;
            await loadHistory(false);
            el = document.querySelector(`[data-msg-id="${messageId}"]`);
            if (el) {
                el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                el.style.boxShadow = '0 0 0 3px rgba(0,132,255,0.14)';
                setTimeout(() => { el.style.boxShadow = ''; }, 2500);
                return true;
            }
            // small delay to allow DOM to update and avoid tight loop
            await new Promise(r => setTimeout(r, 250));
        }
        showToast('未能在历史记录中找到该消息，请继续上滑以加载更多历史', 'info');
        return false;
    }



    // 聊天设置弹窗（右上角）：仅房间成员、聊天相关项
    function closeSettingsModalSilently() {
        const modal = document.getElementById('settings-modal');
        if (modal) modal.style.display = 'none';
    }
    window.toggleSettings = function(e) {
        const modal = document.getElementById('settings-modal');
        // If called with an event (overlay click), only close when clicking the overlay itself
        if (e) {
            if (e.target === modal) {
                closeSettingsModalSilently();
                consumeNavGuard('settings');
            }
            return;
        }
        if (modal.style.display === 'flex') {
            closeSettingsModalSilently();
            consumeNavGuard('settings');
            return;
        }
        modal.style.display = 'flex';
        renderRoomMembers();
        pushNavGuard('settings', closeSettingsModalSilently);
    };

    // 全局设置页（左下角"设置"）：覆盖整个聊天区域
    window.openGlobalSettings = function() {
        const page = document.getElementById('global-settings-page');
        if (!page) return;
        document.getElementById('settings-modal').style.display = 'none';
        const user = getLoggedInUser();
        const nameEl = document.getElementById('gsp-username');
        if (nameEl) nameEl.textContent = user || '未登录';
        renderOwnAvatar();
        syncThemeCards();
        const speedToggle = document.getElementById('speed-mode-toggle');
        if (speedToggle) speedToggle.checked = isSpeedMode;
        const pollingToggle = document.getElementById('polling-toggle');
        if (pollingToggle) pollingToggle.checked = isPollingEnabled;
        page.style.display = 'block';
        page.scrollTop = 0;
        pushNavGuard('global-settings', () => {
            const p = document.getElementById('global-settings-page');
            if (p) p.style.display = 'none';
        });
    };

    window.closeGlobalSettings = function() {
        const page = document.getElementById('global-settings-page');
        if (page) page.style.display = 'none';
        consumeNavGuard('global-settings');
    };

    // 个人信息页（微信式）：头像 / 账号 / 密码
    window.openProfilePage = function() {
        const page = document.getElementById('profile-page');
        if (!page) return;
        renderOwnAvatar();
        const nameEl = document.getElementById('profile-page-username');
        if (nameEl) nameEl.textContent = mySender || getLoggedInUser() || '';
        page.style.display = 'block';
        page.scrollTop = 0;
        pushNavGuard('profile', () => {
            const p = document.getElementById('profile-page');
            if (p) p.style.display = 'none';
        });
    };

    window.closeProfilePage = function() {
        const page = document.getElementById('profile-page');
        if (page) page.style.display = 'none';
        consumeNavGuard('profile');
    };

    // ============================================
    // 站外通知（群机器人 webhook）
    // ============================================
    const EXTN_EDGE_URL = SUPABASE_URL + '/functions/v1/external-notify';
    const EXTN_HEADERS = {
        'Content-Type': 'application/json',
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': 'Bearer ' + SUPABASE_ANON_KEY,
    };
    const EXTN_TYPES = {
        feishu:   { icon: '飞', label: '飞书' },
        dingtalk: { icon: '钉', label: '钉钉' },
        wechat:   { icon: '微', label: '微信/企微' },
        qq:       { icon: 'Q',  label: 'QQ 机器人' },
        custom:   { icon: '⚙', label: '自定义' },
    };
    const EXTN_EVENT_LABELS = {
        new_message: '新消息',
        mention:     '@提及',
        join_request:'新申请',
    };
    let extnEditingId = null;  // null=新增 / number=编辑

    window.openExternalNotifyPage = async function() {
        const page = document.getElementById('external-notify-page');
        if (!page) return;
        // 关闭其他可能打开的层
        document.getElementById('settings-modal').style.display = 'none';
        document.getElementById('global-settings-page').style.display = 'none';
        page.style.display = 'block';
        page.scrollTop = 0;
        await window.extnLoadAndRender();
    };

    window.closeExternalNotifyPage = function() {
        const page = document.getElementById('external-notify-page');
        if (page) page.style.display = 'none';
    };

    async function extnFetchChannels() {
        const user = getLoggedInUser();
        if (!user) return [];
        const { data, error } = await supabaseClient
            .from('external_notify_channels')
            .select('id,user_name,channel_type,name,webhook_url,enabled,events,show_sender,show_content,created_at')
            .eq('user_name', user)
            .order('id', { ascending: true });
        if (error) { console.warn('[extn] load error:', error); return []; }
        return data || [];
    }

    window.extnLoadAndRender = async function() {
        const list = await extnFetchChannels();
        const container = document.getElementById('extn-channels-list');
        const empty = document.getElementById('extn-empty-tip');
        if (!container) return;
        if (list.length === 0) {
            container.innerHTML = '';
            if (empty) empty.style.display = 'block';
            return;
        }
        if (empty) empty.style.display = 'none';
        container.innerHTML = list.map(ch => extnRenderCard(ch)).join('');
    };

    function extnRenderCard(ch) {
        const t = EXTN_TYPES[ch.channel_type] || EXTN_TYPES.custom;
        const url = (ch.webhook_url || '').replace(/(.{32}).+(.{8})/, '$1…$2');
        const evts = (ch.events || []).map(e => `<span class="extn-evt-tag">${escapeHtml(EXTN_EVENT_LABELS[e] || e)}</span>`).join('');
        const privacy = [
            ch.show_sender  ? '<span class="extn-evt-tag">显示名称</span>' : '',
            ch.show_content ? '<span class="extn-evt-tag">显示内容</span>' : '',
        ].filter(Boolean).join('') || '<span class="extn-evt-tag">隐私全开</span>';
        return `
        <div class="extn-channel-card${ch.enabled ? '' : ' disabled'}" data-ch-id="${ch.id}">
            <div class="extn-channel-head">
                <div class="extn-channel-icon ${escapeHtml(ch.channel_type)}">${escapeHtml(t.icon)}</div>
                <div class="extn-channel-name">${escapeHtml(ch.name)}</div>
                <label class="extn-channel-toggle">
                    <input type="checkbox" data-ch-id="${ch.id}" ${ch.enabled ? 'checked' : ''} onchange="window.toggleChannelEnabled(${ch.id}, this.checked)">
                </label>
            </div>
            <div class="extn-channel-meta">
                <div>${escapeHtml(t.label)} · ${escapeHtml(url)}</div>
                <div style="margin-top:4px;">订阅：${evts}</div>
                <div style="margin-top:4px;">隐私：${privacy}</div>
            </div>
            <div class="extn-channel-actions">
                <button class="extn-action-btn" onclick="window.editChannel(${ch.id})">编辑</button>
                <button class="extn-action-btn" onclick="window.testChannel(${ch.id})">测试</button>
                <button class="extn-action-btn danger" onclick="window.deleteChannel(${ch.id})">删除</button>
            </div>
        </div>`;
    }

    window.toggleChannelEnabled = async function(id, enabled) {
        const { error } = await supabaseClient
            .from('external_notify_channels')
            .update({ enabled })
            .eq('id', id);
        if (error) { showToast('更新失败：' + error.message, 'error'); return; }
        const card = document.querySelector(`[data-ch-id="${id}"]`);
        if (card) card.classList.toggle('disabled', !enabled);
        showToast(enabled ? '已启用' : '已停用', 'success', 1200);
    };

    window.openAddChannelModal = function() {
        extnEditingId = null;
        document.getElementById('extn-modal-title').textContent = '添加钉钉通知渠道';
        document.getElementById('extn-channel-name').value = '';
        document.getElementById('extn-channel-url').value = '';
        document.getElementById('extn-evt-newmsg').checked = true;
        document.getElementById('extn-evt-mention').checked = true;
        document.getElementById('extn-evt-join').checked = false;
        document.getElementById('extn-show-sender').checked = false;
        document.getElementById('extn-show-content').checked = false;
        document.getElementById('extn-channel-modal').classList.add('show');
        setTimeout(() => document.getElementById('extn-channel-name').focus(), 50);
    };

    window.closeChannelModal = function() {
        document.getElementById('extn-channel-modal').classList.remove('show');
        extnEditingId = null;
    };

    window.editChannel = async function(id) {
        const list = await extnFetchChannels();
        const ch = list.find(x => String(x.id) === String(id));
        if (!ch) return;
        extnEditingId = id;
        document.getElementById('extn-modal-title').textContent = '编辑钉钉通知渠道';
        document.getElementById('extn-channel-name').value = ch.name || '';
        document.getElementById('extn-channel-url').value = ch.webhook_url || '';
        const evs = new Set(ch.events || []);
        document.getElementById('extn-evt-newmsg').checked = evs.has('new_message');
        document.getElementById('extn-evt-mention').checked = evs.has('mention');
        document.getElementById('extn-evt-join').checked = evs.has('join_request');
        document.getElementById('extn-show-sender').checked = !!ch.show_sender;
        document.getElementById('extn-show-content').checked = !!ch.show_content;
        document.getElementById('extn-channel-modal').classList.add('show');
    };

    window.saveChannel = async function() {
        const user = getLoggedInUser();
        if (!user) { showToast('请先登录', 'error'); return; }
        const btn = document.getElementById('extn-save-btn');
        const channel_type = 'dingtalk';   // 仅支持钉钉
        const name = document.getElementById('extn-channel-name').value.trim();
        const webhook_url = document.getElementById('extn-channel-url').value.trim();
        const events = [];
        if (document.getElementById('extn-evt-newmsg').checked) events.push('new_message');
        if (document.getElementById('extn-evt-mention').checked) events.push('mention');
        if (document.getElementById('extn-evt-join').checked) events.push('join_request');
        const show_sender = document.getElementById('extn-show-sender').checked;
        const show_content = document.getElementById('extn-show-content').checked;
        if (!name) { showToast('请填写渠道名称', 'error'); return; }
        if (!webhook_url) { showToast('请填写 Webhook URL', 'error'); return; }
        if (!/^https:\/\//i.test(webhook_url)) { showToast('Webhook URL 必须以 https:// 开头', 'error'); return; }
        if (events.length === 0) { showToast('至少勾选一个订阅事件', 'error'); return; }
        btn.disabled = true; btn.textContent = '保存中...';
        try {
            if (extnEditingId) {
                const { error } = await supabaseClient
                    .from('external_notify_channels')
                    .update({ channel_type, name, webhook_url, events, show_sender, show_content })
                    .eq('id', extnEditingId);
                if (error) throw error;
                showToast('已保存', 'success', 1200);
            } else {
                const { error } = await supabaseClient
                    .from('external_notify_channels')
                    .insert([{ user_name: user, channel_type, name, webhook_url, events, show_sender, show_content, enabled: true }]);
                if (error) throw error;
                showToast('已添加', 'success', 1200);
            }
            window.closeChannelModal();
            await window.extnLoadAndRender();
        } catch (e) {
            showToast('保存失败：' + (e.message || ''), 'error', 3500);
        } finally {
            btn.disabled = false; btn.textContent = '保存';
        }
    };

    window.deleteChannel = async function(id) {
        if (!confirm('确定删除该通知渠道？')) return;
        const { error } = await supabaseClient
            .from('external_notify_channels')
            .delete()
            .eq('id', id);
        if (error) { showToast('删除失败：' + error.message, 'error'); return; }
        showToast('已删除', 'success', 1200);
        await window.extnLoadAndRender();
    };

    /** 测试渠道：直接往该渠道 webhook 推一条测试消息（绕过房间收件人逻辑），并显示平台返回的具体错误 */
    window.testChannel = async function(id) {
        const list = await extnFetchChannels();
        const ch = list.find(x => String(x.id) === String(id));
        if (!ch) return;
        const btn = document.querySelector(`.extn-channel-card[data-ch-id="${id}"] .extn-action-btn[data-test]`) ||
                    [...document.querySelectorAll(`.extn-channel-card[data-ch-id="${id}"] .extn-action-btn`)].find(b => b.textContent.includes('测试'));
        const origText = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = '测试中...'; }
        try {
            const resp = await fetch(EXTN_EDGE_URL, {
                method: 'POST',
                headers: EXTN_HEADERS,
                body: JSON.stringify({
                    event: 'new_message',
                    room_code: currentRoomCode || 'test',
                    sender: mySender || getLoggedInUser() || 'tester',
                    content: '站外通知渠道连通性测试，请忽略',
                    channel_id: id,   // 测试模式：直接推送到本渠道
                }),
            });
            const data = await resp.json().catch(() => ({}));
            if (data.ok === true) {
                showToast(`✓ 测试成功，请到${(EXTN_TYPES[ch.channel_type] || {}).label || '对应 IM'}查看`, 'success', 3000);
            } else {
                const reason = data.error || (data.response && typeof data.response === 'object'
                    ? (data.response.errmsg || data.response.msg || JSON.stringify(data.response))
                    : (data.response ? String(data.response) : `HTTP ${data.status || resp.status}`));
                showToast(`✗ 测试失败：${reason}`, 'error', 5000);
            }
        } catch (e) {
            showToast('请求失败：' + e.message, 'error', 4000);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = origText; }
        }
    };

    /**
     * 实际触发站外通知（由 sendMessage / submitJoinRequest / 投票完成后调用）
     * @param {string} event 'new_message' | 'mention' | 'join_request'
     * @param {object} opts { room_code, sender, content, mention_user?, request_id? }
     */
    async function triggerExternalNotify(event, opts) {
        try {
            // 仅在浏览器前台时触发；静默失败不影响主流程
            if (typeof window === 'undefined' || typeof fetch !== 'function') return;
            const payload = { event, ...opts };
            const resp = await fetch(EXTN_EDGE_URL, {
                method: 'POST',
                headers: EXTN_HEADERS,
                body: JSON.stringify(payload),
                // 不阻塞主流程：失败仅记录
            }).catch(e => ({ ok: false, _err: String(e) }));
            // 不要 await；fire-and-forget；不打印日志避免噪音
            return resp;
        } catch (e) {
            console.warn('[extn] trigger failed:', e);
        }
    }
    window.triggerExternalNotify = triggerExternalNotify;

    // 修改密码：旧密码与新密码校验都在后端 Edge Function 执行，前端不接触密码哈希逻辑。
    window.changePassword = async function() {
        const msgEl = document.getElementById('pwd-msg');
        const oldEl = document.getElementById('pwd-old');
        const newEl = document.getElementById('pwd-new');
        const new2El = document.getElementById('pwd-new2');
        const user = getLoggedInUser();
        if (!user) return;
        const show = (text, ok) => {
            msgEl.textContent = text;
            msgEl.style.color = ok ? '#16a34a' : '#dc2626';
            msgEl.style.display = 'block';
        };
        const oldPwd = oldEl.value.trim(), newPwd = newEl.value.trim(), newPwd2 = new2El.value.trim();
        if (!oldPwd || !newPwd) { show('请填写完整', false); return; }
        if (newPwd.length < 4) { show('新密码至少 4 位', false); return; }
        if (newPwd !== newPwd2) { show('两次输入的新密码不一致', false); return; }
        try {
            await callServerAction(SUPABASE_URL + '/functions/v1/verify-auth', 'change-password', {
                username: user,
                oldPassword: oldPwd,
                newPassword: newPwd
            });
            show('密码修改成功', true);
            oldEl.value = ''; newEl.value = ''; new2El.value = '';
            showToast('密码已更新', 'success', 2000);
        } catch (e) {
            show(e && e.message ? e.message : '修改失败，请重试', false);
        }
    };

    // ===== 房间成员（微信聊天信息风格：头像网格 + 在线绿点 + 点击@TA） =====
    window.insertMentionFromMembers = function(name) {
        const input = document.getElementById('message-input');
        if (!input) return;
        input.value = (input.value || '') + '@' + name + ' ';
        input.focus();
    };

    async function renderRoomMembers() {
        const section = document.getElementById('members-section');
        const grid = document.getElementById('members-grid');
        const countEl = document.getElementById('members-count');
        const tipEl = document.getElementById('members-tip');
        if (!section || !grid) return;
        if (!currentRoomCode || !supabaseClient) { section.style.display = 'none'; return; }
        section.style.display = 'block';
        grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;color:var(--muted);font-size:12px;padding:8px 0;">加载中…</div>';
        try {
            const { data, error } = await supabaseClient
                .from('room_members')
                .select('user_name,created_at')
                .eq('room_code', currentRoomCode)
                .order('created_at', { ascending: true });
            if (error) throw error;
            const members = [...new Set((data || []).map(m => m.user_name))];
            // 在线判断：presence key = `房间:用户`
            const onlineKeys = new Set();
            try {
                if (roomSubscription) {
                    const state = roomSubscription.presenceState();
                    Object.keys(state || {}).forEach(k => {
                        const idx = k.indexOf(':');
                        if (idx > -1 && k.slice(0, idx) === currentRoomCode) onlineKeys.add(k.slice(idx + 1));
                    });
                }
            } catch (e) { /* presence 不可用时忽略 */ }
            if (countEl) countEl.textContent = members.length;
            if (!members.length) {
                grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;color:var(--muted);font-size:12px;padding:8px 0;">暂无固定成员</div>';
                if (tipEl) tipEl.style.display = 'none';
                return;
            }
            if (tipEl) tipEl.style.display = 'block';
            grid.innerHTML = members.map(name =>
                `<div class="member-cell ${onlineKeys.has(name) ? 'online' : ''}" onclick="window.insertMentionFromMembers('${escapeHtml(name).replace(/'/g, '&#39;')}')">
                    <div class="member-ava-wrap">${avatarHtml(name)}<span class="member-online-dot"></span></div>
                    <div class="member-name">${escapeHtml(name)}</div>
                </div>`
            ).join('');
            // 头像未缓存时批量回填（会自动替换 DOM 中的头像）
            fetchAndApplyUserAvatars(members);
        } catch (e) {
            grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;color:var(--muted);font-size:12px;padding:8px 0;">加载失败</div>';
        }
    }

    window.toggleSpeedMode = function(toggle) {
        isSpeedMode = toggle.checked;
        localStorage.setItem('chat_speed_mode', isSpeedMode ? '1' : '0');
        if (isSpeedMode) {
            document.querySelectorAll('.message-avatar[data-sender]').forEach(avatar => {
                const sender = avatar.dataset.sender;
                if (avatar.tagName === 'IMG') {
                    avatar.outerHTML = avatarHtml(sender);
                }
            });
            refreshMessageAvatars();
            showToast('极速模式已开启，优先保证消息收发', 'success', 2000);
        } else {
            showToast('已切换为正常模式', 'info', 2000);
            if (currentRoomCode) {
                fetchAndApplyUserAvatars(messagesCache.map(m => m.sender));
            }
        }
    };

    window.togglePolling = function(toggle) {
        isPollingEnabled = toggle.checked;
        localStorage.setItem('chat_polling_enabled', isPollingEnabled ? '1' : '0');
        if (isPollingEnabled) {
            startPolling();
            showToast('消息轮询已开启，每5秒主动拉取新消息', 'success', 2000);
        } else {
            stopPolling();
            showToast('消息轮询已关闭，仅依赖实时推送', 'info', 2000);
        }
    };

    // ============================================
    // 后台管理面板
    // ============================================
    const ADMIN_MSG_PAGE_SIZE = 50;
    let adminTab = 'rooms';
    let adminMsgRoom = '';
    let adminMsgSearch = '';
    let adminMsgPage = 0;
    let adminRoomsCache = [];
    let adminUsersCache = [];
    let adminLoading = false;
    // P1b 硬前置：admin 敏感操作（list/delete users）改走 verify-auth，密码只存内存。
    // openAdminPanel 每次强制重登、页面刷新即丢，不落 sessionStorage/localStorage。
    let adminPasswordMemory = '';

    function adminEsc(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    function adminFmtTime(ts) {
        if (!ts) return '-';
        // 固定北京时间（Asia/Shanghai）：不看设备时区
        const p = bjParts(ts);
        if (!p) return adminEsc(ts);
        const pad = n => String(n).padStart(2, '0');
        return `${p.y}-${pad(p.mo)}-${pad(p.da)} ${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}`;
    }
    function adminMediaTag(m) {
        if (!m) return '';
        const t = String(m);
        if (t.startsWith('system_join_request')) return '📬 系统';
        if (t.startsWith('image')) return '🖼 图片';
        if (t.startsWith('audio')) return '🎤 语音';
        if (t.startsWith('video')) return '🎬 视频';
        return '📎 文件';
    }

    window.openAdminPanel = function() {
        document.getElementById('settings-modal').style.display = 'none';
        // 每次打开都强制重新输密码（不信任任何缓存）
        sessionStorage.removeItem('harry_admin_ok');
        adminPasswordMemory = '';
        const modal = document.getElementById('admin-modal');
        modal.classList.add('show');
        document.getElementById('admin-login-view').style.display = 'flex';
        document.getElementById('admin-main-view').style.display = 'none';
        const pwd = document.getElementById('admin-pwd-input');
        pwd.value = '';
        setTimeout(() => pwd.focus(), 100);
        pushNavGuard('admin', () => {
            const m = document.getElementById('admin-modal');
            if (m) m.classList.remove('show');
        });
    };

    window.closeAdminPanel = function() {
        document.getElementById('admin-modal').classList.remove('show');
        adminPasswordMemory = ''; // 面板一关密码即丢，重开必须重登
        consumeNavGuard('admin');
    };

    window.adminTryLogin = async function() {
        const pwd = document.getElementById('admin-pwd-input').value;
        const err = document.getElementById('admin-pwd-err');
        const btn = document.getElementById('admin-login-btn');
        btn.disabled = true;
        try {
            await callServerAction(null, 'admin-login', { password: pwd });
            adminPasswordMemory = pwd; // 仅内存，供本次 admin 会话内 admin-list-users / admin-delete-user 复用
            sessionStorage.setItem('harry_admin_ok', '1');
            err.style.display = 'none';
            document.getElementById('admin-login-view').style.display = 'none';
            document.getElementById('admin-main-view').style.display = 'flex';
            adminEnterMain();
        } catch (error) {
            console.error('Admin authentication failed:', error);
            err.style.display = 'block';
        } finally {
            btn.disabled = false;
        }
    };

    window.adminLogout = function() {
        sessionStorage.removeItem('harry_admin_ok');
        adminPasswordMemory = '';
        window.closeAdminPanel();
        showToast('已退出后台管理', 'info', 1500);
    };

    function adminEnterMain() {
        window.adminSwitchTab(adminTab);
    }

    window.adminReload = function() {
        window.adminSwitchTab(adminTab);
    };

    window.adminSwitchTab = function(tab) {
        adminTab = tab;
        // 同时更新桌面端侧栏和手机端底部 tabbar 的 active 状态
        document.querySelectorAll('.admin-nav-item').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
        document.querySelectorAll('.admin-tab-item').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
        const body = document.getElementById('admin-tab-body');
        body.innerHTML = '<div class="admin-empty">加载中…</div>';
        if (tab === 'rooms') adminRenderRooms();
        else if (tab === 'messages') adminInitMessagesTab();
        else if (tab === 'users') adminRenderUsers();
        else if (tab === 'login-logs') adminRenderLoginLogs();
    };

    /** 房间列表：房间 + 成员数 + 成员管理入口（踢出） */
    async function adminRenderRooms() {
        const body = document.getElementById('admin-tab-body');
        try {
            const { data: rooms, error } = await supabaseClient.from('rooms').select('room_code,room_name').order('room_code');
            if (error) throw error;
            adminRoomsCache = rooms || [];
            const { data: members } = await supabaseClient.from('room_members').select('room_code,user_name');
            const memberCount = {};
            (members || []).forEach(m => { memberCount[m.room_code] = (memberCount[m.room_code] || 0) + 1; });
            body.innerHTML = '<table class="admin-table"><thead><tr><th>房间号</th><th>房间名称</th><th>成员数</th><th>操作</th></tr></thead><tbody>' +
                adminRoomsCache.map(r =>
                    `<tr><td data-label="房间号"><b>${adminEsc(r.room_code)}</b></td><td data-label="名称">${adminEsc(r.room_name || '-')}</td><td data-label="成员">${memberCount[r.room_code] || 0} 人</td>` +
                    `<td data-label="管理"><button class="admin-op" onclick="window.adminOpenRoomMembers('${adminEsc(r.room_code).replace(/'/g, '&#39;')}')">成员管理</button> <button class="admin-op danger" data-code="${adminEsc(r.room_code).replace(/'/g, '&#39;')}" onclick="window.adminDeleteRoom(this)">删除</button></td></tr>`
                ).join('') +
                '</tbody></table>';
            if (!adminRoomsCache.length) body.innerHTML = '<div class="admin-empty">暂无房间</div>';
        } catch (e) {
            body.innerHTML = '<div class="admin-error">加载失败：' + adminEsc(e.message || e) + '</div>';
        }
    }

    /** 房间成员管理：查看成员 + 踢出 */
    window.adminOpenRoomMembers = async function(code) {
        const body = document.getElementById('admin-tab-body');
        body.innerHTML =
            `<div class="admin-subhead"><button class="admin-back-btn" onclick="window.adminSwitchTab('rooms')">‹ 返回房间列表</button><span><b>${adminEsc(code)}</b> 的成员</span></div>` +
            '<div id="admin-mem-list"><div class="admin-empty">加载中…</div></div>';
        try {
            const { data, error } = await supabaseClient.from('room_members').select('user_name,created_at').eq('room_code', code).order('created_at');
            if (error) throw error;
            const rows = data || [];
            document.getElementById('admin-mem-list').innerHTML = rows.length
                ? '<table class="admin-table"><thead><tr><th>成员</th><th>加入时间</th><th>操作</th></tr></thead><tbody>' +
                  rows.map(m =>
                      `<tr><td data-label="成员"><b>${adminEsc(m.user_name)}</b></td><td data-label="加入于">${adminFmtTime(m.created_at)}</td>` +
                      `<td data-label="管理"><button class="admin-op danger" data-code="${adminEsc(code)}" data-user="${adminEsc(m.user_name)}" onclick="window.adminKickMember(this)">踢出</button></td></tr>`
                  ).join('') +
                  '</tbody></table>'
                : '<div class="admin-empty">该房间暂无成员</div>';
        } catch (e) {
            document.getElementById('admin-mem-list').innerHTML = '<div class="admin-error">加载失败：' + adminEsc(e.message || e) + '</div>';
        }
    };

    /** 踢出成员（两步确认，防误触） */
    window.adminKickMember = function(btn) {
        if (btn.dataset.armed !== '1') {
            btn.dataset.armed = '1';
            btn.textContent = '确认踢出?';
            setTimeout(() => {
                if (btn.isConnected && btn.dataset.armed === '1') { btn.dataset.armed = ''; btn.textContent = '踢出'; }
            }, 3000);
            return;
        }
        const code = btn.dataset.code, user = btn.dataset.user;
        btn.disabled = true; btn.textContent = '踢出中…';
        // 2b-3 收紧批次：踢人走服务端 admin-remove-member（anon DELETE 策略即将 drop）
        (async () => {
            try {
                let adminPassword = adminPasswordMemory;
                if (!adminPassword) {
                    adminPassword = prompt('管理密码已过期，请重新输入：');
                    if (!adminPassword) { btn.disabled = false; btn.dataset.armed = ''; btn.textContent = '踢出'; return; }
                }
                await callServerAction(null, 'admin-remove-member', { adminPassword, room_code: code, user_name: user });
                showToast(`已将 ${user} 移出房间 ${code}`, 'success');
                window.adminOpenRoomMembers(code);
            } catch (e) {
                showToast('踢出失败：' + (e.message || e), 'error');
                btn.disabled = false; btn.dataset.armed = ''; btn.textContent = '踢出';
            }
        })();
    };

    /** 删除房间（两步确认，级联删消息和成员） */
    window.adminDeleteRoom = function(btn) {
        if (btn.dataset.armed !== '1') {
            btn.dataset.armed = '1';
            btn.textContent = '确认删除?';
            setTimeout(() => {
                if (btn.isConnected && btn.dataset.armed === '1') { btn.dataset.armed = ''; btn.textContent = '删除'; }
            }, 3000);
            return;
        }
        const code = btn.dataset.code;
        btn.disabled = true; btn.textContent = '删除中…';
        // deepseek #4 挑刺后改造（2026-11-01）：anon 级联直删已死（messages DELETE 被封），
        // 且旧写法丢弃前两个结果只判 rooms 的 error → 假成功留孤儿消息。
        // 现在走服务端 admin-delete-room（五表级联单通道），失败明确报"可能已部分删除"。
        (async () => {
            try {
                let adminPassword = adminPasswordMemory;
                if (!adminPassword) {
                    adminPassword = prompt('管理密码已过期，请重新输入：');
                    if (!adminPassword) { btn.disabled = false; btn.dataset.armed = ''; btn.textContent = '删除'; return; }
                }
                await callServerAction(null, 'admin-delete-room', { adminPassword, room_code: code });
                showToast(`房间 ${code} 已删除`, 'success');
                window.adminRenderRooms();
            } catch (e) {
                showToast('删除失败（可能已部分删除，请重试或联系管理员）：' + (e.message || e), 'error', 4000);
                btn.disabled = false; btn.dataset.armed = ''; btn.textContent = '删除';
            }
        })();
    };

    /** 删除单条消息（两步确认） */
    window.adminDeleteMessage = function(btn) {
        if (btn.dataset.armed !== '1') {
            btn.dataset.armed = '1';
            btn.textContent = '确认删除?';
            setTimeout(() => {
                if (btn.isConnected && btn.dataset.armed === '1') { btn.dataset.armed = ''; btn.textContent = '删除'; }
            }, 3000);
            return;
        }
        const id = btn.dataset.id;
        btn.disabled = true; btn.textContent = '删除中…';
        // P1b 附带修复：anon DELETE 策略已封死，删消息改走 verify-auth admin-delete-message
        (async () => {
            try {
                let adminPassword = adminPasswordMemory;
                if (!adminPassword) {
                    adminPassword = prompt('管理密码已过期，请重新输入：');
                    if (!adminPassword) { btn.disabled = false; btn.dataset.armed = ''; btn.textContent = '删除'; return; }
                }
                await callServerAction(null, 'admin-delete-message', { adminPassword, id: Number(id) });
                showToast('消息已删除', 'success');
                const item = btn.closest('.admin-msg-item');
                if (item) item.remove();
            } catch (e) {
                showToast('删除失败：' + (e.message || e), 'error');
                btn.disabled = false; btn.dataset.armed = ''; btn.textContent = '删除';
            }
        })();
    };

    /** 删除用户（两步确认，服务端级联删登录日志 + 成员记录 + 消息 + 会话 + 账号） */
    window.adminDeleteUser = async function(btn) {
        if (btn.dataset.armed !== '1') {
            btn.dataset.armed = '1';
            btn.textContent = '确认删除?';
            setTimeout(() => {
                if (btn.isConnected && btn.dataset.armed === '1') { btn.dataset.armed = ''; btn.textContent = '删除'; }
            }, 3000);
            return;
        }
        const user = btn.dataset.username;
        btn.disabled = true; btn.textContent = '删除中…';
        // P1b 硬前置：级联删除收进 verify-auth `admin-delete-user`（服务端顺序删日志→成员→消息→会话→账号），
        // 前端不再 anon 直删任何表；users 表即将对 anon 禁读（docs/P1b-users禁读迁移.sql）。
        let adminPassword = adminPasswordMemory;
        if (!adminPassword) {
            adminPassword = prompt('管理密码已过期，请重新输入以确认删除：');
            if (!adminPassword) { btn.disabled = false; btn.textContent = '删除'; return; }
        }
        try {
            await callServerAction(null, 'admin-delete-user', { adminPassword, username: user });
            showToast(`用户 ${user} 已删除`, 'success');
            window.adminRenderUsers();
        } catch (e) {
            showToast('删除失败：' + (e.message || e), 'error');
            btn.disabled = false; btn.dataset.armed = ''; btn.textContent = '删除';
        }
    };

    /** 消息浏览：选房间 + 搜索 + 分页 + 批量勾选删除 */
    function adminInitMessagesTab() {
        const body = document.getElementById('admin-tab-body');
        adminMsgPage = 0;
        const options = ['<option value="">全部房间</option>'].concat(
            adminRoomsCache.map(r => `<option value="${adminEsc(r.room_code)}" ${r.room_code === adminMsgRoom ? 'selected' : ''}>${adminEsc(r.room_code)}</option>`)
        ).join('');
        body.innerHTML =
            `<div class="admin-toolbar">
                <select id="admin-msg-room" onchange="window.adminMsgFilterChanged()">${options}</select>
                <input type="text" id="admin-msg-search" placeholder="搜索消息内容…" value="${adminEsc(adminMsgSearch)}" onkeydown="if(event.key==='Enter')window.adminMsgFilterChanged()">
                <button onclick="window.adminMsgFilterChanged()">查询</button>
            </div>
            <div class="admin-batch-bar" id="admin-batch-bar" style="display:none;">
                <label><input type="checkbox" id="admin-msg-check-all" onchange="window.adminMsgToggleAll(this)"> 全选本页</label>
                <span id="admin-msg-selected-count">已选 0 条</span>
                <button class="admin-op danger" onclick="window.adminBatchDeleteMessages()">批量删除</button>
                <button class="admin-op" onclick="window.adminClearSelection()">取消</button>
            </div>
            <div id="admin-msg-list"></div>
            <button id="admin-msg-more" class="admin-load-more" style="display:none" onclick="window.adminLoadMoreMessages()">加载更多</button>`;
        adminLoadMessagesPage(false);
    }

    window.adminMsgFilterChanged = function() {
        adminMsgRoom = document.getElementById('admin-msg-room').value;
        adminMsgSearch = document.getElementById('admin-msg-search').value.trim();
        adminMsgPage = 0;
        adminLoadMessagesPage(false);
    };

    window.adminLoadMoreMessages = function() {
        adminLoadMessagesPage(true);
    };

    window.adminMsgToggleAll = function(cb) {
        const list = document.getElementById('admin-msg-list');
        if (!list) return;
        list.querySelectorAll('.admin-msg-check').forEach(c => c.checked = cb.checked);
        window.adminUpdateBatchCount();
    };

    window.adminClearSelection = function() {
        const list = document.getElementById('admin-msg-list');
        if (!list) return;
        list.querySelectorAll('.admin-msg-check').forEach(c => c.checked = false);
        const bar = document.getElementById('admin-batch-bar');
        if (bar) bar.style.display = 'none';
    };

    window.adminUpdateBatchCount = function() {
        const list = document.getElementById('admin-msg-list');
        const bar = document.getElementById('admin-batch-bar');
        if (!list || !bar) return;
        const checked = list.querySelectorAll('.admin-msg-check:checked').length;
        if (checked > 0) {
            bar.style.display = 'flex';
            document.getElementById('admin-msg-selected-count').textContent = `已选 ${checked} 条`;
        } else {
            bar.style.display = 'none';
        }
    };

    window.adminBatchDeleteMessages = function() {
        const list = document.getElementById('admin-msg-list');
        if (!list) return;
        const ids = Array.from(list.querySelectorAll('.admin-msg-check:checked')).map(c => Number(c.value));
        if (!ids.length) { showToast('请先勾选要删除的消息', 'info'); return; }
        if (!confirm(`确定删除选中的 ${ids.length} 条消息？此操作不可撤销`)) return;
        // RLS 收紧后 anon DELETE 已封死：批量删必须逐条走服务端 admin-delete-message，
        // 否则会 0 行受影响却提示“完成”（假成功）。
        (async () => {
            try {
                let adminPassword = adminPasswordMemory;
                if (!adminPassword) {
                    adminPassword = prompt('管理密码已过期，请重新输入：');
                    if (!adminPassword) return;
                }
                showToast(`正在删除 ${ids.length} 条消息…`, 'info', 3000);
                for (const id of ids) {
                    await callServerAction(null, 'admin-delete-message', { adminPassword, id: Number(id) });
                    const row = list.querySelector(`.admin-msg-row[data-id="${id}"]`);
                    if (row) row.remove();
                }
                showToast('批量删除完成', 'success');
                window.adminClearSelection();
                // 如果列表空了，显示空提示
                if (!list.children.length) {
                    list.innerHTML = '<div class="admin-empty">没有匹配的消息</div>';
                    const more = document.getElementById('admin-msg-more');
                    if (more) more.style.display = 'none';
                }
            } catch (e) {
                showToast('删除失败：' + (e.message || e), 'error');
            }
        })();
    };

    async function adminLoadMessagesPage(append) {
        if (adminLoading) return;
        adminLoading = true;
        const list = document.getElementById('admin-msg-list');
        const moreBtn = document.getElementById('admin-msg-more');
        try {
            let q = supabaseClient.from('messages').select('*').order('created_at', { ascending: false })
                .range(adminMsgPage * ADMIN_MSG_PAGE_SIZE, adminMsgPage * ADMIN_MSG_PAGE_SIZE + ADMIN_MSG_PAGE_SIZE - 1);
            if (adminMsgRoom) q = q.eq('room_code', adminMsgRoom);
            if (adminMsgSearch) q = q.ilike('content', `%${adminMsgSearch}%`);
            const { data, error } = await q;
            if (error) throw error;
            const rows = data || [];
            const html = rows.map(m => {
                const tag = adminMediaTag(m.media_type);
                const preview = adminEsc(stripReplyMetadata(m.content || '')) || (m.media_url ? '[媒体]' : '');
                return `<div class="admin-msg-row" data-id="${m.id}">
                    <input type="checkbox" class="admin-msg-check" value="${m.id}" onchange="window.adminUpdateBatchCount()">
                    <span class="admin-msg-sender">${adminEsc(m.sender)}</span>
                    ${adminMsgRoom ? '' : `<span class="admin-msg-room">${adminEsc(m.room_code)}</span>`}
                    ${tag ? `<span class="admin-chip">${tag}</span>` : ''}
                    <span class="admin-msg-preview">${preview}</span>
                    <span class="admin-msg-time">${adminFmtTime(m.created_at)}</span>
                </div>`;
            }).join('');
            if (append) list.insertAdjacentHTML('beforeend', html);
            else list.innerHTML = html || '<div class="admin-empty">没有匹配的消息</div>';
            adminMsgPage++;
            if (moreBtn) moreBtn.style.display = rows.length === ADMIN_MSG_PAGE_SIZE ? 'block' : 'none';
        } catch (e) {
            list.innerHTML = '<div class="admin-error">加载失败：' + adminEsc(e.message || e) + '</div>';
        }
        adminLoading = false;
    }

    /** 用户列表（卡片式：头像 + 用户名 + 注册/登录信息 + 改密码） */
    async function adminRenderUsers() {
        const body = document.getElementById('admin-tab-body');
        try {
            // P1b 硬前置：改走 verify-auth `admin-list-users`，服务端只回公开三字段，password 列永不出函数
            let adminPassword = adminPasswordMemory;
            if (!adminPassword) {
                adminPassword = prompt('管理密码已过期，请重新输入：');
                if (!adminPassword) { body.innerHTML = '<div class="admin-empty">已取消</div>'; return; }
            }
            const resp = await callServerAction(null, 'admin-list-users', { adminPassword });
            const rows = (resp && resp.users) || [];
            adminUsersCache = rows;
            if (!rows.length) { body.innerHTML = '<div class="admin-empty">暂无注册用户</div>'; return; }
            // 聚合最近登录时间和登录次数
            const loginMap = {};
            try {
                const { data: logs } = await supabaseClient.from('login_logs').select('username,created_at').order('created_at', { ascending: false }).limit(1000);
                (logs || []).forEach(l => {
                    if (!loginMap[l.username]) loginMap[l.username] = { last: l.created_at, count: 0 };
                    loginMap[l.username].count++;
                });
            } catch (e) { /* login_logs 表可能还没创建，忽略 */ }
            // 头像统一单色（石墨极简）：不再按用户名随机配色
            const colorOf = () => '#52525b';
            body.innerHTML = rows.map((u, i) => {
                const lm = loginMap[u.username];
                const avatar = u.avatar_url
                    ? (() => { const __img = document.createElement('img'); __img.className = 'admin-user-avatar'; __img.src = u.avatar_url; __img.alt = ''; __img.onerror = function() { this.style.display = 'none'; }; return __img.outerHTML; })()
                    : `<div class="admin-user-avatar" style="background:${colorOf(u.username)}">${adminEsc(String(u.username).slice(0, 1).toUpperCase())}</div>`;
                return `<div class="admin-user-card">
                    ${avatar}
                    <div class="admin-user-info">
                        <div class="admin-user-name">${adminEsc(u.username)}</div>
                        <div class="admin-user-meta">注册：${adminFmtTime(u.created_at)} · 最近登录：${lm ? adminFmtTime(lm.last) + ' · ' + lm.count + ' 次' : '暂无记录'}</div>
                        <div class="admin-pw-form" id="admin-pw-${i}" style="display:none;">
                            <input type="text" id="admin-pw-input-${i}" placeholder="输入新密码（至少4位）" autocomplete="off">
                            <button class="admin-op" onclick="window.adminSavePassword(${i})">保存</button>
                        </div>
                    </div>
                    <div class="admin-user-actions">
                        <button class="admin-op" onclick="window.adminTogglePwForm(${i})">改密码</button>
                        <button class="admin-op danger" data-username="${adminEsc(u.username).replace(/'/g, '&#39;')}" onclick="window.adminDeleteUser(this)">删除</button>
                    </div>
                </div>`;
            }).join('');
        } catch (e) {
            body.innerHTML = '<div class="admin-error">加载失败：' + adminEsc(e.message || e) + '</div>';
        }
    }

    /** 改密码：展开/收起表单 */
    window.adminTogglePwForm = function(i) {
        const form = document.getElementById('admin-pw-' + i);
        if (!form) return;
        const show = form.style.display === 'none';
        // 收起其他已展开的表单
        document.querySelectorAll('.admin-pw-form').forEach(f => { f.style.display = 'none'; });
        if (show) {
            form.style.display = 'flex';
            const input = document.getElementById('admin-pw-input-' + i);
            if (input) { input.value = ''; setTimeout(() => input.focus(), 60); }
        }
    };

    /** 保存新密码 */
    window.adminSavePassword = async function(i) {
        const u = adminUsersCache[i];
        if (!u) return;
        const input = document.getElementById('admin-pw-input-' + i);
        const pwd = (input && input.value || '').trim();
        if (pwd.length < 4) return showToast('新密码至少 4 位', 'error');
        const adminPassword = prompt('请输入管理密码以确认此操作：');
        if (!adminPassword) return;
        try {
            await callServerAction(null, 'admin-change-password', {
                adminPassword,
                username: u.username,
                newPassword: pwd
            });
            showToast(`已修改 ${u.username} 的密码，下次登录生效`, 'success');
            const form = document.getElementById('admin-pw-' + i);
            if (form) form.style.display = 'none';
        } catch (e) {
            showToast('修改失败：' + (e.message || e), 'error');
        }
    };

    /** 登录日志（手动 + 自动 + 暗房进入/退出） */
    async function adminRenderLoginLogs() {
        const body = document.getElementById('admin-tab-body');
        try {
            const { data, error } = await supabaseClient.from('login_logs').select('*').order('created_at', { ascending: false }).limit(200);
            if (error) throw error;
            const rows = data || [];
            const shortUA = ua => { ua = String(ua || ''); return ua.length > 46 ? ua.slice(0, 46) + '…' : ua; };
            const typeChip = t => {
                if (t === 'auto') return '<span class="admin-chip">自动登录</span>';
                if (t === 'hidden_room_enter') return '<span class="admin-chip hidden">进入暗房</span>';
                if (t === 'hidden_room_exit') return '<span class="admin-chip">退出暗房</span>';
                return '<span class="admin-chip ok">手动登录</span>';
            };
            body.innerHTML = rows.length
                ? '<table class="admin-table"><thead><tr><th>时间</th><th>用户</th><th>事件</th><th>房间</th><th>设备</th></tr></thead><tbody>' +
                  rows.map(l => `<tr><td data-label="时间">${adminFmtTime(l.created_at)}</td><td data-label="用户"><b>${adminEsc(l.username)}</b></td><td data-label="事件">${typeChip(l.login_type)}</td><td data-label="房间">${l.room_code ? '<code class="admin-room-code">' + adminEsc(l.room_code) + '</code>' : '<span class="admin-muted">—</span>'}</td><td data-label="设备" title="${adminEsc(l.user_agent)}">${adminEsc(shortUA(l.user_agent))}</td></tr>`).join('') +
                  '</tbody></table>'
                : '<div class="admin-empty">暂无登录日志</div>';
        } catch (e) {
            body.innerHTML = '<div class="admin-error">加载失败：' + adminEsc(e.message || e) + '</div><div class="admin-empty">如果提示关系不存在，请先在 Supabase 执行 migrations 里的 20260827_add_login_logs.sql</div>';
        }
    }

    // ============================================
    // 账号系统
    // ============================================
    function getLoggedInUser() { return localStorage.getItem('chat_logged_user') || ''; }

    // 3.7.32：服务端动作统一挂同步条（发送消息、建房、登录校验等都会有明确等待态）
    async function callServerAction(endpoint, action, payload) {
        appSyncStart();
        try {
            return await _callServerActionRaw(endpoint, action, payload);
        } finally {
            appSyncEnd();
        }
    }
    async function _callServerActionRaw(endpoint, action, payload) {
        const url = endpoint || (SUPABASE_URL + '/functions/v1/verify-auth');
        // 国内网络访问 Supabase 官方入口可能长时间挂起，加 15 秒超时避免界面永久卡在"登录中…"
        let controller = null, timedOut = false;
        if (typeof AbortController !== 'undefined') {
            controller = new AbortController();
            setTimeout(() => { timedOut = true; controller.abort(); }, 15000);
        }
        let res;
        try {
            res = await fetch(url, {
                method: 'POST',
                headers: Object.assign({
                    'Content-Type': 'application/json',
                    'apikey': SUPABASE_ANON_KEY,
                    'Authorization': 'Bearer ' + SUPABASE_ANON_KEY
                }, PROXY_HEADERS),
                body: JSON.stringify({ action, ...payload }),
                signal: controller ? controller.signal : undefined
            });
        } catch (e) {
            if (timedOut || (e && e.name === 'AbortError')) {
                throw new Error('网络连接超时，请检查网络后重试');
            }
            throw new Error('网络请求失败，请检查网络连接');
        }
        let json = {};
        try { json = await res.json(); } catch (e) { json = {}; }
        if (!res.ok || json.ok === false) {
            const message = json && json.error ? json.error : '服务器校验失败';
            throw new Error(message);
        }
        return json;
    }

    window.togglePwd = function(inputId, el) {
        const input = document.getElementById(inputId);
        if (!input) return;
        if (input.type === 'password') { input.type = 'text'; el.textContent = '🙈'; }
        else { input.type = 'password'; el.textContent = '👁'; }
    };

    /** 登录日志：手动/自动登录、暗房进入/退出都记录（roomCode 仅暗房事件使用） */
    async function insertLoginLog(type, roomCode) {
        try {
            await supabaseClient.from('login_logs').insert([{
                username: getLoggedInUser(),
                login_type: type,
                user_agent: navigator.userAgent || '',
                room_code: roomCode || null
            }]);
        } catch (e) { console.warn('login_logs insert failed:', e); }
    }

    window.showAuthOverlay = function() {
        const overlay = document.getElementById('auth-overlay');
        if (!overlay) return;
        overlay.classList.add('show');
        window.showLogin();
    };

    window.showLogin = function() {
        document.getElementById('auth-login-card').style.display = '';
        document.getElementById('auth-register-card').style.display = 'none';
        const e1 = document.getElementById('auth-error');
        const e2 = document.getElementById('reg-error');
        if (e1) e1.textContent = '';
        if (e2) e2.textContent = '';
        setTimeout(() => { const i = document.getElementById('auth-username'); if (i && !i.value) i.focus(); }, 100);
    };

    window.showRegister = function() {
        document.getElementById('auth-login-card').style.display = 'none';
        document.getElementById('auth-register-card').style.display = '';
        const e1 = document.getElementById('auth-error');
        const e2 = document.getElementById('reg-error');
        if (e1) e1.textContent = '';
        if (e2) e2.textContent = '';
        setTimeout(() => document.getElementById('reg-username').focus(), 100);
    };

    window.doLogin = async function() {
        const username = document.getElementById('auth-username').value.trim();
        const password = document.getElementById('auth-password').value.trim();
        const errEl = document.getElementById('auth-error');
        const btn = document.getElementById('auth-login-btn');
        errEl.textContent = '';

        if (!username || !password) { errEl.textContent = '请输入用户名和密码'; return; }

        btn.disabled = true;
        btn.textContent = '登录中…';
        try {
            const result = await callServerAction(SUPABASE_URL + '/functions/v1/verify-auth', 'login', { username, password, device_id: deviceId() });
            localStorage.setItem('chat_logged_user', username);
            localStorage.setItem('chat_auth_token', username);
            // 私信读通道的凭证。没拿到 = 私信会读不出来，所以这里必须落盘并告警，
            // 不能静默——否则用户看到的是"私信空了"，排障会往错的方向找。
            if (result && result.session) {
                localStorage.setItem('chat_dm_session', result.session);
            } else {
                localStorage.removeItem('chat_dm_session');
                console.warn('[auth] 登录响应里没有 session，私信将无法读取。函数可能还没部署 2a 版本。');
            }
            mySender = username;
            insertLoginLog('manual');
            document.getElementById('auth-overlay').classList.remove('show');
            showToast('欢迎回来，' + username, 'success', 2000);
            await loadMyRooms();
            if (pendingUrlRoom) {
                const target = pendingUrlRoom;
                pendingUrlRoom = '';
                showRoomLoading();
                await window.joinRoom(target);
            } else if (isDesktopLayout() && myRoomsCache.length) {
                showRoomLoading();
                window.switchToRoom(myRoomsCache[0]);
            } else {
                showRoomListView();
            }
        } catch (e) {
            console.error('登录失败:', e);
            errEl.textContent = e && e.message ? e.message : '用户名或密码错误';
        } finally {
            btn.disabled = false;
            btn.textContent = '登 录';
        }
    };

    window.doRegister = async function() {
        const username = document.getElementById('reg-username').value.trim();
        const password = document.getElementById('reg-password').value.trim();
        const password2 = document.getElementById('reg-password2').value.trim();
        const errEl = document.getElementById('reg-error');
        const btn = document.getElementById('auth-register-btn');
        errEl.textContent = '';

        if (!username || !password) { errEl.textContent = '请输入用户名和密码'; return; }
        if (username.length < 2 || username.length > 20) { errEl.textContent = '用户名长度需要 2-20 个字符'; return; }
        if (!/^[a-zA-Z0-9_\u4e00-\u9fff]+$/.test(username)) { errEl.textContent = '用户名只能包含字母、数字、下划线和中文'; return; }
        if (password.length < 4) { errEl.textContent = '密码至少需要 4 个字符'; return; }
        if (password !== password2) { errEl.textContent = '两次输入的密码不一致'; return; }

        btn.disabled = true;
        btn.textContent = '注册中…';
        try {
            await callServerAction(SUPABASE_URL + '/functions/v1/verify-auth', 'register', { username, password });
            showToast('注册成功！请登录', 'success', 2000);
            document.getElementById('auth-username').value = username;
            document.getElementById('auth-password').value = '';
            window.showLogin();
        } catch (e) {
            console.error('注册失败:', e);
            errEl.textContent = e && e.message ? e.message : '注册失败，请检查网络';
        } finally {
            btn.disabled = false;
            btn.textContent = '注 册';
        }
    };

    window.doLogout = function() {
        // 先让服务端把 session 作废，再清本地。
        // 只清本地不作废的话，那个 token 在 30 天里一直有效 —— 在共用电脑上等于没登出。
        const s = dmSession();
        if (s) {
            try {
                callServerAction(null, 'logout', { session: s }).catch(() => {});
            } catch (e) { /* 网络失败也要让本地登出继续 */ }
        }
        localStorage.removeItem('chat_logged_user');
        localStorage.removeItem('chat_auth_token');
        localStorage.removeItem('chat_dm_session');
        localStorage.removeItem('chat_last_room');
        localStorage.removeItem('chat_auth_expiry');
        location.reload();
    };

    let myRoomsCache = [];
    async function loadMyRooms() {
        const user = getLoggedInUser();
        if (!user || !supabaseClient) { myRoomsCache = []; return; }
        try {
            const { data, error } = await supabaseClient
                .from('room_members')
                .select('room_code')
                .eq('user_name', user)
                .order('created_at', { ascending: false });
            if (error) throw error;
            myRoomsCache = await existingRoomCodes((data || []).map(r => r.room_code));
        } catch (e) {
            console.warn('加载我的房间失败:', e);
        }
    }

    window.updateRoomName = async function() {
        document.getElementById('room-name-modal-input').value = '';
        document.getElementById('room-name-modal').style.display = 'flex';
        setTimeout(() => document.getElementById('room-name-modal-input').focus(), 100);
    };

    window.closeRoomNameModal = function() {
        document.getElementById('room-name-modal').style.display = 'none';
    };

    window.confirmRoomName = async function() {
        var newName = document.getElementById('room-name-modal-input').value.trim();
        if (!newName) return showToast('房间名称不能为空', 'error');
        document.getElementById('room-name-modal').style.display = 'none';
        try {
            var { error } = await supabaseClient
                .from('rooms')
                .update({ room_name: newName })
                .eq('room_code', currentRoomCode);
            if (error) throw error;
            setRoomTitle(newName);
            if (roomSubscription) {
                roomSubscription.send({ type: 'broadcast', event: 'room_name_update', payload: { room: currentRoomCode, roomName: newName } });
            }
            window.toggleSettings();
            showToast('房间名称已更新！', 'success');
        } catch (e) {
            console.error('修改房间名称失败:', e);
            showToast('修改房间名称失败，请重试', 'error');
        }
    };

    // ===== 主题切换 =====
    function syncThemeCards() {
        const theme = document.documentElement.dataset.theme || 'a';
        const cardA = document.getElementById('theme-card-a');
        const cardB = document.getElementById('theme-card-b');
        if (cardA) cardA.classList.toggle('active', theme === 'a');
        if (cardB) cardB.classList.toggle('active', theme === 'b');
    }

    window.applyThemeStyle = function(style) {
        const theme = style === 'b' ? 'b' : 'a';
        document.documentElement.dataset.theme = theme;
        localStorage.setItem('chat_theme_style', theme);
        // 切换主题时清除自定义气泡颜色，让主题渐变生效
        if (localStorage.getItem('chat_theme_color')) resetBubbleColor(true);
        syncThemeCards();
        showToast(theme === 'b' ? '已切换到「蓝紫玻璃」主题' : '已切换到「黑白玻璃」主题', 'success');
    };

    function resetBubbleColor(silent) {
        document.documentElement.style.removeProperty('--bubble-color');
        document.documentElement.style.removeProperty('--bubble-bg');
        localStorage.removeItem('chat_theme_color');
        const sel = document.getElementById('color-selector');
        if (sel) sel.value = (document.documentElement.dataset.theme === 'b') ? '#6d5ef0' : '#18181b';
        if (!silent) showToast('已恢复默认气泡颜色', 'success');
    }
    window.resetBubbleColor = resetBubbleColor;

    window.saveSettings = function() {
        const color = document.getElementById('color-selector').value;
        document.documentElement.style.setProperty('--bubble-color', color);
        document.documentElement.style.setProperty('--bubble-bg', color);
        localStorage.setItem('chat_theme_color', color);
    };

    // 清除本地聊天记录（只影响本地显示与缓存）
    window.clearLocalHistory = function() {
        if (!confirm('确定要清除本地聊天记录吗？此操作不会删除服务器上的消息。')) return;
        var chatBox = document.getElementById('chat-box');
        chatBox.innerHTML = '';
        messagesCache = [];
        oldestLoadedAt = null;
        noMoreHistory = false;
        try { if (window.MsgCache) window.MsgCache.clearAll(); } catch (e) {}
        showToast('本地聊天记录和缓存已清除。', 'success');
    };

    window.handleAvatarUpload = function(event) {
        const file = event.target.files[0];
        if (!file || !file.type.startsWith('image/')) {
            showToast('请选择图片文件作为头像。', 'error');
            event.target.value = '';
            return;
        }
        const reader = new FileReader();
        reader.onerror = () => showToast('头像图片读取失败。', 'error');
        reader.onload = async () => {
            const avatarUrl = reader.result;
            localStorage.setItem(avatarStorageKey(mySender), avatarUrl);
            renderOwnAvatar();
            document.querySelectorAll('.msg-wrapper').forEach((wrapper) => {
                if (wrapper.dataset.sender !== mySender) return;
                const avatar = wrapper.querySelector('.message-avatar');
                if (avatar) {
                    avatar.outerHTML = avatarHtml(mySender);
                }
            });
            refreshMessageAvatars();
            if (roomSubscription) {
                roomSubscription.send({ type: 'broadcast', event: 'avatar_update', payload: { user: mySender, room: currentRoomCode, avatarUrl } });
            }
            try {
                await supabaseClient.from('user_profiles').upsert({
                    user_name: mySender,
                    avatar_url: avatarUrl,
                    updated_at: beijingISOString()
                }, { onConflict: 'user_name' });
            } catch (e) { console.warn('头像同步到数据库失败:', e); }
            showToast('头像已更新！', 'success');
        };
        reader.readAsDataURL(file);
        event.target.value = '';
    };

    window.leaveRoom = function(fromPop) {
        // 手机返回：有历史守卫时先交给系统逐层退（设置→房间→列表），不直接整页退出
        if (!fromPop && isMobileDevice() && navGuards.length) {
            try { history.back(); return; } catch (e) { /* 继续走正常退出 */ }
        }
        navGuards.length = 0;
        // 如果在暗房里，退出暗房回到正常房间，不退出整个房间
        if (continuationToken) {
            endContinuation();
            showRoomLoading();
            window.joinRoom(currentRoomCode);
            return;
        }
        isLeavingRoom = true;
        if (roomSubscription) { roomSubscription.unsubscribe(); roomSubscription = null; }
        stopPolling(true);
        presenceActive = false;
        if (presenceIdleTimer) { clearTimeout(presenceIdleTimer); presenceIdleTimer = null; }
        localStorage.removeItem('chat_last_room');
        localStorage.removeItem('chat_auth_expiry');
        currentRoomCode = "";
        mySender = "";
        roomMemberNames = [];
        roomAiNames = [];
        messagesCache = [];
        oldestLoadedAt = null;
        noMoreHistory = false;
        lastKnownMessageId = null;
        document.getElementById('chat-box').innerHTML = '';
        setRoomTitle('正在加载...');
        document.getElementById('online-count').innerText = '在线 0 人';
        backToLoginArea();
        loadMyRooms();
    };

    function isIOS() {
        return /iPhone|iPad|iPod/.test(navigator.userAgent || '') ||
            (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    }

    function isAndroid() {
        return /Android/.test(navigator.userAgent || '');
    }

    function isMobileDevice() {
        return isIOS() || isAndroid();
    }

    // 输入事件：发送 typing 通知 并发送消息
    let typingTimeout = null;
    const msgInput = document.getElementById('message-input');

    // ===== @提及补全 =====
    const mentionPopup = document.getElementById('mention-popup');
    let mentionState = { active: false, items: [], index: 0, start: -1 };

    function getMentionCandidates() {
        const names = new Set();
        // 在线用户（presence）
        try {
            if (roomSubscription) {
                const state = roomSubscription.presenceState();
                Object.keys(state || {}).forEach(key => {
                    const payload = (state[key] || [])[0];
                    const name = (payload && payload.user) || key.slice(key.indexOf(':') + 1);
                    if (name) names.add(name);
                });
            }
        } catch (e) { /* ignore */ }
        // 近期消息发送者
        (messagesCache || []).forEach(m => { if (m && m.sender) names.add(m.sender); });
        // 本房间全部成员（含 AI 成员，来自 room_members）
        (roomMemberNames || []).forEach(n => { if (n) names.add(n); });
        names.delete(mySender);
        return [...names];
    }

    function hideMentionPopup() {
        mentionState.active = false;
        mentionState.items = [];
        mentionState.index = 0;
        mentionState.start = -1;
        if (mentionPopup) mentionPopup.classList.remove('visible');
    }

    function renderMentionPopup() {
        if (!mentionPopup) return;
        mentionPopup.innerHTML = `
            <div class="mention-tip">@所有人 可一次提醒全房间 · ↑↓ 选择 · Enter/Tab 确认</div>
            ${mentionState.items.map((name, i) => `
                <div class="mention-item${i === mentionState.index ? ' active' : ''}" data-name="${escapeHtml(name)}">
                    <span class="mention-ava" style="background:${hashGradient(name)}">${escapeHtml(String(name).slice(0, 1).toUpperCase())}</span>
                    <span>${escapeHtml(name)}</span>
                </div>`).join('')}`;
        mentionPopup.classList.add('visible');
    }

    function updateMentionPopup() {
        if (!msgInput || !mentionPopup) return;
        const pos = msgInput.selectionStart;
        const before = msgInput.value.slice(0, pos);
        const match = before.match(/@([^\s@]{0,20})$/);
        if (!match) { hideMentionPopup(); return; }
        const query = match[1].toLowerCase();
        const candidates = ['所有人', ...getMentionCandidates()]
            .filter((n, i, arr) => arr.indexOf(n) === i)
            .filter(n => n.toLowerCase().includes(query))
            .sort((a, b) => a.length - b.length)
            .slice(0, 8);
        if (!candidates.length) { hideMentionPopup(); return; }
        mentionState.active = true;
        mentionState.items = candidates;
        mentionState.index = 0;
        mentionState.start = pos - match[0].length;
        renderMentionPopup();
    }

    function applyMention() {
        const name = mentionState.items[mentionState.index];
        if (!name || !msgInput) { hideMentionPopup(); return; }
        const pos = msgInput.selectionStart;
        const value = msgInput.value;
        // 匹配段从 mentionState.start 到光标，替换为完整 @name
        msgInput.value = value.slice(0, mentionState.start) + '@' + name + ' ' + value.slice(pos);
        const newPos = mentionState.start + name.length + 2;
        msgInput.focus();
        msgInput.setSelectionRange(newPos, newPos);
        hideMentionPopup();
        msgInput.style.height = 'auto';
        msgInput.style.height = `${Math.min(msgInput.scrollHeight, 150)}px`;
    }

    if (mentionPopup) {
        mentionPopup.addEventListener('pointerdown', (e) => {
            const item = e.target.closest('.mention-item');
            if (!item) return;
            e.preventDefault();
            const idx = mentionState.items.indexOf(item.dataset.name);
            if (idx > -1) mentionState.index = idx;
            applyMention();
        });
    }

    msgInput.addEventListener('input', (e) => {
        sendTypingNotification();
        updateMentionPopup();
        const box = document.getElementById('chat-box');
        // 输入框长高会把聊天区压窄：先记是否贴底，长高后贴回去，否则最新那条被输入框盖住。
        const wasAtBottom = !box || (box.scrollHeight - box.scrollTop - box.clientHeight) <= 120;
        msgInput.style.height = 'auto';
        msgInput.style.height = `${Math.min(msgInput.scrollHeight, 150)}px`;
        if (wasAtBottom && box) {
            const stick = () => { box.scrollTop = box.scrollHeight; };
            requestAnimationFrame(stick);
            setTimeout(stick, 120);
        }
    });

    msgInput.addEventListener('keydown', (e) => {
        // @提及补全激活时：方向键选择 / Enter·Tab 确认 / Esc 关闭
        if (mentionState.active && mentionState.items.length) {
            if (e.key === 'ArrowDown') { e.preventDefault(); mentionState.index = (mentionState.index + 1) % mentionState.items.length; renderMentionPopup(); return; }
            if (e.key === 'ArrowUp') { e.preventDefault(); mentionState.index = (mentionState.index - 1 + mentionState.items.length) % mentionState.items.length; renderMentionPopup(); return; }
            if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); applyMention(); return; }
            if (e.key === 'Escape') { e.preventDefault(); hideMentionPopup(); return; }
        }
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            const emojiPanel = document.getElementById('emoji-panel');
            if (emojiPanel) emojiPanel.classList.remove('visible');
            hideMentionPopup();
            Promise.resolve(window.sendMessage()).then(() => {
                [0, 80, 180, 350].forEach((delay) => {
                    setTimeout(() => {
                        const chatBox = document.getElementById('chat-box');
                        if (chatBox) chatBox.scrollTop = chatBox.scrollHeight;
                    }, delay);
                });
            });
            }
        });

    // 发送 typing 通知（短时广播）
    function sendTypingNotification() {
        // 在线人数已取代顶部的正在输入提示，保留函数避免旧事件处理器报错。
        return;
    }

    // 订阅 broadcast typing：AI 在打字时显示「正在输入…」
    let typingIndicatorTimer = null;
    function showTypingIndicator(user) {
        const el = document.getElementById('typing-indicator');
        if (!el || !user) return;
        el.textContent = `${user} 正在输入…`;
        el.style.display = '';
        if (typingIndicatorTimer) clearTimeout(typingIndicatorTimer);
        typingIndicatorTimer = setTimeout(() => {
            el.style.display = 'none';
        }, 8000);
    }
    try {
        if (roomSubscription) {
            roomSubscription.on('broadcast', { event: 'typing' }, (payload) => {
                const data = payload?.payload || {};
                if (data.room !== currentRoomCode) return;
                if (!data.user || data.user === mySender) return;
                showTypingIndicator(data.user);
            });
        }
    } catch (e) { /* best-effort */ }

    // 键盘快捷键：Escape 关闭弹窗/菜单
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        const ctxMenu = document.getElementById('context-menu');
        if (ctxMenu && ctxMenu.style.display === 'block') {
            ctxMenu.style.display = 'none';
            return;
        }
        const emoji = document.getElementById('emoji-panel');
        if (emoji && emoji.classList.contains('visible')) {
            emoji.classList.remove('visible');
            return;
        }
        const settings = document.getElementById('settings-modal');
        if (settings && settings.style.display === 'flex') {
            settings.style.display = 'none';
            return;
        }
        const lightbox = document.getElementById('image-lightbox');
        if (lightbox && lightbox.style.display === 'flex') {
            lightbox.style.display = 'none';
            return;
        }
    });

