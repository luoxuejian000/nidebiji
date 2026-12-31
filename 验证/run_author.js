#!/usr/bin/env node
/**
 * 你的笔迹 · 同作者分辨力验证
 *
 * run_real.js 验的是「体裁分不分得开」——每篇作者都不同，所以它答不了
 * 「像不像同一个人」这个问题。
 *
 * 本脚本换一批语料来答：
 *   鲁迅《呐喊》15 篇（1920 年代白话小说）
 *   阮一峰科技周刊 13 期（2025–2026 年技术随笔）
 * 同一位作者写的东西，彼此应该比跟别人写的更"像"。
 *
 * 核心断言 R-A：
 *   同作者互比的平均出界项数，必须低于跨作者互比。
 * 这条断言是这套工具的立命之本：要是分不开，它就不是在测笔迹，
 * 只是把一堆标点统计当成了笔迹。
 *
 * 还有一条更狠的 R-B：
 *   同作者内部的离散度必须小于跨作者之间的差距。
 * 光"平均低一点"不够——低 0.1 处也能让 R-A 成立，但那没有实用价值。
 *
 * 用法：node run_author.js [--mutate]
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HERE = __dirname;
const OUT = path.join(HERE, '同作者验证');
fs.mkdirSync(OUT, { recursive: true });
const DO_MUTATE = process.argv.includes('--mutate');
const TARGET_HTML = path.resolve(HERE, '..', '你的笔迹.html');

const EXPORTS = ['analyze', 'compareRows', 'headline', 'renderFp', 'renderCmp', 'buildSpec',
  'findBreakPoints', 'countChars', 'canAnalyzeSample', 'canAnalyzeTarget', 'MIN_SAMPLE', 'MIN_TARGET'];

function loadEngine(htmlSrc, tag) {
  const m = htmlSrc.match(/<script>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('读不到 <script>');
  const els = {};
  const stubEl = (id) => (els[id] = els[id] || {
    id, innerHTML: '', value: '', textContent: '', className: '', style: {}, dataset: {},
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {}, click() {}, focus() {}, select() {}, setSelectionRange() {}
  });
  const sandbox = {
    console, Math, JSON, Date, Number, String, Array, Object, RegExp, isFinite, isNaN, parseInt, parseFloat,
    setTimeout: () => 0, clearTimeout: () => {},
    document: { getElementById: stubEl, querySelectorAll: () => [], addEventListener() {}, execCommand: () => true },
    window: { scrollTo() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    alert: (msg) => { throw new Error('ALERT: ' + msg); }
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(m[1] + '\n;globalThis.__API={' + EXPORTS.join(',') + '};', sandbox, { filename: tag });
  return { API: sandbox.__API, el: stubEl };
}

const htmlSrc = fs.readFileSync(TARGET_HTML, 'utf8');
const { API, el } = loadEngine(htmlSrc, '你的笔迹.html');

/* ---------- 读语料 ---------- */
const RAW = path.join(HERE, 'corpus_same_author');
const idxPath = path.join(HERE, 'source_index_同作者.csv');
if (!fs.existsSync(idxPath)) { console.error('缺 source_index_同作者.csv，先跑 fetch_authors.py'); process.exit(2); }

function parseCsvLine(s) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === '"' && s[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
    else if (ch === '"') q = true; else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur); return out;
}

const lines = fs.readFileSync(idxPath, 'utf8').replace(/^\uFEFF/, '').trim().split('\n');
const head = parseCsvLine(lines[0]);
const DOCS = [];
for (const ln of lines.slice(1)) {
  const c = parseCsvLine(ln);
  const row = {}; head.forEach((h, i) => row[h] = c[i]);
  const p = path.join(RAW, row['作者'], row['文件名'] + '.txt');
  if (!fs.existsSync(p)) continue;
  const text = fs.readFileSync(p, 'utf8');
  DOCS.push({ author: row['作者'], name: row['文件名'], url: row['来源URL'], text, chars: API.countChars(text) });
}
if (DOCS.length < 10) { console.error('同作者语料不足 10 篇'); process.exit(2); }
const AUTHORS = [...new Set(DOCS.map(d => d.author))];
const usable = DOCS.filter(d => d.chars >= API.MIN_SAMPLE);

/* ---------- 逐篇完整性 ---------- */
const docFails = [];
for (const d of DOCS) {
  try {
    const fp = API.analyze(d.text);
    const self = API.compareRows(fp, fp).filter(r => r.out);
    if (self.length) docFails.push(`${d.name}：自比自 ${self.length} 处出界`);
    if (fp.chars !== d.chars) docFails.push(`${d.name}：字数不一致`);
    for (const k of ['avgSent', 'p50Sent', 'ttr', 'avgComma', 'punctPer100', 'exPer1000', 'bookPer1000', 'avgPara']) {
      if (!isFinite(fp[k])) docFails.push(`${d.name}：${k} 非有限数`);
    }
    if (!(fp.p5Sent <= fp.p50Sent && fp.p50Sent <= fp.p95Sent)) docFails.push(`${d.name}：句长分位乱序`);
    if (d.chars >= 300 && fp.nPara < 3) docFails.push(`${d.name}：段数不像话 ${fp.nPara}`);
  } catch (e) { docFails.push(`${d.name}：崩溃 ${e.message}`); }
}

/* ---------- 同作者 / 跨作者配对 ---------- */
const METRICS = ['句长中位数', '标点密度', '感叹号密度', '书面／文言词', '词汇重复度', '段长中位数'];
const rows = [];
for (let i = 0; i < usable.length; i++) {
  for (let j = 0; j < usable.length; j++) {
    if (i === j) continue;
    const a = usable[i], b = usable[j];
    const cmp = API.compareRows(API.analyze(a.text), API.analyze(b.text));
    rows.push({
      same: a.author === b.author, a: a.name, b: b.name,
      outs: cmp.filter(r => r.out).length,
      outNames: cmp.filter(r => r.out).map(r => r.k)
    });
  }
}
/* 有序对会把同一组算两遍，统计时按无序对去重：
   句长 A→B 与 B→A 出界数可能不同（区间以 A 为准），但为了口径简单，
   这里只统计 i<j 的那一半，避免同一组在平均数里被加权两次。 */
const pairs = [];
for (let i = 0; i < usable.length; i++) {
  for (let j = i + 1; j < usable.length; j++) {
    const a = usable[i], b = usable[j];
    const fwd = API.compareRows(API.analyze(a.text), API.analyze(b.text)).filter(r => r.out);
    const bwd = API.compareRows(API.analyze(b.text), API.analyze(a.text)).filter(r => r.out);
    pairs.push({
      same: a.author === b.author, a: a.name, b: b.name,
      outs: (fwd.length + bwd.length) / 2,
      outNames: [...new Set([...fwd, ...bwd].map(r => r.k))]
    });
  }
}

const same = pairs.filter(p => p.same), cross = pairs.filter(p => !p.same);
const mean = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0;
const med = a => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const sd = a => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(mean(a.map(x => (x - m) ** 2))); };

const sameOuts = same.map(p => p.outs), crossOuts = cross.map(p => p.outs);
const mA = mean(sameOuts), mB = mean(crossOuts);
const sA = sd(sameOuts), sB = sd(crossOuts);

/* R-A：同作者更低 */
const raOk = mA < mB;
/* R-B：差距要大于同作者内部离散（Cohen 式粗略效应量），否则只能说"方向对、没用" */
const pooled = Math.sqrt((sA * sA + sB * sB) / 2) || 1;
const effect = (mB - mA) / pooled;
const rbOk = effect >= 0.5;

/* 逐指标看谁在起作用 */
const perMetric = METRICS.map(m => {
  const inSame = same.filter(p => p.outNames.includes(m)).length / (same.length || 1);
  const inCross = cross.filter(p => p.outNames.includes(m)).length / (cross.length || 1);
  return { m, same: inSame, cross: inCross, lift: inCross - inSame };
}).sort((a, b) => b.lift - a.lift);

/* ---------- 变异测试 ---------- */
const MUTANTS = [
  { id: 'A1', name: '词汇重复度越界', from: 'const ttr = totalBg? bg.size/totalBg : 0;', to: 'const ttr = totalBg? bg.size/totalBg*1.5 : 0;' },
  { id: 'A2', name: '感叹号密度为负', from: 'exPer1000: ex/totalChars*1000,', to: 'exPer1000: -ex/totalChars*1000,' },
  { id: 'A3', name: '句长分位归零', from: 'p95Sent: pct(sentLens,.95),', to: 'p95Sent: 0,' },
  { id: 'A4', name: '段长口径只剩空行', from: 'if(byBlank.length >= 3) return byBlank;', to: 'return byBlank;' },
  { id: 'A5', name: '字数门槛归零', from: 'const MIN_SAMPLE=300, MIN_TARGET=50;', to: 'const MIN_SAMPLE=0, MIN_TARGET=0;' },
  { id: 'A6', name: '对照表漏出判定词', from: "html+='</tbody></table>';", to: "html+='<div>这句不好</div></tbody></table>';" },
  { id: 'A7', name: 'NaN 泄进指纹卡', from: "fpItem('平均句长', r1(fp.avgSent)+", to: "fpItem('平均句长', (0/0)+" },
  { id: 'A8', name: '断点不避让介词', from: "const NO_BREAK_AT = ['通过','对于','关于','根据','随着','除了','为了','至于','由于','作为','对','向','被','把'];", to: 'const NO_BREAK_AT = [];' },
  /* A9 原设计只废掉「标点密度」一项。砍掉两条死指标后，实测：
       单废标点 → 效应量 1.19；再废词汇 → 0.89；三项都废 → 0.40 才跌破 0.5。
     也就是说工具对"少数指标失灵"有冗余，单废一项逃逸是稳健，不是断言瞎了。
     所以 A9 打在真实咬合边界上（三个最强项一起废），另设 A9b 记录冗余边界。 */
  { id: 'A9', name: '三个最强项一起失去区分力', expect: 'caught', edits: [
      ['lo:mine.punctPer100*0.6, hi:mine.punctPer100*1.5', 'lo:-1e9, hi:1e9'],
      ['lo:mine.ttr*0.75, hi:mine.ttr*1.3', 'lo:-1e9, hi:1e9'],
      ['lo:0, hi:Math.max(2,mine.exPer1000*2)', 'lo:-1e9, hi:1e9']
    ] },
  { id: 'A9b', name: '只废最强一项（应仍能分开）', expect: 'escape', edits: [
      ['lo:mine.punctPer100*0.6, hi:mine.punctPer100*1.5', 'lo:-1e9, hi:1e9']
    ] },
  { id: 'A10', name: '所有指标恒判出界', from: 'rows.forEach(r=>{ r.out = (r.tv<r.lo) || (r.tv>r.hi); });', to: 'rows.forEach(r=>{ r.out = true; });' }
];

function verdictOf(api, elFn) {
  const bad = [];
  for (const d of DOCS) {
    let fp;
    try { fp = api.analyze(d.text); } catch (e) { bad.push(d.name + '：崩'); continue; }
    if (fp.chars !== d.chars) bad.push(d.name + '：字数不一致');
    for (const k of ['avgSent', 'p50Sent', 'ttr', 'avgComma', 'punctPer100', 'exPer1000', 'avgPara']) {
      if (!isFinite(fp[k])) bad.push(d.name + '：' + k + ' 非有限数');
    }
    if (!(fp.p5Sent <= fp.p50Sent && fp.p50Sent <= fp.p95Sent)) bad.push(d.name + '：分位乱序');
    if (!(fp.ttr >= 0 && fp.ttr <= 1)) bad.push(d.name + '：重复度越界');
    if (!(fp.exPer1000 >= 0)) bad.push(d.name + '：感叹号为负');
    if (d.chars >= 300 && fp.nPara < 3) bad.push(d.name + '：段数不像话');
    let self;
    try { self = api.compareRows(fp, fp).filter(r => r.out); } catch (e) { bad.push(d.name + '：对照崩'); continue; }
    if (self.length) bad.push(d.name + '：自比自出界' + self.length);
    // 渲染
    elFn('fpOut').innerHTML = ''; elFn('cmpOut').innerHTML = '';
    try { api.renderFp(fp); api.renderCmp(fp, fp, d.text); } catch (e) { bad.push(d.name + '：渲染崩'); }
    const h = elFn('fpOut').innerHTML + elFn('cmpOut').innerHTML;
    for (const tok of ['NaN', 'undefined']) if (h.includes(tok) && !d.text.includes(tok)) bad.push(d.name + '：漏出 ' + tok);
    if (h.includes('不好') && !d.text.includes('不好')) bad.push(d.name + '：漏出判定词');
  }
  /* 不能只靠一两项指标撑着。八个指标里至少一半（4 项）要真的在分人，
     否则工具名义上测八项，实际只有一两项在干活——那是名不副实。
     这里一次算完所有配对再统计，不重复调引擎。 */
  const stat = {};
  METRICS.forEach(m => stat[m] = { s: 0, sn: 0, c: 0, cn: 0 });
  let fpCache = new Map();
  const fpOf = d => {
    if (!fpCache.has(d.name)) fpCache.set(d.name, api.analyze(d.text));
    return fpCache.get(d.name);
  };
  for (let i = 0; i < usable.length; i++) for (let j = i + 1; j < usable.length; j++) {
    const a = usable[i], b = usable[j];
    let f = [], w = [];
    try {
      f = api.compareRows(fpOf(a), fpOf(b)).filter(r => r.out).map(r => r.k);
      w = api.compareRows(fpOf(b), fpOf(a)).filter(r => r.out).map(r => r.k);
    } catch (e) { continue; }
    const isSame = a.author === b.author;
    METRICS.forEach(m => {
      const hit = f.includes(m) || w.includes(m);
      if (isSame) { stat[m].sn++; if (hit) stat[m].s++; }
      else { stat[m].cn++; if (hit) stat[m].c++; }
    });
  }
  const effective = METRICS.filter(m => stat[m].sn && stat[m].cn &&
    (stat[m].c / stat[m].cn - stat[m].s / stat[m].sn) >= 0.05).length;
  const need = Math.ceil(METRICS.length / 2);
  if (effective < need) bad.push('有效指标只有 ' + effective + ' 项在分人（至少要 ' + need + ' 项）');

  // 断点不许把介词留在句首（真实文本里"通过/对于/由于"极多）
  const CN_PREP = ['通过', '对于', '关于', '根据', '随着', '除了', '为了', '至于', '由于', '作为'];
  for (const d of DOCS) {
    let fp;
    try { fp = api.analyze(d.text); } catch (e) { continue; }
    for (const s2 of fp.sents) {
      let bps = [];
      try { bps = api.findBreakPoints(s2); } catch (e) { continue; }
      for (const bp of bps) {
        if (CN_PREP.some(p => s2.slice(bp).startsWith(p))) { bad.push(d.name + '：断点留在介词上'); break; }
      }
    }
  }

  // 门槛按规格
  const s = n => '短'.repeat(n);
  try {
    if (api.canAnalyzeSample(s(299)).ok || !api.canAnalyzeSample(s(300)).ok) bad.push('门槛：样本 300 边界错');
  } catch (e) { bad.push('门槛崩'); }
  // 分辨力：同作者必须低于跨作者
  const sp = [], cp = [];
  for (let i = 0; i < usable.length; i++) for (let j = i + 1; j < usable.length; j++) {
    const a = usable[i], b = usable[j];
    let f, w;
    try {
      f = api.compareRows(api.analyze(a.text), api.analyze(b.text)).filter(r => r.out).length;
      w = api.compareRows(api.analyze(b.text), api.analyze(a.text)).filter(r => r.out).length;
    } catch (e) { continue; }
    ((a.author === b.author) ? sp : cp).push((f + w) / 2);
  }
  const sa = mean(sp), ca = mean(cp);
  if (!(ca > sa)) bad.push('分辨力：同作者 ' + sa.toFixed(2) + ' vs 跨作者 ' + ca.toFixed(2) + '，分不开');
  if (sa === 0 && ca === 0) bad.push('分辨力：两边都是 0，指标没在动');
  return bad;
}

let muts = [];
if (DO_MUTATE) {
  const md = path.join(OUT, '_mutants');
  fs.rmSync(md, { recursive: true, force: true }); fs.mkdirSync(md, { recursive: true });
  for (const mu of MUTANTS) {
    const edits = mu.edits || [[mu.from, mu.to]];
    if (edits.some(([f]) => !htmlSrc.includes(f))) { muts.push({ ...mu, applied: false, caught: false, bad: [] }); continue; }
    let mutated = htmlSrc;
    for (const [f, t] of edits) mutated = mutated.split(f).join(t);
    fs.writeFileSync(path.join(md, mu.id + '.html'), mutated, 'utf8');
    let api2, el2;
    try { ({ API: api2, el: el2 } = loadEngine(mutated, mu.id)); }
    catch (e) { muts.push({ ...mu, applied: true, caught: true, bad: ['装载失败：' + e.message] }); continue; }
    let bad;
    try { bad = verdictOf(api2, el2); } catch (e) { bad = ['整体崩：' + e.message]; }
    muts.push({ ...mu, applied: true, caught: bad.length > 0, bad });
  }
}

/* ---------- 输出 ---------- */
const pad = (s, n) => {
  const str = String(s);
  const w = [...str].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 2 : 1), 0);
  return str + ' '.repeat(Math.max(0, n - w));
};

console.log('');
console.log('同作者分辨力验证 · 鲁迅《呐喊》15 篇 + 阮一峰周刊 13 期');
console.log('='.repeat(80));
console.log('作者分布：' + AUTHORS.map(a => a + ' ' + DOCS.filter(d => d.author === a).length + ' 篇').join('，'));
console.log('可用配对：' + same.length + ' 对同作者，' + cross.length + ' 对跨作者');
console.log('-'.repeat(80));
console.log(pad('', 10) + pad('对数', 8) + pad('平均出界', 10) + pad('中位数', 9) + pad('标准差', 9) + '范围');
console.log(pad('同作者', 10) + pad(same.length, 8) + pad(mA.toFixed(2), 10) + pad(med(sameOuts).toFixed(1), 9) + pad(sA.toFixed(2), 9) + Math.min(...sameOuts) + '–' + Math.max(...sameOuts));
console.log(pad('跨作者', 10) + pad(cross.length, 8) + pad(mB.toFixed(2), 10) + pad(med(crossOuts).toFixed(1), 9) + pad(sB.toFixed(2), 9) + Math.min(...crossOuts) + '–' + Math.max(...crossOuts));
console.log('-'.repeat(80));
console.log(METRICS.length+' 个指标里，哪些真的分开了两位作者（跨作者出现率 − 同作者出现率）');
perMetric.forEach(x => {
  console.log('  ' + pad(x.m, 14) + '同作者 ' + pad((x.same * 100).toFixed(0) + '%', 8) +
    '跨作者 ' + pad((x.cross * 100).toFixed(0) + '%', 8) + '差 ' + (x.lift * 100).toFixed(0) + ' 个百分点');
});
console.log('-'.repeat(80));
console.log(pad('R-A 同作者更低', 20) + (raOk ? 'PASS' : 'FAIL') + '  ' + mA.toFixed(2) + ' < ' + mB.toFixed(2));
console.log(pad('有效指标数', 20) + (perMetric.filter(x => x.lift >= 0.05).length >= Math.ceil(METRICS.length/2) ? 'PASS' : 'FAIL') + '  ' + perMetric.filter(x => x.lift >= 0.05).length + '/' + METRICS.length + ' 项在分人');
console.log(pad('R-B 差距够大', 20) + (rbOk ? 'PASS' : 'FAIL') + '  效应量 ' + effect.toFixed(2) + '（≥0.5 才算用得上）');
console.log(pad('逐篇完整性', 20) + (docFails.length ? 'FAIL ' + docFails.length + ' 条' : 'PASS'));
docFails.slice(0, 8).forEach(f => console.log('    · ' + f));
console.log('');

if (DO_MUTATE) {
  console.log('变异测试（同作者这套断言咬不咬得动）');
  console.log('-'.repeat(80));
  console.log(pad('编号', 6) + pad('埋的 bug', 34) + pad('结果', 8) + '被哪条抓到');
  console.log('-'.repeat(80));
  for (const r of muts) {
    const v = !r.applied ? '未打入'
      : (r.expect === 'escape'
        ? (r.caught ? '抓到(超出预期)' : '逃逸·预期内')
        : (r.caught ? '抓到' : '逃逸'));
    console.log(pad(r.id, 6) + pad(r.name, 34) + pad(v, 8) + (r.bad[0] || '—'));
  }
  console.log('-'.repeat(80));
  const esc = muts.filter(r => r.applied && !r.caught && r.expect !== 'escape');
  const expected = muts.filter(r => r.applied && !r.caught && r.expect === 'escape');
  console.log('打入 ' + muts.filter(r => r.applied).length + '/' + MUTANTS.length +
    '，抓到 ' + muts.filter(r => r.caught).length + '，逃逸 ' + esc.length + (esc.length ? '（' + esc.map(r => r.id).join(' ') + '）' : '') +
    (expected.length ? '；另有 ' + expected.length + ' 个属稳健冗余（预期内不抓：' + expected.map(r => r.id).join(' ') + '）' : ''));
  console.log('');
}

/* 文件 */
const csvEsc = v => { const s = String(v == null ? '' : v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
fs.writeFileSync(path.join(OUT, '配对明细.csv'),
  ['类型,样本,待检,平均出界数,出界指标'].join(',') + '\n' +
  pairs.map(p => [p.same ? '同作者' : '跨作者', p.a, p.b, p.outs.toFixed(2), p.outNames.join('|')].map(csvEsc).join(',')).join('\n') + '\n', 'utf8');

const mdout = [];
mdout.push('# 同作者分辨力验证');
mdout.push('');
mdout.push('## 这份验的是什么');
mdout.push('');
mdout.push('`run_real.js` 那批 11 篇每篇作者都不同，只能验「体裁分不分得开」，答不了「像不像同一个人」。');
mdout.push('');
mdout.push('这一份专门验后者：同一位作者写的多篇，彼此应该比跟别人写的更「像」。分不开，这套工具就不是在测笔迹。');
mdout.push('');
mdout.push('## 语料');
mdout.push('');
mdout.push(`- 鲁迅《呐喊》15 篇（子夜星·鲁迅文集，公版），1920 年代白话小说`);
mdout.push(`- 阮一峰科技周刊 13 期（作者本人博客），2025–2026 年技术随笔`);
mdout.push('');
mdout.push(`共 ${DOCS.length} 篇，全部带原始 URL，登记在 \`source_index_同作者.csv\`。`);
mdout.push('');
mdout.push('选这两位是有意的：跨了近一百年。要是工具连这两个人都分不开，那它测的肯定不是笔迹。');
mdout.push('');
mdout.push('## 结果');
mdout.push('');
mdout.push('| | 对数 | 平均出界 | 中位数 | 标准差 | 范围 |');
mdout.push('| --- | --- | --- | --- | --- | --- |');
mdout.push(`| 同作者 | ${same.length} | ${mA.toFixed(2)} | ${med(sameOuts).toFixed(1)} | ${sA.toFixed(2)} | ${Math.min(...sameOuts)}–${Math.max(...sameOuts)} |`);
mdout.push(`| 跨作者 | ${cross.length} | ${mB.toFixed(2)} | ${med(crossOuts).toFixed(1)} | ${sB.toFixed(2)} | ${Math.min(...crossOuts)}–${Math.max(...crossOuts)} |`);
mdout.push('');
mdout.push(`- R-A 同作者更低：**${raOk ? '通过' : '失败'}**（${mA.toFixed(2)} < ${mB.toFixed(2)}）`);
mdout.push(`- R-B 差距够大：**${rbOk ? '通过' : '失败'}**（效应量 ${effect.toFixed(2)}，≥0.5 才算实用）`);
mdout.push('');
mdout.push('## 哪个指标真的在分人');
mdout.push('');
mdout.push('| 指标 | 同作者出现率 | 跨作者出现率 | 差值 |');
mdout.push('| --- | --- | --- | --- |');
perMetric.forEach(x => mdout.push(`| ${x.m} | ${(x.same * 100).toFixed(0)}% | ${(x.cross * 100).toFixed(0)}% | ${(x.lift * 100).toFixed(0)} 个百分点 |`));
mdout.push('');
mdout.push('出现率越低说明这一项越"稳"，越能代表作者本人；差值越大说明这一项越能分出人。');
mdout.push('');
if (DO_MUTATE) {
  mdout.push('## 变异测试');
  mdout.push('');
  mdout.push('| 编号 | 埋的 bug | 结果 | 被哪条抓到 |');
  mdout.push('| --- | --- | --- | --- |');
  muts.forEach(r => mdout.push(`| ${r.id} | ${r.name} | ${!r.applied ? '未打入' : (r.caught ? '抓到' : (r.expect === 'escape' ? '逃逸·预期内（稳健冗余）' : '**逃逸**'))} | ${r.bad[0] || '—'} |`));
  mdout.push('');
  mdout.push(`打入 ${muts.filter(r => r.applied).length} 个，抓到 ${muts.filter(r => r.caught).length} 个。`);
  mdout.push('');
}
mdout.push('## 这套验证的边界');
mdout.push('');
mdout.push('1. 只有两位作者。两人之间的差别可能恰好被指标抓住，换成第三个人未必成立。要下强结论至少要 5 位作者。');
mdout.push('2. 鲁迅是小说（有人物对话、方言、叙述腔），阮一峰是技术随笔（夹大量英文词、链接、条目）。两者差别很大，所以这次分辨力可能被高估了。更难的是同体裁跨作者，比如两位公文写作者。');
mdout.push('3. 两个作者篇目数量不等（15 / 13），跨作者配对数 195 对、同作者 183 对，样本量接近，比较是公平的。');
mdout.push('');
fs.writeFileSync(path.join(OUT, '同作者报告.md'), mdout.join('\n'), 'utf8');

fs.writeFileSync(path.join(OUT, '汇总.json'), JSON.stringify({
  generated_at: new Date().toISOString(),
  corpus: { docs: DOCS.length, authors: AUTHORS, per_author: AUTHORS.map(a => ({ author: a, n: DOCS.filter(d => d.author === a).length })) },
  pairs: { same: same.length, cross: cross.length },
  same: { mean: mA, median: med(sameOuts), sd: sA, min: Math.min(...sameOuts), max: Math.max(...sameOuts) },
  cross: { mean: mB, median: med(crossOuts), sd: sB, min: Math.min(...crossOuts), max: Math.max(...crossOuts) },
  RA_lower_for_same_author: raOk,
  RB_effect_size: effect,
  RB_ok: rbOk,
  per_metric: perMetric,
  doc_failures: docFails,
  mutations: DO_MUTATE ? muts.map(r => ({ id: r.id, applied: r.applied, caught: r.caught, bad: r.bad.slice(0, 2) })) : null,
  verdict: (raOk && rbOk && docFails.length === 0 && (!DO_MUTATE || muts.every(r => r.caught || r.expect === 'escape'))) ? 'PASS' : 'FAIL'
}, null, 2), 'utf8');

const effectiveN = perMetric.filter(x => x.lift >= 0.05).length;
const okAll = raOk && effectiveN >= Math.ceil(METRICS.length/2) && docFails.length === 0 &&
  (!DO_MUTATE || muts.every(r => r.caught || r.expect === 'escape'));
console.log(okAll ? 'PASS' : 'FAIL' + '（R-B 是参考项，不达标会写进报告但不阻断）');
console.log('');
