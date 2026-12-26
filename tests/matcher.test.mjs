// 离线测试：node tests/matcher.test.mjs
import assert from 'node:assert';
import { chooseAnswer, normalize, squash, similarity } from '../lib/matcher.js';
import { rewardOutcome, siteDay } from '../lib/site.js';
import { nextDailyRun, parseDailyTime, passedDailyTime } from '../lib/schedule.js';
import { readFileSync } from 'node:fs';

const bank = {
  'Apollo 11是哪一年登月的？': '1969',
  '哪些人群在一亩三分地上不可能存在？': '这些都可能存在，并且尊重其他人文明发言的空间',
  '下面哪个州，没有state income tax?': ['Alaska', 'Florida', 'New Hampshire'],
  '参与讨论时需要遵守哪些规则？': '这些全都要遵守',
};

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('ok -', name);
}

check('normalize / squash', () => {
  assert.equal(normalize('  Hello   World '), 'hello world');
  assert.equal(squash('参与讨论时，需要遵守哪些规则？'), '参与讨论时需要遵守哪些规则');
  assert.ok(similarity('参与讨论时需要遵守哪些规则？', '参与讨论时需要遵守哪些规则') > 0.9);
});

check('题库精确命中', () => {
  const r = chooseAnswer('Apollo 11是哪一年登月的？', ['1968', '1969', '1970'], bank);
  assert.equal(r.index, 1);
  assert.equal(r.source, 'bank-exact');
});

check('标点差异模糊命中（去标点相同）', () => {
  const r = chooseAnswer('参与讨论时，需要遵守哪些规则', ['只遵守版规', '这些全都要遵守'], bank);
  assert.equal(r.index, 1);
});

check('数组型答案：任一表述命中唯一选项', () => {
  const r = chooseAnswer(
    '下面哪个州，没有state income tax?',
    ['California', 'Florida', 'New York'],
    bank,
  );
  assert.equal(r.index, 1);
});

check('题面命中但答案对不上选项时跳过，不乱猜', () => {
  const r = chooseAnswer('Apollo 11是哪一年登月的？', ['1971', '1972'], bank);
  assert.equal(r, null);
});

check('未知题目无规则命中时跳过', () => {
  const r = chooseAnswer('下面哪个城市是法国首都？', ['伦敦', '巴黎', '柏林'], bank);
  assert.equal(r, null);
});

check('规则兜底：包容选项且题面无否定词', () => {
  const r = chooseAnswer('论坛发帖要注意什么？', ['随便发', '以上都对', '只发广告'], bank);
  assert.equal(r.index, 1);
  assert.equal(r.source, 'rule');
});

check('规则兜底被否定题面拦截', () => {
  const r = chooseAnswer('下面哪种说法不正确？', ['说法甲', '以上都对'], bank);
  assert.equal(r, null);
});

check('本地已学答案优先于题库', () => {
  const r = chooseAnswer('Apollo 11是哪一年登月的？', ['1969', '1970'], bank, {
    'Apollo 11是哪一年登月的？': '1970',
  });
  assert.equal(r.index, 1);
  assert.equal(r.source, 'learned');
});

check('已验证答错的选项永不再选', () => {
  const r = chooseAnswer('Apollo 11是哪一年登月的？', ['1968', '1969'], bank, {}, {
    'Apollo 11是哪一年登月的？': ['1969'],
  });
  assert.equal(r, null);
});

check('模糊匹配不跨否定词（有/没有 state income tax）', () => {
  const bank2 = {
    '下面哪个州，有state income tax': ['Mississippi', 'North Dakota'],
    '下面哪个州，没有state income tax?': ['Alaska', 'Florida', 'New Hampshire'],
  };
  // 带标点变体的否定题只能命中否定条目，不能命中肯定条目
  const r = chooseAnswer('下面哪个州没有 state income tax？', ['Mississippi', 'Alaska', 'Texas'], bank2);
  assert.equal(r.index, 1);
});

check('模糊匹配不跨数字（Apollo 11 vs 12）', () => {
  const bank2 = { 'Apollo 11是哪一年登月的？': '1969' };
  const r = chooseAnswer('Apollo 12是哪一年登月的？', ['1969', '1970'], bank2);
  assert.equal(r, null);
});

check('rejected 去标点变体仍封禁', () => {
  const r = chooseAnswer('Apollo 11 是哪一年登月的', ['1968', '1969'], bank, {}, {
    'Apollo 11是哪一年登月的？': ['1969'],
  });
  assert.equal(r, null);
});

check('learned 去标点变体仍命中', () => {
  const r = chooseAnswer('Apollo 11 是哪一年登月的', ['1969', '1970'], {}, {
    'Apollo 11是哪一年登月的？': '1969',
  });
  assert.equal(r.index, 0);
  assert.equal(r.source, 'learned');
});

check('内置题库 194 题全自匹配（含数组答案）', () => {
  const full = JSON.parse(readFileSync(new URL('../answers.json', import.meta.url), 'utf8'));
  assert.equal(Object.keys(full).length, 194);
  for (const [q, v] of Object.entries(full)) {
    const ans = Array.isArray(v) ? v[0] : v;
    const r = chooseAnswer(q, ['干扰项甲', '干扰项乙', ans], full);
    assert.ok(r && r.index === 2, '未命中: ' + q);
  }
});

check('rewardOutcome 区分奖励/惩罚/无记录', () => {
  const day = siteDay();
  const nowSec = Math.floor(Date.now() / 1000);
  const mk = (title, amt) => ({ uid: 42, dateline: nowSec, extcredits1: amt, details: { title } });
  assert.equal(rewardOutcome([mk('每日答题', 1)], 42, 'quiz', day), 'rewarded');
  assert.equal(rewardOutcome([mk('每日答题', -1)], 42, 'quiz', day), 'penalized');
  assert.equal(rewardOutcome([mk('签到奖励', 1)], 42, 'quiz', day), null);
  assert.equal(rewardOutcome([], 42, 'quiz', day), null);
  assert.equal(rewardOutcome(null, 42, 'quiz', day), null);
});

check('siteDay 输出 ISO 日期', () => {
  assert.match(siteDay(new Date('2026-12-26T20:00:00Z')), /^\d{4}-\d{2}-\d{2}$/);
  // UTC 2026-12-27 04:00 = 洛杉矶 2026-12-26 20:00
  assert.equal(siteDay(new Date('2026-12-27T04:00:00Z')), '2026-12-26');
});

check('nextDailyRun 今天未到/已过/正好', () => {
  const morning = new Date(2026, 11, 26, 7, 0);
  assert.equal(nextDailyRun('08:05', morning).getDate(), 26);
  assert.equal(nextDailyRun('08:05', morning).getHours(), 8);
  const after = new Date(2026, 11, 26, 9, 0);
  assert.equal(nextDailyRun('08:05', after).getDate(), 27);
  const exact = new Date(2026, 11, 26, 8, 5);
  assert.equal(nextDailyRun('08:05', exact).getDate(), 27);
  const late = new Date(2026, 11, 31, 23, 0);
  const n = nextDailyRun('00:30', late);
  assert.equal(n.getFullYear(), 2027); assert.equal(n.getMonth(), 0); assert.equal(n.getDate(), 1);
});

check('parseDailyTime 合法/非法与默认值兜底', () => {
  assert.deepEqual(parseDailyTime('23:59'), { hour: 23, minute: 59 });
  assert.equal(parseDailyTime('24:00'), null);
  assert.equal(parseDailyTime('8:05'), null);
  assert.equal(parseDailyTime(''), null);
  const n = nextDailyRun('bad', new Date(2026, 11, 26, 7, 0));
  assert.equal(n.getHours(), 8); assert.equal(n.getMinutes(), 5);
});

check('passedDailyTime 设定时间前/正好/后', () => {
  assert.equal(passedDailyTime('08:05', new Date(2026, 11, 26, 8, 4)), false);
  assert.equal(passedDailyTime('08:05', new Date(2026, 11, 26, 8, 5)), true);
  assert.equal(passedDailyTime('08:05', new Date(2026, 11, 26, 23, 0)), true);
  assert.equal(passedDailyTime('00:00', new Date(2026, 11, 26, 0, 0)), true);
  assert.equal(passedDailyTime('bad', new Date(2026, 11, 26, 7, 0)), false); // 默认 08:05
});

console.log('\n全部 ' + passed + ' 项测试通过');
