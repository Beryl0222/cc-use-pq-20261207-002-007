// 生成“重新导出来件”交付夹具：
//   fixtures/reexport-package.json         带来源证明 + 在途交接单/回单的来件
//   fixtures/reexport-correspondence.json  编辑对手工双候选的对应确认记录（correspond 输入）
// 用法：npm run build && node scripts/build-reexport-fixtures.mjs
// 夹具中的交接单摘要、事实编号、指纹都由仓库代码实际计算，不能手写。
import {readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {dirname,resolve} from 'node:path';
import {buildSnapshot} from '../dist/src/review/snapshot.js';
import {manifest} from '../dist/src/review/handoff.js';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const read=name=>readFile(resolve(root,'fixtures',name),'utf8').then(JSON.parse);
const write=(name,value)=>writeFile(resolve(root,'fixtures',name),JSON.stringify(value,null,2)+'\n','utf8');

const oldCorpus=await read('reexport-old.json');
const newCorpus=await read('reexport-new.json');
const oldSnap=buildSnapshot(oldCorpus);
const newSnap=buildSnapshot(newCorpus);

const sheet=manifest(oldSnap,{batch:'pq007-inflight-20261208',documents:['city'],maximum:50});
if (sheet.entries.length!==6) {
  throw new Error(`旧版应抽出 6 个可核对事实，实际交接单 ${sheet.entries.length}`);
}
const receipt={
  batch:sheet.batch,
  manifest:sheet.digest,
  decisions:sheet.entries.map(entry=>({
    fact:entry.id,
    decision:'approve',
    reviewer:'在途回单核对员·周砚',
    reason:'回单已按旧版原句核对地区、生效日期、金额单位与列表语境；若重定位证明仅为版式变化，同意随重定位结果沿用。'
  }))
};

const oldAmount=oldSnap.facts.find(f=>f.kind==='rate'&&f.basis==='monthly'&&f.cents===216000);
if (!oldAmount) throw new Error('旧快照缺少 2,160 元月金额事实');
const newAmounts=newSnap.facts.filter(f=>f.kind==='rate'&&f.basis==='monthly'&&f.cents===216000);
if (newAmounts.length!==2) throw new Error(`新原文应含两份 2,160 元候选，实际 ${newAmounts.length}`);
const chosen=newAmounts.find(f=>f.references.some(r=>r.role==='clause'&&r.span.text.startsWith('（一）')));
const other=newAmounts.find(f=>f.id!==chosen.id);
if (!chosen) throw new Error('未找到（一）候选');

const pkg={
  schema:1,
  kind:'notice-reexport',
  proof:{
    package:'pq-20261207-002-007-reexport',
    document:'city',
    version:1,
    exportId:'EXP-20261208-07',
    exporter:'档案组文本导出工具（第二次导出）',
    exportedAt:'2026-12-08',
    note:'同一通知的两种文本导出之二：换行、全角数字与列表显示重排；同标题下混入一段很像的旧例，并有一处否定词真实变化。',
    oldFingerprint:oldSnap.fingerprint,
    newFingerprint:newSnap.fingerprint
  },
  corpus:newCorpus,
  inFlight:{manifest:sheet,receipt}
};
await write('reexport-package.json',pkg);

const correspondence={
  package:pkg.proof.package,
  mappings:[{
    oldFact:oldAmount.id,
    newFact:chosen.id,
    reviewer:'档案核对员·林旬',
    reason:'两处同额候选均在“一、雾岫市自2026年2月1日起正式施行”语境下，范围与日期一致；（一）的条款核心“月最低工资调整为2,160元/月”与旧版原句逐字对应，（二）带“同题旧例，措辞近似，待人工辨认”说明语，属混入的另一出处。确认旧证据对应（一）的新片段；（二）未核，不沿用旧结论。'
  }]
};
await write('reexport-correspondence.json',correspondence);

console.log(JSON.stringify({
  oldFingerprint:oldSnap.fingerprint.slice(0,16),
  newFingerprint:newSnap.fingerprint.slice(0,16),
  manifestEntries:sheet.entries.length,
  oldAmount:oldAmount.id,
  chosenCandidate:chosen.id,
  otherCandidate:other.id,
  oldFacts:oldSnap.facts.map(f=>[f.id,f.kind,f.kind==='rate'?f.cents:f.treatment]),
  newFacts:newSnap.facts.map(f=>[f.id,f.kind,f.kind==='rate'?f.cents:f.treatment,f.clause])
},null,2));
