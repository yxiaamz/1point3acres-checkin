// 每日定时计算（纯函数，可离线测）。
// dailyTime 为本地时间 "HH:MM"（用户在 popup 里选的，默认 08:05）。
export const DEFAULT_DAILY_TIME = '08:05';

export function parseDailyTime(str) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(str || ''));
  if (!m) return null;
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

// 下一次每日运行时刻：今天该时间还没到就是今天，已过（或正好）就是明天。
export function nextDailyRun(dailyTime, now = new Date()) {
  const t = parseDailyTime(dailyTime) || parseDailyTime(DEFAULT_DAILY_TIME);
  const next = new Date(now);
  next.setHours(t.hour, t.minute, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next;
}

// 今天的设定时间是否已到（本地时间）。每小时 catch-up 只在设定时间之后跑，
// 尊重用户选的时间，不提前签。
export function passedDailyTime(dailyTime, now = new Date()) {
  const t = parseDailyTime(dailyTime) || parseDailyTime(DEFAULT_DAILY_TIME);
  const due = new Date(now);
  due.setHours(t.hour, t.minute, 0, 0);
  return now.getTime() >= due.getTime();
}
