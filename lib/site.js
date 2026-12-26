// 一亩三分地站点接口（只读部分）。
//
// 依据 vivian-labs/1point3acres-toolkit（MIT）源码确认的事实：
//   - 站点 https://www.1point3acres.com，接口域名 https://trpc.1point3acres.com
//   - tRPC 批量读格式：GET /trpc/<method>?batch=1&input={"0":{"json":<input>}}
//     响应为数组，取 [0].result.data.json；未登录时 error.json.data.code === 'UNAUTHORIZED'
//   - user.me 返回 {uid, username, user_count:{extcredits1}, app_status:{checkin, question}}
//   - dailyQuestion.get 返回 {question:{qc, a1, a2, ...}}
//   - 积分流水 credit.getCreditLogs 返回 {log:[{uid, dateline, extcredits1, details:{title}}]}
//     成功判定：当天（洛杉矶时间）有标题为「签到奖励」/「每日答题」、大米 +1 的记录
//   - 站点的「今天」按 America/Los_Angeles 计算
// 提交（签到/答题）走 api.1point3acres.com 接口直调（v0.1.3 路线 A）：
// toolkit 源码注释证实提交按钮拒绝合成点击，五家开源 bot 无一用合成 click 提交；
// 直调接口的 harryhare/CloudCheckin/HelinXu 用买来的 Turnstile token，
// 我们在用户自己浏览器后台页里等组件产出 token（content.js），再带 cookie 直调。
//
// 未实测项：credit.getCreditLogs 的入参 toolkit 是从页面请求里截获的，未公开写死；
// 这里依次尝试几种常见入参，读不到就退化为只看 app_status，不影响签到本身。

const RPC_BASE = 'https://trpc.1point3acres.com/trpc/';
export const SITE = 'https://www.1point3acres.com';
export const CHECKIN_URL = SITE + '/next/daily-checkin';
export const QUESTION_URL = SITE + '/next/daily-question';
export const REWARD_TITLES = { checkin: '签到奖励', quiz: '每日答题' };

export class SiteError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

// 站点的「今天」：洛杉矶日期，格式 YYYY-MM-DD。
export function siteDay(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type).value;
  return get('year') + '-' + get('month') + '-' + get('day');
}

async function rpcRead(method, input = null) {
  const url =
    RPC_BASE + method + '?batch=1&input=' + encodeURIComponent(JSON.stringify({ 0: { json: input } }));
  let response;
  try {
    response = await fetch(url, {
      credentials: 'include',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    throw new SiteError('network', '网络请求失败：' + e.message);
  }
  if (response.status === 403) {
    throw new SiteError('challenge', '网站要求人机验证，请手动打开一亩三分地过一下验证');
  }
  if (response.status === 429 || response.status === 503) {
    throw new SiteError('network', '网站暂时繁忙（HTTP ' + response.status + '）');
  }
  if (response.headers.get('cf-mitigated') === 'challenge') {
    throw new SiteError('challenge', '网站要求人机验证，请手动打开一亩三分地过一下验证');
  }
  if (response.status === 401) throw new SiteError('login_required', '未登录');
  let body;
  try {
    body = await response.json();
  } catch {
    throw new SiteError('bad_response', '接口返回了非 JSON 内容（HTTP ' + response.status + '）');
  }
  const item = Array.isArray(body) ? body[0] : body;
  if (item && item.error) {
    const detail = item.error.json || {};
    if (detail.data && detail.data.code === 'UNAUTHORIZED') {
      throw new SiteError('login_required', '未登录');
    }
    // 未绑微信时接口可能直接报错说明原因，归一成明确 code，别让上层误报
    if (/绑定微信/.test(detail.message || '')) {
      throw new SiteError('wechat_bind_required', '此账号还没绑定微信，网站不让签到/答题，请先在网站绑定微信');
    }
    throw new SiteError('api_error', detail.message || '接口返回错误');
  }
  return item && item.result && item.result.data ? item.result.data.json : null;
}

// 当前登录账号与今日任务状态。未登录抛 SiteError('login_required')。
export async function fetchAccount() {
  const user = await rpcRead('user.me');
  if (!user || !(Number(user.uid) > 0) || !user.username) {
    throw new SiteError('login_required', '未登录');
  }
  return {
    uid: Number(user.uid),
    username: user.username,
    rice: user.user_count ? user.user_count.extcredits1 : null,
    checkinDone: Boolean(user.app_status && user.app_status.checkin),
    quizDone: Boolean(user.app_status && user.app_status.question),
  };
}

// 今日题目：{question, options:[文本...]}，选项顺序与页面按钮顺序一致（a1, a2, ...）。
export async function fetchQuestion() {
  const data = await rpcRead('dailyQuestion.get');
  const q = data && data.question;
  if (!q || !q.qc) throw new SiteError('bad_response', '没读到今日题目');
  const options = Object.keys(q)
    .filter((k) => /^a\d+$/.test(k))
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
    .map((k) => q[k])
    .filter((v) => typeof v === 'string' && v.trim());
  return { question: q.qc, options, id: q.id != null ? Number(q.id) : null };
}

// 积分流水（最近若干条）。入参未实测：优先用上次成功过的入参（调用方缓存），
// 否则依次尝试。返回 {logs, input}：logs=null 表示没读到（调用方退化处理），
// logs=[] 表示读到了但暂无记录——两者必须区分，否则会误判答错。
export async function fetchCreditLogs(cachedInput) {
  const candidates = [null, { page: 1 }, { page: 1, pageSize: 20 }, { limit: 20 }];
  const ordered =
    cachedInput !== undefined
      ? [cachedInput, ...candidates.filter((c) => JSON.stringify(c) !== JSON.stringify(cachedInput))]
      : candidates;
  let emptyResult = null;
  for (const input of ordered) {
    try {
      const data = await rpcRead('credit.getCreditLogs', input);
      const logs = data && Array.isArray(data.log) ? data.log : Array.isArray(data) ? data : null;
      if (logs && logs.length) return { logs, input };
      if (logs && !emptyResult) emptyResult = { logs, input };
    } catch (e) {
      if (e.code === 'login_required' || e.code === 'challenge') throw e;
      // 换一种入参再试
    }
  }
  return emptyResult || { logs: null, input: cachedInput };
}

// 当天某项的积分结果：'rewarded'（+大米）| 'penalized'（-大米，答错）| null（流水里暂无此项）。
// 只有明确看到负数行才算答错——看不到奖励行可能只是到账延迟或分页问题，不能据此封禁答案。
export function rewardOutcome(logs, uid, action, day = siteDay()) {
  if (!Array.isArray(logs)) return null;
  const title = REWARD_TITLES[action];
  let penalized = false;
  for (const row of logs) {
    try {
      if (
        Number(row.uid) === Number(uid) &&
        row.details &&
        row.details.title === title &&
        siteDay(new Date(Number(row.dateline) * 1000)) === day
      ) {
        if (Number(row.extcredits1) > 0) return 'rewarded';
        if (Number(row.extcredits1) < 0) penalized = true;
      }
    } catch {
      // 单行数据异常跳过
    }
  }
  return penalized ? 'penalized' : null;
}

export function rewardVerified(logs, uid, action, day = siteDay()) {
  return rewardOutcome(logs, uid, action, day) === 'rewarded';
}

// ---------- 提交接口（api.1point3acres.com，路线 A）----------
// 参数依据 harryhare/1point3acres src/raw_requests.py 与 timerring/CloudCheckin
// onepoint3acres.py（两家一致）：
//   签到 POST /api/users/checkin {qdxq, todaysay, captcha_response, hashkey:"", version:2}
//     todaysay 至少 3 个中文字（CloudCheckin 注释引站方限制原文）；
//     qdxq 心情代码从 GET 同路径返回的 emotion 列表按名称取（xjasonlyu/1point3acres）。
//   答题 GET /api/daily_questions -> {errno,msg,question:{id,qc,a1..a4}}
//        POST 同路径 {qid, answer:选项序号(1起,a1=1), captcha_response, hashkey:"", version:2}
//   响应 {errno,msg}，errno===0 成功；已签到/已答题也是明确 msg。
const API_BASE = 'https://api.1point3acres.com';

async function apiFetch(path, { method = 'GET', body = null, referer = SITE + '/' } = {}) {
  let response;
  try {
    response = await fetch(API_BASE + path, {
      method,
      credentials: 'include',
      referrer: referer,
      headers: body ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw new SiteError('network', '网络请求失败：' + e.message);
  }
  const text = await response.text().catch(() => '');
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON 时靠原文 detail 归因 */ }
  return { status: response.status, json, text: text.slice(0, 200) };
}

function apiResult(r) {
  const errno = r.json && typeof r.json.errno === 'number' ? r.json.errno : null;
  const msg = (r.json && r.json.msg) || '';
  return {
    ok: errno === 0,
    errno,
    msg,
    detail: '接口HTTP=' + r.status + ' errno=' + (errno == null ? '无' : errno) +
      (msg ? ' msg="' + String(msg).slice(0, 80) + '"' : ' 原文="' + r.text.slice(0, 80) + '"'),
  };
}

// 心情代码：GET emotion 列表按名称匹配；列表里没有「没心情」时退回已知代码 wl（无聊，
// harryhare/CloudCheckin 的 emoji_list 之一），并在 detail 里注明，不猜新代码。
export async function fetchMoodCode(moodName = '没心情') {
  try {
    const r = await apiFetch('/api/users/checkin', { referer: CHECKIN_URL });
    const list = r.json && Array.isArray(r.json.emotion) ? r.json.emotion : [];
    const hit = list.find((e) => e && (e.name === moodName || e.qdxq === moodName));
    if (hit && hit.qdxq) return { code: hit.qdxq, detail: '心情=' + moodName + '(' + hit.qdxq + ')' };
    return { code: 'wl', detail: '心情列表无「' + moodName + '」(共' + list.length + '项)，用 wl' };
  } catch (e) {
    return { code: 'wl', detail: '心情列表读取失败(' + e.message + ')，用 wl' };
  }
}

export async function submitCheckin(token, moodCode) {
  const r = await apiFetch('/api/users/checkin', {
    method: 'POST',
    referer: CHECKIN_URL,
    body: { qdxq: moodCode, todaysay: '没有太多想说的', captcha_response: token, hashkey: '', version: 2 },
  });
  return apiResult(r);
}

// 答题 qid 与选项序号以 api 接口为准：按答案文本匹配 a1..a4 得 1 起序号，
// 匹配不上就抛错不提交（宁可 detail 报错，不猜参数）。
export async function fetchApiQuestion(answerText) {
  const r = await apiFetch('/api/daily_questions', { referer: QUESTION_URL });
  const q = r.json && r.json.question;
  if (!q || q.id == null) {
    throw new SiteError('api_error', '答题接口没返回题目 id（HTTP ' + r.status + '）');
  }
  let index = 0;
  for (let i = 1; i <= 8; i++) {
    if (typeof q['a' + i] === 'string' && q['a' + i].trim() === answerText.trim()) { index = i; break; }
  }
  if (!index) throw new SiteError('api_error', '答案文本在答题接口选项里匹配不上，不提交');
  return { qid: Number(q.id), answerIndex: index };
}

export async function submitAnswer(token, qid, answerIndex) {
  const r = await apiFetch('/api/daily_questions', {
    method: 'POST',
    referer: QUESTION_URL,
    body: { qid, answer: answerIndex, captcha_response: token, hashkey: '', version: 2 },
  });
  return apiResult(r);
}
