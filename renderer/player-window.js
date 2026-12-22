/* global api */
// 独立播放器窗口逻辑（自包含，不依赖主窗口 app.js）
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

const playerCtx = {
  item: null,
  inline: true,
  toastTimer: null,
  subs: [], subOn: true, subFile: '', manualSub: null,
  series: [], seriesPos: -1,
  stream: null,   // 实时转码会话 { active, offset, duration, label, gpu }
  scrubbing: false, scrubValue: 0, lastSeekCommit: null, // 拖动进度条时锁住 timeupdate 的回写
  streamSeq: 0, streamBusy: false, pendingSeek: null, streamRetries: 0,
  driverNotified: false,
  captureEnabled: true,   // 自定义外部播放器时关闭截图 / GIF
  payload: null
};

function displayTitle(it) {
  const title = String(it?.title || it?.name || '').trim();
  const code = String(it?.code || '').trim();
  if (!code) return title;
  const norm = (s) => s.toLowerCase().replace(/ppv/g, '').replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
  if (!title || norm(title).includes(norm(code))) return title;
  return `${code} ${title}`;
}
function fmtTime(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}
function parseTime(str) {
  str = String(str || '').trim();
  if (!str) return 0;
  if (str.includes(':')) {
    const parts = str.split(':').map(Number);
    return parts.reduce((a, b) => a * 60 + (b || 0), 0);
  }
  return Number(str) || 0;
}
function toFileUrl(p) {
  p = String(p || '');
  if (p.startsWith('file://')) return p;
  const norm = p.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(norm)) return 'file:///' + encodeURI(norm);
  if (norm.startsWith('/')) return 'file://' + encodeURI(norm);
  return 'file:///' + encodeURI(norm);
}
function isInlinePlayable(it) {
  const ext = (it.path || '').split('.').pop().toLowerCase();
  return ['mp4', 'webm', 'mov'].includes(ext);
}

// ---------- 字幕 ----------
function parseSubtitles(text, format) {
  text = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const cues = [];
  if (format === 'srt' || !format) {
    const blocks = text.split(/\n{2,}/);
    for (const b of blocks) {
      const m = b.match(/(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})/);
      if (!m) continue;
      const lines = b.split('\n');
      const ti = lines.findIndex(l => l.includes('-->'));
      const body = lines.slice(ti + 1).join('\n').trim();
      if (!body) continue;
      cues.push({ start: subtitleTime(m[1]), end: subtitleTime(m[2]), text: body });
    }
  } else if (format === 'vtt') {
    const lines = text.split('\n');
    let cur = null;
    for (const line of lines) {
      const m = line.match(/(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}|\d{1,2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}|\d{1,2}:\d{2}[,.]\d{1,3})/);
      if (m) { if (cur) cues.push(cur); cur = { start: subtitleTime(m[1]), end: subtitleTime(m[2]), text: '' }; continue; }
      if (cur) { const t = line.trim(); if (t && !/^WEBVTT|^NOTE/i.test(t)) cur.text += (cur.text ? '\n' : '') + t; }
    }
    if (cur && cur.text.trim()) cues.push(cur);
  } else if (format === 'ass' || format === 'ssa') {
    // Dialogue: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text
    for (const line of text.split('\n')) {
      const m = line.match(/^Dialogue:\s*[^,]*,(\d+:\d{2}:\d{2}[.,]\d{1,3}),(\d+:\d{2}:\d{2}[.,]\d{1,3}),(?:[^,]*,){5,}(.*)$/i);
      if (!m) continue;
      const body = m[3].replace(/\{[^}]*\}/g, '').replace(/\\[Nn]/g, '\n').trim();
      if (!body) continue;
      cues.push({ start: subtitleTime(m[1]), end: subtitleTime(m[2]), text: body });
    }
  }
  cues.sort((a, b) => a.start - b.start);
  return cues;
}
function subtitleTime(s) {
  const p = s.replace(',', '.').split(':').map(Number);
  if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
  if (p.length === 2) return p[0] * 60 + p[1];
  return 0;
}
function fileName(p) { return String(p || '').replace(/\\/g, '/').split('/').pop(); }
// 字幕弹出菜单（仿 Windows 媒体播放器：关 / 已加载字幕 / 选择字幕文件）
function closeSubMenu() { const m = $('#playerSubMenu'); if (m) m.classList.add('hidden'); }
function renderSubMenu() {
  const off = $('#psmOff'), auto = $('#psmAuto'), hint = $('#psmCur');
  if (!off || !auto) return;
  off.classList.toggle('selected', !playerCtx.subOn);
  auto.classList.toggle('selected', playerCtx.subOn && playerCtx.subs.length > 0);
  auto.textContent = playerCtx.subFile || '自动（同名文件）';
  if (hint) hint.textContent = playerCtx.subFile ? '当前：' + playerCtx.subFile : '未找到同名字幕，可手动选择文件';
  const sub = $('#playerSub');
  if (sub) sub.classList.toggle('on', playerCtx.subOn);
}
function setSubOn(on) {
  playerCtx.subOn = on;
  const sub = $('#playerSub');
  if (sub) { sub.classList.toggle('on', on); sub.title = (on ? '隐藏' : '显示') + '字幕（S）'; }
  renderSubMenu();
  renderSubtitle(streamTime());
}
function applySubtitle(r) {
  playerCtx.subs = parseSubtitles(r.text, r.format);
  playerCtx.subFile = fileName(r.file);
  const sub = $('#playerSub');
  if (sub) sub.classList.remove('no-sub');
  renderSubMenu();
  renderSubtitle(streamTime());
}
async function loadSubtitles(it) {
  playerCtx.subs = [];
  playerCtx.subFile = '';
  const sub = $('#playerSub'), layer = $('#playerSubtitle');
  if (sub) sub.classList.add('no-sub');
  if (layer) layer.classList.add('hidden');
  renderSubMenu();
  if (!it) return;
  // 手动选择的字幕只对选中当时那部影片生效，切集后恢复自动查找
  const manual = playerCtx.manualSub;
  if (manual && manual.forPath === it.path) { applySubtitle(manual); return; }
  if (!api.subtitleLoad) return;
  try {
    const r = await api.subtitleLoad(it.path);
    if (!r || !r.text) return;
    if (!playerCtx.item || playerCtx.item.path !== it.path) return; // 丢弃过期结果
    applySubtitle(r);
  } catch {}
}
// 手动选择字幕文件并立即应用
async function pickSubtitle() {
  closeSubMenu();
  if (!api.subtitlePick) { playerToast('当前版本不支持手动加载字幕', 2600); return; }
  try {
    const r = await api.subtitlePick();
    if (!r || !r.text) return; // 用户取消
    const it = playerCtx.item;
    playerCtx.manualSub = { ...r, forPath: it ? it.path : '' };
    playerCtx.subOn = true;
    applySubtitle(r);
    playerToast('已加载字幕：' + fileName(r.file), 2200);
  } catch (e) {
    playerToast('字幕加载失败：' + (e.message || e), 4000);
  }
}
function renderSubtitle(time) {
  const layer = $('#playerSubtitle');
  if (!layer) return;
  if (!playerCtx.subOn || !playerCtx.subs.length) { layer.classList.add('hidden'); return; }
  const cue = playerCtx.subs.find(c => time >= c.start && time < c.end);
  if (!cue) { layer.classList.add('hidden'); return; }
  layer.textContent = cue.text;
  layer.classList.remove('hidden');
}

// ---------- 集数导航（series 由主窗口计算并传入） ----------
function refreshEpisodeNav() {
  const prev = $('#playerPrev'), next = $('#playerNext');
  if (!prev || !next) return;
  const list = playerCtx.series || [];
  const pos = playerCtx.seriesPos;
  const has = list.length > 1;
  prev.disabled = !has || pos <= 0;
  next.disabled = !has || pos < 0 || pos >= list.length - 1;
  prev.classList.toggle('on', has && pos > 0);
  next.classList.toggle('on', has && pos >= 0 && pos < list.length - 1);
  const tip = $('#playerEpTip');
  if (tip) {
    if (has && pos >= 0) { tip.textContent = `本系列 ${list.length} 集 · 当前第 ${pos + 1} 集`; tip.classList.remove('hidden'); }
    else tip.classList.add('hidden');
  }
}
function gotoEpisode(step) {
  const list = playerCtx.series || [];
  const to = playerCtx.seriesPos + step;
  if (list.length < 2 || to < 0 || to >= list.length) return;
  const raw = list[to];
  const it = raw && raw.item ? raw.item : raw;
  if (!it) return;
  playerCtx.seriesPos = to;
  openVideo(it);
  api.playerSetWatched({ path: it.path, watched: true }).catch(() => {});
  playerToast(`第 ${to + 1} 集 · ${displayTitle(it)}`, 1800);
}

// ---------- 提示 ----------
function playerToast(msg, ms = 2600) {
  const el = $('#playerToast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(playerCtx.toastTimer);
  playerCtx.toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}
function updatePlayerTime() {
  const v = $('#playerVideo');
  if (!v) return;
  const cur = $('#playerTimeCur'), dur = $('#playerTimeDur');
  if (cur) cur.textContent = fmtTime(streamTime());
  if (dur) dur.textContent = fmtTime(streamDuration());
}

// 浏览器无法内嵌播放：窗口收缩成小对话框 + 明确提示，避免一大片黑窗口压住主界面
function enterFallback(it, reason) {
  document.body.classList.add('win-fallback');
  const name = $('#playerBarName');
  if (name) name.textContent = '外部播放器模式';
  const f = $('#pfFile');
  if (f) f.textContent = it ? fileName(it.path) + ' · ' + String(it.path || '').split('.').pop().toUpperCase() : '';
  const hint = $('#pfHint');
  if (hint) hint.textContent = reason || '视频已交给外部播放器；填好时间点即可截图或做 GIF。';
  if (api.playerWinFallbackSize) api.playerWinFallbackSize().catch(() => {});
}
function exitFallback() {
  if (!document.body.classList.contains('win-fallback')) return;
  document.body.classList.remove('win-fallback');
  const name = $('#playerBarName');
  if (name) name.textContent = '媒体播放器';
  if (api.playerWinNormalSize) api.playerWinNormalSize().catch(() => {});
}

// 自定义播放器由主窗口直接接管，不会开这个窗口；这里再做一层兜底，
// 保证任何路径下只要 payload 带 playerPath，截图 / GIF 入口都不可用
function applyCaptureAvailability() {
  const on = playerCtx.captureEnabled;
  const els = [$('#playerShot'), $('#playerGif')?.closest('.player-gif'), $('#pfShot'), $('#pfGif')];
  els.forEach(el => { if (el) el.classList.toggle('hidden', !on); });
  if (!on) {
    $('#playerGifMenu').classList.add('hidden');
    $$('.pf-row').forEach(el => el.classList.toggle('hidden', true));
    const d = $('.pf-desc');
    if (d) d.textContent = '已使用自定义外部播放器，看片请切到外部播放器窗口；本模式不提供截图 / GIF。';
  }
}

// ---------- 首帧遮罩 ----------
// 视频表面初始化时 Chromium/Electron 可能短暂露出白色；从开播起盖纯黑，直到第一帧真正呈现
let bootTimer = null;
function showBoot() {
  const b = $('#playerBoot');
  if (!b) return;
  b.classList.remove('hidden');
  clearTimeout(bootTimer);
  bootTimer = setTimeout(() => b.classList.add('hidden'), 10000); // 异常时兜底，避免永远黑屏
}
function hideBoot() {
  const b = $('#playerBoot');
  if (!b) return;
  clearTimeout(bootTimer);
  b.classList.add('hidden');
}
function waitFirstFrame() {
  const v = $('#playerVideo');
  if (!v) return;
  if (typeof v.requestVideoFrameCallback === 'function') {
    try { v.requestVideoFrameCallback(() => hideBoot()); return; } catch {}
  }
  v.addEventListener('loadeddata', hideBoot, { once: true });
}

// ---------- 实时转码流 ----------
// 转码流是「从 startTime 开始的一条直播式 fMP4」，所以界面时间 = offset + video.currentTime
function streamOn() { return !!(playerCtx.stream && playerCtx.stream.active); }
function streamTime() {
  const v = $('#playerVideo');
  return (streamOn() ? playerCtx.stream.offset : 0) + ((v && v.currentTime) || 0);
}
function streamDuration() {
  const v = $('#playerVideo');
  if (streamOn() && playerCtx.stream.duration) return playerCtx.stream.duration;
  return (v && isFinite(v.duration) && v.duration) || 0;
}
async function openStream(it, startTime) {
  const target = Math.max(0, Number(startTime) || 0);
  // 串行化：开流过程中又点了进度条，只记住最后一次目标，等当前完成后补做，避免两个会话互相踩
  if (playerCtx.streamBusy) { playerCtx.pendingSeek = target; return; }
  playerCtx.streamBusy = true;
  const mySeq = ++playerCtx.streamSeq;
  const stage = $('#playerStage'), fb = $('#playerFallback');
  playerCtx.item = it;
  playerCtx.inline = true;
  fb.classList.add('hidden');
  stage.classList.remove('hidden');
  $('#playerOverlay').classList.remove('hidden');
  $('#playerTitle').textContent = displayTitle(it);
  exitFallback();
  showBoot();
  $('#playerLoading').classList.remove('hidden');
  $('#playerGifMenu').classList.add('hidden');
  closeSubMenu();
  try {
    const r = await api.streamStart({ filePath: it.path, startTime: target });
    // 期间换了影片 / 又发起新 seek → 丢弃这次结果
    if (!playerCtx.item || playerCtx.item.path !== it.path || mySeq !== playerCtx.streamSeq) {
      if (mySeq === playerCtx.streamSeq) api.streamStop().catch(() => {});
      return;
    }
    playerCtx.stream = { active: true, offset: target, duration: r.duration || 0, label: r.label, gpu: r.gpu, decode: r.decode };
    playerCtx.streamRetries = 0;
    const v = $('#playerVideo');
    v.src = r.url;   // 每次开流唯一 URL，旧连接抢不到新会话
    v.muted = false;
    v.volume = Number($('#playerVol').value ?? 1);
    $('#playerToggle').classList.remove('playing');
    const d = playerCtx.stream.duration;
    $('#playerSeek').value = d ? (target / d * 100) : 0;
    const tc = $('#playerTimeCur'), td = $('#playerTimeDur');
    if (tc) tc.textContent = fmtTime(target);
    if (td) td.textContent = fmtTime(d);
    refreshEpisodeNav();
    loadSubtitles(it);
    waitFirstFrame();
    v.play().catch(() => {});
    // 驱动过低：只在首次开流时提醒一次，提示去设置页看详情/更新驱动
    if (r.driver && r.driver.outdated && !playerCtx.driverNotified) {
      playerCtx.driverNotified = true;
      playerToast('⚠ 显卡驱动过低，NVENC 未启用；更新 NVIDIA 驱动可降低 CPU 占用（设置 → FFmpeg 查看详情）', 6000);
    } else if (!target) {
      playerToast('实时转码播放 · ' + r.label, 2600);
    }
  } catch (e) {
    playerCtx.stream = null;
    playerCtx.inline = false;
    stage.classList.add('hidden');
    fb.classList.remove('hidden');
    $('#playerLoading').classList.add('hidden');
    hideBoot();
    api.openPlayer(it.path, (playerCtx.payload && playerCtx.payload.playerPath) || '');
    enterFallback(it, '实时转码不可用：' + (e.message || e) + '，已改用外部播放器。');
    refreshEpisodeNav();
  } finally {
    playerCtx.streamBusy = false;
    if (playerCtx.pendingSeek != null) {
      const t = playerCtx.pendingSeek;
      playerCtx.pendingSeek = null;
      if (playerCtx.item && playerCtx.item.path === it.path && playerCtx.inline) openStream(playerCtx.item, t);
    }
  }
}

// 进度条跳转（转码流需要重启 FFmpeg，普通文件直接改 currentTime）
function seekStream(percent) {
  if (!streamOn() || !playerCtx.item) return;
  const d = streamDuration();
  if (!d) return;
  const target = Math.max(0, Math.min(d - 0.5, Number(percent) / 100 * d));
  playerCtx.scrubbing = false;
  openStream(playerCtx.item, target);
}

// ---------- 打开影片 ----------
function openVideo(it) {
  const stage = $('#playerStage'), fb = $('#playerFallback');
  const inline = isInlinePlayable(it);
  playerCtx.streamSeq++;          // 作废尚未返回结果的旧开流请求
  playerCtx.pendingSeek = null;
  playerCtx.scrubbing = false;
  playerCtx.item = it;
  playerCtx.inline = inline;
  fb.classList.add('hidden');
  stage.classList.remove('hidden');
  $('#playerOverlay').classList.remove('hidden');
  $('#playerTitle').textContent = displayTitle(it);

  const v = $('#playerVideo');
  if (inline) {
    exitFallback();
    if (api.streamStop) api.streamStop().catch(() => {});
    playerCtx.stream = null;
    v.src = toFileUrl(it.path);
    v.muted = false;
    v.volume = Number($('#playerVol').value ?? 1);
    v.currentTime = 0;
    showBoot();
    $('#playerLoading').classList.remove('hidden');
    $('#playerSeek').value = 0;
    const tc = $('#playerTimeCur'), td = $('#playerTimeDur');
    if (tc) tc.textContent = '0:00:00';
    if (td) td.textContent = '0:00:00';
    $('#playerToggle').classList.remove('playing');
    refreshEpisodeNav();
    loadSubtitles(it);
    waitFirstFrame();
    v.play().catch(() => {});
  } else if (api.streamStart) {
    // 浏览器放不了的格式：FFmpeg 实时转码成 fMP4 内嵌播放
    openStream(it, 0);
  } else {
    // 没有转码能力时：外部播放器 + 时间点兜底
    try { v.pause(); v.removeAttribute('src'); v.load(); } catch {}
    stage.classList.add('hidden');
    fb.classList.remove('hidden');
    api.openPlayer(it.path, (playerCtx.payload && playerCtx.payload.playerPath) || '');
    enterFallback(it, '这个格式浏览器不能直接播放，已用外部播放器打开；填好时间点即可截图或做 GIF。');
    refreshEpisodeNav();
  }
}

// 打开时的入口：接收主窗口传来的 payload
function loadPayload(payload) {
  if (!payload || !payload.item) return;
  playerCtx.payload = payload;
  playerCtx.subOn = payload.subOn !== false;
  playerCtx.captureEnabled = !String(payload.playerPath || '').trim();
  applyCaptureAvailability();
  const series = payload.series || [];
  playerCtx.series = series;
  // 定位当前影片在 series 中的位置
  let pos = series.findIndex(x => {
    const it = (x && x.item) ? x.item : x;
    return it && it.path === payload.item.path;
  });
  playerCtx.seriesPos = pos;
  refreshEpisodeNav();
  closeSubMenu();
  setSubOn(playerCtx.subOn);
  openVideo(payload.item);
}

// ---------- 截图 / GIF ----------
async function doCapture(mode, duration) {
  const it = playerCtx.item;
  if (!it) return;
  if (!playerCtx.captureEnabled) { playerToast('已启用自定义播放器，截图 / GIF 不可用', 2200); return; }
  const time = playerCtx.inline ? streamTime() : parseTime($('#pfTime').value);
  const hwaccel = !!(playerCtx.payload && playerCtx.payload.hwaccel);
  playerToast(mode === 'gif' ? `正在生成 ${duration}s GIF…` : '正在截取当前画面…', 60000);
  try {
    const r = await api.mediaCapture({ filePath: it.path, time, mode, duration, hwaccel });
    await api.playerCaptureCommit({ path: it.path, url: r.url, mode });
    playerToast((mode === 'gif' ? 'GIF' : '截图') + '已加入详情 ✓');
  } catch (e) {
    playerToast('生成失败：' + (e.message || e), 5000);
  }
}

function closePlayer() {
  const v = $('#playerVideo');
  try { v.pause(); v.removeAttribute('src'); v.load(); } catch {}
  if (api.streamStop) api.streamStop().catch(() => {});
  hideBoot();
  playerCtx.streamSeq++;
  playerCtx.stream = null;
  playerCtx.pendingSeek = null;
  playerCtx.scrubbing = false;
  $('#playerGifMenu').classList.add('hidden');
  closeSubMenu();
  api.playerWinClose();
}

// ---------- 事件绑定 ----------
function bindEvents() {
  api.onPlayerLoad((payload) => loadPayload(payload));
  api.onPlayerMaxState((maxed) => {
    const b = $('#playerMax');
    if (b) { b.textContent = maxed ? '❐' : '□'; b.title = maxed ? '还原' : '最大化'; }
    document.body.classList.toggle('win-max', maxed);
  });

  $('#playerMin').onclick = () => api.playerWinMinimize();
  $('#playerMax').onclick = () => api.playerWinMaximize();
  $('#playerClose').onclick = closePlayer;
  $('#playerFallbackClose').onclick = closePlayer;
  const fbMin = $('#playerFbMin'), fbClose = $('#playerFbClose');
  if (fbMin) fbMin.onclick = () => api.playerWinMinimize();
  if (fbClose) fbClose.onclick = closePlayer;

  const v = $('#playerVideo');
  const togglePlay = () => { if (v.paused) v.play().catch(() => {}); else v.pause(); };
  $('#playerToggle').onclick = togglePlay;
  v.addEventListener('play', () => { $('#playerToggle').classList.add('playing'); });
  v.addEventListener('pause', () => { $('#playerToggle').classList.remove('playing'); });
  v.addEventListener('loadedmetadata', () => { $('#playerLoading').classList.add('hidden'); playerCtx.streamRetries = 0; updatePlayerTime(); });
  v.addEventListener('error', () => {
    $('#playerLoading').classList.add('hidden');
    hideBoot();
    // 转码流刚换 URL 时偶发首次加载失败：自动重启一次会话，不要直接掉到外部播放器
    if (streamOn() && playerCtx.streamRetries < 1) {
      playerCtx.streamRetries++;
      const off = playerCtx.stream.offset;
      playerToast('转码流加载失败，正在重试…', 1600);
      setTimeout(() => { if (playerCtx.item && playerCtx.inline) openStream(playerCtx.item, off); }, 350);
      return;
    }
    if (playerCtx.item && playerCtx.inline) {
      const it = playerCtx.item;
      if (streamOn()) { if (api.streamStop) api.streamStop().catch(() => {}); playerCtx.stream = null; }
      playerCtx.inline = false;
      const stage = $('#playerStage'), fb = $('#playerFallback');
      stage.classList.add('hidden'); fb.classList.remove('hidden');
      api.openPlayer(it.path, (playerCtx.payload && playerCtx.payload.playerPath) || '');
      enterFallback(it, '浏览器无法解码这个视频，已改用外部播放器并切到时间点模式。');
    }
  });
  v.addEventListener('timeupdate', () => {
    // 拖动期间不回写滑块：否则 timeupdate 会把用户选中的值冲掉，change 读到旧位置 → 表现为「点了不跳」
    if (!playerCtx.scrubbing) {
      const d = streamDuration();
      $('#playerSeek').value = d ? Math.min(100, streamTime() / d * 100) : 0;
    }
    updatePlayerTime();
    renderSubtitle(streamTime());
  });
  const seek = $('#playerSeek');
  seek.addEventListener('pointerdown', () => { playerCtx.scrubbing = true; });
  seek.addEventListener('input', (e) => {
    const pct = Number(e.target.value);
    playerCtx.scrubbing = true;
    playerCtx.scrubValue = pct;   // 记住用户真正选中的值，不受 timeupdate 影响
    if (streamOn()) {
      const d = streamDuration(), cur = $('#playerTimeCur');
      if (cur && d) cur.textContent = fmtTime(pct / 100 * d);
      return;   // 转码流拖动时只更新时间显示，松手再重启转码
    }
    const d = v.duration || 0;
    if (d) v.currentTime = pct / 100 * d;
  });
  const commitSeek = (e) => {
    const pct = playerCtx.scrubbing ? playerCtx.scrubValue : Number(e.target.value);
    playerCtx.scrubbing = false;
    // pointerup 与 change 会对同一次操作各触发一次，去重避免重复重启转码
    const last = playerCtx.lastSeekCommit;
    if (last && Date.now() - last.at < 600 && Math.abs(last.pct - pct) < 0.02) return;
    playerCtx.lastSeekCommit = { pct, at: Date.now() };
    if (streamOn()) seekStream(pct);
  };
  seek.addEventListener('change', commitSeek);
  seek.addEventListener('pointerup', (e) => { if (playerCtx.scrubbing) commitSeek(e); });
  $('#playerBack5').onclick = () => { v.currentTime = Math.max(0, v.currentTime - 5); };
  $('#playerFwd5').onclick = () => { v.currentTime = Math.min(streamDuration() || v.duration || 0, v.currentTime + 5); };
  // 音量统一入口：滑块 / 静音按钮 / ↑↓ 键共用
  let volTipTimer = null;
  const applyVolume = (val, showTip) => {
    val = Math.max(0, Math.min(1, val));
    v.volume = val;
    v.muted = val === 0;
    $('#playerVol').value = val;
    $('#playerMute').textContent = val === 0 ? '🔇' : '🔊';
    if (showTip) {
      const tip = $('#playerVolTip');
      if (tip) {
        tip.textContent = (val === 0 ? '🔇 静音' : '🔊 ' + Math.round(val * 100) + '%');
        tip.classList.remove('hidden');
        clearTimeout(volTipTimer);
        volTipTimer = setTimeout(() => tip.classList.add('hidden'), 900);
      }
    }
  };
  $('#playerVol').addEventListener('input', (e) => applyVolume(Number(e.target.value), true));
  $('#playerMute').onclick = () => {
    if (v.volume > 0) {
      playerCtx.lastVol = v.volume;
      applyVolume(0, true);
    } else {
      applyVolume(playerCtx.lastVol || 0.6, true);
    }
  };
  // 字幕按钮：弹出菜单（S 键仍是快速开关，不弹菜单）
  $('#playerSub').onclick = (e) => {
    e.stopPropagation();
    $('#playerGifMenu').classList.add('hidden');
    renderSubMenu();
    $('#playerSubMenu').classList.toggle('hidden');
  };
  $('#psmOff').onclick = () => { setSubOn(false); closeSubMenu(); playerToast('字幕已关闭', 1400); };
  $('#psmAuto').onclick = () => {
    setSubOn(true); closeSubMenu();
    if (!playerCtx.subs.length && playerCtx.item) loadSubtitles(playerCtx.item);
    playerToast(playerCtx.subFile ? '字幕已开启：' + playerCtx.subFile : '字幕已开启（未找到字幕文件）', 1600);
  };
  $('#psmPick').onclick = () => pickSubtitle();
  $('#playerPrev').onclick = () => gotoEpisode(-1);
  $('#playerNext').onclick = () => gotoEpisode(1);
  // 全屏控制栏：进入全屏默认隐藏，鼠标移动浮现，静止后自动收起
  const stage = $('#playerStage');
  let fsHideTimer = null;
  const showFsChrome = () => {
    if (!document.fullscreenElement) return;
    stage.classList.add('fs-show');
    clearTimeout(fsHideTimer);
    fsHideTimer = setTimeout(() => stage.classList.remove('fs-show'), 2800);
  };
  document.addEventListener('fullscreenchange', () => {
    clearTimeout(fsHideTimer);
    document.body.classList.toggle('win-fs', !!document.fullscreenElement);
    if (document.fullscreenElement) {
      showFsChrome(); // 刚进入全屏，短暂显示后收起
    } else {
      stage.classList.remove('fs-show');
    }
  });
  document.addEventListener('mousemove', showFsChrome);
  stage.addEventListener('click', () => { if (document.fullscreenElement) showFsChrome(); });
  $('#playerFull').onclick = () => {
    if (!document.fullscreenElement) stage.requestFullscreen?.(); else document.exitFullscreen?.();
  };
  v.addEventListener('click', togglePlay);
  $('#playerShot').onclick = () => doCapture('shot', 0);
  $('#playerGif').onclick = (e) => { e.stopPropagation(); $('#playerGifMenu').classList.toggle('hidden'); };
  $$('#playerGifMenu .pgm-item').forEach(b => b.onclick = () => {
    $('#playerGifMenu').classList.add('hidden');
    doCapture('gif', Number(b.dataset.dur));
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.player-gif')) $('#playerGifMenu').classList.add('hidden');
    if (!e.target.closest('.player-sub')) closeSubMenu();
  });
  $('#pfShot').onclick = () => doCapture('shot', 0);
  $('#pfGif').onclick = () => doCapture('gif', Number($('#pfDur').value));

  document.addEventListener('keydown', (e) => {
    if (!playerCtx.item) return;
    if (!$('#playerStage').offsetParent) return; // 兜底面板时不处理播放键
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    else if (e.code === 'ArrowLeft') { e.preventDefault(); v.currentTime = Math.max(0, v.currentTime - 5); }
    else if (e.code === 'ArrowRight') { e.preventDefault(); v.currentTime = Math.min(streamDuration() || v.duration || 0, v.currentTime + 5); }
    else if (e.code === 'ArrowUp') { e.preventDefault(); applyVolume((v.muted ? 0 : v.volume) + 0.05, true); }
    else if (e.code === 'ArrowDown') { e.preventDefault(); applyVolume((v.muted ? 0 : v.volume) - 0.05, true); }
    else if (e.code === 'KeyS') {
      e.preventDefault(); setSubOn(!playerCtx.subOn); closeSubMenu();
      playerToast(playerCtx.subOn ? '字幕已开启' : '字幕已关闭', 1400);
    }
    else if (e.code === 'PageUp') { e.preventDefault(); gotoEpisode(-1); }
    else if (e.code === 'PageDown') { e.preventDefault(); gotoEpisode(1); }
    else if (e.code === 'Escape') {
      if (!$('#playerSubMenu').classList.contains('hidden')) { closeSubMenu(); return; }
      if (document.fullscreenElement) { document.exitFullscreen?.(); return; }
      closePlayer();
    }
  });
}

bindEvents();
