/* ============================================================
 * 消息存档（3.7.52）：云盘里的"聊天记录回看"
 * ------------------------------------------------------------
 * 像聊天软件一样：左边房间（群聊）列表，右边聊天气泡，直接看历史消息。
 * 数据来源：messages 表（anon 可读）+ rooms 表（房间名）。只读取，不改动任何消息。
 * 头像沿用 app.js 的 hashGradient / avatarStorageKey / escapeHtml（都是全局函数）。
 * ============================================================ */
(function () {
  'use strict';

  var A = null;                 // supabaseClient，延迟取（defer 顺序不保证）
  var rooms = [];               // [{code, name, count, last_at}]
  var currentCode = '';
  var msgs = [];
  var roomNames = {};

  function byId(id) { return document.getElementById(id); }
  function client() {
    if (!A && typeof supabaseClient !== 'undefined') A = supabaseClient;
    return A;
  }
  function esc(s) {
    if (typeof escapeHtml === 'function') return escapeHtml(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function me() {
    try { return (typeof getLoggedInUser === 'function' ? getLoggedInUser() : '') || localStorage.getItem('chat_logged_user') || ''; }
    catch (e) { return ''; }
  }
  function grad(name) {
    try { if (typeof hashGradient === 'function') return hashGradient(name || '?'); } catch (e) {}
    var h = 0; for (var i = 0; i < String(name).length; i++) h = (h * 31 + String(name).charCodeAt(i)) % 360;
    return 'linear-gradient(135deg, hsl(' + h + ',58%,58%), hsl(' + ((h + 40) % 360) + ',58%,48%))';
  }
  function avatar(name) {
    var key = '';
    try { if (typeof avatarStorageKey === 'function') key = avatarStorageKey(name); } catch (e) {}
    var saved = key ? localStorage.getItem(key) : '';
    if (saved) return '<img class="message-avatar" src="' + esc(saved) + '" alt="' + esc(name) + '的头像">';
    return '<span class="message-avatar" style="background:' + grad(name) + ';color:#fff;">' + esc(String(name || '?').slice(0, 1)) + '</span>';
  }
  function fmtTime(s) {
    var d = new Date(s); if (isNaN(d.getTime())) return '';
    var now = new Date();
    var sameDay = d.toDateString() === now.toDateString();
    var hhmm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    return sameDay ? hhmm : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hhmm;
  }

  /* ------------------------- 加载房间 + 消息概览 ------------------------- */
  window.arcLoad = async function () {
    var list = byId('arc-room-list');
    if (list) list.innerHTML = '<div class="arc-loading">正在加载消息…</div>';
    var db = client();
    if (!db) { if (list) list.innerHTML = '<div class="arc-empty">数据库未就绪</div>'; return; }
    try {
      // 一次性取全部消息（messages 表 anon 可读），本地按房间分组
      var all = [], from = 0, step = 1000;
      while (true) {
        var q = await db.from('messages')
          .select('id,room_code,sender,content,media_url,media_type,created_at')
          .order('id', { ascending: false }).range(from, from + step - 1);
        if (q.error) throw q.error;
        var rows = q.data || [];
        all = all.concat(rows);
        if (rows.length < step) break;
        from += step;
        if (from > 50000) break;
      }
      // 房间名
      var rq = await db.from('rooms').select('room_code,room_name');
      roomNames = {};
      (rq.data || []).forEach(function (r) { roomNames[r.room_code] = r.room_name; });

      var byRoom = {};
      all.forEach(function (m) {
        var c = m.room_code || '(无房间)';
        if (!byRoom[c]) byRoom[c] = { code: c, count: 0, last_at: m.created_at, last_msg: m };
        byRoom[c].count++;
      });
      rooms = Object.keys(byRoom).map(function (c) {
        var b = byRoom[c];
        b.name = roomNames[c] || c;
        return b;
      }).sort(function (a, b) { return new Date(b.last_at) - new Date(a.last_at); });

      renderRoomList();
      if (currentCode && byRoom[currentCode]) openRoom(currentCode, all);
      else if (rooms.length) openRoom(rooms[0].code, all);
      else {
        var box = byId('arc-messages');
        if (box) box.innerHTML = '<div class="arc-empty">还没有任何聊天记录</div>';
        var head = byId('arc-main-head');
        if (head) head.innerHTML = '<span>消息存档</span>';
      }
      window.__arcAll = all;
    } catch (e) {
      if (list) list.innerHTML = '<div class="arc-empty">加载失败：' + esc(e && e.message || '请重试') + '</div>';
    }
  };

  function renderRoomList() {
    var list = byId('arc-room-list');
    if (!list) return;
    if (!rooms.length) { list.innerHTML = '<div class="arc-empty">没有群聊</div>'; return; }
    var html = '';
    rooms.forEach(function (r) {
      var last = r.last_msg || {};
      var preview = last.content || (last.media_type === 'image' ? '[图片]' : last.media_type === 'audio' ? '[语音]' : last.media_type === 'file' ? '[文件]' : '');
      preview = String(preview).replace(/\n\n\[文件元数据:[\s\S]*?\]/, '').slice(0, 28);
      html += '<div class="arc-room-item' + (r.code === currentCode ? ' active' : '') + '" data-code="' + esc(r.code) + '" onclick="window.arcOpenRoom(\'' + esc(r.code).replace(/'/g, "\\'") + '\')">' +
        '<div class="arc-room-avatar">' + esc(r.name.slice(0, 1)) + '</div>' +
        '<div class="arc-room-meta"><div class="arc-room-top"><b>' + esc(r.name) + '</b><time>' + fmtTime(r.last_at) + '</time></div>' +
        '<div class="arc-room-bottom"><span>' + esc(preview) + '</span><i>' + r.count + '</i></div></div>' +
        '</div>';
    });
    list.innerHTML = html;
  }

  window.arcFilterRooms = function (v) {
    var q = String(v || '').trim().toLowerCase();
    document.querySelectorAll('#arc-room-list .arc-room-item').forEach(function (el) {
      var code = el.getAttribute('data-code') || '';
      var r = rooms.find(function (x) { return x.code === code; });
      var hit = !q || (r && (String(r.name).toLowerCase().indexOf(q) >= 0 || code.toLowerCase().indexOf(q) >= 0));
      el.style.display = hit ? '' : 'none';
    });
  };

  window.arcOpenRoom = function (code) {
    openRoom(code, window.__arcAll || []);
  };

  function openRoom(code, all) {
    currentCode = code;
    var r = rooms.find(function (x) { return x.code === code; });
    var head = byId('arc-main-head');
    if (head) head.innerHTML = '<div><b>' + esc(r ? r.name : code) + '</b><small>' + (r ? r.count + ' 条消息' : '') + '</small></div>';
    msgs = (all || []).filter(function (m) { return (m.room_code || '(无房间)') === code; })
      .sort(function (a, b) { return new Date(a.created_at) - new Date(b.created_at); });
    renderMessages();
    renderRoomList();
  }

  function msgBody(m) {
    var c = String(m.content || '');
    // 去掉文件元数据标记
    c = c.replace(/\n\n\[文件元数据:[\s\S]*?\]/, '').trim();
    var media = '';
    if (m.media_url && m.media_type === 'image') {
      media = '<img class="arc-msg-img" src="' + esc(m.media_url) + '" alt="图片" onclick="window.arcOpenImage(\'' + esc(m.media_url).replace(/'/g, "\\'") + '\')">';
    } else if (m.media_url && m.media_type === 'audio') {
      media = '<audio class="arc-msg-audio" controls src="' + esc(m.media_url) + '"></audio>';
    } else if (m.media_url && m.media_type === 'file') {
      media = '<a class="arc-msg-file" href="' + esc(m.media_url) + '" target="_blank" rel="noopener">📎 文件</a>';
    }
    var sys = String(m.media_type || '').indexOf('system_') === 0;
    if (sys) return '<div class="arc-system-msg">' + esc(c || '系统消息') + '</div>';
    return (media ? '<div class="arc-msg-media">' + media + '</div>' : '') + (c ? '<div class="arc-msg-text">' + esc(c) + '</div>' : '');
  }

  function renderMessages() {
    var box = byId('arc-messages');
    if (!box) return;
    if (!msgs.length) { box.innerHTML = '<div class="arc-empty">这个群聊还没有消息</div>'; return; }
    var self = me();
    var html = '';
    msgs.forEach(function (m) {
      var mine = m.sender === self;
      html += '<div class="arc-msg-row ' + (mine ? 'mine' : 'other') + '">' +
        (mine ? '' : '<div class="arc-msg-avatar">' + avatar(m.sender) + '</div>') +
        '<div class="arc-msg-stack">' +
        '<div class="arc-msg-sender">' + esc(m.sender) + ' <time>' + fmtTime(m.created_at) + '</time></div>' +
        '<div class="arc-msg-bubble">' + msgBody(m) + '</div>' +
        '</div>' +
        (mine ? '<div class="arc-msg-avatar">' + avatar(m.sender) + '</div>' : '') +
        '</div>';
    });
    box.innerHTML = html;
    box.scrollTop = box.scrollHeight;
  }

  // 图片点击查看：优先复用主程序的 openImageLightbox（支持缩放/拖动/下载）
  window.arcOpenImage = function (url) {
    try { if (typeof window.openImageLightbox === 'function') { window.openImageLightbox(url); return; } } catch (e) {}
    try {
      var img = byId('image-lightbox-img');
      var lb = byId('image-lightbox');
      if (img && lb) { img.src = url; lb.style.display = 'flex'; return; }
    } catch (e) {}
    window.open(url, '_blank');
  };

  /* ------------------------- 与 drive.js 的 tab 联动 ------------------------- */
  window.driveSwitchTab = function (tab) {
    var bf = byId('drive-tab-btn-files'), bc = byId('drive-tab-btn-chats');
    var pf = byId('drive-pane-files'), pc = byId('drive-pane-chats');
    if (bf) bf.classList.toggle('active', tab === 'files');
    if (bc) bc.classList.toggle('active', tab === 'chats');
    if (pf) pf.style.display = tab === 'files' ? '' : 'none';
    if (pc) pc.style.display = tab === 'chats' ? '' : 'none';
    window.__driveTab = tab;
    if (tab === 'chats') window.arcLoad();
    else if (typeof window.driveLoad === 'function') window.driveLoad();
  };

  window.driveRefreshCurrent = function () {
    if (window.__driveTab === 'chats') window.arcLoad();
    else if (typeof window.driveLoad === 'function') window.driveLoad();
  };
})();
