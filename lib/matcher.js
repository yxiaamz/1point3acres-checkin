// 题库匹配逻辑：纯函数，无浏览器 API 依赖，可在 Node 里离线测试。
//
// 决策顺序（宁可跳过，不可答错——答错扣大米）：
//   1. 本地学到的已验证答案（learned）精确命中
//   2. 内置题库（bank）精确命中（归一化后题面相同）
//   3. 内置题库模糊命中（去标点后相同，或字符二元组相似度 >= 0.92 且唯一最高）
//   4. 高置信规则兜底（「以上都对 / 这些都可能」类包容选项，且题面无否定词）
// 任何一步里，候选答案必须恰好对应一个选项才提交；对应不上或对应多个，一律跳过。
// 被验证答错过的选项（rejected）永远不再选。

export function normalize(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/[“”‘’]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// 去掉全部标点和空格后的题面，用于模糊比对（题库里同一题常有标点差异的多个版本）。
export function squash(text) {
  return normalize(text).replace(/[\s\p{P}\p{S}]/gu, '');
}

function bigrams(text) {
  const s = squash(text);
  const set = new Set();
  for (let i = 0; i + 1 < s.length; i++) set.add(s.slice(i, i + 2));
  return set;
}

export function similarity(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return squash(a) === squash(b) ? 1 : 0;
  let hit = 0;
  for (const g of A) if (B.has(g)) hit++;
  return (2 * hit) / (A.size + B.size);
}

// 题库的值可以是字符串，也可以是字符串数组（同一题在不同选项组合下有多个正确表述）。
function answerTexts(value) {
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string' || typeof v === 'number').map(String);
  return typeof value === 'string' || typeof value === 'number' ? [String(value)] : [];
}

// learned/rejected 按题面查找：先原文精确，再去标点等价（同题标点变体也要命中封禁/已学）。
function lookupByQuestion(map, question) {
  if (!map) return undefined;
  if (Object.prototype.hasOwnProperty.call(map, question)) return map[question];
  const target = squash(question);
  for (const [q, v] of Object.entries(map)) {
    if (squash(q) === target) return v;
  }
  return undefined;
}

// 模糊匹配护栏：否定词集合或数字序列不一致的题面视为不同题，绝不互相匹配
// （题库里有「有/没有 state income tax」这类仅差否定词、答案相反的题对）。
const NEGATION_TOKENS = ['不可能', '没有', '不是', '无需', '禁止', '错误', '除外', '不'];
function negationSignature(text) {
  const t = squash(text);
  return NEGATION_TOKENS.filter((w) => t.includes(w)).join('|');
}
function numberSignature(text) {
  return (String(text).match(/\d+(?:\.\d+)?/g) || []).join('|');
}

// 在选项里找与候选答案文本归一化后相等的项；恰好一个才返回下标，否则 -1。
function matchOption(options, candidates) {
  const wanted = new Set(candidates.map(normalize));
  const hits = [];
  options.forEach((opt, i) => {
    if (wanted.has(normalize(opt))) hits.push(i);
  });
  return hits.length === 1 ? hits[0] : -1;
}

const INCLUSIVE_OPTION =
  /^(以上|这些|上述|全部|全都|所有).{0,6}(都对|都正确|都可以|全都要|都包括|都可能|都遵守|都正确。|都需要|都提倡|都存在)/;
const NEGATIVE_QUESTION = /(不|错误|除外|没有|不是|不可能|无需|禁止)/;

function ruleChoice(question, options) {
  // 题面带否定词时，「以上都对」类选项未必成立，不用规则猜。
  if (NEGATIVE_QUESTION.test(question)) return -1;
  const hits = [];
  options.forEach((opt, i) => {
    if (INCLUSIVE_OPTION.test(normalize(opt).replace(/\s/g, ''))) hits.push(i);
  });
  return hits.length === 1 ? hits[0] : -1;
}

/**
 * @param {string} question 题面
 * @param {string[]} options 选项文本数组
 * @param {Object} bank 内置题库 {题面: 答案 | 答案[]}
 * @param {Object} learned 本地学到的已验证答案 {题面: 答案}
 * @param {Object} rejected 已验证答错的选项 {题面: [选项文本]}
 * @returns {{index:number, answer:string, source:string} | null} null 表示跳过不答
 */
export function chooseAnswer(question, options, bank = {}, learned = {}, rejected = {}) {
  if (!question || !Array.isArray(options) || options.length === 0) return null;
  const banned = new Set((lookupByQuestion(rejected, question) || []).map(normalize));
  const usable = options.map((opt) => !banned.has(normalize(opt)));

  const decide = (index, source) => {
    if (index < 0 || !usable[index]) return null;
    return { index, answer: options[index], source };
  };

  // 1) 本地已验证答案
  const learnedAnswer = lookupByQuestion(learned, question);
  if (learnedAnswer) {
    const hit = decide(matchOption(options, answerTexts(learnedAnswer)), 'learned');
    if (hit) return hit;
  }

  const entries = Object.entries(bank);
  const qNorm = normalize(question);
  const qSquash = squash(question);

  // 2) 题库精确命中（归一化题面相同；多个条目答案不一致时放弃）
  const exact = entries.filter(([q]) => normalize(q) === qNorm);
  if (exact.length) {
    const candidates = [...new Set(exact.flatMap(([, v]) => answerTexts(v)))];
    const hit = decide(matchOption(options, candidates), 'bank-exact');
    if (hit) return hit;
    // 题面命中但答案对不上选项：说明选项变了，不再往下猜。
    return null;
  }

  // 3a) 去标点后题面相同
  const squashed = entries.filter(([q]) => squash(q) === qSquash);
  if (squashed.length) {
    const candidates = [...new Set(squashed.flatMap(([, v]) => answerTexts(v)))];
    const hit = decide(matchOption(options, candidates), 'bank-squash');
    if (hit) return hit;
    return null;
  }

  // 3b) 高相似度模糊命中：>= 0.92、否定词/数字护栏通过、且与次高拉开差距
  //（次高也 >=0.92 且答案一致时不算冲突）。
  const negSig = negationSignature(question);
  const numSig = numberSignature(question);
  let best = null;
  let second = null;
  for (const [q, v] of entries) {
    if (negationSignature(q) !== negSig || numberSignature(q) !== numSig) continue;
    const score = similarity(question, q);
    if (!best || score > best.score) {
      second = best;
      best = { score, value: v };
    } else if (!second || score > second.score) {
      second = { score, value: v };
    }
  }
  const sameAnswer = (a, b) =>
    JSON.stringify(answerTexts(a).map(normalize).sort()) ===
    JSON.stringify(answerTexts(b).map(normalize).sort());
  const clearWinner =
    best &&
    best.score >= 0.92 &&
    (!second || best.score - second.score >= 0.03 || sameAnswer(best.value, second.value));
  if (clearWinner) {
    const hit = decide(matchOption(options, answerTexts(best.value)), 'bank-fuzzy');
    if (hit) return hit;
    return null;
  }

  // 4) 规则兜底
  return decide(ruleChoice(question, options), 'rule');
}
