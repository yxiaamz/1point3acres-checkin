// 后台 service worker：调度与编排。
//
// 触发时机（v0.1.6 调度：启动 catch-up + 每日定点 + 每小时补查）：
//   1. Chrome 启动 / 插件安装更新时检查（catch-up，今天没签立刻签；
//      用户开浏览器说明在用电脑，不等设定时间）；
//   2. 每天用户设定时间 alarm（默认早上 08:05，popup 可改，period 1440 分钟）；
//   3. 设定时间之后若今天仍未完成，每小时检查一次补跑（与失败重试合并为
//      同一个 alarm，不双 alarm 打架），直到完成/落定或当天结束；完成即停。
//      检查本身只是读状态 request，不开页面；真正提交尝试当天上限 3 次不变，
//      读状态不限次。设定时间之前不因每小时检查提前签。
// 另有 popup 手动按钮。
// 每次先读本地状态 + 接口状态，今天已完成就什么都不做（不打开任何页面）。
// 需要提交时才打开一个后台标签页让内容脚本取 Turnstile token（不抢焦点），
// 再带 cookie 直调 api 接口提交（路线 A），最后用接口核对结果。
// 运行阶段写 state.phase，popup 轮询显示「正在签到中…」等进度。
// 成功静默；只有登录过期、题目没把握、提交失败时才发通知（每天每类最多一次）。
//
// MV3 service worker 没有 DOMParser，所以全程不解析 HTML：
// 状态和题目走 tRPC JSON 接口（lib/site.js），页面操作交给内容脚本的真实 DOM。

import { chooseAnswer } from './lib/matcher.js';
import { DEFAULT_DAILY_TIME, nextDailyRun, parseDailyTime, passedDailyTime } from './lib/schedule.js';
import {
  CHECKIN_URL,
  QUESTION_URL,
  SiteError,
  fetchAccount,
  fetchApiQuestion,
  fetchCreditLogs,
  fetchMoodCode,
  fetchQuestion,
  submitAnswer,
  submitCheckin,
  rewardOutcome,
  siteDay,
} from './lib/site.js';

const ALARM_NAME = 'daily-check';
const HOURLY_ALARM_NAME = 'daily-retry'; // 沿用旧名，每小时 catch-up 与失败重试合并为这一个 alarm
const HOURLY_DELAY_MINUTES = 60;
const MOOD = '没心情'; // 不发公开说说的心情
const MAX_AUTO_ATTEMPTS = 3; // 每项任务每天自动点击上限，防失败后整天连点；手动运行不受限
const RUN_LOCK_TTL_MS = 3 * 60 * 1000;
const WECHAT_BIND_MESSAGE = '此账号还没绑定微信，网站不让签到/答题，请先在网站绑定微信';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let running = false;

// ---------- 本地状态 ----------
function freshState(today) {
  return {
    day: today,
    uid: null,
    checkin: { status: 'pending' }, // pending | done | failed | login_required | wechat_bind_required
    quiz: { status: 'pending' }, // pending | done | answer_needed | wrong | failed | login_required | wechat_bind_required
    attempts: { checkin: 0, quiz: 0 },
    username: null,
    rice: null,
    lastRunAt: null,
    lastMessage: '',
    phase: null, // 运行进度文案（正在签到中…等），null=未运行
    notified: {},
  };
}

async function loadState() {
  const { state } = await chrome.storage.local.get('state');
  const today = siteDay();
  if (!state || state.day !== today) return freshState(today);
  // 旧版本状态补齐新字段
  state.attempts = state.attempts || { checkin: 0, quiz: 0 };
  state.notified = state.notified || {};
  if (state.uid === undefined) state.uid = null;
  if (state.phase === undefined) state.phase = null;
  return state;
}

async function saveState(state) {
  await chrome.storage.local.set({ state });
  await updateBadge(state);
}

async function updateBadge(state) {
  const done = state.checkin.status === 'done' && state.quiz.status === 'done';
  const attention = ['login_required', 'answer_needed', 'failed', 'wrong', 'wechat_bind_required'].some(
    (s) => state.checkin.status === s || state.quiz.status === s,
  );
  await chrome.action.setBadgeText({
    text: state.phase ? '…' : done ? '✓' : attention ? '!' : '',
  });
  await chrome.action.setBadgeBackgroundColor({ color: done && !state.phase ? '#2e7d32' : '#c62828' });
}

async function notifyOnce(state, key, title, message, url = CHECKIN_URL) {
  if (state.notified[key]) return;
  state.notified[key] = url; // 记目标页，通知点击时打开对应页面
  try {
    await chrome.notifications.create('daily-' + key, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title,
      message,
    });
  } catch {
    // 通知失败不影响主流程，popup 里仍能看到状态
  }
  await saveState(state).catch(() => {}); // 及时落盘，防 SW 被回收后重复通知
}

// ---------- 题库 ----------
let bankCache = null;
async function loadBank() {
  if (bankCache) return bankCache;
  try {
    const res = await fetch(chrome.runtime.getURL('answers.json'));
    bankCache = await res.json();
  } catch {
    bankCache = {};
  }
  return bankCache;
}

async function loadLearned() {
  const { learned, rejected } = await chrome.storage.local.get(['learned', 'rejected']);
  return { learned: learned || {}, rejected: rejected || {} };
}

async function recordOutcome(question, answer, rewarded, completed) {
  const { learned, rejected } = await loadLearned();
  if (rewarded) {
    learned[question] = answer;
    if (rejected[question]) {
      rejected[question] = rejected[question].filter((a) => a !== answer);
    }
  } else if (completed) {
    // 提交了但没奖励 = 答错，记下来永不再选这个选项
    rejected[question] = [...new Set([...(rejected[question] || []), answer])];
    if (learned[question] === answer) delete learned[question];
  }
  await chrome.storage.local.set({ learned, rejected });
}

async function getCreditLogs() {
  const { creditLogInput } = await chrome.storage.local.get('creditLogInput');
  const { logs, input } = await fetchCreditLogs(creditLogInput);
  if (logs && logs.length && JSON.stringify(input) !== JSON.stringify(creditLogInput)) {
    await chrome.storage.local.set({ creditLogInput: input });
  }
  return logs;
}

// ---------- 后台标签页取 token（路线 A）----------
// 用户明确要求不弹前台页抢焦点：提交页一律后台打开（active:false），
// 内容脚本等 Turnstile token 回传，background 直调 api 接口提交。
// v0.1.2 前台版真实测试仍失败，与 toolkit「提交 handler 拒绝合成点击」一致，
// 故 v0.1.3 不再点提交按钮。v0.1.3 真测后台页无组件拿不到 token，
// v0.1.4 content script 点击后等页面组件、无果再注入自有组件（见 content.js）。
// 仍拿不到如实报 challenge，不改前台。
// v0.1.5：优先复用用户已打开的站点标签页（见 findReusableTab），
// 没有现成页才开后台新页；detail 记录 token 来源。
async function waitTabLoaded(tabId, timeoutMs = 30000) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete') return true;
  } catch {
    return false;
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(false);
    }, timeoutMs);
    function listener(id, info) {
      if (id === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve(true);
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

// 向某个标签页发取 token 指令。只对「内容脚本还没注入」重试；
// 消息已送达但端口关闭时结果未知，绝不重发（防重复注入/重复提交）。
async function sendTokenMessage(tabId, message) {
  let lastError = null;
  for (let i = 0; i < 5; i++) {
    try {
      return await chrome.tabs.sendMessage(tabId, message);
    } catch (e) {
      lastError = e;
      const text = String((e && e.message) || e);
      if (!/Receiving end does not exist|Could not establish connection/i.test(text)) {
        return { ok: false, code: 'result_unknown', message: text };
      }
      await sleep(1200);
    }
  }
  return { ok: false, code: 'no_content_script', message: String(lastError && lastError.message) };
}

function withSource(result, source) {
  if (result && typeof result === 'object') {
    result.detail = '来源=' + source + (result.detail ? ' ' + result.detail : '');
  }
  return result;
}

// v0.1.5：优先复用用户已打开的站点标签页取 token，不新开页、不抢焦点、
// 不关闭不导航。content script 已匹配全站（无新增权限），任意站点页面
// 都可注入组件；若复用页正是对应的签到/答题页，走完整点击+注入流程，
// 否则 inject-only 直接注入。排序：对应日常页 > 后台页（不打扰正在看的）
// > 最近使用。tabs.query 按 URL 过滤靠已有 host 权限，不需要 tabs 权限。
async function findReusableTab(kind) {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: 'https://www.1point3acres.com/*' });
  } catch {
    return null;
  }
  const dailyPath = kind === 'checkin' ? '/next/daily-checkin' : '/next/daily-question';
  const candidates = tabs.filter((t) => t.id != null && t.url);
  candidates.sort((a, b) => {
    const score = (t) =>
      (t.url.includes(dailyPath) ? 0 : 2) + (t.active ? 1 : 0);
    return score(a) - score(b) || (b.lastAccessed || 0) - (a.lastAccessed || 0);
  });
  return candidates[0] || null;
}

async function getTokenInTab(url, kind, selectText) {
  const reused = await findReusableTab(kind);
  if (reused) {
    await waitTabLoaded(reused.id);
    const dailyPath = kind === 'checkin' ? '/next/daily-checkin' : '/next/daily-question';
    const mode = reused.url.includes(dailyPath) ? 'daily' : 'inject-only';
    const result = await sendTokenMessage(reused.id, { type: 'get-token', kind, selectText, mode });
    // 复用页拿不到内容脚本（插件更新前打开的旧页）才退回新开后台页；
    // 其余结果（成功/challenge/未绑微信）如实采用，不再多开页重试。
    if (result.code !== 'no_content_script') return withSource(result, '复用已有页');
  }
  const tab = await chrome.tabs.create({ url, active: false });
  try {
    await waitTabLoaded(tab.id);
    const result = await sendTokenMessage(tab.id, { type: 'get-token', kind, selectText, mode: 'daily' });
    return withSource(result, '后台新页');
  } finally {
    try {
      await chrome.tabs.remove(tab.id);
    } catch {
      // 标签页可能已被用户关掉
    }
  }
}

// 失败文案带内容脚本回报的诊断 detail（页签/验证状态/页面提示原文），
// 用户截图 popup 即可定位原因，不用再猜。
function failSuffix(result) {
  const code = result.code || 'unknown';
  return result.detail ? '（' + code + '，' + result.detail + '）' : '（' + code + '）';
}

// 运行进度：写 state.phase 并落盘，popup 轮询显示；popup 关了再开也能看到当前步。
async function setPhase(state, phase) {
  state.phase = phase;
  await saveState(state);
}

// ---------- 主流程 ----------
async function runDaily({ manual = false, suppliedAnswer = null } = {}) {
  if (running) return { ok: false, message: '正在运行中' };
  running = true; // 先同步占位，再做异步检查，防并发调用同时通过
  // 落盘运行锁：SW 被回收重启后，上一轮可能刚点过提交，锁过期前不并发重跑
  const { runLock } = await chrome.storage.local.get('runLock');
  if (runLock && Date.now() - runLock.at < RUN_LOCK_TTL_MS) {
    running = false;
    return { ok: false, message: '上一轮刚运行过，稍后再试' };
  }
  await chrome.storage.local.set({ runLock: { at: Date.now() } });
  const state = await loadState();
  state.lastRunAt = new Date().toISOString();
  try {
    await setPhase(state, '正在读取账号状态…');
    let account;
    try {
      account = await fetchAccount();
    } catch (e) {
      if (e instanceof SiteError && e.code === 'login_required') {
        state.checkin.status = state.checkin.status === 'done' ? 'done' : 'login_required';
        state.quiz.status = state.quiz.status === 'done' ? 'done' : 'login_required';
        state.lastMessage = '还没登录一亩三分地，请打开网站登录，登录后插件会自动签到答题';
        await notifyOnce(state, 'login', '一亩三分地还没登录', '打开网站登录后，插件会自动签到答题。');
        await saveState(state);
        return { ok: false, message: state.lastMessage };
      }
      throw e;
    }
    if (state.uid && state.uid !== account.uid) {
      // 换了账号：旧账号的完成状态不能沿用，但本次运行时间要保留，
      // 否则 popup 会误显示「还没运行过」
      const keepDay = state.day;
      const keepLastRunAt = state.lastRunAt;
      const keepPhase = state.phase;
      Object.assign(state, freshState(keepDay));
      state.lastRunAt = keepLastRunAt;
      state.phase = keepPhase;
    }
    state.uid = account.uid;
    state.username = account.username;
    state.rice = account.rice;
    if (account.checkinDone) state.checkin.status = 'done';
    if (account.quizDone && state.quiz.status !== 'wrong') state.quiz.status = 'done';

    // ---- 签到 ----
    // 未绑微信是确定性失败：自动运行当天不再重试，用户绑好后手动运行可立即再试
    const checkinBlocked = state.checkin.status === 'wechat_bind_required';
    if (
      state.checkin.status !== 'done' &&
      (manual || (!checkinBlocked && state.attempts.checkin < MAX_AUTO_ATTEMPTS))
    ) {
      state.attempts.checkin++;
      await setPhase(state, '正在过人机验证（签到）…');
      const tokenResult = await getTokenInTab(CHECKIN_URL, 'checkin', MOOD);
      let clicked = tokenResult;
      if (tokenResult.ok && tokenResult.token) {
        await setPhase(state, '正在签到中…');
        const mood = await fetchMoodCode(MOOD);
        const api = await submitCheckin(tokenResult.token, mood.code).catch((e) => ({
          ok: false, detail: '接口请求失败：' + e.message,
        }));
        clicked = {
          ok: api.ok,
          code: api.ok ? 'api_ok' : 'api_rejected',
          detail: tokenResult.detail + ' ' + mood.detail + ' ' + api.detail,
        };
      }
      await setPhase(state, '正在核对签到结果…');
      // 轮询核对（提交后状态更新可能有延迟，不要一次没看到就判失败）；
      // 未绑微信是确定性拦截、根本没提交，不用轮询
      for (let i = 0; i < 5 && !account.checkinDone && clicked.code !== 'wechat_bind_required'; i++) {
        await sleep(2000);
        account = await fetchAccount().catch(() => account);
      }
      state.rice = account.rice;
      if (account.checkinDone) {
        state.checkin.status = 'done';
        state.checkin.detail = clicked.detail || clicked.code;
        const logs = await getCreditLogs().catch(() => null);
        state.checkin.rewardVerified = rewardOutcome(logs, account.uid, 'checkin', state.day) === 'rewarded';
      } else if (clicked.code === 'wechat_bind_required') {
        state.checkin.status = 'wechat_bind_required';
        state.checkin.detail = clicked.code;
        state.lastMessage = WECHAT_BIND_MESSAGE;
        await notifyOnce(state, 'wechat-bind', '签到需要先绑定微信', WECHAT_BIND_MESSAGE);
      } else {
        state.checkin.status = 'failed';
        state.checkin.detail = failSuffix(clicked);
        state.lastMessage =
          clicked.code === 'challenge'
            ? '签到页要求人机验证，请手动打开签到页点一次' + failSuffix(clicked)
            : '自动签到没成功' + failSuffix(clicked) + '，可手动打开签到页完成';
        await notifyOnce(state, 'checkin-failed', '今日签到没自动完成', state.lastMessage);
      }
      await saveState(state);
    }

    // ---- 答题 ----
    if (state.checkin.status === 'wechat_bind_required' && state.quiz.status !== 'done') {
      // 同一账号未绑微信，答题页同样不给题目：直接落定状态，不再调接口
      // （接口此时可能抛 challenge/api_error，会把准确原因覆盖成误报）
      state.quiz.status = 'wechat_bind_required';
      state.quiz.detail = 'wechat_bind_required';
      state.lastMessage = WECHAT_BIND_MESSAGE;
      await saveState(state);
    }
    const quizSettled = ['done', 'wrong', 'wechat_bind_required'].includes(state.quiz.status);
    const quizAttemptsOk = manual || state.attempts.quiz < MAX_AUTO_ATTEMPTS;
    if (
      // 手动重试未绑微信只在签到侧已不再拦截时才读题（用户可能刚绑好）；
      // 本轮签到仍确认未绑时读题只会被接口误报覆盖准确原因
      (!quizSettled ||
        (manual &&
          state.quiz.status === 'wechat_bind_required' &&
          state.checkin.status !== 'wechat_bind_required')) &&
      quizAttemptsOk &&
      (state.quiz.status !== 'answer_needed' || manual)
    ) {
      let question, options;
      await setPhase(state, '正在读取今日题目…');
      try {
        ({ question, options } = await fetchQuestion());
      } catch (e) {
        // 读题失败单独落定答题状态，不抛到外层覆盖签到侧已确认的失败原因
        if (e instanceof SiteError && e.code === 'wechat_bind_required') {
          state.quiz.status = 'wechat_bind_required';
          state.quiz.detail = e.code;
          state.lastMessage = WECHAT_BIND_MESSAGE;
          await notifyOnce(state, 'wechat-bind', '答题需要先绑定微信', WECHAT_BIND_MESSAGE, QUESTION_URL);
        } else if (e instanceof SiteError && e.code === 'login_required') {
          state.quiz.status = 'login_required';
          state.lastMessage = '还没登录一亩三分地，请打开网站登录，登录后插件会自动签到答题';
        } else {
          state.quiz.status = 'failed';
          state.quiz.detail = e instanceof SiteError ? e.code : 'unknown';
          state.lastMessage =
            e instanceof SiteError && e.code === 'challenge'
              ? '答题接口要求人机验证，请手动打开一亩三分地过一下验证'
              : '读取今日题目失败（' + state.quiz.detail + '），可稍后手动运行一次';
          await notifyOnce(state, 'quiz-failed', '今日答题没自动完成', state.lastMessage, QUESTION_URL);
        }
        await saveState(state);
        return { ok: false, message: state.lastMessage, state };
      }
      state.quiz.question = question;
      state.quiz.options = options;
      const bank = await loadBank();
      const { learned, rejected } = await loadLearned();
      let choice = null;
      if (suppliedAnswer) {
        if (!options.includes(suppliedAnswer)) {
          // 题目已变（popup 旧选项）：不许悄悄改走自动答题，刷新状态等用户重选
          state.quiz.status = 'answer_needed';
          state.lastMessage = '题目已更新，请在弹窗里重新选一次';
          await saveState(state);
          return { ok: false, message: state.lastMessage, state };
        }
        choice = { index: options.indexOf(suppliedAnswer), answer: suppliedAnswer, source: 'manual' };
      } else {
        choice = chooseAnswer(question, options, bank, learned, rejected);
      }
      if (!choice) {
        state.quiz.status = 'answer_needed';
        state.lastMessage = '今日题目题库里没把握，已跳过（不扣大米），可在插件弹窗里手动选';
        await notifyOnce(state, 'quiz-needed', '今日答题需要你选一下', '题目：' + question, QUESTION_URL);
      } else {
        state.attempts.quiz++;
        await setPhase(state, '正在过人机验证（答题）…');
        const tokenResult = await getTokenInTab(QUESTION_URL, 'quiz', choice.answer);
        let clicked = tokenResult;
        if (tokenResult.ok && tokenResult.token) {
          await setPhase(state, '正在答题中…');
          try {
            const { qid, answerIndex } = await fetchApiQuestion(choice.answer);
            const api = await submitAnswer(tokenResult.token, qid, answerIndex);
            clicked = {
              ok: api.ok,
              code: api.ok ? 'api_ok' : 'api_rejected',
              detail: tokenResult.detail + ' qid=' + qid + ' 选项序号=' + answerIndex + ' ' + api.detail,
            };
          } catch (e) {
            clicked = {
              ok: false,
              code: 'api_error',
              detail: tokenResult.detail + ' ' + String((e && e.message) || e),
            };
          }
        }
        await setPhase(state, '正在核对答题结果…');
        // 轮询核对积分结果：看到 +1 才学习、看到 -1 才判答错封禁；
        // 两者都看不到只算「已提交未核实」，绝不据此封禁可能正确的答案。
        let outcome = null;
        for (let i = 0; i < 5 && !outcome && clicked.code !== 'wechat_bind_required'; i++) {
          await sleep(2000);
          account = await fetchAccount().catch(() => account);
          const logs = await getCreditLogs().catch(() => null);
          outcome = rewardOutcome(logs, account.uid, 'quiz', state.day);
          if (!account.quizDone && i >= 2) break;
        }
        state.rice = account.rice;
        await recordOutcome(question, choice.answer, outcome === 'rewarded', outcome === 'penalized');
        if (outcome === 'rewarded' || (account.quizDone && outcome !== 'penalized')) {
          state.quiz.status = 'done';
          state.quiz.detail = clicked.detail || clicked.code;
          state.quiz.rewardVerified = outcome === 'rewarded';
          state.quiz.source = choice.source;
          if (outcome !== 'rewarded') {
            state.lastMessage = '今日答题已提交，奖励流水暂未核实到';
          }
        } else if (outcome === 'penalized') {
          state.quiz.status = 'wrong';
          state.lastMessage = '今日答题答错了（大米 -1），已记录不再选该选项';
          await notifyOnce(state, 'quiz-wrong', '今日答题答错', state.lastMessage, QUESTION_URL);
        } else if (clicked.code === 'wechat_bind_required') {
          state.quiz.status = 'wechat_bind_required';
          state.quiz.detail = clicked.code;
          state.lastMessage = WECHAT_BIND_MESSAGE;
          await notifyOnce(state, 'wechat-bind', '答题需要先绑定微信', WECHAT_BIND_MESSAGE, QUESTION_URL);
        } else {
          state.quiz.status = 'failed';
          state.quiz.detail = failSuffix(clicked);
          state.lastMessage =
            clicked.code === 'challenge'
              ? '答题页要求人机验证，请手动打开答题页点一次' + failSuffix(clicked)
              : '自动答题没成功' + failSuffix(clicked) + '，可手动打开答题页完成';
          await notifyOnce(state, 'quiz-failed', '今日答题没自动完成', state.lastMessage, QUESTION_URL);
        }
      }
      await saveState(state);
    }

    if (state.checkin.status === 'done' && state.quiz.status === 'done') {
      state.lastMessage = '今日签到和答题都已完成';
    }
    await saveState(state);
    return { ok: true, message: state.lastMessage, state };
  } catch (e) {
    state.lastMessage = '运行出错：' + (e && e.message ? e.message : String(e));
    await saveState(state).catch(() => {});
    return { ok: false, message: state.lastMessage };
  } finally {
    running = false;
    if (state.phase) {
      state.phase = null;
      await saveState(state).catch(() => {});
    }
    await scheduleAfterRun(state);
    await chrome.storage.local.remove('runLock').catch(() => {});
  }
}

// ---------- 调度 ----------
async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  const dailyTime = settings && parseDailyTime(settings.dailyTime)
    ? settings.dailyTime : DEFAULT_DAILY_TIME;
  return { dailyTime };
}

// 每日固定时间 alarm：when=下一次该时间，之后每 1440 分钟重复。
// 启动/安装/改设置时重设，when 始终对齐用户选的本地时间。
async function ensureDailyAlarm() {
  const { dailyTime } = await loadSettings();
  const next = nextDailyRun(dailyTime);
  await chrome.alarms.create(ALARM_NAME, {
    when: next.getTime(),
    periodInMinutes: 1440,
  });
  return next;
}

function isSettled(state) {
  const checkinOk =
    ['done', 'wechat_bind_required'].includes(state.checkin.status) ||
    state.attempts.checkin >= MAX_AUTO_ATTEMPTS;
  const quizOk =
    ['done', 'wrong', 'answer_needed', 'wechat_bind_required'].includes(state.quiz.status) ||
    state.attempts.quiz >= MAX_AUTO_ATTEMPTS;
  return checkinOk && quizOk;
}

// 运行后调度：落定就清掉每小时 alarm 不再打扰；未完成且已过设定时间，
// 安排 1 小时后每小时补查（读状态不限次，提交尝试上限在 runDaily 内把关；
// 未登录/未绑微信等确定性失败通知每天每类一次，notifyOnce 已保证）。
// 未到设定时间则不安排，等每日 alarm 触发，不提前签。
async function scheduleAfterRun(state) {
  try {
    if (isSettled(state)) {
      await chrome.alarms.clear(HOURLY_ALARM_NAME);
      return;
    }
    const { dailyTime } = await loadSettings();
    if (!passedDailyTime(dailyTime)) {
      await chrome.alarms.clear(HOURLY_ALARM_NAME);
      return;
    }
    await chrome.alarms.create(HOURLY_ALARM_NAME, { delayInMinutes: HOURLY_DELAY_MINUTES });
  } catch {
    // 调度失败不影响本次结果，下次启动检查兜底
  }
}

// 下一次自动运行时刻：每日 alarm 与每小时补查 alarm 取较早者。
async function computeNextRunAt(dailyTime) {
  const times = [];
  for (const name of [ALARM_NAME, HOURLY_ALARM_NAME]) {
    const alarm = await chrome.alarms.get(name).catch(() => null);
    if (alarm && alarm.scheduledTime) times.push(alarm.scheduledTime);
  }
  return times.length ? Math.min(...times) : nextDailyRun(dailyTime).getTime();
}

// 今天是否已处理完（自动触发时用，避免重复打开页面）。
// answer_needed / wrong / wechat_bind_required 算已处理：不自动重试，
// 等用户手动选、绑好微信后手动运行，或次日新题。
async function alreadySettled() {
  return isSettled(await loadState());
}

async function maybeRun() {
  if (await alreadySettled()) return;
  await runDaily();
}

// ---------- 触发 ----------
chrome.runtime.onInstalled.addListener(async () => {
  await ensureDailyAlarm();
  await maybeRun();
});
chrome.runtime.onStartup.addListener(async () => {
  await ensureDailyAlarm();
  await maybeRun(); // catch-up：Chrome 关着错过定时时，启动立刻补
});
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_NAME) await maybeRun();
  if (alarm.name === HOURLY_ALARM_NAME) {
    // 跨过本地午夜后设定时间未到：不提前签，清掉补查，等每日 alarm。
    const { dailyTime } = await loadSettings();
    if (!passedDailyTime(dailyTime)) {
      await chrome.alarms.clear(HOURLY_ALARM_NAME);
      return;
    }
    await maybeRun();
  }
});
chrome.notifications.onClicked.addListener(async (notificationId) => {
  const state = await loadState();
  const key = notificationId.replace(/^daily-/, '');
  const url = typeof state.notified[key] === 'string' ? state.notified[key] : CHECKIN_URL;
  chrome.tabs.create({ url });
});

// ---------- popup 通信 ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;
  if (msg.type === 'get-state') {
    (async () => {
      const raw = await chrome.storage.local.get(['state', 'runLock']);
      const state = await loadState();
      // SW 被回收时 phase 可能残留：运行锁已过期且本进程没在跑，就清掉，
      // 否则 popup 按钮会被永久禁用、进度文案卡死。
      if (state.phase && !running && (!raw.runLock || Date.now() - raw.runLock.at >= RUN_LOCK_TTL_MS)) {
        state.phase = null;
        await saveState(state);
      }
      if (!raw.state || raw.state.day !== state.day) await saveState(state); // 跨日同步 badge
      const { learned } = await loadLearned();
      const bank = await loadBank();
      const settings = await loadSettings();
      const nextRunAt = await computeNextRunAt(settings.dailyTime);
      sendResponse({
        state,
        learnedCount: Object.keys(learned).length,
        bankCount: Object.keys(bank).length,
        dailyTime: settings.dailyTime,
        nextRunAt,
      });
    })();
    return true;
  }
  if (msg.type === 'set-daily-time') {
    (async () => {
      if (!parseDailyTime(msg.dailyTime)) {
        sendResponse({ ok: false, message: '时间格式不对' });
        return;
      }
      await chrome.storage.local.set({ settings: { dailyTime: msg.dailyTime } });
      await ensureDailyAlarm(); // 保存即生效，立即重设 alarm
      // 新时间今天已过且今天未完成：1 分钟后补查一次，之后每小时跟进。
      if (passedDailyTime(msg.dailyTime) && !(await alreadySettled())) {
        await chrome.alarms.create(HOURLY_ALARM_NAME, { delayInMinutes: 1 });
      } else if (!passedDailyTime(msg.dailyTime)) {
        await chrome.alarms.clear(HOURLY_ALARM_NAME);
      }
      sendResponse({ ok: true, dailyTime: msg.dailyTime, nextRunAt: await computeNextRunAt(msg.dailyTime) });
    })();
    return true;
  }
  if (msg.type === 'run-now') {
    runDaily({ manual: true }).then(sendResponse);
    return true;
  }
  if (msg.type === 'answer-manually') {
    runDaily({ manual: true, suppliedAnswer: msg.answer }).then(sendResponse);
    return true;
  }
  return false;
});
