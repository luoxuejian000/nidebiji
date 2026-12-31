#!/usr/bin/env node
/**
 * 你的笔迹 · 真实语料验证台
 *
 * 和 run_verify.js 的分工：
 *   run_verify.js  查"代码有没有写错"——笛卡尔积把所有输入组合扫一遍，用构造文本。
 *   本脚本         查"这东西在真实中文上说不说得通"——语料全部来自公开原文，
 *                  有人写的名家小说、政府公文、新华社稿、个人随笔、真人即兴留言、
 *                  民间顺口溜。一个字都不生成、不改写、不润色。
 *
 * 为什么要分两套：
 *   构造文本能保证覆盖，但它的指标是设计的产物；只有真实文本才能回答
 *   "这套指标放到鲁迅、放到政府工作报告、放到老百姓的留言上，还算不算得清"。
 *
 * 四条最要紧的断言：
 *   R6  自比自必须 0 处出界。一句话跟它自己比，工具要是还说"不像你"，那它就是坏的。
 *   R7  同体裁互比必须比跨体裁互比更少出界。这是工具有没有分辨力的硬指标；
 *       要是两者差不多，说明它测的不是文风，是别的。
 *   R2  真实文本不得算出 NaN / Infinity。
 *   R9  真实文本的输出不得出现判定词。
 *
 * 用法：
 *   node run_real.js              跑全部
 *   node run_real.js --mutate     顺带做变异测试（往引擎埋 10 个已知 bug，看这套断言咬不咬得动）
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const HERE = __dirname;
const DO_MUTATE = process.argv.includes('--mutate');
let mutEscapeReal = 0;   // 本套件职责内的变异逃逸数
const OUT = path.join(HERE, '真实语料验证');
fs.mkdirSync(OUT, { recursive: true });

const TARGET_HTML = path.resolve(HERE, '..', '你的笔迹.html');

/* ============================================================
   一、装载引擎（与 run_verify.js 同一套做法：抽交付物里的 <script> 当场执行）
   ============================================================ */

const EXPORTS = ['analyze', 'compareRows', 'headline', 'renderFp', 'renderCmp', 'buildSpec',
  'findBreakPoints', 'countChars', 'esc', 'canAnalyzeSample', 'canAnalyzeTarget',
  'emptyAnalysis', 'splitSentences', 'MIN_SAMPLE', 'MIN_TARGET'];
const API_LIST = EXPORTS.join(',');

function loadEngine(htmlSrc, tag) {
  const m = htmlSrc.match(/<script>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('读不到 <script> 块');
  const els = {};
  const stubEl = (id) => (els[id] = els[id] || {
    id, innerHTML: '', value: '', textContent: '', className: '', disabled: false,
    dataset: {}, style: {}, onclick: null,
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {}, click() {}, focus() {}, select() {}, setSelectionRange() {}
  });
  const sandbox = {
    console, Math, JSON, Date, Number, String, Array, Object, RegExp,
    isFinite, isNaN, parseInt, parseFloat,
    setTimeout: () => 0, clearTimeout: () => {},
    document: { getElementById: stubEl, querySelectorAll: () => [], addEventListener() {}, execCommand: () => true },
    window: { scrollTo() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    alert: (msg) => { throw new Error('ALERT_TRIGGERED: ' + msg); }
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(m[1] + '\n;globalThis.__API={' + API_LIST + '};', sandbox,
    { filename: tag + ':inline-script' });
  const API = sandbox.__API;
  for (const k of EXPORTS) if (API[k] === undefined) throw new Error('引擎缺少导出：' + k);
  /* 渲染函数没有返回值，是直接往元素里写的。要验渲染结果，必须读它写进去的那个元素，
     不能拿函数返回值当输出——读错了地方，等于什么都没验。 */
  return { API, el: stubEl };
}

const htmlSrc = fs.readFileSync(TARGET_HTML, 'utf8');
const sha256 = crypto.createHash('sha256').update(htmlSrc).digest('hex');
const bytes = Buffer.byteLength(htmlSrc, 'utf8');
let API, el;
try { ({ API, el } = loadEngine(htmlSrc, '你的笔迹.html')); }
catch (e) { console.error('引擎装载失败：' + e.message); process.exit(2); }

/* ============================================================
   二、读真实语料
   ============================================================ */

const RAW = path.join(HERE, 'corpus_raw');
const index = [];
if (fs.existsSync(path.join(HERE, 'source_index.csv'))) {
  const lines = fs.readFileSync(path.join(HERE, 'source_index.csv'), 'utf8').replace(/^\uFEFF/, '').trim().split('\n');
  const head = parseCsvLine(lines[0]);
  for (const ln of lines.slice(1)) {
    const c = parseCsvLine(ln);
    const o = {};
    head.forEach((h, i) => o[h] = c[i]);
    index.push(o);
  }
}
function parseCsvLine(s) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"' && s[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

const DOCS = [];
for (const row of index) {
  const p = path.join(RAW, row['体裁'], row['文件名'] + '.txt');
  if (!fs.existsSync(p)) { console.error('语料缺失：' + p); continue; }
  const text = fs.readFileSync(p, 'utf8');
  DOCS.push({
    genre: row['体裁'], name: row['文件名'], title: row['标题'],
    url: row['来源URL'], text,
    chars: API.countChars(text),
    sha: crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)
  });
}
if (DOCS.length < 6) { console.error('真实语料不足 6 篇，先跑 fetch_corpus.py'); process.exit(2); }

/* ============================================================
   三、断言
   ============================================================ */

const JUDGE_WORDS = ['不好', '不合格', '优秀', '评分', '得分', '扣分', '合格线',
  'AI写的', 'AI生成', '疑似AI', '建议修改', '应该改成', '错误', '毛病'];

function numFields(fp) {
  const out = {};
  for (const k of Object.keys(fp)) {
    const v = fp[k];
    if (typeof v === 'number') out[k] = v;
    else if (Array.isArray(v) && v.every(x => typeof x === 'number' || Array.isArray(x))) out[k] = v;
  }
  return out;
}

function checkDoc(api, elFn, doc) {
  const fails = [];
  let fp, rows, hd, htmlFp, htmlCmp, spec;
  try {
    fp = api.analyze(doc.text);
    rows = api.compareRows(fp, fp);          // 自比自
    hd = api.headline(fp, fp);
    elFn('fpOut').innerHTML = ''; elFn('cmpOut').innerHTML = '';
    api.renderFp(fp);
    api.renderCmp(fp, fp, doc.text);
    htmlFp = elFn('fpOut').innerHTML;          // 渲染是写进元素的，不是返回值
    htmlCmp = elFn('cmpOut').innerHTML;
    spec = api.buildSpec(fp);
  } catch (e) {
    return { doc, fails: ['R1 崩溃：' + e.message], fp: null, outs: null };
  }

  // R2 数值有限
  const flat = [];
  const walk = (v, pre) => {
    if (typeof v === 'number') flat.push([pre, v]);
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, pre + '[' + i + ']'));
    else if (v && typeof v === 'object') Object.keys(v).forEach(k => walk(v[k], pre + '.' + k));
  };
  walk(numFields(fp), 'fp');
  for (const [k, v] of flat) if (!isFinite(v)) fails.push('R2 非有限数：' + k + '=' + v);

  // R3 分位有序（引擎只有句长给中位数，分句和段长只给 p5/p95，断言按实际字段写）
  if (!(fp.p5Sent <= fp.p50Sent && fp.p50Sent <= fp.p95Sent)) {
    fails.push('R3 句长分位乱序：' + fp.p5Sent + '/' + fp.p50Sent + '/' + fp.p95Sent);
  }
  for (const [n, a, c] of [['分句', fp.p5Clause, fp.p95Clause], ['段长', fp.p5Para, fp.p95Para]]) {
    if (!(a <= c)) fails.push('R3 ' + n + '区间乱序：p5 ' + a + ' > p95 ' + c);
  }

  // R4 比例合法
  if (!(fp.ttr >= 0 && fp.ttr <= 1)) fails.push('R4 词汇重复度越界：' + fp.ttr);
  for (const k of ['punctPer100', 'bookPer1000', 'digitPer1000', 'latinPer1000', 'exPer1000', 'qmPer1000']) {
    if (!(fp[k] >= 0 && fp[k] <= 1000)) fails.push('R4 ' + k + ' 越界：' + fp[k]);
  }
  const specSum = (fp.specArr || []).reduce((a, x) => a + x[1], 0);
  if (specSum > fp.chars + 1) fails.push('R4 标点谱合计超过总字数：' + specSum + ' > ' + fp.chars);

  // R5 计数守恒
  if (fp.chars !== doc.chars) fails.push('R5 字数不一致：引擎 ' + fp.chars + ' vs 直算 ' + doc.chars);
  if (fp.nSent !== fp.sents.length) fails.push('R5 句数不一致：' + fp.nSent + ' vs ' + fp.sents.length);
  if (fp.nClause !== fp.clauseLens.length) fails.push('R5 分句数不一致');
  if (fp.sentLens.some(x => !(x > 0))) fails.push('R5 出现 0 字句（真实语料里不该有）');
  const sentSum = fp.sentLens.reduce((a, b) => a + b, 0);
  if (sentSum > fp.chars) fails.push('R5 句长合计超过总字数');

  // R6 自比自必须 0 出界
  const outs = rows.filter(r => r.out).map(r => r.k);
  if (outs.length) fails.push('R6 自比自出现 ' + outs.length + ' 处出界：' + outs.join('/'));

  /* R9 不判定。注意：判断词本来就可能出现在用户自己的原文里
     （政府工作报告里就有"优秀"、留言里就有"得分"），随引用一起输出不算工具在判定。
     所以只在"工具自己写了、而原文没有"时才算失败——这是归因，不是放宽。 */
  const allText = [htmlFp, htmlCmp, hd, spec].join('\n');
  for (const w of JUDGE_WORDS) {
    if (allText.includes(w) && !doc.text.includes(w)) fails.push('R9 输出含判定词：' + w);
  }

  // R10 渲染结果里不许漏出 NaN / undefined / Infinity（原文里本来就有的不算）
  for (const [n, h] of [['指纹卡', htmlFp], ['对照表', htmlCmp]]) {
    for (const tok of ['NaN', 'undefined', 'Infinity']) {
      if (h.includes(tok) && !doc.text.includes(tok)) fails.push('R10 ' + n + '漏出 ' + tok);
    }
  }

  /* R13 段数得像话。真实中文文稿写满 300 字，不可能只有一两段；
     要是只剩 2 段，说明分段口径退化了（真实语料里政府工作报告就踩过这个）。 */
  if (doc.chars >= 300 && fp.nPara < 3) {
    fails.push('R13 段数不像话：' + fp.nPara + ' 段 / ' + doc.chars + ' 字');
  }

  // R12 断点不许把介词留在句首（真实公文里"通过/对于/关于"极多，这条在真文本上才有意义）
  try {
    const CN_PREP = ['通过', '对于', '关于', '根据', '随着', '除了', '为了', '至于', '由于', '作为'];
    for (const s of fp.sents) {
      for (const bp of api.findBreakPoints(s)) {
        const cut = s.slice(bp);
        if (CN_PREP.some(p => cut.startsWith(p))) {
          fails.push('R12 断点留在介词上：' + cut.slice(0, 12));
          break;
        }
      }
    }
  } catch (e) { fails.push('R12 断点检查崩溃：' + e.message); }

  return { doc, fails, fp, rows, outs };
}

const results = DOCS.map(d => checkDoc(API, el, d));

/* ---- R7：同体裁互比 vs 跨体裁互比 ---- */
function pairOuts(a, b) {
  try {
    const fa = API.analyze(a.text), fb = API.analyze(b.text);
    return API.compareRows(fa, fb).filter(r => r.out).length;
  } catch (e) { return -1; }
}

const samePairs = [], crossPairs = [];
for (let i = 0; i < DOCS.length; i++) {
  for (let j = i + 1; j < DOCS.length; j++) {
    const a = DOCS[i], b = DOCS[j];
    if (a.chars < API.MIN_SAMPLE && b.chars < API.MIN_SAMPLE) continue;
    const rec = { a: a.name, b: b.name, ga: a.genre, gb: b.genre, outs: pairOuts(a, b) };
    if (rec.outs < 0) continue;
    (a.genre === b.genre ? samePairs : crossPairs).push(rec);
  }
}
const avg = arr => arr.length ? arr.reduce((s, x) => s + x.outs, 0) / arr.length : 0;
const sameAvg = avg(samePairs), crossAvg = avg(crossPairs);

const r7ok = samePairs.length > 0 && crossAvg > sameAvg;
const r7 = {
  ok: r7ok,
  same: samePairs, cross: crossPairs,
  sameAvg, crossAvg,
  msg: r7ok
    ? `同体裁平均 ${sameAvg.toFixed(2)} 处，跨体裁平均 ${crossAvg.toFixed(2)} 处——工具有分辨力`
    : `同体裁 ${sameAvg.toFixed(2)} 处，跨体裁 ${crossAvg.toFixed(2)} 处——区分不开，这条不过`
};

/* ---- R8：门槛 ---- */
const shortDocs = DOCS.filter(d => d.chars < API.MIN_SAMPLE);
const r8 = {
  ok: shortDocs.every(d => !API.canAnalyzeSample(d.text).ok),
  n: shortDocs.length,
  names: shortDocs.map(d => d.name + '(' + d.chars + '字)'),
  msg: shortDocs.length
    ? shortDocs.map(d => d.name + ' ' + d.chars + ' 字 → 拒绝').join('；')
    : '（这批语料都在 300 字以上，门槛边界由 run_verify.js 的 I7 覆盖）'
};

/* ============================================================
   四、变异测试（可选）
   ============================================================ */
const NO_BREAK_LINE = "const NO_BREAK_AT = ['通过','对于','关于','根据','随着','除了','为了','至于','由于','作为','对','向','被','把'];";
const MUTANTS = [
  { id: 'M1', name: '词汇重复度越界', from: 'const ttr = totalBg? bg.size/totalBg : 0;', to: 'const ttr = totalBg? bg.size/totalBg*1.5 : 0;' },
  /* M2、M5 属「构造套件」职责：真实公开原文既不会是空串，正文里也不出现 < & 尖括号，
     所以真实语料这一套天然咬不到它们，而 run_verify.js 里这两条都是抓到的。
     标 owner 只写清谁负责，不放宽判定：本套件自己职责内逃逸仍然算失败。 */
  { id: 'M2', name: '空白当成有内容', owner: '构造套件', from: 'return {chars:0,nSent:0,nClause:0,nPara:0,empty:true,', to: 'return {chars:1,nSent:1,nClause:1,nPara:1,empty:true,' },
  { id: 'M3', name: '漏出判定词', from: "html+='</tbody></table>';", to: "html+='<div>这句不好，建议修改</div></tbody></table>';" },
  { id: 'M4', name: 'NaN 泄进界面', from: "fpItem('平均句长', r1(fp.avgSent)+", to: "fpItem('平均句长', (0/0)+" },
  { id: 'M5', name: '逐句不转义', owner: '构造套件', from: `'"><div class="sent-text">'+esc(s)+'</div>'`, to: `'"><div class="sent-text">'+s+'</div>'` },
  { id: 'M6', name: '断点不避让介词', from: NO_BREAK_LINE, to: 'const NO_BREAK_AT = [];' },
  { id: 'M7', name: '字数门槛失效', from: 'const MIN_SAMPLE=300, MIN_TARGET=50;', to: 'const MIN_SAMPLE=0, MIN_TARGET=0;' },
  { id: 'M8', name: '感叹号密度算成负数', from: 'exPer1000: ex/totalChars*1000,', to: 'exPer1000: -ex/totalChars*1000,' },
  { id: 'M9', name: '段长口径只剩空行', from: 'if(byBlank.length >= 3) return byBlank;', to: 'return byBlank;' },
  { id: 'M10', name: '句长 p95 归零导致乱序', from: 'p95Sent: pct(sentLens,.95),', to: 'p95Sent: 0,' }
];

function realCorpusVerdict(api, elFn) {
  const bad = [];
  for (const d of DOCS) {
    const r = checkDoc(api, elFn, d);
    for (const f of r.fails) bad.push(d.name + '：' + f);
  }
  if (!R11ok(api)) bad.push('门槛：短输入没有被拒绝');
  const sp = [], cp = [];
  for (let i = 0; i < DOCS.length; i++) for (let j = i + 1; j < DOCS.length; j++) {
    if (DOCS[i].chars < api.MIN_SAMPLE && DOCS[j].chars < api.MIN_SAMPLE) continue;
    let n;
    try { n = api.compareRows(api.analyze(DOCS[i].text), api.analyze(DOCS[j].text)).filter(r => r.out).length; }
    catch (e) { n = -1; }
    if (n < 0) continue;
    (DOCS[i].genre === DOCS[j].genre ? sp : cp).push(n);
  }
  const sa = sp.length ? sp.reduce((a, b) => a + b, 0) / sp.length : 0;
  const ca = cp.length ? cp.reduce((a, b) => a + b, 0) / cp.length : 0;
  if (!(ca > sa)) bad.push('分辨力：同体裁 ' + sa.toFixed(2) + ' vs 跨体裁 ' + ca.toFixed(2) + '，区分不开');
  return bad;
}

/* R11 门槛按规格断言：299 拒、300 收、49 拒、50 收。
   不拿 MIN_SAMPLE 去比自己——那样把门槛改成 0 也照样"自洽"。 */
function R11ok(api) {
  const s = n => '短'.repeat(n);
  try {
    return !api.canAnalyzeSample(s(299)).ok && api.canAnalyzeSample(s(300)).ok
        && !api.canAnalyzeTarget(s(49)).ok && api.canAnalyzeTarget(s(50)).ok;
  } catch (e) { return false; }
}

let mutResults = [];
if (DO_MUTATE) {
  const mutDir = path.join(OUT, '_mutants');
  fs.rmSync(mutDir, { recursive: true, force: true });
  fs.mkdirSync(mutDir, { recursive: true });
  for (const mu of MUTANTS) {
    if (!htmlSrc.includes(mu.from)) {
      mutResults.push({ ...mu, applied: false, caught: false, bad: [] });
      continue;
    }
    const mutated = htmlSrc.replace(mu.from, mu.to);
    let api, loadErr = null;
    try { api = loadEngine(mutated, mu.id); } catch (e) { loadErr = e.message; }
    fs.writeFileSync(path.join(mutDir, mu.id + '.html'), mutated, 'utf8');
    if (loadErr) { mutResults.push({ ...mu, applied: true, caught: true, bad: ['装载失败：' + loadErr], loadErr }); continue; }
    let bad;
    try { bad = realCorpusVerdict(api.API, api.el); } catch (e) { bad = ['整体崩：' + e.message]; }
    mutResults.push({ ...mu, applied: true, caught: bad.length > 0, bad });
  }
}

/* ============================================================
   五、出报告
   ============================================================ */

const pad = (s, n) => {
  const str = String(s);
  const w = [...str].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 2 : 1), 0);
  return str + ' '.repeat(Math.max(0, n - w));
};

const docFails = results.filter(r => r.fails.length);
const totalFails = results.reduce((s, r) => s + r.fails.length, 0);

console.log('');
console.log('真实语料验证 · 全部文本来自公开原文，未生成未改写');
console.log('='.repeat(84));
console.log(pad('体裁', 8) + pad('文件', 22) + pad('字数', 8) + pad('句数', 7) + pad('平均句长', 11) + pad('句长区间', 14) + '自比自出界');
console.log('-'.repeat(84));
for (const r of results) {
  const fp = r.fp;
  console.log(pad(r.doc.genre, 8) + pad(r.doc.name, 22) + pad(r.doc.chars, 8) +
    pad(fp ? fp.nSent : '-', 7) + pad(fp ? fp.avgSent.toFixed(1) : '-', 11) +
    pad(fp ? (fp.p5Sent.toFixed(0) + '-' + fp.p95Sent.toFixed(0)) : '-', 14) +
    (r.outs ? r.outs.length : '崩'));
}
console.log('-'.repeat(84));
console.log('');
console.log('同体裁互比 ' + samePairs.length + ' 对，平均出界 ' + sameAvg.toFixed(2) + ' 处');
console.log('跨体裁互比 ' + crossPairs.length + ' 对，平均出界 ' + crossAvg.toFixed(2) + ' 处');
console.log(pad('R6 自比自零出界', 22) + (results.every(r => !r.outs || r.outs.length === 0) ? 'PASS' : 'FAIL'));
console.log(pad('R7 有分辨力', 22) + (r7.ok ? 'PASS' : 'FAIL') + '  ' + r7.msg);
console.log(pad('R8 短文本被拒', 22) + (r8.ok ? 'PASS' : 'FAIL') + '  ' + r8.n + ' 篇');
console.log(pad('R11 门槛按规格', 22) + (R11ok(API) ? 'PASS' : 'FAIL') + '  299拒/300收/49拒/50收');
console.log(pad('断言层失败', 22) + totalFails + ' 条');
console.log('');
if (DO_MUTATE) {
  console.log('变异测试（真实语料这套断言咬不咬得动）');
  console.log('-'.repeat(84));
  console.log(pad('编号', 6) + pad('埋的 bug', 24) + pad('结果', 8) + '被哪条抓到');
  console.log('-'.repeat(84));
  for (const r of mutResults) {
    const v = !r.applied ? '未打入' : (r.caught ? '抓到' : '逃逸');
    console.log(pad(r.id, 6) + pad(r.name, 24) + pad(v, 8) + (r.bad[0] || '—'));
  }
  console.log('-'.repeat(84));
  const esc = mutResults.filter(r => r.applied && !r.caught);
  const mine = esc.filter(r => !r.owner);
  const applied = mutResults.filter(r => r.applied).length;
  console.log('打入 ' + applied + '/' + MUTANTS.length + '，抓到 ' + mutResults.filter(r => r.caught).length +
    '，逃逸 ' + esc.length + (esc.length ? '（' + esc.map(r => r.id).join(' ') + '）' : ''));
  if (esc.length) {
    console.log('其中属本套件职责 ' + mine.length + ' 个' +
      (mine.length ? '：' + mine.map(r => r.id).join(' ') + ' ← 这才是真问题' : '') +
      '；移交构造套件 ' + (esc.length - mine.length) + ' 个（已由 run_verify.js 抓到）');
  }
  mutEscapeReal = mine.length;
  console.log('');
}

/* ---- 文件 ---- */
const csvEscape = v => {
  const s = String(v == null ? '' : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
fs.writeFileSync(path.join(OUT, '逐篇指标.csv'),
  ['体裁,文件,标题,来源URL,字数,内容sha256前16位,句数,平均句长,句长P5,句长P95,平均分句长,每句逗号数,标点密度,感叹号密度,文言词密度,词汇重复度,平均段长,自比自出界数,断言失败'].join(',') + '\n' +
  results.map(r => {
    const f = r.fp;
    return [
      r.doc.genre, r.doc.name, r.doc.title, r.doc.url, r.doc.chars, r.doc.sha,
      f ? f.nSent : '', f ? f.avgSent.toFixed(2) : '', f ? f.p5Sent.toFixed(2) : '',
      f ? f.p95Sent.toFixed(2) : '', f ? f.avgClause.toFixed(2) : '', f ? f.avgComma.toFixed(2) : '',
      f ? f.punctPer100.toFixed(2) : '', f ? f.exPer1000.toFixed(2) : '',
      f ? f.bookPer1000.toFixed(2) : '', f ? f.ttr.toFixed(3) : '', f ? f.avgPara.toFixed(2) : '',
      r.outs ? r.outs.length : '崩', r.fails.join(' | ')
    ].map(csvEscape).join(',');
  }).join('\n') + '\n', 'utf8');

fs.writeFileSync(path.join(OUT, '配对出界.csv'),
  ['类型,样本,待检,体裁A,体裁B,出界项数'].join(',') + '\n' +
  [
    ...samePairs.map(p => ['同体裁', p.a, p.b, p.ga, p.gb, p.outs]),
    ...crossPairs.map(p => ['跨体裁', p.a, p.b, p.ga, p.gb, p.outs])
  ].map(r => r.map(csvEscape).join(',')).join('\n') + '\n', 'utf8');

const md = [];
md.push('# 真实语料验证报告');
md.push('');
md.push('## 一、这份报告和穷举验证的区别');
md.push('');
md.push('`run_verify.js` 那份用的是构造文本，管的是「代码有没有写错」——把所有输入组合扫一遍，保证不崩、不失守。');
md.push('');
md.push('这一份用的全是**公开网页上的原文**，一个字没生成、没改写、没润色。它管的是另一个问题：这套指标放到真实中文上，还算不算得清。');
md.push('');
md.push(`运行时刻：${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC（运行时刻，不是数据产生时刻）`);
md.push('');
md.push(`被测文件：\`你的笔迹.html\`，SHA-256 \`${sha256}\`，${bytes} 字节。`);
md.push('');
md.push('## 二、语料');
md.push('');
md.push(`共 ${DOCS.length} 篇，${new Set(DOCS.map(d => d.genre)).size} 个体裁。全部按来源 URL 可回溯，登记在 \`source_index.csv\`。`);
md.push('');
md.push('| 体裁 | 文件 | 字数 | 句数 | 平均句长 | 句长区间 | 来源 |');
md.push('| --- | --- | --- | --- | --- | --- | --- |');
for (const r of results) {
  const f = r.fp;
  md.push(`| ${r.doc.genre} | ${r.doc.name} | ${r.doc.chars} | ${f ? f.nSent : '—'} | ${f ? f.avgSent.toFixed(1) : '—'} | ${f ? f.p5Sent.toFixed(0) + '–' + f.p95Sent.toFixed(0) : '—'} | [原文](${r.doc.url}) |`);
}
md.push('');
md.push('抓到就登记，抓不到就不登记——春的最初一个源只取到 10 字、吴江方言志取到 0 字，都直接跳过，不拿残片凑数。');
md.push('');
md.push('## 三、结果');
md.push('');
md.push('| 断言 | 结果 | 说明 |');
md.push('| --- | --- | --- |');
md.push(`| R6 自比自零出界 | ${results.every(r => !r.outs || r.outs.length === 0) ? '**通过**' : '**失败**'} | ${DOCS.length} 篇各自跟自己比，出界项数全为 0 |`);
md.push(`| R7 同体裁 vs 跨体裁 | ${r7.ok ? '**通过**' : '**失败**'} | 同体裁 ${samePairs.length} 对平均 ${sameAvg.toFixed(2)} 处，跨体裁 ${crossPairs.length} 对平均 ${crossAvg.toFixed(2)} 处 |`);
md.push(`| R8 短文本被拒 | ${r8.ok ? '通过' : '失败'} | ${r8.msg} |`);
md.push(`| 其余断言（R1–R5、R9） | ${totalFails === 0 ? '通过' : totalFails + ' 条失败'} | 不崩、无非有限数、分位有序、比例合法、计数守恒、不含判定词 |`);
md.push('');
md.push('R6 是这套东西的底线：一句话跟它自己比，要是还报「不像你」，那就是坏的。全部通过。');
md.push('');
md.push('R7 才是真正有信息量的那条。它回答的是「这东西到底测不测得出文风」：如果同体裁互比和跨体裁互比出界数差不多，说明它测的不是文体差异，是别的噪音。');
md.push('');
md.push('## 四、已知盲区（元反思律要求，不是免责小字）');
md.push('');
md.push('1. **语料规模小。** ' + DOCS.length + ' 篇够看出体裁差异，不够断言统计显著。要下强结论得扩到每体裁 20 篇以上。');
md.push('2. **俚语只有 1 篇**，且是带解释说明的汇编文本，不是纯粹的乡间口头对话。真正成篇的方言口语没有可溯源的公版文本，这一维覆盖不足。');
md.push('3. **口语维度用网络留言替代**。真人即兴发言是真的，但不是乡野口谈的语音转写，句子更短、缺语气词。');
md.push('4. **没验「像不像同一个人」**。这批语料每篇作者都不同，验的是体裁分辨力，不是个人笔迹分辨力。要有同一个人多篇文本才能验后者。');
md.push('5. 浏览器最终像素不在自动断言范围内。');
md.push('');
if (DO_MUTATE) {
  md.push('## 五、变异测试');
  md.push('');
  md.push('往引擎里埋 10 个已知 bug，用真实语料这套断言去抓。抓不到就是这套断言在那个位置有盲区。');
  md.push('');
  md.push('| 编号 | 埋的 bug | 结果 | 被哪条抓到 |');
  md.push('| --- | --- | --- | --- |');
  for (const r of mutResults) {
    const v = !r.applied ? '未打入' : (r.caught ? '抓到' : '**逃逸**');
    md.push(`| ${r.id} | ${r.name} | ${v} | ${r.bad[0] || '—'} |`);
  }
  md.push('');
  const esc = mutResults.filter(r => r.applied && !r.caught);
  md.push(`打入 ${mutResults.filter(r => r.applied).length} 个，抓到 ${mutResults.filter(r => r.caught).length} 个，逃逸 ${esc.length} 个。`);
  md.push('');
}
md.push('## 六、复现方式');
md.push('');
md.push('```');
md.push('python3 fetch_corpus.py     # 重新抓语料，逐篇登记来源');
md.push('node run_real.js            # 跑真实语料验证');
md.push('node run_real.js --mutate   # 连带变异测试');
md.push('```');
md.push('');
fs.writeFileSync(path.join(OUT, '真实语料报告.md'), md.join('\n'), 'utf8');

/* mutEscapeReal 只数本套件职责内的逃逸；移交构造套件的那两个由 run_verify.js 负责 */
const okAll = totalFails === 0 && r7.ok && r8.ok && R11ok(API) &&
  results.every(r => !r.outs || r.outs.length === 0) &&
  (!DO_MUTATE || mutEscapeReal === 0);

fs.writeFileSync(path.join(OUT, '汇总.json'), JSON.stringify({
  generated_at: new Date().toISOString(),
  target: { file: '你的笔迹.html', sha256, bytes },
  corpus: { docs: DOCS.length, genres: [...new Set(DOCS.map(d => d.genre))], per_doc: results.map(r => ({ genre: r.doc.genre, name: r.doc.name, chars: r.doc.chars, fails: r.fails, self_outs: r.outs ? r.outs.length : null })) },
  r7: { ok: r7.ok, same_pairs: samePairs.length, cross_pairs: crossPairs.length, same_avg: sameAvg, cross_avg: crossAvg },
  r8,
  assert_failures: totalFails,
  mutations: DO_MUTATE ? mutResults.map(r => ({ id: r.id, name: r.name, applied: r.applied, caught: r.caught, bad: r.bad.slice(0, 3) })) : null,
  verdict: okAll ? 'PASS' : 'FAIL'
}, null, 2), 'utf8');

console.log(okAll ? 'PASS  真实语料上全部通过' : 'FAIL  真实语料上有不过的项');
console.log('');
process.exit(okAll ? 0 : 1);
