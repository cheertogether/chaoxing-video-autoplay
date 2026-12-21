// 本地模拟测试：用“假 video”页面验证连播状态机（不依赖真实视频素材）。
// 运行：node test/run-test.mjs
// 依赖：本机 Edge（Chromium）+ Node 18+（需要全局 WebSocket / fetch）
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = path.resolve(__dirname, '..');
const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const HTTP_PORT = 18765;
const CDP_PORT = 19333;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 1;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message + ' ' + JSON.stringify(msg.error.data || '')));
        else p.resolve(msg.result);
      }
    });
  }
  static async attach(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('ws error ' + url)), { once: true });
    });
    return new CDP(ws);
  }
  send(method, params = {}) {
    const id = this.id++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error('CDP timeout: ' + method));
        }
      }, 30000);
    });
  }
  async eval(expression, awaitPromise = false) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
      userGesture: true
    });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error('eval: ' + ((d.exception && d.exception.description) || d.text));
    }
    return res.result && res.result.value;
  }
  close() { try { this.ws.close(); } catch {} }
}

async function main() {
  fs.mkdirSync(__dirname, { recursive: true });

  const server = http.createServer((req, res) => {
    let p;
    try { p = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname); } catch { res.writeHead(400); res.end(); return; }
    if (p === '/') p = '/top.html';
    const file = path.join(__dirname, p);
    if (!file.startsWith(__dirname)) { res.writeHead(403); res.end(); return; }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); res.end('not found'); return; }
      const type = p.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream';
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
      res.end(data);
    });
  });
  await new Promise((resolve) => server.listen(HTTP_PORT, '127.0.0.1', resolve));

  const profile = path.join(__dirname, '.edge-profile');
  fs.rmSync(profile, { recursive: true, force: true });
  const proc = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--remote-debugging-port=' + CDP_PORT,
    '--user-data-dir=' + profile, 'about:blank'
  ], { stdio: 'ignore' });

  let cdp = null;
  let passed = false;
  try {
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch('http://127.0.0.1:' + CDP_PORT + '/json/version');
        if (r.ok) { ready = true; break; }
      } catch {}
      await sleep(500);
    }
    if (!ready) throw new Error('Edge CDP 没有启动（' + EDGE + '）');

    const targets = await (await fetch('http://127.0.0.1:' + CDP_PORT + '/json/list')).json();
    const page = targets.find((t) => t.type === 'page') || targets[0];
    if (!page) throw new Error('没有可用的 page target');

    cdp = await CDP.attach(page.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    const userScript = fs.readFileSync(path.join(PROJECT, 'chaoxing-video-autoplay.user.js'), 'utf8');
    const wrapper = `(function(){var SRC=${JSON.stringify(userScript)};function run(){try{(0,eval)(SRC);}catch(e){console.error('INJECT_ERROR',e);}}if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',run,{once:true});}else{run();}})();`;
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: wrapper });

    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${HTTP_PORT}/top.html?chapterId=1` });

    let hostReady = false;
    for (let i = 0; i < 80; i++) {
      try {
        const ok = await cdp.eval(`!!document.getElementById('cx-autoplay-host')`);
        if (ok) { hostReady = true; break; }
      } catch {}
      await sleep(200);
    }
    if (!hostReady) throw new Error('浮动面板没有出现');

    const clicked = await cdp.eval(`(function(){var h=document.getElementById('cx-autoplay-host');h.shadowRoot.getElementById('toggle').click();return 'clicked';})()`);
    if (clicked !== 'clicked') throw new Error('开始按钮点击失败');

    const seenLogs = new Set();
    const seenUrls = new Set();
    let finalStatus = '';
    const t0 = Date.now();
    while (Date.now() - t0 < 45000) {
      try {
        const snap = await cdp.eval(`(function(){
          var h=document.getElementById('cx-autoplay-host');
          var sr=h&&h.shadowRoot;
          var logEl=sr&&sr.getElementById('log');
          var statusEl=sr&&sr.getElementById('status');
          var run=null;
          try{run=JSON.parse(sessionStorage.getItem('cx_autoplay_run_v1')||'null');}catch(e){}
          return { url: location.href, status: statusEl?statusEl.textContent:'', log: logEl?logEl.textContent:'', active: run&&run.active };
        })()`);
        if (snap) {
          finalStatus = snap.status || finalStatus;
          seenUrls.add(snap.url);
          (snap.log || '').split('\n').forEach((l) => { if (l.trim()) seenLogs.add(l.trim()); });
          if (/所有章节的视频已播放完毕/.test(snap.status || '')) break;
        }
      } catch (e) {}
      await sleep(150);
    }

    const runState = await cdp.eval(`JSON.parse(sessionStorage.getItem('cx_autoplay_run_v1')||'{}')`);
    const allLogs = Array.from(seenLogs).join('\n');
    const visited = runState && runState.visited ? Object.keys(runState.visited) : [];
    const finalUrl = await cdp.eval(`location.href`);

    const checks = [
      ['出现浮动面板并点击开始', hostReady],
      ['第 1 章被处理（进入章节日志）', /进入章节：.*（1）/.test(allLogs)],
      ['第 2 章被处理（进入章节日志）', /进入章节：.*（2）/.test(allLogs)],
      ['至少播放了两个视频任务点', (allLogs.match(/开始播放：任务点 #/g) || []).length >= 2],
      ['跳转到了第 2 章', /chapterId=2/.test(finalUrl)],
      ['第 1、2 章都已标记为访问过', visited.includes('1') && visited.includes('2')],
      ['最终状态为“所有章节的视频已播放完毕”', /所有章节的视频已播放完毕/.test(finalStatus)],
      ['结束后自动连播处于停止状态', runState && runState.active === false],
      ['文档任务点没有被当作视频播放', !/开始播放：任务点 #1/.test(allLogs)]
    ];

    console.log('\n===== 测试日志（面板收集） =====');
    console.log(allLogs || '(空)');
    console.log('\n===== 断言 =====');
    for (const [name, ok] of checks) console.log((ok ? 'PASS ' : 'FAIL ') + name);
    passed = checks.every((c) => c[1]);
    console.log('\n结果：' + (passed ? '全部通过' : '存在失败'));
  } finally {
    try { if (cdp) cdp.close(); } catch {}
    try { spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    try { server.close(); } catch {}
    await sleep(600);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }
  process.exitCode = passed ? 0 : 1;
}

main().catch((e) => {
  console.error('测试异常：' + (e && e.stack || e));
  process.exitCode = 1;
});
