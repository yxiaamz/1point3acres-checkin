// 本地模拟端到端测试（VM/开发机用，不连真实站点）：
// Chromium 以开发者方式加载插件，www/trpc/api 三个域名经 host-resolver 映射到本地
// HTTPS mock 服务器，验证：插件能装、后台页取 token 直调 api 提交（路线 A）、答题题库命中提交、
// 未知题跳过不提交、popup 状态显示与手动选答案、学习记录。
// 前置：/tmp/mock-e2e/{cert,key}.pem 自签证书（SAN 含两个域名）；CHROME_BIN 指定浏览器。
// 运行：CHROME_BIN=/path/to/chrome node tests/mock-e2e.mjs
import https from 'node:https';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const EXT_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CHROME = process.env.CHROME_BIN;
if (!CHROME) { console.error('需要 CHROME_BIN'); process.exit(2); }

// ---------- mock 站点状态 ----------
let scenario, site;
function resetSite(sc) {
  scenario = sc;
  site = { checkinDone: false, quizDone: false, logs: [], posts: [], questionCalls: 0, dailyPageHits: 0 };
}
const nowSec = () => Math.floor(Date.now() / 1000);
function trpc(json) { return JSON.stringify([{ result: { data: { json } } }]); }

const page = (inner) => `<!doctype html><html><body>${inner}</body></html>`;
function handle(req, res) {
  console.log('[mock]', req.method, req.headers.host, req.url.slice(0,80));
  const url = new URL(req.url, 'https://x');
  const send = (code, body, type = 'text/html; charset=utf-8') => {
    res.writeHead(code, { 'content-type': type }); res.end(body);
  };
  if (url.pathname === '/turnstile/v0/api.js') {
    // 注入组件场景：显式 render 直接 callback token；injectFail 时 404 模拟加载失败
    if (scenario.widgetMode === 'injectFail') return send(404, 'not found', 'text/plain');
    return send(200, `window.turnstile={render:function(el,opts){
      var i=document.createElement('input');i.type='hidden';i.name='cf-turnstile-response';i.value='mock-token';
      el.appendChild(i);opts.callback('mock-token');}};
      document.querySelectorAll('.cf-turnstile[data-sitekey]').forEach(function(el){
        var i=document.createElement('input');i.type='hidden';i.name='cf-turnstile-response';i.value='mock-token';
        el.appendChild(i);});`, 'text/javascript');
  }
  if (scenario.bindRequired && (url.pathname === '/next/daily-checkin' || url.pathname === '/next/daily-question')) {
    // 未绑微信真实页面：只有绑定提示、无按钮；同时放 Turnstile 组件验证判定优先级
    return send(200, page(`<div class="cf-turnstile"></div><p>请先绑定微信</p><p>此操作需要绑定微信账号</p>`));
  }
  const widgetHtml = () => {
    if (scenario.widgetMode === 'afterClick') {
      // 页面无组件，点击心情/选项后才渲染（v0.1.4 步骤1）
      return `<script>document.addEventListener('click',function(){setTimeout(function(){
        if(document.querySelector('.cf-turnstile'))return;
        var d=document.createElement('div');d.className='cf-turnstile';document.body.appendChild(d);
        var i=document.createElement('input');i.type='hidden';i.name='cf-turnstile-response';i.value='mock-token';
        document.body.appendChild(i);},500);});</script>`;
    }
    if (scenario.widgetMode === 'inject' || scenario.widgetMode === 'injectFail') return '';
    return `<div class="cf-turnstile"></div>
      <input type="hidden" name="cf-turnstile-response" value="mock-token">`;
  };
  if (url.pathname === '/home') return send(200, page('<p>论坛首页</p>'));
  if (url.pathname === '/next/daily-checkin' || url.pathname === '/next/daily-question') site.dailyPageHits++;
  if (url.pathname === '/next/daily-checkin') {
    return send(200, page(`
      <button>没心情</button><button>开心</button>
      ${widgetHtml()}
      <button id="s">提交签到</button>`));
  }
  if (url.pathname === '/next/daily-question') {
    const opts = scenario.options.map((o) =>
      `<button onclick="window.__a=this.textContent;document.getElementById('s').disabled=false">${o}</button>`).join('');
    return send(200, page(`<p>${scenario.question}</p>${opts}
      ${widgetHtml()}
      <button id="s" disabled>提交答案</button>`));
  }
  // 路线 A 提交接口（api.1point3acres.com）
  if (url.pathname === '/api/users/checkin' && req.method === 'GET') {
    return send(200, JSON.stringify({ errno: 0, msg: 'OK',
      emotion: [{ qdxq: 'kx', name: '开心' }, { qdxq: 'mxq', name: '没心情' }] }), 'application/json');
  }
  if (url.pathname === '/api/users/checkin' && req.method === 'POST') {
    let body = ''; req.on('data', (c) => body += c); req.on('end', () => {
      const b = JSON.parse(body);
      site.posts.push('checkin:' + b.qdxq + ':' + (b.captcha_response === 'mock-token' ? 'token-ok' : 'token-bad'));
      if (scenario.rejectSubmit) {
        return send(200, JSON.stringify({ errno: 1, msg: '人机验证出错，请重试' }), 'application/json');
      }
      site.checkinDone = true;
      site.logs.push({ uid: 42, dateline: nowSec(), extcredits1: 1, details: { title: '签到奖励' } });
      send(200, JSON.stringify({ errno: 0, msg: '签到成功' }), 'application/json');
    });
    return;
  }
  if (url.pathname === '/api/daily_questions' && req.method === 'GET') {
    const q = { id: 9, qc: scenario.question };
    scenario.options.forEach((o, i) => q['a' + (i + 1)] = o);
    return send(200, JSON.stringify({ errno: 0, msg: 'OK', question: q }), 'application/json');
  }
  if (url.pathname === '/api/daily_questions' && req.method === 'POST') {
    let body = ''; req.on('data', (c) => body += c); req.on('end', () => {
      const b = JSON.parse(body);
      const answerText = scenario.options[b.answer - 1];
      site.posts.push('quiz:' + answerText + ':qid' + b.qid + ':idx' + b.answer);
      if (scenario.rejectSubmit) {
        return send(200, JSON.stringify({ errno: 1, msg: '人机验证出错，请重试' }), 'application/json');
      }
      site.quizDone = true;
      site.logs.push({ uid: 42, dateline: nowSec(), extcredits1: answerText === scenario.correct ? 1 : -1, details: { title: '每日答题' } });
      send(200, JSON.stringify({ errno: 0, msg: '答题成功' }), 'application/json');
    });
    return;
  }
  if (url.pathname.startsWith('/trpc/')) {
    const method = url.pathname.slice(6);
    const input = JSON.parse(url.searchParams.get('input') || '{}')['0']?.json;
    if (method === 'user.me') return send(200, trpc({
      uid: scenario.uid || 42, username: scenario.username || 'mockuser',
      user_count: { extcredits1: 160 },
      app_status: { checkin: site.checkinDone, question: site.quizDone },
    }), 'application/json');
    if (method === 'dailyQuestion.get') {
      site.questionCalls++;
      // 未绑微信时读题接口可能 403 challenge，插件不应让它覆盖准确原因
      if (scenario.bindRequired) return send(403, 'challenge', 'text/plain');
      const q = { qc: scenario.question };
      scenario.options.forEach((o, i) => q['a' + (i + 1)] = o);
      return send(200, trpc({ question: q }), 'application/json');
    }
    if (method === 'credit.getCreditLogs') {
      // 模拟入参未实测：null 入参报错，带 page 才返回，验证插件的入参试探与缓存
      if (!input || typeof input !== 'object') {
        return send(200, JSON.stringify([{ error: { json: { message: 'bad input', data: { code: 'BAD_REQUEST' } } } }]), 'application/json');
      }
      return send(200, trpc({ log: site.logs }), 'application/json');
    }
  }
  send(404, 'not found');
}

const httpsServer = https.createServer(
  { cert: readFileSync('/tmp/mock-e2e/cert.pem'), key: readFileSync('/tmp/mock-e2e/key.pem') }, handle);
await new Promise((r) => httpsServer.listen(443, '127.0.0.1', r));

// ---------- 启动 Chromium 加载插件 ----------
resetSite({ question: 'Apollo 11是哪一年登月的？', options: ['1968', '1969', '1970'], correct: '1969' });
const chrome = spawn(CHROME, [
  '--headless=new', '--no-sandbox', '--no-proxy-server', '--disable-gpu', '--ignore-certificate-errors',
  '--host-resolver-rules=MAP www.1point3acres.com 127.0.0.1, MAP trpc.1point3acres.com 127.0.0.1, MAP api.1point3acres.com 127.0.0.1, MAP challenges.cloudflare.com 127.0.0.1',
  '--enable-unsafe-extension-debugging',
  '--user-data-dir=/tmp/mock-e2e/profile', '--remote-debugging-port=9223', 'about:blank',
] , { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > deadline) throw new Error('超时等待: ' + label);
    await sleep(500);
  }
}
// CDP 最小客户端
function cdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0; const pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    };
    ws.onerror = reject;
    ws.onopen = () => resolve({
      async call(method, params = {}) {
        const msgId = ++id;
        const reply = new Promise((r) => pending.set(msgId, r));
        ws.send(JSON.stringify({ id: msgId, method, params }));
        return reply;
      },
      async eval(expression) {
        const msgId = ++id;
        const reply = new Promise((r) => pending.set(msgId, r));
        ws.send(JSON.stringify({ id: msgId, method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true } }));
        const msg = await reply;
        if (msg.result?.exceptionDetails) throw new Error(JSON.stringify(msg.result.exceptionDetails));
        return msg.result?.result?.value;
      },
      close: () => ws.close(),
    });
  });
}
async function targets() {
  const res = await fetch('http://127.0.0.1:9223/json/list');
  return res.json();
}

let passed = 0;
function check(name, cond, extra = '') {
  if (!cond) throw new Error('FAIL: ' + name + ' ' + extra);
  passed++; console.log('ok -', name);
}

try {
  // 经 CDP 以开发者方式加载插件（headless 下 --load-extension 不生效）
  const version = await waitFor(async () => {
    const r = await fetch('http://127.0.0.1:9223/json/version');
    return r.ok ? r.json() : null;
  }, 20000, 'DevTools 端口');
  const browser = await cdp(version.webSocketDebuggerUrl);
  const loadReply = await browser.call('Extensions.loadUnpacked', { path: EXT_DIR });
  console.log('loadUnpacked:', JSON.stringify(loadReply.result || loadReply.error));
  browser.close();
  const loadedId = loadReply.result.id;
  // 先打开 popup 探活：看状态、手动触发一轮（onInstalled 在 loadUnpacked 下可能不触发）
  const popupUrl0 = `chrome-extension://${loadedId}/popup.html`;
  await fetch('http://127.0.0.1:9223/json/new?' + encodeURIComponent(popupUrl0), { method: 'PUT' });
  const popupTarget0 = await waitFor(async () =>
    (await targets()).find((t) => t.url === popupUrl0), 15000, 'popup 探活');
  const popup0 = await cdp(popupTarget0.webSocketDebuggerUrl);
  await sleep(500);
  // 场景1：题库命中 → 安装后自动签到+答题
  await waitFor(async () => site.checkinDone && site.quizDone, 45000, '场景1自动完成')
    .catch(async (e) => { console.log('site=', JSON.stringify(site)); console.log('targets=', JSON.stringify(await targets().catch(()=>[]), null, 1)); throw e; });
  check('场景1 自动签到直调API提交(token+心情代码)', site.posts.includes('checkin:mxq:token-ok'), JSON.stringify(site.posts));
  check('场景1 题库命中自动答题且答对(qid+1起序号)', site.posts.includes('quiz:1969:qid9:idx2'), JSON.stringify(site.posts));

  const swTarget = await waitFor(async () =>
    (await targets()).find((t) => t.type === 'service_worker' && t.url.includes('background.js')), 15000, 'service worker');
  const extId = new URL(swTarget.url).host;
  check('插件已加载，service worker 运行中', Boolean(extId), swTarget.url);
  const state1 = await waitFor(async () => {
    const st = JSON.parse(await popup0.eval(
      "chrome.storage.local.get('state').then(s=>JSON.stringify(s.state||null))"));
    return st && st.checkin.status === 'done' && st.quiz.status === 'done' ? st : null;
  }, 30000, '场景1状态落盘');
  check('场景1 状态双 done 且奖励已核实',
    state1.checkin.status === 'done' && state1.quiz.status === 'done' && state1.quiz.rewardVerified === true,
    JSON.stringify(state1));
  const alarms = JSON.parse(await popup0.eval("chrome.alarms.getAll().then(a=>JSON.stringify(a))"));
  check('每日 alarm 已注册(period 1440,非30分钟周期)', alarms.some((a) => a.name === 'daily-check' && a.periodInMinutes === 1440), JSON.stringify(alarms));
  check('成功后无每小时补查 alarm', !alarms.some((a) => a.name === 'daily-retry'), JSON.stringify(alarms));
  // popup 改每日时间保存即生效：重设 alarm 到新时间
  await popup0.eval("chrome.runtime.sendMessage({type:'set-daily-time',dailyTime:'09:30'}).then(r=>JSON.stringify(r))");
  const alarms2 = JSON.parse(await popup0.eval("chrome.alarms.getAll().then(a=>JSON.stringify(a))"));
  const daily2 = alarms2.find((a) => a.name === 'daily-check');
  const nextDate = new Date(daily2.scheduledTime);
  check('改每日时间后 alarm 对齐 09:30', nextDate.getHours() === 9 && nextDate.getMinutes() === 30 && daily2.periodInMinutes === 1440, JSON.stringify(alarms2));
  await popup0.eval('location.reload()'); await sleep(1200);
  const schedText = await popup0.eval('document.body.innerText');
  check('popup 显示每日时间与下次运行', schedText.includes('每日自动运行时间') && schedText.includes('下次自动运行') && schedText.includes('09:30'), schedText);
  const badge = await popup0.eval("chrome.action.getBadgeText({})");
  check('badge 显示完成对勾', badge === '✓', badge);

  // 场景2：未知题 → 签到照常、答题跳过不提交、popup 手动选后提交并学习
  resetSite({ question: '下面哪个城市是法国首都？', options: ['伦敦', '巴黎', '柏林'], correct: '巴黎' });
  await popup0.eval("chrome.storage.local.clear().then(()=>'cleared')");
  const popup = popup0;
  await popup.eval("chrome.runtime.sendMessage({type:'run-now'}).then(r=>JSON.stringify(r))");
  check('场景2 未知题不提交答题', !site.posts.some((p) => p.startsWith('quiz')), JSON.stringify(site.posts));
  check('场景2 签到仍自动完成', site.checkinDone === true);
  await popup.eval('location.reload()');
  await sleep(1500);
  const popupText = await popup.eval('document.body.innerText');
  check('场景2 popup 显示等你选答案与题目',
    popupText.includes('等你选答案') && popupText.includes('法国首都'), popupText);
  await popup.eval(`[...document.querySelectorAll('#quiz-options button')].find(b=>b.textContent==='巴黎').click()`);
  await waitFor(async () => site.quizDone, 30000, '场景2手动答题提交');
  check('场景2 popup 手动选答案后提交成功', site.posts.includes('quiz:巴黎:qid9:idx2'), JSON.stringify(site.posts));
  const learned = await waitFor(async () => {
    const l = JSON.parse(await popup.eval(
      "chrome.storage.local.get('learned').then(s=>JSON.stringify(s.learned||{}))"));
    return Object.keys(l).length ? l : null;
  }, 30000, '学习记录落盘');
  check('场景2 答对后本地学习记录', learned['下面哪个城市是法国首都？'] === '巴黎', JSON.stringify(learned));

  // 场景3：切换到未绑微信账号 → 准确报未绑微信（不误报人机验证）、
  // 答题状态落定不悬空、lastRunAt 不被切账号抹掉、不提交任何东西
  resetSite({ bindRequired: true, uid: 99, username: 'unbounduser', question: 'x', options: ['a'], correct: 'a' });
  await popup.eval("chrome.runtime.sendMessage({type:'run-now'}).then(r=>JSON.stringify(r))");
  const state3 = JSON.parse(await popup.eval(
    "chrome.storage.local.get('state').then(s=>JSON.stringify(s.state||null))"));
  check('场景3 签到状态为未绑微信', state3.checkin.status === 'wechat_bind_required', JSON.stringify(state3));
  check('场景3 答题状态落定未绑微信不悬空', state3.quiz.status === 'wechat_bind_required', JSON.stringify(state3));
  check('场景3 文案准确不误报人机验证',
    state3.lastMessage.includes('还没绑定微信') && !state3.lastMessage.includes('人机验证'),
    state3.lastMessage);
  check('场景3 切账号后 lastRunAt 保留', Boolean(state3.lastRunAt), JSON.stringify(state3));
  check('场景3 未提交且未调读题接口', site.posts.length === 0 && site.questionCalls === 0,
    JSON.stringify(site));
  // 场景4：api 接口拒绝提交（errno!=0）→
  // 失败文案必须带接口返回原文与验证状态，截图即可归因
  resetSite({ rejectSubmit: true, question: 'Apollo 11是哪一年登月的？', options: ['1968', '1969', '1970'], correct: '1969' });
  await popup.eval("chrome.storage.local.clear().then(()=>'cleared')");
  await popup.eval("chrome.runtime.sendMessage({type:'run-now'}).then(r=>JSON.stringify(r))");
  const state4 = JSON.parse(await popup.eval(
    "chrome.storage.local.get('state').then(s=>JSON.stringify(s.state||null))"));
  check('场景4 签到答题均落定 failed', state4.checkin.status === 'failed' && state4.quiz.status === 'failed',
    JSON.stringify(state4));
  check('场景4 失败文案带接口返回原文',
    state4.lastMessage.includes('errno=1') && state4.lastMessage.includes('人机验证出错'),
    state4.lastMessage);
  check('场景4 运行结束 phase 已清空', !state4.phase, JSON.stringify(state4));
  check('场景4 detail 带验证状态诊断',
    state4.checkin.detail.includes('验证=') && state4.quiz.detail.includes('页签='),
    JSON.stringify(state4));
  // 场景5：页面无组件、点击心情/选项后组件才渲染 → 步骤1 拿到 token 双完成
  resetSite({ widgetMode: 'afterClick', question: 'Apollo 11是哪一年登月的？', options: ['1968', '1969', '1970'], correct: '1969' });
  await popup.eval("chrome.storage.local.clear().then(()=>'cleared')");
  await popup.eval("chrome.runtime.sendMessage({type:'run-now'}).then(r=>JSON.stringify(r))");
  check('场景5 点击后组件出现仍双完成', site.checkinDone && site.quizDone, JSON.stringify(site.posts));

  // 场景6：页面始终无组件 → 注入自有组件显式 render callback 拿 token 双完成
  // （每步先等页面组件 15 秒，故本场景耗时较长）
  resetSite({ widgetMode: 'inject', question: 'Apollo 11是哪一年登月的？', options: ['1968', '1969', '1970'], correct: '1969' });
  await popup.eval("chrome.storage.local.clear().then(()=>'cleared')");
  await popup.eval("chrome.runtime.sendMessage({type:'run-now'}).then(r=>JSON.stringify(r))");
  const state6 = JSON.parse(await popup.eval(
    "chrome.storage.local.get('state').then(s=>JSON.stringify(s.state||null))"));
  check('场景6 注入组件callback拿token双完成', site.checkinDone && site.quizDone &&
    site.posts.includes('checkin:mxq:token-ok'),
    JSON.stringify(site.posts) + ' state=' + JSON.stringify(state6));
  check('场景6 detail 记录注入步骤',
    (state6.checkin.detail || '').includes('注入callback有token') &&
    (state6.quiz.detail || '').includes('页面无组件'),
    JSON.stringify(state6));

  // 场景7：注入组件 api.js 加载失败 → 如实报 challenge，detail 带步骤与失败原因，不提交
  resetSite({ widgetMode: 'injectFail', question: 'Apollo 11是哪一年登月的？', options: ['1968', '1969', '1970'], correct: '1969' });
  await popup.eval("chrome.storage.local.clear().then(()=>'cleared')");
  // 设定时间设为 00:00 确保已过设定时间，失败后应安排每小时补查 alarm
  await popup.eval("chrome.runtime.sendMessage({type:'set-daily-time',dailyTime:'00:00'}).then(r=>JSON.stringify(r))");
  await popup.eval("chrome.runtime.sendMessage({type:'run-now'}).then(r=>JSON.stringify(r))");
  const state7 = JSON.parse(await popup.eval(
    "chrome.storage.local.get('state').then(s=>JSON.stringify(s.state||null))"));
  check('场景7 注入失败双 failed 且未提交',
    state7.checkin.status === 'failed' && state7.quiz.status === 'failed' && site.posts.length === 0,
    JSON.stringify(state7) + JSON.stringify(site.posts));
  const alarms7 = JSON.parse(await popup.eval("chrome.alarms.getAll().then(a=>JSON.stringify(a))"));
  check('场景7 失败后安排每小时补查 alarm', alarms7.some((a) => a.name === 'daily-retry'), JSON.stringify(alarms7));
  check('场景7 detail 带注入失败原因',
    state7.lastMessage.includes('api-load-error') && state7.lastMessage.includes('步骤='),
    state7.lastMessage);
  // 场景8：用户已开着站点页（非签到/答题页）→ 复用该页注入组件取 token，
  // 不新开日常页、不关闭复用页、注入 DOM 用完清理，detail 记来源
  resetSite({ widgetMode: 'inject', question: 'Apollo 11是哪一年登月的？', options: ['1968', '1969', '1970'], correct: '1969' });
  await popup.eval("chrome.storage.local.clear().then(()=>'cleared')");
  const homeUrl = 'https://www.1point3acres.com/home';
  await fetch('http://127.0.0.1:9223/json/new?' + encodeURIComponent(homeUrl), { method: 'PUT' });
  const homeTarget = await waitFor(async () =>
    (await targets()).find((t) => t.url === homeUrl), 15000, '复用站点页打开');
  await sleep(1000); // 等 content script 注入
  await popup.eval("chrome.runtime.sendMessage({type:'run-now'}).then(r=>JSON.stringify(r))");
  const state8 = JSON.parse(await popup.eval(
    "chrome.storage.local.get('state').then(s=>JSON.stringify(s.state||null))"));
  check('场景8 复用已有页双完成', site.checkinDone && site.quizDone &&
    site.posts.includes('checkin:mxq:token-ok'), JSON.stringify(site.posts));
  check('场景8 未新开签到/答题页', site.dailyPageHits === 0, 'hits=' + site.dailyPageHits);
  check('场景8 detail 记录来源=复用已有页',
    (state8.checkin.detail || '').includes('来源=复用已有页') &&
    (state8.quiz.detail || '').includes('来源=复用已有页'),
    JSON.stringify(state8));
  const homeStill = (await targets()).find((t) => t.url === homeUrl);
  check('场景8 复用页未被关闭', Boolean(homeStill));
  const home = await cdp(homeTarget.webSocketDebuggerUrl);
  const leftover = await home.eval("document.querySelectorAll('[data-ext-turnstile]').length");
  check('场景8 注入容器已清理', leftover === 0, 'leftover=' + leftover);
  home.close();
  popup.close();
  console.log('\n模拟端到端全部 ' + passed + ' 项通过');
} finally {
  chrome.kill('SIGKILL');
  httpsServer.close();
}
