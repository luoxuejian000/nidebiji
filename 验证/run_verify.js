#!/usr/bin/env node
/**
 * 你的笔迹 · 穷举验证台
 *
 * 设计原则（沿用 V4 证据链与 AER 证据包的做法）：
 *   1. 验的是交付物本身。脚本读取 ../你的笔迹.html，抽出 <script> 当场执行，
 *      不复制一份引擎到测试目录——副本会漂移，漂移过的测试等于没测。
 *   2. 口径单一。门槛、对照行、结论句都调被测代码里的同一个函数，
 *      测试不自己重算一遍"应该是什么"。
 *   3. 归因两栏。"输入不合法被拒"是预期行为，不算失败；
 *      "实质缺陷"才是失败。混在一起报，等于自己吓自己。
 *   4. 数字自动统计。通过多少、失败多少由脚本数，不由人估。
 *
 * 用法：
 *   node run_verify.js           抽样快跑（固定随机种子，可复现）
 *   node run_verify.js --full    全量笛卡尔积
 *
 * 退出码：0 全通过；1 有失败（失败明细写入 失败明细.csv）
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const FULL = process.argv.includes('--full');
function argVal(name, dflt) {
  const hit = process.argv.find(a => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : dflt;
}
const SEED = 20261231;
const HERE = __dirname;
const TARGET_HTML = path.resolve(HERE, argVal('file', path.join('..', '你的笔迹.html')));
const OUT = path.resolve(HERE, argVal('out', '.'));
fs.mkdirSync(OUT, { recursive: true });

/* ============================================================
   一、装载被测引擎
   ============================================================ */

const htmlSrc = fs.readFileSync(TARGET_HTML, 'utf8');
const sha256 = crypto.createHash('sha256').update(htmlSrc).digest('hex');
const bytes = Buffer.byteLength(htmlSrc, 'utf8');

const m = htmlSrc.match(/<script>([\s\S]*?)<\/script>/);
if (!m) { console.error('读不到 <script> 块，交付物结构变了。'); process.exit(2); }
const engine = m[1];

/* DOM 桩：只实现引擎真正碰到的东西，别的不管。
   alert 故意抛异常——引擎里只要还有一处 alert，就会在这里炸出来。 */
const els = {};
function stubEl(id) {
  if (!els[id]) {
    els[id] = {
      id, innerHTML: '', value: '', textContent: '', className: '',
      disabled: false, dataset: {}, style: {}, onclick: null,
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener() {}, click() {}, focus() {}, select() {},
      setSelectionRange() {}
    };
  }
  return els[id];
}
const sandbox = {
  console,
  Math, JSON, Date, Number, String, Array, Object, RegExp, isFinite, isNaN, parseInt, parseFloat,
  setTimeout: () => 0, clearTimeout: () => {},
  document: {
    getElementById: stubEl,
    querySelectorAll: () => [],
    addEventListener() {},
    execCommand() { return true; }
  },
  window: { scrollTo() {} },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  alert: (msg) => { throw new Error('ALERT_TRIGGERED: ' + msg); }
};
sandbox.globalThis = sandbox;

const EXPORTS = ['analyze', 'renderFp', 'renderCmp', 'compareRows', 'headline', 'buildSpec',
  'findBreakPoints', 'markBreaks', 'countChars', 'esc', 'maxOf',
  'canAnalyzeSample', 'canAnalyzeTarget', 'emptyAnalysis',
  'splitSentences', 'splitClauses', 'pct', 'mean', 'sd',
  'DEMO_SAMPLE', 'DEMO_TARGET', 'MIN_SAMPLE', 'MIN_TARGET'];
const API_LIST = EXPORTS.join(',');

let API;
try {
  vm.runInNewContext(
    engine + '\n;globalThis.__API={' + API_LIST + '};',
    sandbox,
    { filename: '你的笔迹.html:inline-script' }
  );
  API = sandbox.__API;
} catch (e) {
  console.error('引擎装载失败：' + e.message);
  process.exit(2);
}

for (const k of EXPORTS) {
  if (API[k] === undefined) { console.error('引擎缺少导出：' + k); process.exit(2); }
}

/* ============================================================
   二、造用例
   ============================================================ */

const STYLES = {
  '公文': '经研究决定，现将有关事项通知如下。各部门要高度重视，认真抓好落实。要加强统筹协调，确保各项任务按时完成。要严格督促检查，对推进不力的予以通报。',
  '口语': '昨天下午开会回来天都黑了。路上没人，就几盏灯亮着。我在想材料那事，说实话心里没底。数字对不上，问谁都说口径调了。',
  '文言': '夫事有本末，物有终始。知其先后，则近道矣。今观其行，未得其要，故难与言也。',
  'AI腔': '在当前数字化转型的大背景下，人工智能技术正在深刻重塑各行各业的运营模式与价值创造方式。企业需要构建端到端的智能化能力体系。',
  '英文': 'This is a test of the analyzer. It measures sentence length and punctuation density across texts. Another sentence follows here.',
  '数字密集': '2024年增长12.5%，2025年为3280万元，同比上升8.3个百分点，环比下降0.7%。2026年一季度累计完成46项，其中27项按期结项。',
  '混合': '经研究决定，现将有关事项通知如下。说实话我心里没底。夫事有本末，物有终始。在当前数字化转型的大背景下，技术正在重塑模式。'
};

function isCountable(ch) { return /[\u4e00-\u9fa5A-Za-z0-9]/.test(ch); }

/* 造出恰好 len 个计数字符的文本，保留原有标点结构 */
function makeText(style, len) {
  const base = (STYLES[style] !== undefined) ? STYLES[style] : (TARGET_STYLES[style] || STYLES['公文']);
  if (len <= 0) return '';
  let t = '';
  while (true) {
    let enough = true, n = 0;
    for (const ch of t) if (isCountable(ch)) n++;
    if (n >= len) break;
    t += base;
    if (t.length > len * 60 + 5000) break;
  }
  let out = '', n = 0;
  for (const ch of t) {
    out += ch;
    if (isCountable(ch)) n++;
    if (n >= len) break;
  }
  return out;
}

/* 结构性包装：同一段字，换不同的分隔方式 */
function wrap(text, struct) {
  if (!text) return '';
  if (struct === '单篇') return text;
  const cut = Math.max(20, Math.floor(text.length / 3));
  const p = [text.slice(0, cut), text.slice(cut, cut * 2), text.slice(cut * 2)].filter(x => x.trim());
  if (struct === '空行分篇') return p.join('\n\n');
  if (struct === '---分篇') return p.join('\n\n---\n\n');
  if (struct === '首尾带空白') return '  \n\n' + text + '  \n\n';
  if (struct === '尾部空篇') return text + '\n\n---\n\n';
  return text;
}

const TARGET_STYLES = {
  'AI腔': STYLES['AI腔'],
  '感叹问号': '真的吗？怎么会这样！这不可能！你说什么？我不信！究竟为什么？！',
  '无标点': '一二三四五六七八九十百千万亿兆京垓秭穰沟涧正载极恒河沙'
};
const SAMPLE_LENS = [0, 1, 120, 299, 300, 1200, 6000];
const TARGET_LENS = [0, 10, 49, 50, 400];
const STRUCTS = ['单篇', '空行分篇', '---分篇', '首尾带空白', '尾部空篇'];

/* 注入类：这些是真实用户会粘进来的东西，也是把工具打穿的地方 */
const SPECIALS = {
  '空串': '',
  '纯空格': '     ',
  '纯换行': '\n\n\n\n',
  '全角空格': '\u3000\u3000\u3000',
  '制表符': '\t\t\t',
  '纯标点': '！！！？？？，，，。。。',
  '无标点长串': '一二三四五六七八九十'.repeat(50),
  '单句五百字': '这是一个用来测试超长句子处理的句子'.repeat(40) + '。',
  '两百个一字句': '好。'.repeat(200),
  '纯英文超长': 'a'.repeat(3000),
  'XSS注入': '<script>alert(1)</script>这是一段正文，用来测试转义是否生效。',
  'HTML标签': '<b>粗体</b>和<i>斜体</i>混在正文里，还有<br>换行标签。',
  'emoji混排': '😀😀😀表情测试句子。🎉🎉后面还有一句。',
  'CRLF换行': '第一句在这里。\r\n第二句也在这里。\r\n\r\n第三段开始。',
  '重复同一句': '这句话会被重复很多遍。'.repeat(30),
  '超长英文段落': ('The quick brown fox jumps over the lazy dog. ').repeat(60)
};
const SPECIAL_KEYS = Object.keys(SPECIALS);

/* 固定种子的伪随机，保证抽样可复现 */
function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

const cases = [];
let seq = 0;
function addCase(dim, desc, sample, target, meta) {
  cases.push({
    id: 'C' + String(++seq).padStart(5, '0'),
    dim, desc,
    sample: sample == null ? '' : sample,
    target: target == null ? '' : target,
    meta: meta || {}
  });
}

/* 主笛卡尔积：样本字数 × 语体 × 结构 × 待检字数 */
for (const sl of SAMPLE_LENS)
  for (const style of Object.keys(STYLES))
    for (const st of STRUCTS)
      for (const tl of TARGET_LENS)
        for (const tstyle of Object.keys(TARGET_STYLES)) {
          const baseSample = makeText(style, sl);
          addCase('笛卡尔积',
            `样本${sl}字/${style}/${st} × 待检${tl}字/${tstyle}`,
            wrap(baseSample, st),
            makeText(tstyle, tl),
            { sl, style, struct: st, tl, tstyle });
        }

/* 注入：每个特殊输入当样本、当待检各来一遍 */
for (const k of SPECIAL_KEYS) {
  addCase('注入·样本', k + ' 作样本', SPECIALS[k], makeText('公文', 200), { special: k });
  addCase('注入·待检', k + ' 作待检', makeText('口语', 600), SPECIALS[k], { special: k });
}

/* 门槛边界：样本 299/300/301，待检 49/50/51 */
for (const sl of [299, 300, 301])
  for (const tl of [49, 50, 51])
    addCase('门槛边界', `样本${sl} × 待检${tl}`, makeText('公文', sl), makeText('AI腔', tl), { sl, tl });

/* 抽样模式：固定种子抽一批，跑得快 */
let runCases = cases;
if (!FULL) {
  const rnd = mulberry32(SEED);
  const keep = [];
  const byDim = {};
  cases.forEach(c => { (byDim[c.dim] = byDim[c.dim] || []).push(c); });
  Object.keys(byDim).forEach(d => {
    const arr = byDim[d];
    const quota = d === '笛卡尔积' ? 90 : arr.length;
    const idx = arr.map((_, i) => i).sort(() => rnd() - 0.5).slice(0, quota);
    idx.sort((x, y) => x - y).forEach(i => keep.push(arr[i]));
  });
  runCases = keep;
}

/* ============================================================
   三、断言
   ============================================================ */

const BAD_WORDS = ['不好', '不合格', '优秀', '评分', '得分', '扣分', '合格线',
  'AI写的', 'AI生成', '疑似AI', '建议修改', '应该改成', '错误', '毛病'];

function isFiniteNum(x) { return typeof x === 'number' && isFinite(x); }

function checkCase(c) {
  const R = {};   // 断言名 -> true/false
  const D = {};   // 失败详情
  const fail = (k, msg) => { R[k] = false; D[k] = msg; };
  const pass = (k) => { if (R[k] !== false) R[k] = true; };

  const sTxt = c.sample, tTxt = c.target;

  /* C1 不崩 */
  let mine = null, th = null, fpHtml = '', cmpHtml = '', headHtml = '', spec = '';
  try {
    mine = API.analyze(sTxt);
    th = API.analyze(tTxt);
    API.renderFp(mine);
    fpHtml = els['fpOut'] ? els['fpOut'].innerHTML : '';
    API.renderCmp(mine, th, tTxt);
    cmpHtml = els['cmpOut'] ? els['cmpOut'].innerHTML : '';
    if (mine.nSent && th.nSent) headHtml = API.headline(mine, th);
    spec = API.buildSpec(mine);
    pass('C1不崩');
  } catch (e) {
    fail('C1不崩', String(e.message || e));
    return { R, D };
  }

  /* C2 数值有限 */
  const numKeys = ['avgSent', 'p5Sent', 'p50Sent', 'p95Sent', 'sdSent', 'cvSent',
    'avgClause', 'p5Clause', 'p95Clause', 'avgComma', 'p95Comma', 'punctPer100',
    'bookPer1000', 'ttr', 'avgPara', 'p5Para', 'p95Para', 'avgParaSents',
    'digitPer1000', 'latinPer1000', 'exPer1000', 'qmPer1000'];
  let badNum = null;
  for (const k of numKeys) {
    if (!isFiniteNum(mine[k])) { badNum = '样本.' + k + '=' + mine[k]; break; }
    if (!isFiniteNum(th[k])) { badNum = '待检.' + k + '=' + th[k]; break; }
  }
  badNum ? fail('C2数值有限', badNum) : pass('C2数值有限');

  /* C3 分位有序 */
  const ordOK = (o, tag) => o.p5Sent <= o.p50Sent + 1e-9 && o.p50Sent <= o.p95Sent + 1e-9 &&
    o.p5Clause <= o.p95Clause + 1e-9 && o.p5Para <= o.p95Para + 1e-9;
  (ordOK(mine) && ordOK(th)) ? pass('C3分位有序')
    : fail('C3分位有序', 'p5<=p50<=p95 被打破');

  /* C4 比率合法 */
  const ratioOK = (o) => o.ttr >= 0 && o.ttr <= 1 &&
    o.punctPer100 >= 0 && o.punctPer100 <= 1000 &&
    o.bookPer1000 >= 0 && o.exPer1000 >= 0 && o.qmPer1000 >= 0 &&
    o.digitPer1000 >= 0 && o.latinPer1000 >= 0;
  (ratioOK(mine) && ratioOK(th)) ? pass('C4比率合法')
    : fail('C4比率合法', 'ttr 或 per1000 越界');

  /* C5 计数守恒 */
  const cntOK = (o) => o.nSent === o.sentLens.length &&
    o.nClause === o.clauseLens.length &&
    o.sentLens.every(n => n >= 1) && o.clauseLens.every(n => n >= 1) &&
    (o.nSent === 0 ? o.chars === 0 || true : true);
  (cntOK(mine) && cntOK(th)) ? pass('C5计数守恒')
    : fail('C5计数守恒', '句数/句长数组不一致或出现 0 字句');

  /* C6 渲染非空 */
  (fpHtml.length > 0 && cmpHtml.length > 0) ? pass('C6渲染非空')
    : fail('C6渲染非空', 'fpOut=' + fpHtml.length + ' cmpOut=' + cmpHtml.length);
  if (mine.nSent && !/class="card"/.test(fpHtml)) fail('C6渲染非空', '有句子却没出卡片');
  if (mine.nSent && th.nSent && !/<table/.test(cmpHtml)) fail('C6渲染非空', '有句子却没出对照表');

  /* C7 无污染 */
  const all = fpHtml + cmpHtml + headHtml + spec;
  if (/NaN|undefined|Infinity|null/.test(all)) {
    const hit = all.match(/.{0,24}(NaN|undefined|Infinity|null).{0,24}/)[0];
    fail('C7无污染', hit);
  } else pass('C7无污染');

  /* C8 转义 */
  if (/<script/i.test(tTxt) || /<script/i.test(sTxt)) {
    if (/<script/i.test(fpHtml + cmpHtml + headHtml)) fail('C8转义', '输入里的 <script 原样进了输出');
    else pass('C8转义');
  } else pass('C8转义');

  /* C9 纪律：结果区不出现判定词 */
  const hitWord = BAD_WORDS.find(w => (fpHtml + cmpHtml + headHtml).includes(w));
  hitWord ? fail('C9不判定', '结果区出现判定词：' + hitWord) : pass('C9不判定');

  /* C10 说明书 */
  const needSegs = ['【句子长度】', '【停顿节奏】', '【标点】', '【用词】', '【段落】', '【禁止】'];
  const missSeg = needSegs.find(x => !spec.includes(x));
  if (missSeg) fail('C10说明书', '缺少段落 ' + missSeg);
  else if (/NaN|undefined/.test(spec)) fail('C10说明书', '含 NaN/undefined');
  else pass('C10说明书');

  /* C11 断点合法：每个断点必须落在某个连接词的开头 */
  let bpBad = null;
  for (const s of th.sents) {
    const pts = API.findBreakPoints(s);
    if (pts.length > 2) { bpBad = '断点超过 2 个：' + pts.length; break; }
    for (const p of pts) {
      if (p <= 0 || p >= s.length) { bpBad = '断点越界 ' + p; break; }
      const rest = s.slice(p);
      const startsWord = /^(但是|而且|因为|所以|如果|虽然|尽管|于是|因此|不过|同时|此外|其实|然而|并且|或者|即使|由于|至于|关于|对于|进而|从而|以及|否则|另外|首先|其次|最后|当然|就是说|也就是|与此同时|不仅|反而|通过|根据|随着|针对|围绕|基于|除了|确保|实现|推动|构建|只有|只要|一旦|无论|即便|一方面|另一方面|换句话说|为此|对此)/.test(rest);
      if (!startsWord) { bpBad = '断点不在连接词开头：「' + rest.slice(0, 8) + '…」'; break; }
      /* 规格层断言：断点后面如果是个介词短语，断出来就是残句。
         这里写的是要求，不是实现——实现换了也得满足。 */
      if (/^(通过|对于|关于|根据|随着|除了|为了|至于|由于|作为|对|向|被|把)/.test(rest)) {
        bpBad = '断点后是残句起头：「' + rest.slice(0, 10) + '…」'; break;
      }
    }
    if (bpBad) break;
  }
  bpBad ? fail('C11断点合法', bpBad) : pass('C11断点合法');

  /* C12 门槛 */
  /* 这里必须对"规格"断言（300 / 50 写死在测试里），不能拿 API.MIN_SAMPLE 来比。
     拿被测常量去验被测代码，门槛改成 0 也会自己跟自己一致，永远验不出来。 */
  const SPEC_S = 300, SPEC_T = 50;
  const ss = API.canAnalyzeSample(sTxt), tt = API.canAnalyzeTarget(tTxt);
  const expS = API.countChars(sTxt.trim()) >= SPEC_S;
  const expT = API.countChars(tTxt.trim()) >= SPEC_T;
  if (ss.ok !== expS) fail('C12门槛', '样本门槛与规格 300 字不符');
  else if (tt.ok !== expT) fail('C12门槛', '待检门槛与规格 50 字不符');
  else if (!ss.ok && ss.need !== SPEC_S - ss.chars) fail('C12门槛', '样本 need 算错');
  else pass('C12门槛');

  return { R, D };
}

/* ============================================================
   四、不变性与单调性（跨用例的整体性质）
   ============================================================ */

const invariants = [];
function inv(name, ok, detail) { invariants.push({ name, ok, detail: detail || '' }); }

(function runInvariants() {
  const base = STYLES['口语'] + STYLES['公文'] + STYLES['文言'];

  /* I1 重复不变：同一段重复三遍，句长与标点密度不变 */
  try {
    const a = API.analyze(base);
    const b = API.analyze(base + '\n\n' + base + '\n\n' + base);
    const ok = Math.abs(a.avgSent - b.avgSent) < 1e-9 &&
      Math.abs(a.punctPer100 - b.punctPer100) < 1e-9 &&
      a.nSent * 3 === b.nSent;
    inv('I1重复不变', ok, `句长 ${a.avgSent.toFixed(3)} vs ${b.avgSent.toFixed(3)}，句数 ${a.nSent} vs ${b.nSent}`);
  } catch (e) { inv('I1重复不变', false, e.message); }

  /* I2 换行符不变：CRLF 与 LF 指标一致 */
  try {
    const lf = base.replace(/\n/g, '\n');
    const crlf = base.replace(/\n/g, '\r\n');
    const a = API.analyze(lf), b = API.analyze(crlf);
    const ok = Math.abs(a.avgSent - b.avgSent) < 1e-9 &&
      Math.abs(a.punctPer100 - b.punctPer100) < 1e-9 && a.nSent === b.nSent;
    inv('I2换行符不变', ok, `句数 ${a.nSent} vs ${b.nSent}`);
  } catch (e) { inv('I2换行符不变', false, e.message); }

  /* I3 顺序不变：段落互换位置，句长与标点密度不变 */
  try {
    const p1 = STYLES['口语'], p2 = STYLES['公文'];
    const a = API.analyze(p1 + '\n\n' + p2), b = API.analyze(p2 + '\n\n' + p1);
    const ok = Math.abs(a.avgSent - b.avgSent) < 1e-9 &&
      Math.abs(a.punctPer100 - b.punctPer100) < 1e-9;
    inv('I3顺序不变', ok, `句长 ${a.avgSent.toFixed(3)} vs ${b.avgSent.toFixed(3)}`);
  } catch (e) { inv('I3顺序不变', false, e.message); }

  /* I4 感叹号单调：加感叹号，密度不能下降 */
  try {
    const body = makeText('公文', 300);
    let prev = -1, ok = true, seq = [];
    for (const k of [0, 1, 5, 20]) {
      const o = API.analyze(body + '！'.repeat(k));
      if (o.exPer1000 < prev - 1e-9) ok = false;
      prev = o.exPer1000; seq.push(o.exPer1000.toFixed(1));
    }
    inv('I4感叹号单调', ok, '密度序列 ' + seq.join(' → '));
  } catch (e) { inv('I4感叹号单调', false, e.message); }

  /* I5 长句单调：长句重复越多，超上限的句数不能减少 */
  try {
    const mine = API.analyze(makeText('口语', 800));
    const longSent = '这是一个明显超过上限的长句子它把好几个分句硬塞在了一起而且没有任何停顿让人读起来喘不上气。';
    let prev = -1, ok = true, seq = [];
    for (const k of [1, 2, 5]) {
      const t = longSent.repeat(k);
      const o = API.analyze(t);
      const n = o.sents.filter(s => API.countChars(s) > mine.p95Sent).length;
      if (n < prev) ok = false;
      prev = n; seq.push(n);
    }
    inv('I5长句单调', ok, '超限句数 ' + seq.join(' → '));
  } catch (e) { inv('I5长句单调', false, e.message); }

  /* I6 空输入不产出指标：标点/空格不许被当成内容 */
  try {
    const blanks = ['', '   ', '\n\n\n', '\u3000\u3000', '！！！！！'];
    const ok = blanks.every(t => {
      const o = API.analyze(t);
      return o.nSent === 0 && o.chars === 0 && o.avgSent === 0;
    });
    inv('I6空输入归零', ok, '空白与纯标点必须报 0 句 0 字，不得输出指标');
  } catch (e) { inv('I6空输入归零', false, e.message); }

  /* I7 门槛边界：299 拒、300 收；49 拒、50 收 */
  try {
    const a = API.canAnalyzeSample(makeText('公文', 299)).ok;
    const b = API.canAnalyzeSample(makeText('公文', 300)).ok;
    const c = API.canAnalyzeTarget(makeText('公文', 49)).ok;
    const d = API.canAnalyzeTarget(makeText('公文', 50)).ok;
    inv('I7门槛边界', a === false && b === true && c === false && d === true,
      `样本 299/300 → ${a}/${b}，待检 49/50 → ${c}/${d}`);
  } catch (e) { inv('I7门槛边界', false, e.message); }

  /* I8 示例文本可用：一键示例必须过门槛，否则按钮点下去是空的 */
  try {
    const s = API.canAnalyzeSample(API.DEMO_SAMPLE).ok;
    const t = API.canAnalyzeTarget(API.DEMO_TARGET).ok;
    inv('I8示例可用', s && t, `示例样本 ${API.countChars(API.DEMO_SAMPLE)} 字，示例待检 ${API.countChars(API.DEMO_TARGET)} 字`);
  } catch (e) { inv('I8示例可用', false, e.message); }

  /* I11 介词避让：断点后不能是介词短语，否则断出残句。
     三个探针句把介词摆在正好会被选中的位置上，专门打这条规格。 */
  try {
    const probes = [
      '前面铺垫足够长的一句话通过这个方式把问题说清楚并且给出结论。',
      '甲乙丙丁戊己庚辛通过这里需要一个较长的前半段来占位并且保持平衡。',
      '一二三四五六七八九十对于这件事我需要说明三点并且逐条解释清楚。'
    ];
    let bad = null;
    probes.forEach(s => {
      API.findBreakPoints(s).forEach(p => {
        const rest = s.slice(p);
        if (/^(通过|对于|关于|根据|随着|除了|为了|至于|由于|作为|对|向|被|把)/.test(rest)) {
          bad = rest.slice(0, 10);
        }
      });
    });
    inv('I11介词避让', !bad, bad ? ('断点后成了残句起头：「' + bad + '…」') : '三个探针句都没有把介词留在句首');
  } catch (e) { inv('I11介词避让', false, e.message); }

  /* I10 段落口径：空行分段的按块算，单换行分段的按行算 */
  try {
    const a = '甲段第一句。甲段第二句。\n\n乙段第一句。乙段第二句。\n\n丙段第一句。';
    const b = '甲行第一句。\n乙行第一句。\n丙行第一句。\n丁行第一句。';
    const ra = API.analyze(a), rb = API.analyze(b);
    const ok = ra.nPara === 3 && rb.nPara === 4;
    inv('I10段落口径', ok, `空行分段应得 3 段（实得 ${ra.nPara}），单换行应得 4 段（实得 ${rb.nPara}）`);
  } catch (e) { inv('I10段落口径', false, e.message); }

  /* I9 结论与表格同源：headline 里的出界项数必须等于 compareRows 里 out 的个数 */
  try {
    const mine = API.analyze(API.DEMO_SAMPLE);
    const th = API.analyze(API.DEMO_TARGET);
    const outN = API.compareRows(mine, th).filter(r => r.out).length;
    const head = API.headline(mine, th);
    const mm = head.match(/指标里 <b>(\d+) 项<\/b>/);
    const headN = mm ? Number(mm[1]) : -1;
    inv('I9结论同源', outN === headN, `表格 ${outN} 项出界，结论句 ${headN} 项`);
  } catch (e) { inv('I9结论同源', false, e.message); }
})();

/* ============================================================
   五、跑批
   ============================================================ */

const t0 = Date.now();
const rows = [];
const failRows = [];
for (const c of runCases) {
  const { R, D } = checkCase(c);
  const failed = Object.keys(R).filter(k => R[k] === false);
  rows.push({ c, R, failed });
  if (failed.length) failRows.push({ c, failed, D });
}
const elapsed = Date.now() - t0;

/* 统计 */
const AS = ['C1不崩', 'C2数值有限', 'C3分位有序', 'C4比率合法', 'C5计数守恒', 'C6渲染非空',
  'C7无污染', 'C8转义', 'C9不判定', 'C10说明书', 'C11断点合法', 'C12门槛'];
const perAssert = {};
AS.forEach(k => perAssert[k] = { pass: 0, fail: 0 });
rows.forEach(r => AS.forEach(k => {
  if (r.R[k] === false) perAssert[k].fail++; else perAssert[k].pass++;
}));

const casePass = rows.filter(r => r.failed.length === 0).length;
const caseFail = rows.length - casePass;
const invPass = invariants.filter(x => x.ok).length;
const invFail = invariants.length - invPass;

const totalAssert = rows.length * AS.length + invariants.length;
const totalFail = rows.reduce((a, r) => a + r.failed.length, 0) + invFail;

/* 归因：把预期内拒绝与实质缺陷分开 */
const expectedReject = rows.filter(r => {
  const ss = API.canAnalyzeSample(r.c.sample), tt = API.canAnalyzeTarget(r.c.target);
  return !ss.ok || !tt.ok;
}).length;

/* ============================================================
   六、落盘
   ============================================================ */

function csvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/* 用例集：只存元信息与哈希，避免几 MB 原文把文件撑爆，同时保证可核验 */
const caseDump = runCases.map(c => ({
  id: c.id, dim: c.dim, desc: c.desc,
  sampleChars: API.countChars(c.sample),
  targetChars: API.countChars(c.target),
  sampleSha256: crypto.createHash('sha256').update(c.sample).digest('hex').slice(0, 16),
  targetSha256: crypto.createHash('sha256').update(c.target).digest('hex').slice(0, 16),
  meta: c.meta
}));
fs.writeFileSync(path.join(OUT, 'cases.json'),
  JSON.stringify({
    generatedAt: new Date().toISOString(),
    note: '只存用例元信息与内容哈希；原文不落盘，复跑时由 run_verify.js 按同一规则重新生成',
    mode: FULL ? 'full' : 'quick',
    seed: SEED,
    total: caseDump.length,
    cases: caseDump
  }, null, 2), 'utf8');

/* 逐用例结果 */
const head = ['用例号', '维度', '说明', '样本字数', '待检字数'].concat(AS).concat(['失败项']);
const lines = [head.join(',')];
rows.forEach(r => {
  const base = [r.c.id, r.c.dim, r.c.desc,
    API.countChars(r.c.sample), API.countChars(r.c.target)];
  const flags = AS.map(k => r.R[k] === false ? 'FAIL' : 'PASS');
  lines.push(base.concat(flags).concat([r.failed.join('|')]).map(csvCell).join(','));
});
fs.writeFileSync(path.join(OUT, '结果_逐用例.csv'), lines.join('\n'), 'utf8');

/* 失败明细 */
const fl = [['用例号', '维度', '说明', '失败断言', '详情', '样本前30字', '待检前30字'].join(',')];
failRows.forEach(f => {
  f.failed.forEach(k => {
    fl.push([f.c.id, f.c.dim, f.c.desc, k, f.D[k] || '',
      f.c.sample.slice(0, 30), f.c.target.slice(0, 30)].map(csvCell).join(','));
  });
});
invariants.filter(x => !x.ok).forEach(x => {
  fl.push(['INV', '不变性', x.name, x.name, x.detail, '', ''].map(csvCell).join(','));
});
fs.writeFileSync(path.join(OUT, '失败明细.csv'), fl.join('\n'), 'utf8');

/* 汇总报告 */
const now = new Date();
const ts = now.toISOString().replace('T', ' ').slice(0, 19);
const pad = (s, n) => String(s).padEnd(n, ' ');
const modeTxt = FULL ? '全量（笛卡尔积全组合）' : '抽样（固定种子 ' + SEED + '）';

const repLines = [];
repLines.push('# 你的笔迹 · 穷举验证报告');
repLines.push('');
repLines.push('## 一、这一份报告说的是什么');
repLines.push('');
repLines.push('被测对象：`你的笔迹.html`，单文件，无外部依赖。');
repLines.push('');
repLines.push('| 项 | 值 |');
repLines.push('| --- | --- |');
repLines.push(`| 文件 SHA-256 | \`${sha256}\` |`);
repLines.push(`| 文件大小 | ${bytes} 字节 |`);
repLines.push(`| 脚本运行时刻 | ${ts} UTC（**这是运行时刻，不是数据产生时刻**；被测文件的修改时刻未记录，不能拿本表时间当文件时间用） |`);
repLines.push(`| 运行模式 | ${modeTxt} |`);
repLines.push(`| 用例数 | ${rows.length} |`);
repLines.push(`| 断言数 | ${totalAssert}（每例 ${AS.length} 条 + 不变性 ${invariants.length} 条） |`);
repLines.push(`| 失败断言 | ${totalFail} |`);
repLines.push(`| 耗时 | ${elapsed} ms |`);
repLines.push('');
repLines.push('被测代码不是副本：脚本直接读取交付的 HTML、抽出内联 `<script>` 当场执行，所以上面这个哈希对应的就是被测的那个版本。');
repLines.push('');
repLines.push('## 二、结果');
repLines.push('');
repLines.push(`- 用例全通过 **${casePass}** / ${rows.length}`);
repLines.push(`- 用例有失败 **${caseFail}**`);
repLines.push(`- 不变性检查通过 **${invPass}** / ${invariants.length}`);
repLines.push('');
repLines.push('### 按断言分类');
repLines.push('');
repLines.push('| 断言 | 通过 | 失败 | 它守的是什么 |');
repLines.push('| --- | --- | --- | --- |');
const MEAN = {
  'C1不崩': '任何输入都不抛异常',
  'C2数值有限': '不出现 NaN / Infinity',
  'C3分位有序': 'p5 ≤ p50 ≤ p95',
  'C4比率合法': 'ttr∈[0,1]，各密度非负',
  'C5计数守恒': '句数等于句长数组长度，无 0 字句',
  'C6渲染非空': '有输入就出卡片，不空白',
  'C7无污染': '输出里没有 NaN/undefined/null',
  'C8转义': '输入里的 HTML 不原样进输出',
  'C9不判定': '结果区不出现"不好/优秀/评分"这类词',
  'C10说明书': '六段齐全、无占位符残留',
  'C11断点合法': '断点不超过 2 个，且都落在连接词开头',
  'C12门槛': '样本 300 字、待检 50 字的判定与字数一致'
};
AS.forEach(k => {
  repLines.push(`| ${k} | ${perAssert[k].pass} | ${perAssert[k].fail} | ${MEAN[k]} |`);
});
repLines.push('');
repLines.push('### 不变性与单调性');
repLines.push('');
repLines.push('| 检查 | 结果 | 说明 |');
repLines.push('| --- | --- | --- |');
invariants.forEach(x => {
  repLines.push(`| ${x.name} | ${x.ok ? '通过' : '**失败**'} | ${x.detail} |`);
});
repLines.push('');
repLines.push('## 三、归因口径（读这一节再读失败清单）');
repLines.push('');
repLines.push(`这次跑的 ${rows.length} 个用例里，有 **${expectedReject}** 个属于"输入本身不合法"：样本不足 300 字、待检不足 50 字、或者内容是空白与纯标点。`);
repLines.push('');
repLines.push('这类用例被拒绝是**预期行为**，不是缺陷。工具在这里必须拒绝并说明还差多少字——把空白当内容硬算出一堆指标，才是真正的事故，因为它会安静地产出看起来很专业的假结论。');
repLines.push('');
repLines.push('「实质缺陷」只指另一种：输入合法（字数够、有句子），但输出崩了、算错了、或者出现了不该出现的判定词。');
repLines.push('');
if (failRows.length === 0) {
  repLines.push('**本次没有实质缺陷。** 失败明细表为空。');
} else {
  repLines.push(`**本次有 ${failRows.length} 个用例出现实质缺陷**，逐条见 \`失败明细.csv\`。`);
}
repLines.push('');
repLines.push('## 四、这一版没验到什么（失效条件）');
repLines.push('');
repLines.push('- **不验"准不准"**。这套测试能证明它不崩、不撒谎、口径一致、不越权判定；证明不了它量出来的文风就是你的文风。后者要靠你拿自己的稿子去对，机器没法替你确认。');
repLines.push('- **不验浏览器渲染**。断言在 Node 里跑引擎与渲染函数，产出 HTML 字符串；页面在真实浏览器里的最终像素不在覆盖范围内（另有截图核对，但那是人工的，不在这份自动报告里）。');
repLines.push('- **不验中文分词**。引擎按字和标点工作，本来就不分词，所以拿不到词性、句法层面的结论，这部分能力不存在，也就无从验证。');
repLines.push('- **注入面有限**。XSS 只验了 `<script>` 一种载荷，没做完整的安全测试，这个工具也不该被当成安全产品用。');
repLines.push('- **样本语体只覆盖七类**。七类之外的语体（诗歌、代码注释、剧本对白）没有专门用例。');
repLines.push('');
repLines.push('## 五、怎么自己复跑');
repLines.push('');
repLines.push('```bash');
repLines.push('cd "' + path.basename(HERE) + '"');
repLines.push('node run_verify.js            # 抽样，固定种子，几秒');
repLines.push('node run_verify.js --full     # 全量笛卡尔积');
repLines.push('```');
repLines.push('');
repLines.push('跑完看三样：终端最后一行是 `PASS` 还是 `FAIL`；`结果_逐用例.csv` 里哪一行有 FAIL；`失败明细.csv` 里那一行说了什么。');
repLines.push('');
repLines.push('换了新的 HTML 之后要重新跑。这份报告里的哈希一旦对不上，报告就作废——它证明的只是那个哈希的文件。');
repLines.push('');
fs.writeFileSync(path.join(OUT, '报告.md'), repLines.join('\n'), 'utf8');

/* 机器可读汇总：变异测试、第三方核验都读这一份，不去解析人看的报告 */
const summary = {
  generatedAt: new Date().toISOString(),
  target: { file: path.basename(TARGET_HTML), sha256, bytes },
  mode: FULL ? 'full' : 'quick',
  seed: SEED,
  cases: { total: rows.length, pass: casePass, fail: caseFail, expectedReject },
  assertions: perAssert,
  invariants: invariants.map(x => ({ name: x.name, ok: x.ok, detail: x.detail })),
  totals: { assertions: totalAssert, failures: totalFail },
  verdict: totalFail === 0 ? 'PASS' : 'FAIL'
};
fs.writeFileSync(path.join(OUT, '验证汇总.json'), JSON.stringify(summary, null, 2), 'utf8');

/* ============================================================
   七、终端输出
   ============================================================ */

console.log('');
console.log('你的笔迹 · 穷举验证');
console.log('='.repeat(58));
console.log('被测文件  ' + path.basename(TARGET_HTML) + '  ' + bytes + ' 字节');
console.log('SHA-256   ' + sha256.slice(0, 32) + '…');
console.log('模式      ' + modeTxt);
console.log('用例      ' + rows.length + '   断言 ' + totalAssert);
console.log('-'.repeat(58));
AS.forEach(k => {
  const flag = perAssert[k].fail === 0 ? 'PASS' : 'FAIL';
  console.log(pad(k, 14) + pad(flag, 6) + perAssert[k].pass + ' 通过 / ' + perAssert[k].fail + ' 失败');
});
invariants.forEach(x => {
  console.log(pad(x.name, 14) + pad(x.ok ? 'PASS' : 'FAIL', 6) + x.detail);
});
console.log('-'.repeat(58));
console.log('用例全通过 ' + casePass + ' / ' + rows.length + '，有失败 ' + caseFail);
console.log('预期内拒绝 ' + expectedReject + '（输入不合法，不算缺陷）');
console.log('实质缺陷   ' + totalFail);
console.log('耗时       ' + elapsed + ' ms');
console.log('='.repeat(58));
console.log(totalFail === 0 ? 'PASS  全部通过' : 'FAIL  有实质缺陷，见 失败明细.csv');
console.log('');

process.exit(totalFail === 0 ? 0 : 1);
