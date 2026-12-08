import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {readJson} from '../src/storage/local.js';
import type {Manifest} from '../src/review/handoff.js';
import type {Answer,Snapshot} from '../src/model.js';
import type {ReexportReport,CorrespondenceLedger} from '../src/review/reexport.js';

function run<T>(...args:string[]):T {
  const raw=execFileSync(process.execPath,['dist/src/cli.js',...args],{encoding:'utf8',timeout:15000});
  return JSON.parse(raw) as T;
}
const folder=await mkdtemp(join(tmpdir(),'wage-desk-'));
try {
  const candidate=join(folder,'candidate.json');
  const approval=join(folder,'reviewed.json');
  const sheetFile=join(folder,'assignment.json');
  const returns=join(folder,'return.json');
  run('extract','fixtures/demo.json','--out',candidate);
  const before=run<Answer>('check',candidate,'fixtures/case.json');
  assert.equal(before.rate.chosen,null);
  assert.ok(before.rate.excluded.some(row=>row.reason==='pending-review'));
  run('manifest',candidate,'fixtures/manifest-filter.json','--out',sheetFile);
  const sheet=await readJson(sheetFile) as Manifest;
  assert.ok(sheet.entries.length>3);
  assert.ok(sheet.entries.some(row=>row.area==='lake'&&row.role==='rate'));
  await writeFile(returns,JSON.stringify({
    batch:sheet.batch,manifest:sheet.digest,
    decisions:sheet.entries.map(row=>({fact:row.id,decision:'approve',reviewer:'样例核对人',reason:'已按样例原文核对日期、地区及金额口径'}))
  }),'utf8');
  const handoff=run<{review:{applied:number}}>('receive',candidate,sheetFile,returns,'--out',approval);
  assert.equal(handoff.review.applied,sheet.entries.length);
  const accepted=await readJson(approval) as Snapshot;
  assert.equal(accepted.review.length,sheet.entries.length);
  const after=run<Answer>('check',approval,'fixtures/case.json');
  assert.equal(after.rate.chosen?.cents,2300);
  assert.equal(after.rate.chosen?.document,'lake-addon');
  assert.ok(after.rate.chosen?.references.some(ref=>ref.span.text==='23元/小时'));
  assert.equal(after.components.find(row=>row.component==='heat-allowance')!.result.chosen?.treatment,'excluded');
  const gate=run<{verdict:string}>('gate',approval,'fixtures/book.json','fixtures/quality-policy.json');
  assert.equal(gate.verdict,'pass');

  // —— 重新导出：有来源证明的版式更新、重定位差异、手工对应与在途回单接收 ——
  const reOld=join(folder,'reexport-old.snapshot.json');
  const reNew=join(folder,'reexport-new.snapshot.json');
  const reReportFile=join(folder,'reexport-relocation.json');
  const reLedgerFile=join(folder,'reexport-ledger.json');
  const reCarriedFile=join(folder,'reexport-carried.json');
  const reSourceQuery=join(folder,'reexport-source-query.json');
  run('extract','fixtures/reexport-old.json','--out',reOld);
  run('extract','fixtures/reexport-new.json','--out',reNew);
  run('reexport',reOld,'fixtures/reexport-package.json','--out',reReportFile);
  const report=await readJson(reReportFile) as ReexportReport;
  assert.equal(report.summary.layoutRelocated,4);
  assert.equal(report.summary.semanticChange,1);
  assert.equal(report.summary.duplicateChoice,1);
  assert.equal(report.summary.judgmentRequired,2);
  assert.equal(report.summary.carryableWithDecision,4);
  const duplicate=report.links.find(l=>l.kind==='duplicate-choice')!;
  assert.equal(duplicate.candidates.length,2);
  assert.ok(duplicate.previousSentence?.text.includes('2,160元/月；'));
  const semantic=report.links.find(l=>l.kind==='semantic-change')!;
  assert.ok(semantic.guards.some(g=>g.code==='negation'));
  const hourly=report.links.find(l=>l.kind==='layout-relocated'&&l.anchors.some(a=>a.role==='amount'&&a.current?.text==='２１．５０元／小时'))!;
  assert.ok(hourly&&hourly.carry.eligible);
  const packageFile=await readJson('fixtures/reexport-package.json') as {corpus:{documents:Array<{text:string}>}};
  const newNoticeText=packageFile.corpus.documents[0].text;
  for (const link of report.links){
    for (const anchor of link.anchors) if (anchor.current){
      assert.equal(newNoticeText.slice(anchor.current.start,anchor.current.end),anchor.current.text);
    }
    for (const candidate of link.candidates){
      assert.equal(newNoticeText.slice(candidate.sentence!.start,candidate.sentence!.end),candidate.sentence!.text);
      for (const anchor of candidate.anchors) if (anchor.current){
        assert.equal(newNoticeText.slice(anchor.current.start,anchor.current.end),anchor.current.text);
      }
    }
  }
  const correspondence=await readJson('fixtures/reexport-correspondence.json') as {
    package:string;mappings:Array<{oldFact:string;newFact:string;reviewer:string;reason:string}>};
  run('correspond',reOld,'fixtures/reexport-package.json','fixtures/reexport-correspondence.json','--out',reLedgerFile);
  const ledger=await readJson(reLedgerFile) as CorrespondenceLedger;
  assert.equal(ledger.mappings[0].newFact,correspondence.mappings[0].newFact);
  run('carry',reOld,'fixtures/reexport-package.json',reLedgerFile,'--out',reCarriedFile);
  const carried=await readJson(reCarriedFile) as Snapshot;
  assert.equal(carried.review.length,5);
  const carriedReviews=new Map(carried.review.map(r=>[r.fact,r]));
  assert.equal(carriedReviews.get(correspondence.mappings[0].newFact)?.origin?.via,'manual-correspondence');
  assert.equal(carriedReviews.has(duplicate.candidates[1].factId),false);
  assert.equal(carriedReviews.has(semantic.newFactId!),false);
  const reCase=run<Answer>('check',reCarriedFile,'fixtures/reexport-case.json');
  assert.equal(reCase.rate.chosen?.cents,216000);
  assert.equal(reCase.rate.chosen?.id,correspondence.mappings[0].newFact);
  const reTrace=run<{amount:{status:string;excluded:Array<{id:string;reason:string}>};
    treatments:Array<{component:string;result:{status:string;chosen:null|{semantic:{treatment:string}};excluded:Array<{id:string;reason:string}>}}>}>
    ('trace',reCarriedFile,'fixtures/reexport-case.json');
  assert.equal(reTrace.amount.status,'resolved');
  assert.ok(reTrace.amount.excluded.some(row=>row.id===duplicate.candidates[1].factId&&row.reason==='pending-review'));
  const night=reTrace.treatments.find(row=>row.component==='night-allowance')!;
  assert.equal(night.result.status,'missing');
  assert.ok(night.result.excluded.some(row=>row.id===semantic.newFactId&&row.reason==='pending-review'));
  // 旧版快照仍可单独打开，并能查到旧版原句与坐标。
  await writeFile(reSourceQuery,JSON.stringify({document:'city',version:1}),'utf8');
  const dossier=run<{outline:Array<{span:{start:number;end:number;text:string};line:number}>}>('source',reOld,reSourceQuery);
  const oldClause=dossier.outline.find(ref=>ref.span.text==='月最低工资调整为2,160元/月');
  assert.ok(oldClause);
  assert.equal(oldClause?.line,2);
  const oldQueue=run<{pending:number;approved:number}>('queue',reOld);
  assert.equal(oldQueue.approved,0);
  assert.ok(oldQueue.pending>=6);

  process.stdout.write(JSON.stringify({
    completed:'原文抽取、核对交接、地区和用工条件查询、证据溯源、精确标注校验、重新导出重定位与回单接收',
    cited:after.rate.chosen?.references.map(ref=>ref.span.text),
    approved:accepted.review.length,policy:gate.verdict,
    reexport:{
      judgmentRequired:report.summary.judgmentRequired,
      layoutRelocated:report.summary.layoutRelocated,
      duplicateChoice:report.summary.duplicateChoice,
      semanticChange:report.summary.semanticChange,
      carried:carried.review.length,
      blocked:1,
      chosenCandidate:reCase.rate.chosen?.id.slice(0,8),
      unchosenCandidatePending:reTrace.amount.excluded.some(row=>row.reason==='pending-review'),
      semanticFactBackToPending:night.result.status==='missing',
      oldSentence:oldClause?.span.text,
      oldCoordinates:[oldClause?.span.start,oldClause?.span.end]
    }
  })+'\n');
} finally {
  await rm(folder,{recursive:true});
}
