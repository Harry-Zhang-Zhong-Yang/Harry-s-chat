/*!
 * messages-cache.js —— 消息本地缓存（IndexedDB）
 * ---------------------------------------------------------------------------
 * 目的：解决"电脑端进房要加载一会儿 / 浏览历史很慢"。
 *      进房时先用本地缓存把界面铺满（cached-first），网络历史回来后只补差量，
 *      不再整屏重绘。弱网 / 反代延迟 / 断网时至少有内容可看。
 *
 * 为什么用 IndexedDB 而不是 localStorage：
 *      localStorage 只有 ~5MB 且是同步 API，聊天消息正文一多就爆，
 *      还会卡主线程；IndexedDB 容量大、异步、事务安全。
 *
 * 设计约束：
 *   1. 无依赖 IIFE，挂 window.MsgCache；**不依赖 app.js 的任何全局函数**，
 *      可以在 app.js 之前或之后加载。
 *   2. 任何异常都不许冒泡：IndexedDB 打不开 / 被禁用 / 配额满 / 私有模式，
 *      一律静默降级成空操作，绝不影响主流程（进房、发消息）。
 *   3. 存储紧凑：只存渲染必需字段 id / room_code / sender / content /
 *      media_url / media_type / created_at。
 *   4. 单房间上限 200 条，超出丢最旧的（按 created_at 升序保留最新 200 条）。
 *   5. 只缓存"有真实 id"的消息：temp_ 开头的本地临时 id、c_ 开头的独立会话
 *      （暗房）合成 id 一律不写缓存。
 *
 * 公开 API（全部返回 Promise，永不 reject）：
 *   MsgCache.getRoom(roomCode)            -> Promise<Array<msg>>   最近最多 200 条，按 created_at 升序
 *   MsgCache.saveRoom(roomCode, msgs)     -> Promise<boolean>     全量覆盖写入（保留比传入列表更新的实时消息）
 *   MsgCache.append(roomCode, msg)        -> Promise<boolean>     追加单条（按 id 去重；同 id 视为覆盖更新）
 *   MsgCache.removeRoom(roomCode)         -> Promise<boolean>     删掉某房间的缓存
 *   MsgCache.clearAll()                   -> Promise<boolean>     清空全部缓存
 *   MsgCache.stats()                      -> Promise<{rooms, messages, available}>
 *   MsgCache.available()                  -> boolean              同步探测是否可用
 *   MsgCache.LIMIT                        -> number               每房间条数上限（200）
 */
(function (global) {
    'use strict';

    var DB_NAME = 'harry_chat_msgcache';
    var DB_VERSION = 1;
    var STORE_NAME = 'rooms';            // out-of-line key：key = roomCode
    var LIMIT = 200;                     // 每房间最多缓存条数
    var MAX_CONTENT_CHARS = 20000;       // 单条正文上限（防超大粘贴吃配额）
    var FIELDS = ['id', 'room_code', 'sender', 'content', 'media_url', 'media_type', 'created_at'];

    var dbPromise = null;
    var dbBroken = false;                // 一旦确定打不开，后续直接短路
    var writeQueues = Object.create(null); // roomCode -> Promise 尾巴（串行化写）

    /* ------------------------------ 基础工具 ------------------------------ */

    function hasIDB() {
        try { return !!(global && global.indexedDB); } catch (e) { return false; }
    }

    function normRoom(roomCode) {
        if (roomCode === null || roomCode === undefined) return '';
        return String(roomCode).trim();
    }

    function tsOf(msg) {
        if (!msg || !msg.created_at) return 0;
        var t = Date.parse(msg.created_at);
        return isNaN(t) ? 0 : t;
    }

    /** 真实 id 判定：排除 temp_（本地临时）与 c_（独立会话/暗房合成） */
    function isRealId(id) {
        if (id === null || id === undefined) return false;
        var s = String(id).trim();
        if (!s) return false;
        if (s.indexOf('temp_') === 0) return false;
        if (s.indexOf('c_') === 0) return false;
        return true;
    }

    /** 挑出渲染必需字段 + 压缩正文 */
    function toStored(msg, roomCode) {
        if (!msg || typeof msg !== 'object') return null;
        if (!isRealId(msg.id)) return null;
        var content = (msg.content === null || msg.content === undefined) ? '' : String(msg.content);
        if (content.length > MAX_CONTENT_CHARS) {
            content = content.slice(0, MAX_CONTENT_CHARS) + '…[本地缓存已截断]';
        }
        var stored = {};
        for (var i = 0; i < FIELDS.length; i++) {
            var k = FIELDS[i];
            if (k === 'id') continue;
            stored[k] = (msg[k] === undefined) ? null : msg[k];
        }
        stored.id = msg.id;
        stored.room_code = msg.room_code || roomCode || null;
        stored.sender = (msg.sender === null || msg.sender === undefined) ? '' : String(msg.sender);
        stored.content = content;
        stored.media_url = msg.media_url || null;
        stored.media_type = msg.media_type || null;
        stored.created_at = msg.created_at || new Date().toISOString();
        return stored;
    }

    function byTime(a, b) {
        var d = tsOf(a) - tsOf(b);
        if (d !== 0) return d;
        var na = Number(a.id), nb = Number(b.id);
        if (!isNaN(na) && !isNaN(nb)) return na - nb;
        return String(a.id) < String(b.id) ? -1 : (String(a.id) > String(b.id) ? 1 : 0);
    }

    /* ------------------------------ IndexedDB ------------------------------ */

    function openDb() {
        if (dbBroken) return Promise.resolve(null);
        if (!hasIDB()) { dbBroken = true; return Promise.resolve(null); }
        if (dbPromise) return dbPromise;
        dbPromise = new Promise(function (resolve) {
            var req;
            try {
                req = global.indexedDB.open(DB_NAME, DB_VERSION);
            } catch (e) {
                dbBroken = true; resolve(null); return;
            }
            req.onupgradeneeded = function () {
                try {
                    var db = req.result;
                    if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
                } catch (e) { /* 升级失败无所谓，读写都会失败并静默降级 */ }
            };
            req.onsuccess = function () {
                var db = req.result;
                try {
                    db.onversionchange = function () {
                        try { db.close(); } catch (e) { /* ignore */ }
                        dbPromise = null;
                    };
                } catch (e) { /* ignore */ }
                resolve(db);
            };
            req.onerror = function () { dbBroken = true; resolve(null); };
            req.onblocked = function () {
                // 被旧连接挡住：不算坏，下次重试
                dbPromise = null;
                resolve(null);
            };
        });
        return dbPromise;
    }

    function readRoom(db, key) {
        return new Promise(function (resolve) {
            var req;
            try {
                req = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(key);
            } catch (e) { resolve(null); return; }
            req.onsuccess = function () { resolve(req.result || null); };
            req.onerror = function () { resolve(null); };
        });
    }

    function writeRoom(db, key, messages) {
        return new Promise(function (resolve) {
            var tx;
            try {
                tx = db.transaction(STORE_NAME, 'readwrite');
                tx.objectStore(STORE_NAME).put({
                    room_code: key,
                    updated_at: Date.now(),
                    count: messages.length,
                    messages: messages
                }, key);
            } catch (e) { resolve(false); return; }
            tx.oncomplete = function () { resolve(true); };
            tx.onerror = function () { resolve(false); };
            tx.onabort = function () { resolve(false); };
        });
    }

    function deleteRoom(db, key) {
        return new Promise(function (resolve) {
            var tx;
            try {
                tx = db.transaction(STORE_NAME, 'readwrite');
                tx.objectStore(STORE_NAME).delete(key);
            } catch (e) { resolve(false); return; }
            tx.oncomplete = function () { resolve(true); };
            tx.onerror = function () { resolve(false); };
            tx.onabort = function () { resolve(false); };
        });
    }

    function clearStore(db) {
        return new Promise(function (resolve) {
            var tx;
            try {
                tx = db.transaction(STORE_NAME, 'readwrite');
                tx.objectStore(STORE_NAME).clear();
            } catch (e) { resolve(false); return; }
            tx.oncomplete = function () { resolve(true); };
            tx.onerror = function () { resolve(false); };
            tx.onabort = function () { resolve(false); };
        });
    }

    /** 同一房间的写操作串行化，避免 append 与 saveRoom 互相覆盖 */
    function enqueue(key, fn) {
        var prev = writeQueues[key] || Promise.resolve();
        var run = prev.then(function () { return fn(); }).catch(function () { return false; });
        var tail = run.then(function () { }, function () { });
        writeQueues[key] = tail;
        tail.then(function () {
            if (writeQueues[key] === tail) delete writeQueues[key];
        });
        return run;
    }

    /* ------------------------------ 公开 API ------------------------------ */

    var MsgCache = {

        VERSION: '1.0.0',
        DB_NAME: DB_NAME,
        STORE: STORE_NAME,
        LIMIT: LIMIT,
        MAX_CONTENT_CHARS: MAX_CONTENT_CHARS,

        /** 同步探测：IndexedDB 是否可用（不代表一定能打开成功） */
        available: function () {
            return hasIDB() && !dbBroken;
        },

        /**
         * 取某房间缓存的历史消息。
         * @returns {Promise<Array>} 按 created_at 升序（老 → 新），最多 200 条；不可用时返回 []
         */
        getRoom: function (roomCode) {
            var key = normRoom(roomCode);
            if (!key) return Promise.resolve([]);
            return openDb().then(function (db) {
                if (!db) return [];
                return readRoom(db, key).then(function (rec) {
                    if (!rec || !Array.isArray(rec.messages)) return [];
                    var list = [];
                    for (var i = 0; i < rec.messages.length; i++) {
                        var m = rec.messages[i];
                        if (!m || !isRealId(m.id)) continue;
                        list.push(m);
                    }
                    list.sort(byTime);
                    return list.slice(-LIMIT);
                });
            }).catch(function () { return []; });
        },

        /**
         * 全量覆盖写入某房间的缓存。
         * 语义：以传入列表为权威快照覆盖；同时保留"缓存里比传入列表更新的"消息
         *      （那是拉历史期间刚到的实时消息，覆盖掉就丢了）。
         * @returns {Promise<boolean>}
         */
        saveRoom: function (roomCode, msgs) {
            var key = normRoom(roomCode);
            if (!key) return Promise.resolve(false);
            if (!Array.isArray(msgs)) return Promise.resolve(false);
            return enqueue(key, function () {
                return openDb().then(function (db) {
                    if (!db) return false;
                    var incoming = [];
                    for (var i = 0; i < msgs.length; i++) {
                        var s = toStored(msgs[i], key);
                        if (s) incoming.push(s);
                    }
                    return readRoom(db, key).then(function (rec) {
                        var old = (rec && Array.isArray(rec.messages)) ? rec.messages : [];
                        var finalList;
                        if (!incoming.length) {
                            // 服务端明确说这个房间没有消息：清掉本地缓存
                            finalList = [];
                        } else {
                            var incomingIds = Object.create(null);
                            for (var j = 0; j < incoming.length; j++) incomingIds[String(incoming[j].id)] = true;
                            var newest = 0;
                            for (var k = 0; k < incoming.length; k++) {
                                var t = tsOf(incoming[k]);
                                if (t > newest) newest = t;
                            }
                            var merged = incoming.slice();
                            for (var m = 0; m < old.length; m++) {
                                var om = old[m];
                                if (!om || !isRealId(om.id)) continue;
                                if (incomingIds[String(om.id)]) continue;      // 已被快照覆盖
                                if (tsOf(om) > newest) merged.push(om);        // 比快照更新：拉历史期间刚到的实时消息
                            }
                            merged.sort(byTime);
                            finalList = merged.slice(-LIMIT);
                        }
                        return writeRoom(db, key, finalList).then(function (ok) {
                            if (ok) return true;
                            // 配额满：清库后重试一次（缓存是"加速层"，丢了不影响正确性）
                            return clearStore(db).then(function () {
                                return writeRoom(db, key, finalList);
                            });
                        });
                    });
                }).catch(function () { return false; });
            });
        },

        /**
         * 追加单条消息（实时 / 轮询 / 自己发送成功后）。
         * 同 id 视为覆盖更新（编辑 / 撤回也能走这里）。
         * 没有真实 id 的消息（temp_xxx / c_xxx）直接忽略。
         * @returns {Promise<boolean>}
         */
        append: function (roomCode, msg) {
            var key = normRoom(roomCode);
            if (!key) return Promise.resolve(false);
            var stored = toStored(msg, key);
            if (!stored) return Promise.resolve(false);
            return enqueue(key, function () {
                return openDb().then(function (db) {
                    if (!db) return false;
                    return readRoom(db, key).then(function (rec) {
                        var old = (rec && Array.isArray(rec.messages)) ? rec.messages : [];
                        var newId = String(stored.id);
                        var byId = Object.create(null);
                        var list = [];
                        var i;
                        for (i = 0; i < old.length; i++) {
                            var om = old[i];
                            if (!om || !isRealId(om.id)) continue;
                            var key2 = String(om.id);
                            if (key2 === newId) continue;   // 同 id：丢弃旧记录，用新记录覆盖（编辑/撤回也走这里）
                            if (byId[key2]) continue;
                            byId[key2] = true;
                            list.push(om);
                        }
                        list.push(stored);
                        list.sort(byTime);
                        list = list.slice(-LIMIT);
                        return writeRoom(db, key, list);
                    });
                }).catch(function () { return false; });
            });
        },

        /** 删掉某房间缓存 */
        removeRoom: function (roomCode) {
            var key = normRoom(roomCode);
            if (!key) return Promise.resolve(false);
            return enqueue(key, function () {
                return openDb().then(function (db) {
                    if (!db) return false;
                    return deleteRoom(db, key);
                }).catch(function () { return false; });
            });
        },

        /** 清空全部缓存 */
        clearAll: function () {
            return openDb().then(function (db) {
                if (!db) return false;
                return clearStore(db);
            }).catch(function () { return false; });
        },

        /** 统计：房间数 / 缓存消息条数 */
        stats: function () {
            return openDb().then(function (db) {
                if (!db) return { rooms: 0, messages: 0, available: false };
                return new Promise(function (resolve) {
                    var rooms = 0, messages = 0;
                    var tx;
                    try {
                        tx = db.transaction(STORE_NAME, 'readonly');
                        var store = tx.objectStore(STORE_NAME);
                        var req = store.openCursor();
                        req.onsuccess = function () {
                            var cur = req.result;
                            if (!cur) { resolve({ rooms: rooms, messages: messages, available: true }); return; }
                            rooms++;
                            var v = cur.value;
                            if (v && Array.isArray(v.messages)) messages += v.messages.length;
                            cur.continue();
                        };
                        req.onerror = function () { resolve({ rooms: rooms, messages: messages, available: true }); };
                    } catch (e) {
                        resolve({ rooms: rooms, messages: messages, available: true });
                    }
                });
            }).catch(function () { return { rooms: 0, messages: 0, available: false }; });
        }
    };

    try {
        global.MsgCache = MsgCache;
    } catch (e) { /* ignore */ }

})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
