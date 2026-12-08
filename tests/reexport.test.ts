import test from 'node:test';
import assert from 'node:assert/strict';
import type {Corpus, Snapshot} from '../src/model.js';
import {buildSnapshot, readSnapshot, appendReviews} from '../src/review/snapshot.js';
import {
  relocate, correspondLedger, readLedger, carryOutcome,
  type ReexportReport
} from '../src/review/reexport.js';
import {answer} from '../src/resolve/decision.js';
import {fixture, one, header, choice, approval} from './support.js';
import {locateLayout, semanticFragmentDiff} from '../src/text/normalize.js';

async function delivered() {
  const oldCorpus=await fixture<Corpus>('reexport-old');
  const pkg=await fixture<Record<string,unknown>>('reexport-package');
  const request=await fixture<{package:string;mappings:Array<{oldFact:string;newFact:string;reviewer:string;reason:string}>}>('reexport-correspondence');
  const oldSnap=buildSnapshot(oldCorpus);
  return {oldCorpus,pkg,request,oldSnap,newText:(pkg.corpus as Corpus).documents[0].text};
}

function packageOf(oldSnap:Snapshot,newCorpus:Corpus,extra:Record<string,unknown>={}){
  const newSnap=buildSnapshot(newCorpus);
  return {
    schema:1,kind:'notice-reexport',
    proof:{package:'unit-pkg',document:'scratch',version:1,exportId:'e1',exporter:'测试导出',
      exportedAt:'2026-12-08',oldFingerprint:oldSnap.fingerprint,newFingerprint:newSnap.fingerprint},
    corpus:newCorpus,...extra
  };
}
const emptyRequest={package:'unit-pkg',mappings:[]};

test('交付来件只把重复金额与一处真变化判为需要编辑判断',async()=>{
  const {oldSnap,pkg,request,newText}=await delivered();
  const report=relocate(oldSnap,pkg);
  assert.equal(report.schema,1);
  assert.equal(report.summary.oldFacts,6);
  assert.equal(report.summary.newFacts,7);
  assert.equal(report.summary.layoutRelocated,4);
  assert.equal(report.summary.semanticChange,1);
  assert.equal(report.summary.duplicateChoice,1);
  assert.equal(report.summary.missingInNew,0);
  assert.equal(report.summary.judgmentRequired,2);
  assert.equal(report.summary.carryableWithDecision,4);
  assert.equal(report.summary.inFlightEntries,6);
  assert.equal(report.summary.receiptDecisions,6);
  assert.equal(report.inFlight.batch,'pq007-inflight-20261208');

  // 所有新坐标都必须是新原文上可 slice 复核的真实 UTF-16 片段。
  const checkAnchor=(start:number,end:number,text:string)=>{
    assert.ok(Number.isInteger(start)&&Number.isInteger(end));
    assert.equal(newText.slice(start,end),text);
  };
  for (const link of report.links){
    for (const anchor of link.anchors) if (anchor.current) checkAnchor(anchor.current.start,anchor.current.end,anchor.current.text);
    for (const candidate of link.candidates){
      assert.ok(candidate.sentence);
      checkAnchor(candidate.sentence!.start,candidate.sentence!.end,candidate.sentence!.text);
      for (const anchor of candidate.anchors) if (anchor.current) checkAnchor(anchor.current.start,anchor.current.end,anchor.current.text);
    }
  }

  const hourlyOld=oldSnap.facts.find(f=>f.kind==='rate'&&f.cents===2150)!;
  const hourly=report.links.find(l=>l.oldFactId===hourlyOld.id)!;
  assert.equal(hourly.kind,'layout-relocated');
  const amount=hourly.anchors.find(a=>a.role==='amount')!;
  assert.equal(amount.match,'normalized');
  assert.equal(amount.current!.text,'２１．５０元／小时');
  assert.ok(amount.transforms.some(t=>t.includes('全角')));
  assert.equal(hourly.previousSentence?.text,'小时最低工资调整为21.50元/小时。');
  assert.equal(hourly.currentSentence?.text,'小时最低工资调整为２１．５０元／小时。');
  assert.equal(hourly.inFlight.inManifest,true);
  assert.equal(hourly.inFlight.receiptReturned,true);
  assert.equal(hourly.carry.eligible,true);
  assert.equal(hourly.carry.decisionSource,'in-flight-receipt');

  const dup=report.links.find(l=>l.kind==='duplicate-choice')!;
  assert.equal(dup.candidates.length,2);
  assert.equal(dup.candidates[0].factId,request.mappings[0].newFact);
  assert.equal(dup.candidates[0].suggested,true);
  assert.ok(dup.candidates[0].contextScore>=0.75);
  assert.match(dup.previousSentence!.text,/月最低工资调整为2,160元\/月；$/);
  assert.ok(dup.carry.blockedCode==='duplicate-awaiting-correspondence');
  assert.ok((dup.judgmentExplanation??'').includes('两个'));

  const night=report.links.find(l=>l.kind==='semantic-change')!;
  assert.ok(night.guards.some(g=>g.code==='negation'&&g.detail.includes('不')));
  assert.ok(night.semanticDiffs.some(d=>d.field==='treatment'&&d.previous==='excluded'&&d.current==='included'));
  assert.equal(night.carry.blockedCode,'semantic-change-needs-recheck');
  assert.equal(night.inFlight.decision?.decision,'approve');
});

test('手工对应台账可回查，carry 只沿用被确认候选，未核另一出处与语义变化均回待核对',async()=>{
  const {oldSnap,pkg,request}=await delivered();
  const report=relocate(oldSnap,pkg);
  const dup=report.links.find(l=>l.kind==='duplicate-choice')!;
  const night=report.links.find(l=>l.kind==='semantic-change')!;
  const chosenId=request.mappings[0].newFact;
  const otherId=dup.candidates[1].factId;

  const ledger=correspondLedger(oldSnap,pkg,request);
  assert.equal(ledger.mappings[0].linkId,dup.linkId);
  assert.equal(ledger.mappings[0].newFact,chosenId);
  const reloadedLedger=readLedger(JSON.parse(JSON.stringify(ledger)));
  assert.equal(reloadedLedger.digest,ledger.digest);

  const outcome=carryOutcome(oldSnap,pkg,reloadedLedger);
  assert.equal(outcome.carry.counts.applied,5);
  assert.equal(outcome.carry.counts.blocked,1);
  assert.equal(outcome.carry.blocked[0].code,'semantic-change-needs-recheck');
  const manual=outcome.carry.applied.find(a=>a.via==='manual-correspondence')!;
  assert.equal(manual.oldFactId,request.mappings[0].oldFact);
  assert.equal(manual.newFactId,chosenId);
  const receiptLayout=outcome.carry.applied.filter(a=>a.via==='in-flight-receipt');
  assert.equal(receiptLayout.length,4);

  const carried=outcome.snapshot;
  assert.equal(carried.review.length,5);
  // 写出再读回：快照完整性与 origin 链条都要通过重新抽取核对。
  const reloaded=readSnapshot(JSON.parse(JSON.stringify(carried)));
  assert.equal(reloaded.review.length,5);
  const reviewByFact=new Map(reloaded.review.map(r=>[r.fact,r]));
  const chosenReview=reviewByFact.get(chosenId)!;
  assert.equal(chosenReview.decision,'approve');
  assert.equal(chosenReview.origin?.via,'manual-correspondence');
  assert.equal(chosenReview.origin?.oldFact,request.mappings[0].oldFact);
  assert.equal(chosenReview.origin?.ledgerId,reloadedLedger.id);
  assert.equal(chosenReview.origin?.correspondence?.reviewer,request.mappings[0].reviewer);
  assert.ok(chosenReview.origin?.carryReason.includes('林旬'));
  // 未被选中的另一候选没有任何核对记录，不沿用旧结论。
  assert.equal(reviewByFact.has(otherId),false);
  // 语义变化的新事实回到待核对。
  assert.equal(reviewByFact.has(night.newFactId!),false);

  const result=answer(carried,choice());
  assert.equal(result.rate.chosen?.id,chosenId);
  assert.equal(result.rate.chosen?.cents,216000);
  const amountRef=result.rate.chosen!.references.find(r=>r.role==='amount')!;
  const pkgText=(pkg.corpus as Corpus).documents[0].text;
  assert.equal(pkgText.slice(amountRef.span.start,amountRef.span.end),amountRef.span.text);
  assert.ok(result.rate.excluded.some(e=>e.id===otherId&&e.reason==='pending-review'));
  const nightResult=result.components.find(c=>c.component==='night-allowance')!.result;
  assert.equal(nightResult.chosen,null);
  assert.ok(nightResult.excluded.some(e=>e.id===night.newFactId&&e.reason==='pending-review'));
  const overtime=result.components.find(c=>c.component==='overtime')!.result;
  assert.equal(overtime.chosen?.treatment,'excluded');
  assert.equal(overtime.chosen?.id,reloaded.facts.find(f=>f.kind==='component'&&f.component==='overtime')!.id);

  // 旧快照文件原样可独立打开，且不含任何沿用结果。
  const oldAgain=readSnapshot(JSON.parse(JSON.stringify(oldSnap)));
  assert.equal(oldAgain.review.length,0);
  assert.equal(answer(oldAgain,choice()).rate.chosen,null);
});

test('台账摘要、候选范围与指纹绑定被破坏时拒绝接收',async()=>{
  const {oldSnap,pkg,request}=await delivered();
  const ledger=correspondLedger(oldSnap,pkg,request);
  assert.throws(()=>carryOutcome(oldSnap,pkg,{...ledger,digest:'0'.repeat(64)}),/台账摘要不一致/);
  const badTarget={...request,mappings:[{...request.mappings[0],newFact:'0'.repeat(32)}]};
  assert.throws(()=>correspondLedger(oldSnap,pkg,badTarget),/候选证据中/);
  const layoutOld=oldSnap.facts.find(f=>f.kind==='rate'&&f.cents===2150)!;
  assert.throws(()=>correspondLedger(oldSnap,pkg,{package:request.package,mappings:[{
    oldFact:layoutOld.id,newFact:request.mappings[0].newFact,reviewer:'甲',reason:'越界'}]}),/双份候选/);
  const other=buildSnapshot({...(await fixture<Corpus>('reexport-old')),edition:'changed-edition'});
  assert.throws(()=>relocate(other,pkg),/旧快照指纹/);
  // 去掉证明指纹后，旧交接单仍绑定旧快照指纹，换快照必须拒绝。
  const pkgWithoutBinding={...pkg,proof:{...(pkg.proof as Record<string,unknown>),oldFingerprint:undefined,newFingerprint:undefined}};
  assert.throws(()=>relocate(other,pkgWithoutBinding),/交接单版本不适用当前快照/);
});

test('旧快照已有核对决定时，纯版式重定位可经空台账直接沿用',()=>{
  const corpus=one(header+'\n月最低工资调整为2200元/月。\n加班工资不计入。');
  const oldSnap=buildSnapshot(corpus);
  const reviewed=appendReviews(oldSnap,oldSnap.facts.filter(f=>f.modality==='active')
    .map(f=>approval(oldSnap,f)));
  const newCorpus=one('档案说明行\n'+header+'\n月最低工资调整为２２００元／月。\n加班工资不计入');
  const pkg=packageOf(reviewed,newCorpus);
  const report=relocate(reviewed,pkg);
  assert.equal(report.summary.layoutRelocated,2);
  assert.equal(report.summary.judgmentRequired,0);
  const ledger=correspondLedger(reviewed,pkg,emptyRequest);
  const outcome=carryOutcome(reviewed,pkg,ledger);
  assert.equal(outcome.carry.counts.applied,2);
  assert.deepEqual(outcome.carry.applied.map(a=>a.via),['old-review','old-review']);
  assert.equal(outcome.snapshot.review.length,2);
  for (const item of outcome.snapshot.review) assert.equal(item.origin?.via,'old-review');
  const result=answer(outcome.snapshot,choice());
  assert.equal(result.rate.chosen?.cents,220000);
  const amount=result.rate.chosen!.references.find(r=>r.role==='amount')!;
  assert.equal(newCorpus.documents[0].text.slice(amount.span.start,amount.span.end),'２２００元／月');
});

test('语义守卫识别负号、否定、单位、归属与辖区，定位映射回到真实原文',()=>{
  assert.ok(semanticFragmentDiff('2000元/月','-2000元/月','amount').some(h=>h.code==='sign'));
  assert.ok(semanticFragmentDiff('2160元/月','2160元/小时','amount').some(h=>h.code==='unit'));
  assert.ok(semanticFragmentDiff('夜班津贴不计入','夜班津贴计入','treatment').some(h=>h.code==='negation'));
  assert.ok(semanticFragmentDiff('雾岫市','泽桥区','scope').some(h=>h.code==='jurisdiction'));
  assert.ok(semanticFragmentDiff('报道提到“2600元/月”','转述称「2600元/月」','clause').some(h=>h.code==='attribution'));
  const hay='前言　２１．５０元／小时　后记';
  const found=locateLayout(hay,'21.50元/小时');
  assert.ok(found);
  assert.equal(hay.slice(found!.start,found!.end),'２１．５０元／小时');
  // 规范化键的索引绝不能直接当作坐标：命中区间是原文中的全角片段。
  assert.notEqual(hay.indexOf('21.50'),found!.start);
});

test('单位变化与负号来件都不会被当作纯排版沿用',()=>{
  const unitOld=one(header+'\n月最低工资调整为2160元/月。');
  const unitNew=one(header+'\n月最低工资调整为2160元/小时。');
  const unitPkg=packageOf(buildSnapshot(unitOld),unitNew);
  const unitReport=relocate(buildSnapshot(unitOld),unitPkg) as ReexportReport;
  const unitLink=unitReport.links[0];
  assert.equal(unitLink.kind,'semantic-change');
  assert.ok(unitLink.semanticDiffs.some(d=>d.field==='basis'));
  assert.ok(unitLink.guards.some(g=>g.code==='unit'));
  const unitLedger=correspondLedger(buildSnapshot(unitOld),unitPkg,emptyRequest);
  const unitCarry=carryOutcome(buildSnapshot(unitOld),unitPkg,unitLedger);
  assert.equal(unitCarry.carry.counts.applied,0);
  assert.equal(unitCarry.carry.counts.blocked,1);

  const signOld=one(header+'\n月最低工资调整为2000元/月。');
  const signNew=one(header+'\n月最低工资调整为-2000元/月。');
  const signPkg=packageOf(buildSnapshot(signOld),signNew);
  const signReport=relocate(buildSnapshot(signOld),signPkg);
  const signLink=signReport.links[0];
  assert.equal(signLink.kind,'missing-in-new');
  assert.ok(signLink.guards.some(g=>g.code==='sign'));
  assert.ok(/amount-invalid|问题证据/.test(signLink.judgmentExplanation??''));
});

test('辖区变化的条款对会产生 scope 字段差异并阻断沿用',()=>{
  const oldCorpus=one('一、雾岫市自2026年2月1日起正式施行\n月最低工资调整为2200元/月。');
  const newCorpus=one('一、泽桥区自2026年2月1日起正式施行\n月最低工资调整为2200元/月。');
  const oldSnap=buildSnapshot(oldCorpus);
  const pkg=packageOf(oldSnap,newCorpus);
  const report=relocate(oldSnap,pkg);
  const link=report.links[0];
  assert.equal(link.kind,'semantic-change');
  assert.ok(link.semanticDiffs.some(d=>d.field==='scope.place'&&d.previous==='mist'&&d.current==='lake'));
  assert.equal(link.carry.blockedCode,'semantic-change-needs-recheck');
});
