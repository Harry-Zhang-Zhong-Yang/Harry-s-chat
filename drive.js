/* ============================================================
 * Harry 的聊天室 · 我的云盘（3.7.50 新增）
 * ------------------------------------------------------------
 * 独立模块，不侵入 app.js 的聊天逻辑。
 * 依赖 app.js 暴露的全局：SUPABASE_URL / SUPABASE_ANON_KEY /
 *   callServerAction / dmSession / showToast / supabaseClient。
 * 所有读写都走 verify-auth 的 drive-* action（服务端签发），
 * 前端不碰 service_role，也不给请求加自定义头（CORS 白名单固定）。
 * ============================================================ */
(function () {
  'use strict';

  var BASE = (typeof SUPABASE_URL !== 'undefined' ? SUPABASE_URL : '') + '/functions/v1/verify-auth';
  var STORAGE = (typeof SUPABASE_URL !== 'undefined' ? SUPABASE_URL : '') + '/storage/v1';
  var ANON = typeof SUPABASE_ANON_KEY !== 'undefined' ? SUPABASE_ANON_KEY : '';

  var QUOTA = 1024 * 1024 * 1024;          // 免费档 1 GB 文件存储
  var MAX_FILE = 50 * 1024 * 1024;         // 免费档单文件上限 50 MB

  var S = { files: [], view: 'grid', sort: 'new', q: '', loading: false, used: 0 };

  function byId(id) { return document.getElementById(id); }
  function sess() {
    try { return (typeof dmSession === 'function' ? dmSession() : '') || localStorage.getItem('chat_dm_session') || ''; }
    catch (e) { return ''; }
  }
  function toast(msg, kind) {
    if (typeof showToast === 'function') showToast(msg, kind || 'info');
    else console.log('[drive]', msg);
  }
  function act(action, payload) {
    if (typeof window.callServerAction !== 'function') return Promise.reject(new Error('主程序尚未加载完成'));
    return window.callServerAction(null, action, Object.assign({ session: sess() }, payload || {}));
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function humanSize(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }
  function dateText(s) {
    // 固定北京时间（Asia/Shanghai）：不看设备时区
    var d = new Date(s);
    if (isNaN(d.getTime())) return '';
    try {
      var fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Shanghai', hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
      });
      var o = {};
      fmt.formatToParts(d).forEach(function (p) { if (p.type !== 'literal') o[p.type] = p.value; });
      return o.year + '-' + o.month + '-' + o.day + ' ' + o.hour + ':' + o.minute;
    } catch (e) {
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }
  }
  function kindOf(name, mime) {
    var n = String(name || '').toLowerCase(), m = String(mime || '');
    if (m.indexOf('image/') === 0 || /\.(jpg|jpeg|png|gif|webp|heic|bmp)$/.test(n)) return { k: 'image', icon: '🖼', cls: 'img' };
    if (m.indexOf('audio/') === 0 || /\.(mp3|m4a|wav|ogg|aac|flac|amr)$/.test(n)) return { k: 'audio', icon: '🎵', cls: 'aud' };
    if (m.indexOf('video/') === 0 || /\.(mp4|mov|webm|mkv|avi)$/.test(n)) return { k: 'video', icon: '🎬', cls: 'vid' };
    if (/\.pdf$/.test(n)) return { k: 'pdf', icon: '📕', cls: 'pdf' };
    if (/\.(zip|rar|7z|tar|gz)$/.test(n)) return { k: 'zip', icon: '🗜', cls: 'zip' };
    if (/\.(doc|docx|txt|md|rtf)$/.test(n)) return { k: 'doc', icon: '📄', cls: 'doc' };
    if (/\.(xls|xlsx|csv)$/.test(n)) return { k: 'sheet', icon: '📊', cls: 'sheet' };
    if (/\.(ppt|pptx)$/.test(n)) return { k: 'slide', icon: '📽', cls: 'slide' };
    if (/\.(apk|exe|msi)$/.test(n)) return { k: 'app', icon: '📦', cls: 'app' };
    return { k: 'other', icon: '📎', cls: 'other' };
  }

  /* ------------------------------ 打开 / 关闭 ------------------------------ */
  window.openDrive = function () {
    var page = byId('drive-page');
    if (!page) return;
    // 与项目其它全屏页一致：用 style.display 控制，不用 class
    var gs = byId('global-settings-page'); if (gs) gs.style.display = 'none';
    var pf = byId('profile-page'); if (pf) pf.style.display = 'none';
    page.style.display = 'block';
    page.scrollTop = 0;
    try { document.querySelectorAll('.mrv-tab').forEach(function (t) { t.classList.remove('active'); }); } catch (e) {}
    var tab = byId('mrv-tab-drive'); if (tab) tab.classList.add('active');
    bindDropZone();
    window.driveLoad();
  };
  window.closeDrive = function () {
    var page = byId('drive-page');
    if (page) page.style.display = 'none';
    var tab = byId('mrv-tab-drive'); if (tab) tab.classList.remove('active');
    window.closeDrivePreview && window.closeDrivePreview();
    // 回到消息 tab（手机）/桌面房间列表
    if (typeof window.switchMrvTab === 'function') window.switchMrvTab('msgs');
  };

  /* ------------------------------ 数据加载 ------------------------------ */
  function visibleFiles() {
    var q = S.q.trim().toLowerCase();
    var arr = S.files.filter(function (f) { return !q || String(f.file_name).toLowerCase().indexOf(q) >= 0; });
    arr.sort(function (a, b) {
      if (S.sort === 'size') return (Number(b.file_size) || 0) - (Number(a.file_size) || 0);
      if (S.sort === 'old') return new Date(a.created_at) - new Date(b.created_at);
      return new Date(b.created_at) - new Date(a.created_at);
    });
    return arr;
  }

  window.driveLoad = async function () {
    if (S.loading) return;
    S.loading = true;
    renderDrive(true);
    try {
      var r = await act('drive-list', {});
      S.files = Array.isArray(r.files) ? r.files : [];
      S.used = Number(r.used) || 0;
      renderDrive();
    } catch (e) {
      S.files = []; S.used = 0;
      renderDrive();
      toast('云盘加载失败：' + (e && e.message ? e.message : '请稍后重试'), 'error');
    } finally {
      S.loading = false;
    }
  };

  /* ------------------------------ 渲染 ------------------------------ */
  function renderDrive(loading) {
    var list = byId('drive-list');
    var quota = byId('drive-quota');
    if (!list) return;

    var pct = Math.min(100, (S.used / QUOTA) * 100);
    if (quota) {
      quota.innerHTML =
        '<div class="drive-quota-top"><span>已用 <b>' + humanSize(S.used) + '</b> / ' + humanSize(QUOTA) + '</span>' +
        '<span>' + S.files.length + ' 个文件</span></div>' +
        '<div class="drive-quota-track"><div class="drive-quota-fill" style="width:' + pct.toFixed(2) + '%"></div></div>' +
        '<div class="drive-quota-tip">免费方案：' + humanSize(QUOTA) + ' 文件空间 · 单文件上限 ' + humanSize(MAX_FILE) + '</div>';
    }

    if (loading) {
      list.innerHTML = '<div class="drive-empty">正在加载云盘…</div>';
      return;
    }
    var files = visibleFiles();
    if (!files.length) {
      list.innerHTML = '<div class="drive-empty">' +
        '<div class="drive-empty-icon">☁️</div>' +
        '<div class="drive-empty-title">' + (S.q ? '没有找到匹配的文件' : '云盘还是空的') + '</div>' +
        '<div class="drive-empty-sub">' + (S.q ? '换个关键词试试' : '把照片、录音、文档拖进来，或者点右上角「上传」') + '</div>' +
        '</div>';
      return;
    }

    var html = '';
    files.forEach(function (f) {
      var k = kindOf(f.file_name, f.mime_type);
      var thumb = k.k === 'image' ? '<div class="drive-thumb" data-thumb="' + esc(f.object_path) + '">' + k.icon + '</div>' :
        '<div class="drive-thumb ' + k.cls + '">' + k.icon + '</div>';
      if (S.view === 'list') {
        html += '<div class="drive-row" data-id="' + esc(f.id) + '" onclick="window.driveOpenItem(\'' + esc(f.id) + '\')">' +
          '<div class="drive-row-icon ' + k.cls + '">' + k.icon + '</div>' +
          '<div class="drive-row-name"><b>' + esc(f.file_name) + '</b><span>' + humanSize(f.file_size) + ' · ' + dateText(f.created_at) + '</span></div>' +
          '<div class="drive-row-ops">' +
          '<button title="下载" onclick="event.stopPropagation();window.driveDownload(\'' + esc(f.id) + '\')">⬇</button>' +
          '<button title="删除" class="danger" onclick="event.stopPropagation();window.driveDelete(\'' + esc(f.id) + '\')">🗑</button>' +
          '</div></div>';
      } else {
        html += '<div class="drive-card" data-id="' + esc(f.id) + '" onclick="window.driveOpenItem(\'' + esc(f.id) + '\')">' +
          '<div class="drive-card-media">' + thumb +
          '<button class="drive-card-more" title="删除" onclick="event.stopPropagation();window.driveDelete(\'' + esc(f.id) + '\')">🗑</button>' +
          '</div>' +
          '<div class="drive-card-info"><b title="' + esc(f.file_name) + '">' + esc(f.file_name) + '</b>' +
          '<span>' + humanSize(f.file_size) + ' · ' + dateText(f.created_at) + '</span></div>' +
          '</div>';
      }
    });
    list.innerHTML = html;
    loadThumbs();
  }

  // 图片缩略图：走服务端签名，且把官方域名换成反代地址（国内可达）
  /* 双路下载：先直连官方签名 URL（实测可达），失败/超时回退反代。
     反代对 storage GET 响应会中断（2026-12-06 实测），不能只靠它。 */
  async function fetchDriveBlob(signedUrl) {
    const proxyUrl = String(signedUrl).replace(/^https:\/\/[^/]+\/storage\/v1/, STORAGE);
    try {
      const ctl = new AbortController();
      const t = setTimeout(function () { ctl.abort(); }, 12000);
      const r = await fetch(signedUrl, { signal: ctl.signal });
      clearTimeout(t);
      if (r.ok) return new Blob([await r.arrayBuffer()]);
    } catch (e) { /* 回退反代 */ }
    const r2 = await fetch(proxyUrl);
    if (!r2.ok) throw new Error('HTTP ' + r2.status);
    return new Blob([await r2.arrayBuffer()]);
  }

  async function loadThumbs() {
    var els = Array.prototype.slice.call(document.querySelectorAll('#drive-list .drive-thumb[data-thumb]'));
    if (!els.length) return;
    try {
      var paths = els.map(function (el) { return el.getAttribute('data-thumb'); });
      var r = await act('drive-download', { paths: paths });
      if (!r || !r.urls) return;
      els.forEach(function (el) {
        var p = el.getAttribute('data-thumb');
        var u = r.urls[p];
        if (!u) return;
        var proxy = String(u).replace(/^https:\/\/[^/]+\/storage\/v1/, STORAGE);
        var img = document.createElement('img');
        img.alt = ''; img.loading = 'lazy';
        img.onerror = function () {
          // 反代失败 → 换官方签名 URL 再试一次
          if (img.dataset.fellBack !== '1') { img.dataset.fellBack = '1'; img.src = u; return; }
          img.remove();
        };
        img.src = proxy;
        el.textContent = ''; el.appendChild(img);
      });
    } catch (e) { /* 缩略图失败不影响列表 */ }
  }

  /* ------------------------------ 操作 ------------------------------ */
  window.driveSetView = function (v) {
    S.view = v === 'list' ? 'list' : 'grid';
    var g = byId('drive-view-grid'), l = byId('drive-view-list');
    if (g) g.classList.toggle('active', S.view === 'grid');
    if (l) l.classList.toggle('active', S.view === 'list');
    var box = byId('drive-list'); if (box) box.className = 'drive-list ' + S.view;
    renderDrive();
  };
  window.driveSetSort = function (v) {
    S.sort = v;
    var sel = byId('drive-sort'); if (sel) sel.value = v;
    renderDrive();
  };
  window.driveSearch = function (v) { S.q = v || ''; renderDrive(); };
  window.driveTriggerUpload = function () { var el = byId('drive-file-input'); if (el) el.click(); };
  window.driveOnFiles = function (input) {
    var files = Array.prototype.slice.call(input.files || []);
    input.value = '';
    if (files.length) driveUploadFiles(files);
  };

  async function driveUploadFiles(files) {
    if (!files.length) return;
    var ok = 0, fail = 0;
    for (var i = 0; i < files.length; i++) {
      var file = files[i];
      if (file.size > MAX_FILE) {
        toast('「' + file.name + '」超过 ' + humanSize(MAX_FILE) + ' 上限，已跳过', 'error');
        fail++; continue;
      }
      try {
        var safe = String(file.name).replace(/[^a-zA-Z0-9\u4e00-\u9fff._-]/g, '_').slice(0, 80) || 'file';
        var r = await act('drive-upload', { filename: safe, size: file.size });
        if (!r || !r.upload_url) throw new Error('上传通道不可用');

        var put = await fetch(STORAGE + r.upload_url, {
          method: 'PUT',
          headers: {
            apikey: ANON,
            Authorization: 'Bearer ' + ANON,
            'Content-Type': file.type || 'application/octet-stream'
          },
          body: file
        });
        if (!put.ok) {
          if (put.status === 413) throw new Error('文件超过存储桶上限');
          throw new Error('上传失败（HTTP ' + put.status + '）');
        }
        var key = '';
        try { var d = await put.json(); key = String((d && (d.Key || d.key)) || ''); } catch (e) {}
        if (key && key !== r.path) throw new Error('上传路径校验失败');

        await act('drive-commit', {
          path: r.path,
          file_name: file.name,
          file_size: file.size,
          mime_type: file.type || '',
          shard: r.shard || 'main'
        });
        ok++;
      } catch (e) {
        fail++;
        console.error('[drive] upload failed:', e);
        toast('「' + file.name + '」上传失败：' + (e && e.message ? e.message : '未知错误'), 'error');
      }
    }
    if (ok) { toast('已上传 ' + ok + ' 个文件' + (fail ? '，' + fail + ' 个失败' : '')); window.driveLoad(); }
  }

  function findFile(id) {
    for (var i = 0; i < S.files.length; i++) if (String(S.files[i].id) === String(id)) return S.files[i];
    return null;
  }

  window.driveOpenItem = function (id) {
    var f = findFile(id);
    if (!f) return;
    // 微信聊天存档（.json/.gz）：点它直接跳「消息存档」查看，不下载
    if (/\.(json|gz)$/i.test(f.file_name)) {
      if (typeof window.driveSwitchTab === 'function') window.driveSwitchTab('chats');
      if (typeof window.arcSelectSource === 'function') window.arcSelectSource(f.object_path);
      return;
    }
    var k = kindOf(f.file_name, f.mime_type);
    if (k.k === 'image' || k.k === 'audio' || k.k === 'video') window.drivePreview(id);
    else window.driveDownload(id);
  };

  window.driveDownload = async function (id) {
    var f = findFile(id);
    if (!f) return;
    try {
      var r = await act('drive-download', { paths: [f.object_path] });
      var u = r && r.urls && r.urls[f.object_path];
      if (!u) throw new Error('下载地址获取失败');
      // 双路下载成 blob 再触发保存，避开反代对大响应的中断
      var blob = await fetchDriveBlob(u);
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url; a.download = f.file_name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
    } catch (e) { toast('下载失败：' + (e && e.message ? e.message : '请重试'), 'error'); }
  };

  window.driveDelete = async function (id) {
    var f = findFile(id);
    if (!f) return;
    if (!window.confirm('确定删除「' + f.file_name + '」？此操作不可恢复。')) return;
    try {
      await act('drive-delete', { path: f.object_path });
      toast('已删除');
      window.driveLoad();
    } catch (e) { toast('删除失败：' + (e && e.message ? e.message : '请重试'), 'error'); }
  };

  /* ------------------------------ 预览 ------------------------------ */
  window.drivePreview = async function (id) {
    var f = findFile(id);
    if (!f) return;
    var box = byId('drive-preview');
    var body = byId('drive-preview-body');
    var title = byId('drive-preview-title');
    if (!box || !body) return;
    if (title) title.textContent = f.file_name;
    body.innerHTML = '<div class="drive-preview-loading">正在生成预览…</div>';
    box.classList.add('show');
    try {
      var r = await act('drive-download', { paths: [f.object_path] });
      var u = r && r.urls && r.urls[f.object_path];
      if (!u) throw new Error('预览地址获取失败');
      // 双路下载成 blob URL 给媒体元素，避开反代中断
      var blob = await fetchDriveBlob(u);
      var url = URL.createObjectURL(blob);
      var k = kindOf(f.file_name, f.mime_type);
      if (k.k === 'image') body.innerHTML = '<img class="drive-preview-img" src="' + url + '" alt="预览">';
      else if (k.k === 'audio') body.innerHTML = '<audio class="drive-preview-audio" controls src="' + url + '"></audio>';
      else body.innerHTML = '<video class="drive-preview-video" controls src="' + url + '"></video>';
    } catch (e) {
      body.innerHTML = '<div class="drive-preview-loading">预览失败：' + esc(e && e.message ? e.message : '请重试') + '</div>';
    }
  };
  window.closeDrivePreview = function () {
    var box = byId('drive-preview');
    if (!box) return;
    box.classList.remove('show');
    var body = byId('drive-preview-body'); if (body) body.innerHTML = '';
    var audio = body && body.querySelector('audio, video'); if (audio) audio.pause();
    // 释放 blob URL
    body && body.querySelectorAll('img[src^="blob:"], audio[src^="blob:"], video[src^="blob:"]').forEach(function (el) {
      try { URL.revokeObjectURL(el.src); } catch (e) {}
    });
  };

  /* ------------------------------ 聊天记录备份 ------------------------------ */
  window.driveBackupChats = async function () {
    toast('正在导出聊天记录…');
    try {
      if (typeof supabaseClient === 'undefined' || !supabaseClient) throw new Error('数据库未就绪');
      var all = [], from = 0, step = 1000;
      while (true) {
        var q = await supabaseClient.from('messages')
          .select('id,room_code,sender,content,media_url,media_type,created_at')
          .order('id', { ascending: true }).range(from, from + step - 1);
        if (q.error) throw new Error(q.error.message);
        var rows = q.data || [];
        all = all.concat(rows);
        if (rows.length < step) break;
        from += step;
        if (from > 100000) break;
      }
      var payload = {
        exported_at: new Date().toISOString(),
        source: 'harry-s-chat',
        count: all.length,
        messages: all
      };
      var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      var d = new Date();
      var stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') +
        '_' + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0');
      var file = new File([blob], '聊天记录备份_' + stamp + '.json', { type: 'application/json' });
      await driveUploadFiles([file]);
      toast('聊天记录备份完成：' + all.length + ' 条');
    } catch (e) {
      toast('备份失败：' + (e && e.message ? e.message : '请重试'), 'error');
    }
  };

  /* ------------------------------ 拖拽上传 ------------------------------ */
  var dropBound = false;
  function bindDropZone() {
    if (dropBound) return;
    var zone = byId('drive-dropzone');
    if (!zone) return;
    dropBound = true;
    ['dragenter', 'dragover'].forEach(function (ev) {
      zone.addEventListener(ev, function (e) { e.preventDefault(); e.stopPropagation(); zone.classList.add('dragover'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      zone.addEventListener(ev, function (e) { e.preventDefault(); e.stopPropagation(); zone.classList.remove('dragover'); });
    });
    zone.addEventListener('drop', function (e) {
      var files = Array.prototype.slice.call((e.dataTransfer && e.dataTransfer.files) || []);
      if (files.length) driveUploadFiles(files);
    });
  }

  document.addEventListener('DOMContentLoaded', bindDropZone);
  if (document.readyState !== 'loading') bindDropZone();
})();
