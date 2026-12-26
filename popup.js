const STATUS_TEXT = {
  pending: '待运行',
  done: '已完成 ✓',
  answer_needed: '等你选答案',
  wrong: '可能答错',
  failed: '没成功',
  login_required: '未登录',
  wechat_bind_required: '未绑微信',
};

function statusClass(status) {
  if (status === 'done') return 'card-status done';
  if (['answer_needed', 'wrong', 'failed', 'login_required', 'wechat_bind_required'].includes(status)) {
    return 'card-status attention';
  }
  return 'card-status';
}

async function refresh() {
  let data;
  try {
    data = await chrome.runtime.sendMessage({ type: 'get-state' });
  } catch (e) {
    document.getElementById('message').textContent = '读取状态失败，请重新打开弹窗再试';
    return;
  }
  const { state, learnedCount, bankCount, dailyTime, nextRunAt } = data;
  // 每日定时设置回显（用户正在改时不覆盖输入框）
  const timeInput = document.getElementById('daily-time');
  if (dailyTime && document.activeElement !== timeInput) timeInput.value = dailyTime;
  if (nextRunAt) {
    const next = new Date(nextRunAt);
    const today = new Date();
    const sameDay = next.toDateString() === today.toDateString();
    const tomorrow = new Date(today); tomorrow.setDate(today.getDate() + 1);
    const dayLabel = sameDay ? '今天' : (next.toDateString() === tomorrow.toDateString() ? '明天' : '');
    const hh = String(next.getHours()).padStart(2, '0');
    const mm = String(next.getMinutes()).padStart(2, '0');
    document.getElementById('next-run').textContent =
      '下次自动运行：' + (dayLabel ? dayLabel + ' ' : '') + hh + ':' + mm;
  }
  document.getElementById('account').textContent = state.username
    ? state.username + (state.rice != null ? ' · 大米 ' + state.rice : '') + ' · ' + state.day
    : '尚未读取账号状态 · ' + state.day;
  const checkin = document.getElementById('checkin-status');
  checkin.textContent = STATUS_TEXT[state.checkin.status] || state.checkin.status;
  checkin.className = statusClass(state.checkin.status);
  const quiz = document.getElementById('quiz-status');
  quiz.textContent = STATUS_TEXT[state.quiz.status] || state.quiz.status;
  quiz.className = statusClass(state.quiz.status);
  document.getElementById('message').textContent = state.lastMessage || '';
  // 运行进度：phase 由 background 写入 state，popup 每秒轮询刷新，
  // 关了再开也能看到当前步；运行中禁用手动按钮防重复触发。
  const phaseEl = document.getElementById('phase');
  phaseEl.hidden = !state.phase;
  phaseEl.textContent = state.phase || '';
  const runBtn = document.getElementById('run-now');
  runBtn.disabled = Boolean(state.phase);
  runBtn.textContent = state.phase ? state.phase : '立即运行一次';

  const picker = document.getElementById('quiz-picker');
  if (state.phase) {
    picker.hidden = true;
  } else if (state.quiz.status === 'answer_needed' && state.quiz.question && state.quiz.options) {
    if (picker.dataset.question === state.quiz.question && !picker.hidden) {
      // 轮询刷新时题目没变就不重建选项，避免打断用户点击
    } else {
    picker.dataset.question = state.quiz.question;
    picker.hidden = false;
    document.getElementById('quiz-question').textContent = state.quiz.question;
    const box = document.getElementById('quiz-options');
    box.innerHTML = '';
    for (const option of state.quiz.options) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = option;
      btn.addEventListener('click', async () => {
        for (const b of box.querySelectorAll('button')) b.disabled = true;
        btn.textContent = '提交中…';
        try {
          await chrome.runtime.sendMessage({ type: 'answer-manually', answer: option });
        } catch {
          // refresh 会显示最新状态
        }
        await refresh();
      });
      box.appendChild(btn);
    }
    }
  } else {
    picker.hidden = true;
    delete picker.dataset.question;
  }

  const last = state.lastRunAt ? new Date(state.lastRunAt).toLocaleString('zh-CN') : '还没运行过';
  document.getElementById('meta').textContent =
    '上次运行：' + last + ' · 内置题库 ' + bankCount + ' 题 · 本地已学会 ' + learnedCount + ' 题 · v' + chrome.runtime.getManifest().version;
}

document.getElementById('run-now').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = '正在启动…';
  try {
    await chrome.runtime.sendMessage({ type: 'run-now' });
  } finally {
    await refresh();
  }
});

// 改时间即保存生效（change 事件），不用单独保存按钮
document.getElementById('daily-time').addEventListener('change', async (e) => {
  const value = e.currentTarget.value;
  if (!value) return;
  try {
    await chrome.runtime.sendMessage({ type: 'set-daily-time', dailyTime: value });
  } catch {
    // refresh 会回显实际保存值
  }
  await refresh();
});

refresh();
setInterval(refresh, 1000); // 轮询运行进度（phase）与状态
