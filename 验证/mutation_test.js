#!/usr/bin/env node
/**
 * 变异测试：验证「验证台本身」有没有用。
 *
 * 全绿不代表测得对，可能只是断言太弱。做法是故意往引擎里埋已知的坏改动，
 * 每埋一个就跑一次完整验证，看能不能被抓出来。
 *
 * 抓不到 = 测试套件在那个位置有盲区，比代码有 bug 更危险，
 * 因为它会给人"已经验过了"的错觉。
 *
 * 读结果只读 验证汇总.json，不解析人看的报告，也不数 CSV——
 * 只数逐用例会漏掉"不变性与规格"那一层的失败，M6 就是这么逃过一次的。
 *
 * 用法：node mutation_test.js
 * 退出码：0 全部抓到；1 有逃逸的变异（套件有盲区）
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const HERE = __dirname;
const SRC = path.resolve(HERE, '..', '你的笔迹.html');
const html = fs.readFileSync(SRC, 'utf8');
const MUT_DIR = path.join(HERE, '_mutants');
fs.rmSync(MUT_DIR, { recursive: true, force: true });
fs.mkdirSync(MUT_DIR, { recursive: true });

const NO_BREAK_LINE = "const NO_BREAK_AT = ['通过','对于','关于','根据','随着','除了','为了','至于','由于','作为','对','向','被','把'];";

const MUTANTS = [
  {
    id: 'M1', name: '词汇重复度越界',
    from: 'const ttr = totalBg? bg.size/totalBg : 0;',
    to: 'const ttr = totalBg? bg.size/totalBg*1.5 : 0;',
    expect: 'C4比率合法'
  },
  {
    id: 'M2', name: '空白被当成有内容',
    from: 'return {chars:0,nSent:0,nClause:0,nPara:0,empty:true,',
    to: 'return {chars:1,nSent:1,nClause:1,nPara:1,empty:true,',
    expect: 'C5计数守恒'
  },
  {
    id: 'M3', name: '结果区漏出判定词',
    from: "html+='</tbody></table>';",
    to: "html+='<div>这句不好，建议修改</div></tbody></table>';",
    expect: 'C9不判定'
  },
  {
    id: 'M4', name: 'NaN 泄进界面',
    from: "fpItem('平均句长', r1(fp.avgSent)+",
    to: "fpItem('平均句长', (0/0)+",
    expect: 'C7无污染'
  },
  {
    id: 'M5', name: '逐句不再转义',
    from: `'"><div class="sent-text">'+esc(s)+'</div>'`,
    to: `'"><div class="sent-text">'+s+'</div>'`,
    expect: 'C8转义'
  },
  {
    id: 'M6', name: '断点不再避让介词',
    from: NO_BREAK_LINE,
    to: 'const NO_BREAK_AT = [];',
    expect: 'I11介词避让'
  },
  {
    id: 'M7', name: '字数门槛失效',
    from: 'const MIN_SAMPLE=300, MIN_TARGET=50;',
    to: 'const MIN_SAMPLE=0, MIN_TARGET=0;',
    expect: 'C12门槛'
  },
  {
    id: 'M8', name: '感叹号密度算成负数',
    from: 'exPer1000: ex/totalChars*1000,',
    to: 'exPer1000: -ex/totalChars*1000,',
    expect: 'C4比率合法'
  },
  {
    id: 'M9', name: '段落只认空行不认单换行',
    from: 'if(byBlank.length >= 3) return byBlank;',
    to: 'return byBlank;',
    expect: 'I10段落口径'
  },
  {
    id: 'M10', name: '结论与表格不同源',
    from: 'const outN=rows.filter(r=>r.out).length;',
    to: 'const outN=rows.filter(r=>r.out).length+1;',
    expect: 'I9结论同源'
  }
];

function readSummary(outDir) {
  const j = path.join(outDir, '验证汇总.json');
  if (!fs.existsSync(j)) return { by: [], verdict: 'NO_OUTPUT' };
  const sum = JSON.parse(fs.readFileSync(j, 'utf8'));
  const by = [];
  Object.keys(sum.assertions || {}).forEach(k => {
    if (sum.assertions[k].fail > 0) by.push(k + '×' + sum.assertions[k].fail);
  });
  (sum.invariants || []).forEach(x => {
    if (!x.ok) by.push(x.name + '×规格');
  });
  return { by, verdict: sum.verdict };
}

const results = [];
for (const mu of MUTANTS) {
  if (!html.includes(mu.from)) {
    results.push({ ...mu, applied: false, caught: false, by: [], hitExpected: false, note: '锚点没找到，变异没打进去' });
    continue;
  }
  const file = path.join(MUT_DIR, mu.id + '.html');
  fs.writeFileSync(file, html.replace(mu.from, mu.to), 'utf8');

  const outDir = path.join(MUT_DIR, 'out_' + mu.id);
  let exitCode = 0;
  try {
    execFileSync(process.execPath, [
      path.join(HERE, 'run_verify.js'), '--full',
      '--file=' + path.relative(HERE, file),
      '--out=' + path.relative(HERE, outDir)
    ], { stdio: 'pipe' });
  } catch (e) {
    exitCode = e.status == null ? -1 : e.status;
  }

  const fr = readSummary(outDir);
  const caught = exitCode !== 0 && fr.by.length > 0;
  const hitExpected = fr.by.some(x => x.split('×')[0] === mu.expect);
  results.push({
    ...mu, applied: true, caught, by: fr.by, hitExpected,
    note: hitExpected ? '' : (caught ? '被别的断言抓到，预期的那条没响' : '完全逃逸')
  });
}

/* ---------- 输出 ---------- */
const pad = (s, n) => {
  const str = String(s);
  const w = [...str].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 2 : 1), 0);
  return str + ' '.repeat(Math.max(0, n - w));
};

console.log('');
console.log('变异测试 · 验证台能不能抓到已知 bug');
console.log('='.repeat(78));
console.log(pad('编号', 6) + pad('埋的 bug', 28) + pad('结果', 8) + pad('预期抓到', 14) + '实际抓到');
console.log('-'.repeat(78));
results.forEach(r => {
  const verdict = !r.applied ? '未打入' : (r.caught ? (r.hitExpected ? '抓到' : '偏抓') : '逃逸');
  console.log(pad(r.id, 6) + pad(r.name, 28) + pad(verdict, 8) + pad(r.expect, 14) + (r.by.join(' ') || '—'));
});
console.log('-'.repeat(78));

const applied = results.filter(r => r.applied).length;
const caught = results.filter(r => r.caught).length;
const hitExp = results.filter(r => r.hitExpected).length;
const escaped = results.filter(r => r.applied && !r.caught);

console.log('打入变异 ' + applied + ' / ' + MUTANTS.length);
console.log('被抓到   ' + caught + '（其中命中预期断言 ' + hitExp + '）');
console.log('逃逸     ' + escaped.length + (escaped.length ? '：' + escaped.map(r => r.id).join(' ') : ''));
console.log('='.repeat(78));
console.log(escaped.length === 0 ? 'PASS  没有变异逃逸，这套断言是能咬人的' : 'FAIL  有变异逃逸，测试套件存在盲区');
console.log('');

const rep = [];
rep.push('# 变异测试记录');
rep.push('');
rep.push(`运行时刻：${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC（运行时刻，不是数据产生时刻）`);
rep.push('');
rep.push('## 这一节是干什么的');
rep.push('');
rep.push('穷举验证全部通过，可能是代码真的好，也可能是断言太弱、根本咬不动。');
rep.push('要分清这两种情况，只能往引擎里故意埋已知的坏改动，看验证台抓不抓得到。');
rep.push('');
rep.push('抓不到就等于那个位置有盲区——比代码本身有 bug 更危险，因为它会让人以为"已经验过了"。');
rep.push('');
rep.push('## 结果');
rep.push('');
rep.push('| 编号 | 埋的 bug | 结果 | 预期抓到 | 实际抓到 |');
rep.push('| --- | --- | --- | --- | --- |');
results.forEach(r => {
  const verdict = !r.applied ? '未打入' : (r.caught ? (r.hitExpected ? '抓到' : '偏抓') : '**逃逸**');
  rep.push(`| ${r.id} | ${r.name} | ${verdict} | ${r.expect} | ${r.by.join(' ') || '—'} |`);
});
rep.push('');
rep.push(`打入 ${applied} 个，抓到 ${caught} 个（命中预期断言 ${hitExp} 个），逃逸 ${escaped.length} 个。`);
rep.push('');
rep.push('## 这一轮被变异测试改正的三个问题');
rep.push('');
rep.push('1. 门槛断言原本拿被测常量 `MIN_SAMPLE` 去比被测代码，把门槛改成 0 也会自己跟自己一致——等于没验。已改为对规格（300 / 50）断言。');
rep.push('2. 原来的用例集里没有感叹号密集的待检文本，所以"叹息号密度算成负数"这种错完全测不出来。已把待检语体单列一维，加上感叹问号与无标点两个极端。');
rep.push('3. 原来的变异脚本只数逐用例 CSV，漏掉不变性与规格那一层，导致断点避让的错报成"逃逸"。已改为只读 `验证汇总.json`。');
rep.push('');
fs.writeFileSync(path.join(HERE, '变异测试记录.md'), rep.join('\n'), 'utf8');

process.exit(escaped.length === 0 ? 0 : 1);
