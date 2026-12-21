// ==UserScript==
// @name         学习通/超星 · 视频自动连播
// @namespace    local.chaoxing.video-autoplay
// @version      1.0.0
// @description  自动检测学习通/超星课程视频是否播放完成，完成后自动播放下一个视频，逐章直到全部视频播放完毕
// @author       DSH
// @license      MIT
// @homepageURL  https://github.com/cheertogether/chaoxing-video-autoplay
// @supportURL   https://github.com/cheertogether/chaoxing-video-autoplay/issues
// @downloadURL  https://raw.githubusercontent.com/cheertogether/chaoxing-video-autoplay/main/chaoxing-video-autoplay.user.js
// @updateURL    https://raw.githubusercontent.com/cheertogether/chaoxing-video-autoplay/main/chaoxing-video-autoplay.user.js
// @match        *://*.chaoxing.com/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

/*
 * 用法：
 *   1. 浏览器安装 Tampermonkey（油猴）扩展；
 *   2. 打开本文件，按 Tampermonkey 提示安装；
 *   3. 进入学习通课程学习页（含章节目录、视频任务点的页面）；
 *   4. 点击右上角浮动面板里的「开始」，之后会自动：
 *        - 播放下一个未完成的视频任务点；
 *        - 视频播放结束后等平台把任务点标记为“已完成”；
 *        - 本章视频全部完成后自动进入下一章；
 *        - 所有待完成章节都处理完后自动停止。
 *
 * 说明：
 *   - 默认静音播放（浏览器允许自动播放的前提），可在面板切换；
 *   - 默认 1 倍速，可在面板切换 1 / 1.25 / 1.5 / 2 倍速；
 *   - 检测到弹题/人脸识别/验证码时会暂停自动操作并提示，手动作答/验证后自动继续；
 *   - 运行状态写在 sessionStorage，跨章节跳转后自动续跑；关闭标签页后结束。
 */

(function () {
  'use strict';

  if (window.top !== window.self) return;

  /* ============================ 常量与存储 ============================ */

  const SETTINGS_KEY = 'cx_autoplay_settings_v1';
  const RUN_KEY = 'cx_autoplay_run_v1';
  const DEFAULTS = { muted: true, rate: 1, autoNextChapter: true };
  const RATES = [1, 1.25, 1.5, 2];

  function readJSON(store, key, fallback) {
    try {
      const raw = store.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }
  function writeJSON(store, key, value) {
    try { store.setItem(key, JSON.stringify(value)); } catch (e) {}
  }

  const settings = Object.assign({}, DEFAULTS, readJSON(localStorage, SETTINGS_KEY, {}));
  if (!RATES.includes(Number(settings.rate))) settings.rate = 1;

  let run = readJSON(sessionStorage, RUN_KEY, null);
  if (!run || typeof run !== 'object') run = {};
  if (typeof run.active !== 'boolean') run.active = false;
  if (!run.visited || typeof run.visited !== 'object') run.visited = {};
  if (!run.failed || typeof run.failed !== 'object') run.failed = {};
  if (!run.runId) run.runId = 0;

  function saveSettings() { writeJSON(localStorage, SETTINGS_KEY, settings); }
  function saveRun() { writeJSON(sessionStorage, RUN_KEY, run); }

  /* ============================ 运行时状态 ============================ */

  const S = {
    chapterId: '',
    chapterName: '',
    chapterVideoTotal: 0,
    chapterVideoFinished: 0,
    blocks: [],
    currentIndex: -1,
    currentStartedAt: 0,
    lastAttemptAt: 0,
    lastProgressAt: 0,
    endedAt: 0,
    maxProgress: 0,
    duration: 0,
    ignored: new Set(),
    quizPaused: false,
    lastChapterAdvanceAt: 0,
    statusText: '点击“开始”后，自动检测视频播放完成并连播',
    logs: []
  };

  function log(msg) {
    const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    S.logs.push('[' + t + '] ' + msg);
    if (S.logs.length > 80) S.logs.splice(0, S.logs.length - 80);
  }

  function failureKey(index) {
    return String(S.chapterId) + ':' + String(index);
  }
  function markFailed(index, reason) {
    run.failed[failureKey(index)] = reason || '未确认完成';
    saveRun();
  }
  function clearFailed(index) {
    const k = failureKey(index);
    if (run.failed && run.failed[k]) {
      delete run.failed[k];
      saveRun();
    }
  }

  /* ============================ DOM 工具 ============================ */

  function accessDoc(frame) {
    try {
      return frame && frame.contentDocument ? frame.contentDocument : null;
    } catch (e) { return null; }
  }

  function walkDocs(rootDoc, out, depth) {
    out = out || [];
    depth = depth || 0;
    if (!rootDoc) return out;
    if (out.indexOf(rootDoc) >= 0) return out;
    out.push(rootDoc);
    if (depth >= 8) return out;
    let frames;
    try { frames = rootDoc.querySelectorAll('iframe'); } catch (e) { return out; }
    for (let i = 0; i < frames.length; i++) {
      const d = accessDoc(frames[i]);
      if (d) walkDocs(d, out, depth + 1);
    }
    return out;
  }

  function findPageDiv() {
    const docs = walkDocs(document);
    for (let i = 0; i < docs.length; i++) {
      let pd = null;
      try { pd = docs[i].getElementById ? docs[i].getElementById('pageDiv') : null; } catch (e) {}
      if (pd) return { doc: docs[i], pageDiv: pd };
    }
    for (let i = 0; i < docs.length; i++) {
      let pd = null;
      try { pd = docs[i].querySelector ? docs[i].querySelector('.ans-cc') : null; } catch (e) {}
      if (pd && pd.querySelector && pd.querySelector('.ans-attach-ct')) {
        return { doc: docs[i], pageDiv: pd };
      }
    }
    return null;
  }

  function getVideoForBlock(blockEl) {
    const ifr = blockEl.querySelector('iframe');
    const d = accessDoc(ifr);
    if (!d) return null;
    let v = null;
    try { v = d.querySelector('video'); } catch (e) {}
    if (v) return v;
    const docs = walkDocs(d);
    for (let i = 0; i < docs.length; i++) {
      try { v = docs[i].querySelector ? docs[i].querySelector('video') : null; } catch (e) {}
      if (v) return v;
    }
    return null;
  }

  function getBlocks(pageDiv) {
    const els = pageDiv.querySelectorAll('.ans-attach-ct');
    const out = [];
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      const cls = String(el.className || '');
      const ifr = el.querySelector('iframe');
      const ifrCls = ifr ? String(ifr.className || '') : '';
      let kind = 'other';
      if (/videoContainer/i.test(cls) || /insertvideo/i.test(ifrCls)) kind = 'video';
      else if (/insertdoc/i.test(ifrCls)) kind = 'doc';
      else if (ifr) {
        const d = accessDoc(ifr);
        if (d && d.querySelector && d.querySelector('video')) kind = 'video';
      }
      out.push({
        index: i,
        el: el,
        kind: kind,
        finished: /ans-job-finished/.test(cls)
      });
    }
    return out;
  }

  function findBlockByIndex(blocks, index) {
    for (let i = 0; i < blocks.length; i++) {
      if (blocks[i].index === index) return blocks[i];
    }
    return null;
  }

  function isVisible(el) {
    try {
      if (!el) return false;
      const win = el.ownerDocument && el.ownerDocument.defaultView;
      if (!win) return false;
      const st = win.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 5 && r.height > 5;
    } catch (e) { return false; }
  }

  /* ============================ 章节与目录 ============================ */

  function getCurrentChapterId() {
    try {
      const u = new URL(location.href);
      const cid = u.searchParams.get('chapterId') || u.searchParams.get('knowledgeid');
      if (cid) return String(cid);
    } catch (e) {}
    const active = document.querySelector('.posCatalog_select.posCatalog_active');
    if (active && /^cur\d+/.test(String(active.id || ''))) return String(active.id).slice(3);
    return '';
  }

  function getChapterName(chapterId) {
    try {
      const el = document.getElementById('cur' + chapterId);
      if (el) {
        const n = el.querySelector('.posCatalog_name');
        const t = (n ? n.textContent : el.textContent) || '';
        return t.replace(/\s+/g, ' ').trim().slice(0, 30);
      }
    } catch (e) {}
    return '';
  }

  function getLessons() {
    const list = [];
    let els;
    try { els = document.querySelectorAll('.posCatalog_select'); } catch (e) { return list; }
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      const id = String(el.id || '');
      if (!/^cur\d+/.test(id)) continue;
      const chapterId = id.slice(3);
      let name = '';
      const n = el.querySelector('.posCatalog_name');
      if (n) name = (n.textContent || '').replace(/\s+/g, ' ').trim();
      if (!name) name = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
      const text = String(el.textContent || '');
      let pending = -1;
      const countInput = el.querySelector('input.jobUnfinishCount');
      if (countInput && countInput.value !== '') {
        const n = Number(countInput.value);
        if (isFinite(n)) pending = n;
      }
      if (pending < 0) {
        const m = text.match(/(\d+)\s*个待完成任务点/);
        if (m) pending = Number(m[1]);
      }
      if (pending < 0 && (el.querySelector('.icon_Completed') || /已完成/.test(text))) pending = 0;
      list.push({ chapterId: chapterId, name: name, el: el, pending: pending });
    }
    return list;
  }

  function pickNextChapter(currentId) {
    const lessons = getLessons();
    if (!lessons.length) return null;
    let curIdx = -1;
    for (let i = 0; i < lessons.length; i++) {
      if (lessons[i].chapterId === String(currentId)) { curIdx = i; break; }
    }
    const ordered = [];
    if (curIdx >= 0) {
      for (let i = curIdx + 1; i < lessons.length; i++) ordered.push(lessons[i]);
      for (let i = 0; i < curIdx; i++) ordered.push(lessons[i]);
    } else {
      for (let i = 0; i < lessons.length; i++) ordered.push(lessons[i]);
    }
    for (let i = 0; i < ordered.length; i++) {
      const l = ordered[i];
      if (run.visited[l.chapterId]) continue;
      if (l.pending === 0) continue;
      return l;
    }
    return null;
  }

  function buildChapterUrl(chapterId) {
    try {
      const u = new URL(location.href);
      if (u.searchParams.has('chapterId')) {
        u.searchParams.set('chapterId', chapterId);
        return u.toString();
      }
      if (u.searchParams.has('knowledgeid')) {
        u.searchParams.set('knowledgeid', chapterId);
        return u.toString();
      }
      return '';
    } catch (e) { return ''; }
  }

  function clickLesson(lessonEl) {
    if (!lessonEl) return;
    const target = lessonEl.querySelector('.posCatalog_name') || lessonEl;
    try {
      target.click();
    } catch (e) {
      try {
        target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      } catch (e2) {}
    }
  }

  function navigateToChapter(chapterId, lessonEl) {
    const url = buildChapterUrl(chapterId);
    if (url) {
      setTimeout(function () {
        log('页面跳转：' + url.slice(0, 120));
        location.href = url;
      }, 700);
      // 若直接改 URL 被拦截/没生效，8 秒后退回到点击目录
      setTimeout(function () {
        if (run.active && getCurrentChapterId() === S.chapterId) {
          log('直接跳转未生效，尝试点击章节目录…');
          clickLesson(lessonEl);
        }
      }, 8000);
      return;
    }
    if (lessonEl && lessonEl.click) {
      setTimeout(function () {
        log('通过目录点击进入下一章');
        clickLesson(lessonEl);
      }, 700);
      return;
    }
    run.active = false;
    saveRun();
    S.statusText = '无法跳转到下一章（未找到目录或 chapterId）';
  }

  /* ============================ 视频操作 ============================ */

  function videoState(v) {
    const duration = (isFinite(v.duration) && v.duration > 0) ? v.duration : 0;
    return {
      currentTime: Number(v.currentTime) || 0,
      duration: duration,
      paused: !!v.paused,
      ended: !!v.ended,
      readyState: v.readyState,
      playbackRate: v.playbackRate
    };
  }

  function applyPrefs(v) {
    try {
      const wantMuted = !!settings.muted;
      if (v.muted !== wantMuted) v.muted = wantMuted;
    } catch (e) {}
    try {
      if (settings.rate && Math.abs((v.playbackRate || 1) - settings.rate) > 0.01) {
        v.playbackRate = settings.rate;
      }
    } catch (e) {}
  }

  function tryPlay(v) {
    if (!v) return;
    try {
      applyPrefs(v);
      const p = v.play();
      if (p && typeof p.catch === 'function') {
        p.catch(function (err) {
          if (err && err.name === 'NotAllowedError' && !v.muted) {
            try { v.muted = true; v.play().catch(function () {}); } catch (e) {}
          }
        });
      }
    } catch (e) {}
  }

  function startBlock(block) {
    S.lastAttemptAt = Date.now();
    try { block.el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (e) {}
    const v = getVideoForBlock(block.el);
    if (!v) return;
    applyPrefs(v);
    if (v.paused && !v.ended) {
      const d = v.ownerDocument;
      const btn = d && d.querySelector ? d.querySelector('.vjs-big-play-button') : null;
      if (btn && isVisible(btn)) {
        try { btn.click(); } catch (e) {}
      }
      tryPlay(v);
    }
  }

  function getCurrentVideo() {
    if (S.currentIndex < 0 || !S.blocks) return null;
    const b = findBlockByIndex(S.blocks, S.currentIndex);
    return b ? getVideoForBlock(b.el) : null;
  }

  /* ============================ 弹题 / 验证检测 ============================ */

  const QUIZ_RE = /弹题|请回答|请作答|答题|继续播放|点击继续|点击此处继续|拖动无效/;
  const MANUAL_RE = /人脸识别|请拍照|身份验证|验证码/;
  const CONTINUE_RE = /继续播放|点击继续|点击此处继续/;

  function scanOverlay(root) {
    if (!root || !root.querySelectorAll) return [];
    let nodes;
    try { nodes = root.querySelectorAll('div,section,p,span,button,a,h3,h4'); } catch (e) { return []; }
    const matches = [];
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      let text = '';
      try { text = (el.innerText || el.textContent || '').trim(); } catch (e) { continue; }
      if (!text || text.length < 4 || text.length > 300) continue;
      if (!QUIZ_RE.test(text) && !MANUAL_RE.test(text)) continue;
      // 整块播放器容器里通常包含 <video>，不当作弹层
      if (el.querySelector && el.querySelector('video')) continue;
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 120 || r.height < 36) continue;
      const win = el.ownerDocument && el.ownerDocument.defaultView;
      if (win && r.width > win.innerWidth * 0.98 && r.height > win.innerHeight * 0.9) continue;
      const isManual = MANUAL_RE.test(text) || /弹题|请回答|请作答|答题/.test(text);
      matches.push({
        el: el,
        text: text.replace(/\s+/g, ' ').slice(0, 120),
        manual: isManual,
        area: r.width * r.height
      });
    }
    return matches;
  }

  function detectOverlay(blockEl) {
    let matches = [];
    // 内容页里的弹题区域（超星的 topicList / topicContent 在播放器 iframe 外层）
    try { matches = matches.concat(scanOverlay(blockEl)); } catch (e) {}
    try {
      const topics = blockEl.querySelectorAll('#topicContent, #topicList');
      for (let i = 0; i < topics.length; i++) {
        const topic = topics[i];
        if (!isVisible(topic)) continue;
        const t = (topic.innerText || topic.textContent || '').replace(/\s+/g, ' ').trim();
        if (t.length > 2) {
          const r = topic.getBoundingClientRect();
          matches.push({ el: topic, text: t.slice(0, 120), manual: true, area: r.width * r.height });
          break;
        }
      }
    } catch (e) {}
    // 播放器 iframe 里的遮罩 / 提示
    const ifr = blockEl.querySelector('iframe');
    const d = accessDoc(ifr);
    if (d && d.body) {
      try { matches = matches.concat(scanOverlay(d.body)); } catch (e) {}
    }
    if (!matches.length) return null;
    matches.sort(function (a, b) { return a.area - b.area; });
    const m = matches[0];
    return { el: m.el, text: m.text, manual: m.manual };
  }

  function handleOverlay(block) {
    const ov = detectOverlay(block.el);
    if (!ov) {
      S.quizPaused = false;
      return false;
    }
    if (!ov.manual && CONTINUE_RE.test(ov.text)) {
      const clickable = ov.el.querySelector('button,a,input[type=button],input[type=submit],.btn,.vjs-big-play-button') || ov.el;
      try { clickable.click(); } catch (e) {}
      S.quizPaused = false;
      S.statusText = '检测到“继续播放”提示，已自动点击';
      return false;
    }
    if (!S.quizPaused) {
      S.quizPaused = true;
      log('需要人工处理：' + ov.text);
    }
    S.statusText = '检测到弹题/验证，已暂停自动操作，请手动处理';
    return true;
  }

  /* ============================ 核心状态机 ============================ */

  function enterChapter(chapterId) {
    S.chapterId = chapterId;
    S.chapterName = getChapterName(chapterId);
    S.chapterVideoTotal = 0;
    S.chapterVideoFinished = 0;
    S.currentIndex = -1;
    S.currentStartedAt = 0;
    S.lastAttemptAt = 0;
    S.lastProgressAt = 0;
    S.endedAt = 0;
    S.maxProgress = 0;
    S.duration = 0;
    S.ignored = new Set();
    S.quizPaused = false;
    S.lastChapterAdvanceAt = 0;
    log('进入章节：' + (S.chapterName || chapterId) + '（' + chapterId + '）');
  }

  function advanceFromCurrent(blocks, fromIndex) {
    S.currentIndex = -1;
    S.endedAt = 0;
    S.currentStartedAt = 0;
    S.maxProgress = 0;
    S.duration = 0;
    let next = null;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (b.kind !== 'video') continue;
      if (b.index === fromIndex) continue;
      if (b.finished || S.ignored.has(b.index)) continue;
      next = b;
      break;
    }
    if (next) {
      S.currentIndex = next.index;
      S.currentStartedAt = Date.now();
      S.lastAttemptAt = 0;
      S.lastProgressAt = Date.now();
      log('下一个视频：任务点 #' + next.index);
      startBlock(next);
    }
  }

  function processCurrent(blocks, cur) {
    const v = getVideoForBlock(cur.el);
    if (!v) {
      if (Date.now() - S.lastAttemptAt > 4000) startBlock(cur);
      if (S.currentStartedAt && Date.now() - S.currentStartedAt > 45000) {
        log('任务点 #' + cur.index + ' 播放器加载超时，跳过');
        S.ignored.add(cur.index);
        markFailed(cur.index, '播放器加载超时');
        advanceFromCurrent(blocks, cur.index);
      } else {
        S.statusText = '等待播放器加载…';
      }
      return;
    }

    const st = videoState(v);
    if (st.duration > 0) S.duration = st.duration;
    if (S.duration > 0 && st.currentTime > S.maxProgress + 0.3) {
      S.maxProgress = st.currentTime;
      S.lastProgressAt = Date.now();
    }
    if (!S.lastProgressAt) S.lastProgressAt = Date.now();

    const nearEnd = S.duration > 0 && (
      st.ended ||
      st.currentTime >= S.duration - 0.5 ||
      S.maxProgress >= S.duration - 0.5
    );

    if (cur.finished && nearEnd) {
      clearFailed(cur.index);
      log('✔ 任务点 #' + cur.index + ' 播放完成（平台已确认）');
      advanceFromCurrent(blocks, cur.index);
      return;
    }

    if (nearEnd) {
      if (!S.endedAt) {
        S.endedAt = Date.now();
        log('▶ 视频播完：任务点 #' + cur.index + '（' + fmtTime(S.maxProgress) + ' / ' + fmtTime(S.duration) + '）');
      }
      if (cur.finished) {
        clearFailed(cur.index);
        log('✔ 任务点 #' + cur.index + ' 已被平台标记完成');
        advanceFromCurrent(blocks, cur.index);
      } else if (Date.now() - S.endedAt > 25000) {
        log('⚠ 视频已播完但平台 25 秒内未确认完成，继续下一个任务点');
        S.ignored.add(cur.index);
        markFailed(cur.index, '平台未确认完成');
        advanceFromCurrent(blocks, cur.index);
      } else {
        S.statusText = '等待平台确认完成…';
      }
      return;
    }

    if (Date.now() - S.lastProgressAt > 240000) {
      log('⚠ 任务点 #' + cur.index + ' 超过 4 分钟没有播放进度，跳过');
      S.ignored.add(cur.index);
      markFailed(cur.index, '长时间无播放进度');
      advanceFromCurrent(blocks, cur.index);
      return;
    }

    if (st.paused) {
      if (Date.now() - S.lastAttemptAt > 2000) startBlock(cur);
    }
    applyPrefs(v);
    const ordinal = Math.min(S.chapterVideoTotal, S.chapterVideoFinished + 1);
    S.statusText = '正在播放第 ' + ordinal + ' / ' + S.chapterVideoTotal + ' 个视频（' + pctOf(st) + '）';
  }

  function chooseOrFinish(blocks, videoBlocks, chapterId) {
    let playing = null;
    for (let i = 0; i < videoBlocks.length; i++) {
      const b = videoBlocks[i];
      if (b.finished || S.ignored.has(b.index)) continue;
      const v = getVideoForBlock(b.el);
      if (!v) continue;
      const st = videoState(v);
      if (!st.paused && !st.ended) { playing = b; break; }
    }
    if (playing) {
      S.currentIndex = playing.index;
      S.currentStartedAt = Date.now();
      S.lastProgressAt = Date.now();
      S.maxProgress = 0;
      S.duration = 0;
      const v = getVideoForBlock(playing.el);
      if (v) {
        const st = videoState(v);
        S.maxProgress = st.currentTime;
        S.duration = st.duration;
      }
      log('检测到正在播放的任务点 #' + playing.index + '，接管');
      return;
    }

    let next = null;
    for (let i = 0; i < videoBlocks.length; i++) {
      const b = videoBlocks[i];
      if (b.finished || S.ignored.has(b.index)) continue;
      next = b;
      break;
    }
    if (next) {
      S.currentIndex = next.index;
      S.currentStartedAt = Date.now();
      S.lastAttemptAt = 0;
      S.lastProgressAt = Date.now();
      S.maxProgress = 0;
      S.duration = 0;
      log('开始播放：任务点 #' + next.index);
      startBlock(next);
      return;
    }

    finishChapter(chapterId);
  }

  function finishChapter(chapterId) {
    if (S.lastChapterAdvanceAt) return;
    S.lastChapterAdvanceAt = Date.now();
    run.visited[chapterId] = Date.now();
    saveRun();
    log('本章处理完毕：' + (S.chapterName || chapterId) + '（视频 ' + S.chapterVideoFinished + ' / ' + S.chapterVideoTotal + '）');

    if (!settings.autoNextChapter) {
      run.active = false;
      saveRun();
      S.statusText = '本章视频已播完（自动进入下一章已关闭）';
      return;
    }

    const next = pickNextChapter(chapterId);
    if (!next) {
      run.active = false;
      saveRun();
      const failedCount = Object.keys(run.failed).length;
      if (failedCount > 0) {
        S.statusText = '⚠ 连播结束，有 ' + failedCount + ' 个视频未确认完成（可再次点击“开始”重试）';
        log('连播结束，但有 ' + failedCount + ' 个视频未确认完成');
      } else {
        S.statusText = '🎉 所有章节的视频已播放完毕';
        log('全部章节处理完毕，自动连播结束');
      }
      return;
    }
    S.statusText = '本章完成，正在进入下一章：' + next.name;
    log('下一章：' + next.name + '（' + next.chapterId + '）');
    navigateToChapter(next.chapterId, next.el);
  }

  function tick() {
    if (!run.active) {
      renderUI();
      return;
    }
    const ctx = findPageDiv();
    if (!ctx) {
      S.statusText = '等待课程章节内容加载…';
      renderUI();
      return;
    }
    const chapterId = getCurrentChapterId();
    if (!chapterId) {
      S.statusText = '无法识别当前章节，请确认在课程学习页';
      renderUI();
      return;
    }
    if (S.chapterId !== chapterId) enterChapter(chapterId);
    if (!S.chapterName) S.chapterName = getChapterName(chapterId);

    const blocks = getBlocks(ctx.pageDiv);
    S.blocks = blocks;
    const videoBlocks = [];
    let finished = 0;
    for (let i = 0; i < blocks.length; i++) {
      if (blocks[i].kind === 'video') {
        videoBlocks.push(blocks[i]);
        if (blocks[i].finished) {
          finished++;
          clearFailed(blocks[i].index);
        }
      }
    }
    S.chapterVideoTotal = videoBlocks.length;
    S.chapterVideoFinished = finished;

    if (S.currentIndex >= 0) {
      const cur = findBlockByIndex(blocks, S.currentIndex);
      if (!cur || cur.kind !== 'video') {
        S.currentIndex = -1;
      } else if (handleOverlay(cur)) {
        renderUI();
        return;
      } else {
        processCurrent(blocks, cur);
        renderUI();
        return;
      }
    }

    chooseOrFinish(blocks, videoBlocks, chapterId);
    renderUI();
  }

  function fmtTime(sec) {
    sec = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function pctOf(st) {
    if (!st.duration) return '加载中';
    return Math.min(100, Math.round(st.currentTime / st.duration * 100)) + '%';
  }

  /* ============================ 浮动面板 ============================ */

  let ui = null;

  function buildUI() {
    if (ui) return;
    const host = document.createElement('div');
    host.id = 'cx-autoplay-host';
    host.style.cssText = 'position:fixed;top:16px;right:16px;z-index:2147483647;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = [
      '<style>',
      ':host{all:initial;}',
      '.panel{width:300px;background:rgba(24,26,32,.94);color:#e8eaf0;border:1px solid rgba(255,255,255,.14);border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.35);font:13px/1.5 "Microsoft YaHei",system-ui,sans-serif;overflow:hidden;}',
      '.head{display:flex;align-items:center;gap:8px;padding:9px 12px;background:rgba(255,255,255,.06);cursor:move;user-select:none;}',
      '.title{font-weight:600;flex:1;}',
      '.badge{padding:1px 8px;border-radius:99px;font-size:11px;background:rgba(255,255,255,.12);color:#cbd2e0;}',
      '.badge.on{background:rgba(46,204,113,.18);color:#7ee2a8;}',
      '.icon{background:transparent;border:0;color:#e8eaf0;font-size:16px;cursor:pointer;padding:0 4px;}',
      '.body{padding:10px 12px 12px;display:flex;flex-direction:column;gap:8px;}',
      '.status{min-height:36px;color:#dfe5f0;}',
      '.progress{display:flex;justify-content:space-between;gap:8px;font-size:11px;color:#9aa4b8;}',
      '.bar{height:5px;border-radius:99px;background:rgba(255,255,255,.1);overflow:hidden;}',
      '.bar>i{display:block;height:100%;width:0;background:linear-gradient(90deg,#3b82f6,#22c55e);transition:width .3s;}',
      '.actions{display:flex;gap:6px;flex-wrap:wrap;}',
      'button.btn{flex:1;min-width:70px;padding:6px 8px;border-radius:8px;border:1px solid rgba(255,255,255,.15);background:rgba(255,255,255,.08);color:#e8eaf0;cursor:pointer;font-size:12px;}',
      'button.btn:hover{background:rgba(255,255,255,.16);}',
      'button.btn.primary{background:#2563eb;border-color:#2563eb;}',
      'button.btn.primary.on{background:#b91c1c;border-color:#b91c1c;}',
      '.log{font:11px/1.45 Consolas,monospace;color:#95a0b5;max-height:96px;overflow:auto;white-space:pre-wrap;word-break:break-all;border-top:1px solid rgba(255,255,255,.1);padding-top:6px;}',
      '.collapsed .body{display:none;}',
      '</style>',
      '<div class="panel" id="panel">',
      '  <div class="head" id="head">',
      '    <span class="title">学习通自动连播</span>',
      '    <span class="badge" id="badge">已停止</span>',
      '    <button class="icon" id="collapse" title="折叠/展开">–</button>',
      '  </div>',
      '  <div class="body" id="body">',
      '    <div class="status" id="status">点击“开始”后，自动检测视频播放完成并连播</div>',
      '    <div class="progress"><span id="chapterName">—</span><span id="count">—</span></div>',
      '    <div class="bar"><i id="bar"></i></div>',
      '    <div class="actions">',
      '      <button class="btn primary" id="toggle">开始</button>',
      '      <button class="btn" id="mute">静音：开</button>',
      '      <button class="btn" id="rate">倍速：1x</button>',
      '      <button class="btn" id="skip">跳过本章</button>',
      '    </div>',
      '    <div class="log" id="log"></div>',
      '  </div>',
      '</div>'
    ].join('\n');
    document.documentElement.appendChild(host);

    const panel = shadow.getElementById('panel');
    const head = shadow.getElementById('head');
    const collapseBtn = shadow.getElementById('collapse');
    const toggleBtn = shadow.getElementById('toggle');
    const muteBtn = shadow.getElementById('mute');
    const rateBtn = shadow.getElementById('rate');
    const skipBtn = shadow.getElementById('skip');

    collapseBtn.addEventListener('click', function () {
      panel.classList.toggle('collapsed');
      collapseBtn.textContent = panel.classList.contains('collapsed') ? '+' : '–';
    });

    toggleBtn.addEventListener('click', function () {
      if (run.active) {
        run.active = false;
        saveRun();
        log('已停止自动连播');
        S.statusText = '已停止（再次点击“开始”可重新连播）';
      } else {
        run.active = true;
        run.runId = Date.now();
        run.visited = {};
        run.failed = {};
        saveRun();
        S.chapterId = '';
        S.lastChapterAdvanceAt = 0;
        S.currentIndex = -1;
        S.ignored = new Set();
        S.statusText = '自动连播已开启';
        log('开始自动连播');
      }
      renderUI();
    });

    muteBtn.addEventListener('click', function () {
      settings.muted = !settings.muted;
      saveSettings();
      const v = getCurrentVideo();
      if (v) { try { v.muted = settings.muted; } catch (e) {} }
      renderUI();
    });

    rateBtn.addEventListener('click', function () {
      const idx = RATES.indexOf(Number(settings.rate));
      settings.rate = RATES[(idx + 1) % RATES.length];
      saveSettings();
      const v = getCurrentVideo();
      if (v) { try { v.playbackRate = settings.rate; } catch (e) {} }
      renderUI();
    });

    skipBtn.addEventListener('click', function () {
      if (!run.active) return;
      let changed = false;
      for (let i = 0; i < S.blocks.length; i++) {
        const b = S.blocks[i];
        if (b.kind === 'video' && !b.finished) {
          S.ignored.add(b.index);
          if (S.chapterId) {
            run.failed[failureKey(b.index)] = '手动跳过';
            changed = true;
          }
        }
      }
      if (changed) saveRun();
      S.currentIndex = -1;
      log('手动跳过本章');
      S.statusText = '正在跳过本章…';
      renderUI();
    });

    // 拖动
    let drag = null;
    head.addEventListener('pointerdown', function (e) {
      if (e.target && e.target.id === 'collapse') return;
      const r = host.getBoundingClientRect();
      drag = { x: e.clientX, y: e.clientY, left: r.left, top: r.top };
      try { head.setPointerCapture(e.pointerId); } catch (err) {}
    });
    head.addEventListener('pointermove', function (e) {
      if (!drag) return;
      const left = Math.max(0, Math.min(window.innerWidth - 80, drag.left + e.clientX - drag.x));
      const top = Math.max(0, Math.min(window.innerHeight - 40, drag.top + e.clientY - drag.y));
      host.style.left = left + 'px';
      host.style.top = top + 'px';
      host.style.right = 'auto';
    });
    function endDrag() { drag = null; }
    head.addEventListener('pointerup', endDrag);
    head.addEventListener('pointercancel', endDrag);

    ui = {
      panel: panel,
      badge: shadow.getElementById('badge'),
      status: shadow.getElementById('status'),
      chapterName: shadow.getElementById('chapterName'),
      count: shadow.getElementById('count'),
      bar: shadow.getElementById('bar'),
      toggle: toggleBtn,
      mute: muteBtn,
      rate: rateBtn,
      log: shadow.getElementById('log')
    };
  }

  function renderUI() {
    if (!ui) return;
    ui.badge.textContent = run.active ? '运行中' : '已停止';
    ui.badge.className = 'badge' + (run.active ? ' on' : '');
    ui.status.textContent = S.statusText || '';
    ui.chapterName.textContent = S.chapterId ? (S.chapterName || ('章节 ' + S.chapterId)) : '—';
    const total = S.chapterVideoTotal || 0;
    const fin = S.chapterVideoFinished || 0;
    ui.count.textContent = total ? ('视频 ' + fin + ' / ' + total) : '—';
    const pct = total ? Math.round(fin / total * 100) : 0;
    ui.bar.style.width = pct + '%';
    ui.toggle.textContent = run.active ? '停止' : '开始';
    ui.toggle.className = 'btn primary' + (run.active ? ' on' : '');
    ui.mute.textContent = '静音：' + (settings.muted ? '开' : '关');
    ui.rate.textContent = '倍速：' + settings.rate + 'x';
    ui.log.textContent = S.logs.slice(-8).join('\n');
    ui.log.scrollTop = ui.log.scrollHeight;
  }

  /* ============================ 初始化 ============================ */

  function looksLikeStudyPage() {
    const p = location.pathname || '';
    if (/\/mycourse\/(studentstudy|studentcourse)/.test(p)) return true;
    if (/\/knowledge\/cards/.test(p)) return true;
    if (document.getElementById('iframe')) return true;
    if (document.querySelector('.ans-attach-ct, #pageDiv')) return true;
    return false;
  }

  function init() {
    if (!looksLikeStudyPage()) return;
    buildUI();
    if (run.active) {
      log('检测到未结束的连播任务，自动恢复');
      S.statusText = '自动连播恢复中…';
    }
    renderUI();
    setInterval(tick, 900);
    tick();
  }

  init();
})();
