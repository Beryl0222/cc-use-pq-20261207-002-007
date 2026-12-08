import type {Clause, Fact, Finding, ReviewItem, ReviewOrigin, Snapshot, SourceRef} from '../model.js';
import {Places} from '../core/corpus.js';
import {array, hash, InputError, key, lex, need, numeric, parseDate, props, string, unique} from '../core/value.js';
import {extract} from '../extract/interpret.js';
import {lcsRatio, layoutKey, layoutTransforms, semanticFragmentDiff, type SemanticHit} from '../text/normalize.js';
import {appendReviews, buildSnapshot, factFingerprint} from './snapshot.js';
import {readManifest, readReturn, type Manifest, type ReturnDecision} from './handoff.js';

/* ============================== 来件与证明 ============================== */

export interface ReexportProof {
  package:string;
  document:string;
  version:number;
  exportId:string;
  exporter:string;
  exportedAt:string;
  note?:string;
  oldFingerprint?:string;
  newFingerprint?:string;
}
export interface ReexportPackage {
  proof:ReexportProof;
  corpus:unknown;
  inFlight?:{manifest:unknown;receipt?:unknown};
}

const HEX64=/^[a-f0-9]{64}$/;

export function readReexportPackage(raw:unknown):ReexportPackage {
  const envelope=props(raw,['schema','kind','proof','corpus'],['inFlight']);
  need(envelope.schema===1,'reexport-schema','来件 schema 版本不受支持');
  need(envelope.kind==='notice-reexport','reexport-kind','来件类型应为 notice-reexport（同一通知的重新导出来件）');
  const p=props(envelope.proof,
    ['package','document','version','exportId','exporter','exportedAt'],
    ['note','oldFingerprint','newFingerprint']);
  const proof:ReexportProof={
    package:key(p.package,'来件编号'),
    document:key(p.document,'通知来源编号'),
    version:numeric(p.version,1,100000,'通知版本'),
    exportId:string(p.exportId,'导出标识',80),
    exporter:string(p.exporter,'导出方',80),
    exportedAt:parseDate(p.exportedAt)
  };
  if (p.note!==undefined) proof.note=string(p.note,'来源说明',500);
  if (p.oldFingerprint!==undefined){
    need(typeof p.oldFingerprint==='string'&&HEX64.test(p.oldFingerprint),'proof-fingerprint','证明中的旧快照指纹格式无效');
    proof.oldFingerprint=p.oldFingerprint;
  }
  if (p.newFingerprint!==undefined){
    need(typeof p.newFingerprint==='string'&&HEX64.test(p.newFingerprint),'proof-fingerprint','证明中的新快照指纹格式无效');
    proof.newFingerprint=p.newFingerprint;
  }
  let inFlight:ReexportPackage['inFlight'];
  if (envelope.inFlight!==undefined){
    const f=props(envelope.inFlight,['manifest'],['receipt']);
    inFlight={manifest:f.manifest,...(f.receipt===undefined?{}:{receipt:f.receipt})};
  }
  return {proof,corpus:envelope.corpus,...(inFlight?{inFlight}:{})};
}

/* ============================== 报告类型 ============================== */

export interface RefLoc {
  document:string;version:number;role:SourceRef['role'];
  start:number;end:number;text:string;
}
export interface EvidenceAnchor {
  role:SourceRef['role'];
  previous:RefLoc|null;
  current:RefLoc|null;
  match:'identical'|'normalized'|'changed'|'missing';
  transforms:string[];
  semanticHits:SemanticHit[];
}
export interface SentenceLoc {
  clause:number;start:number;end:number;text:string;
}
export interface FieldDiff {
  field:string;previous:unknown;current:unknown;
}
export interface CandidateLink {
  factId:string;
  score:number;
  suggested:boolean;
  anchorScore:number;
  clauseScore:number;
  contextScore:number;
  sentence:SentenceLoc|null;
  anchors:EvidenceAnchor[];
  semanticDiffs:FieldDiff[];
  guards:SemanticHit[];
}
export type LinkKind='layout-relocated'|'semantic-change'|'duplicate-choice'|'missing-in-new';

export interface InFlightStatus {
  batch:string|null;
  manifestDigest:string|null;
  inManifest:boolean;
  receiptReturned:boolean;
  decision:ReturnDecision|null;
}
export interface CarryAssessment {
  eligible:boolean;
  decisionSource:'old-review'|'in-flight-receipt'|null;
  reason:string;
  blockedCode?:string;
}
export interface FactLink {
  linkId:string;
  kind:LinkKind;
  oldFactId:string|null;
  newFactId:string|null;
  suggestedNewFactId:string|null;
  candidates:CandidateLink[];
  previousSentence:SentenceLoc|null;
  currentSentence:SentenceLoc|null;
  anchors:EvidenceAnchor[];
  semanticDiffs:FieldDiff[];
  guards:SemanticHit[];
  context:{scopeMatch:boolean;periodMatch:boolean;modalityMatch:boolean;headingMatch:boolean};
  inFlight:InFlightStatus;
  oldReview:ReviewItem|null;
  carry:CarryAssessment;
  judgmentCode?:string;
  judgmentExplanation?:string;
}
export interface AddedRow {
  factId:string;kind:Fact['kind'];summary:string;clause:number;
  sentence:SentenceLoc|null;evidence:RefLoc[];
}
export interface ReexportSummary {
  oldFacts:number;newFacts:number;
  layoutRelocated:number;semanticChange:number;duplicateChoice:number;missingInNew:number;
  addedInExport:number;judgmentRequired:number;carryableWithDecision:number;
  inFlightEntries:number;receiptDecisions:number;
}
export interface ReexportReport {
  schema:1;
  package:string;
  proof:ReexportProof;
  old:{fingerprint:string;edition:string};
  current:{fingerprint:string;edition:string};
  target:{document:string;version:number};
  summary:ReexportSummary;
  links:FactLink[];
  added:AddedRow[];
  inFlight:{batch:string|null;manifestDigest:string|null;receiptReceived:number;valid:boolean};
  notes:string[];
}

/* ============================== 基础工具 ============================== */

function refLoc(ref:SourceRef):RefLoc {
  return {document:ref.document,version:ref.version,role:ref.role,
    start:ref.span.start,end:ref.span.end,text:ref.span.text};
}
function sentenceOf(text:string,clauses:Clause[],number:number):SentenceLoc|null {
  const clause=clauses.find(c=>c.number===number);
  if (!clause) return null;
  let tail=clause.range.end;
  if (clause.separator){
    while (tail<text.length&&/[ \t]/.test(text[tail])) tail++;
    if (text.startsWith(clause.separator,tail)) tail+=clause.separator.length;
  }
  return {clause:number,start:clause.range.start,end:tail,text:text.slice(clause.range.start,tail)};
}
function clauseRef(fact:Fact):SourceRef|null {
  return fact.references.find(r=>r.role==='clause')??null;
}
function headingKeys(fact:Fact):Set<string> {
  return new Set(fact.references.filter(r=>r.role==='heading').map(r=>layoutKey(r.span.text)));
}
function semanticIdentity(fact:Fact):string {
  const semantic=fact.kind==='rate'
    ?{kind:'rate' as const,basis:fact.basis,cents:fact.cents}
    :{kind:'component' as const,component:fact.component,treatment:fact.treatment};
  return hash({document:fact.document,version:fact.version,semantic,
    scope:fact.scope,period:fact.period,modality:fact.modality,authority:fact.authority});
}
function factLabel(fact:Fact):string {
  if (fact.kind==='rate') return `${fact.basis==='monthly'?'月':'小时'}金额 ${(fact.cents/100).toFixed(2)}`;
  return `${fact.component} ${fact.treatment==='included'?'计入':'不计入'}`;
}

function fieldDiffs(previous:Fact,current:Fact):FieldDiff[] {
  const out:FieldDiff[]=[];
  if (previous.kind!==current.kind){
    out.push({field:'kind',previous:previous.kind,current:current.kind});
    return out;
  }
  if (previous.kind==='rate'&&current.kind==='rate'){
    if (previous.basis!==current.basis) out.push({field:'basis',previous:previous.basis,current:current.basis});
    if (previous.cents!==current.cents) out.push({field:'cents',previous:previous.cents,current:current.cents});
  } else if (previous.kind==='component'&&current.kind==='component'){
    if (previous.component!==current.component) out.push({field:'component',previous:previous.component,current:current.component});
    if (previous.treatment!==current.treatment) out.push({field:'treatment',previous:previous.treatment,current:current.treatment});
  }
  if (previous.modality!==current.modality) out.push({field:'modality',previous:previous.modality,current:current.modality});
  if (previous.scope.place!==current.scope.place) out.push({field:'scope.place',previous:previous.scope.place,current:current.scope.place});
  if (hash(previous.scope.omit)!==hash(current.scope.omit)) out.push({field:'scope.omit',previous:previous.scope.omit,current:current.scope.omit});
  if (previous.scope.mode!==current.scope.mode) out.push({field:'scope.mode',previous:previous.scope.mode,current:current.scope.mode});
  if (previous.scope.group!==current.scope.group) out.push({field:'scope.group',previous:previous.scope.group,current:current.scope.group});
  if (hash(previous.period)!==hash(current.period)) out.push({field:'period',previous:previous.period,current:current.period});
  if (previous.authority!==current.authority) out.push({field:'authority',previous:previous.authority,current:current.authority});
  return out;
}

function pairAnchors(oldFact:Fact,newFact:Fact):EvidenceAnchor[] {
  const used=new Set<SourceRef>();
  const anchors:EvidenceAnchor[]=[];
  for (const oldRef of oldFact.references){
    const sameRole=newFact.references.filter(r=>r.role===oldRef.role&&!used.has(r));
    let best:SourceRef|null=null;
    let bestScore=0;
    const oldKey=layoutKey(oldRef.span.text);
    for (const candidate of sameRole){
      const newKey=layoutKey(candidate.span.text);
      let score=0;
      if (oldRef.span.text===candidate.span.text) score=1;
      else if (oldKey&&oldKey===newKey) score=0.95;
      else score=lcsRatio(oldKey,newKey)*0.9;
      if (score>bestScore){bestScore=score;best=candidate;}
    }
    if (best&&bestScore>=0.5){
      used.add(best);
      const match:EvidenceAnchor['match']=oldRef.span.text===best.span.text?'identical':
        layoutKey(oldRef.span.text)===layoutKey(best.span.text)?'normalized':'changed';
      anchors.push({
        role:oldRef.role,previous:refLoc(oldRef),current:refLoc(best),match,
        transforms:match==='normalized'?layoutTransforms(oldRef.span.text,best.span.text):[],
        semanticHits:semanticFragmentDiff(oldRef.span.text,best.span.text,oldRef.role)
      });
    } else {
      anchors.push({role:oldRef.role,previous:refLoc(oldRef),current:null,match:'missing',transforms:[],
        semanticHits:[]});
    }
  }
  return anchors;
}

function anchorQuality(anchors:EvidenceAnchor[]):number {
  if (!anchors.length) return 0;
  const weight={identical:1,normalized:0.92,changed:0.35,missing:0} as const;
  return anchors.reduce((sum,a)=>sum+weight[a.match],0)/anchors.length;
}

function contextMatch(oldFact:Fact,newFact:Fact){
  const scopeMatch=oldFact.scope.place===newFact.scope.place&&
    hash(oldFact.scope.omit)===hash(newFact.scope.omit)&&
    oldFact.scope.mode===newFact.scope.mode&&oldFact.scope.group===newFact.scope.group;
  const periodMatch=hash(oldFact.period)===hash(newFact.period);
  const modalityMatch=oldFact.modality===newFact.modality;
  const oldHeadings=headingKeys(oldFact);
  const newHeadings=headingKeys(newFact);
  const headingMatch=[...oldHeadings].some(k=>[...newHeadings].some(n=>k===n||lcsRatio(k,n)>=0.8));
  return {scopeMatch,periodMatch,modalityMatch,headingMatch};
}
function emptyContext(){return {scopeMatch:false,periodMatch:false,modalityMatch:false,headingMatch:false};}
function contextScore(c:ReturnType<typeof contextMatch>):number {
  return [c.scopeMatch,c.periodMatch,c.modalityMatch,c.headingMatch].filter(Boolean).length/4;
}

function dedupeHits(hits:SemanticHit[]):SemanticHit[] {
  const seen=new Set<string>();
  const out:SemanticHit[]=[];
  for (const hit of hits){
    const key=hit.code+'|'+hit.detail;
    if (seen.has(key)) continue;
    seen.add(key);out.push(hit);
  }
  return out;
}

function buildCandidate(oldFact:Fact,newFact:Fact,suggested:boolean,newText:string,newClauses:Clause[]):CandidateLink {
  const anchors=pairAnchors(oldFact,newFact);
  const oldClause=clauseRef(oldFact);
  const newClause=clauseRef(newFact);
  const clauseScore=oldClause&&newClause?lcsRatio(layoutKey(oldClause.span.text),layoutKey(newClause.span.text)):0;
  const ctx=contextMatch(oldFact,newFact);
  const aScore=anchorQuality(anchors);
  const score=Math.round((0.5*aScore+0.3*clauseScore+0.2*contextScore(ctx))*1000)/1000;
  const guards=dedupeHits(anchors.flatMap(a=>a.semanticHits));
  return {
    factId:newFact.id,score,suggested,anchorScore:Math.round(aScore*1000)/1000,
    clauseScore:Math.round(clauseScore*1000)/1000,contextScore:Math.round(contextScore(ctx)*1000)/1000,
    sentence:sentenceOf(newText,newClauses,newFact.clause),
    anchors,semanticDiffs:fieldDiffs(oldFact,newFact),guards
  };
}

function describeDrift(diffs:FieldDiff[],guards:SemanticHit[]):string {
  const parts=[
    ...diffs.map(d=>`${d.field}: ${JSON.stringify(d.previous)} → ${JSON.stringify(d.current)}`),
    ...guards.map(g=>g.detail)
  ];
  return parts.length?`语义差异：${parts.join('；')}`:'新旧条款存在语义差异，不能按版式更新沿用。';
}

function layoutCarryReason(anchors:EvidenceAnchor[]):string {
  const transforms=[...new Set(anchors.flatMap(a=>a.transforms))].filter(t=>t!=='identical');
  const priority:SourceRef['role'][]=['amount','treatment','date','scope','mode','group','modality','exception','heading','clause'];
  const chosen=anchors.filter(a=>a.current).sort((a,b)=>
    priority.indexOf(a.role)-priority.indexOf(b.role)||a.current!.start-b.current!.start);
  const anchorText=[...new Set(chosen.slice(0,4).map(a=>`“${a.current!.text}”`))].join('、');
  const layout=transforms.length?`差异仅为${[...new Set(transforms)].join('、')}`:'证据片段逐字一致';
  return `同一事实的语义字段（金额/待遇、口径、范围、日期、效力）完全保留；${layout}，关键证据已重锚到新原文片段 ${anchorText} 的真实 UTF-16 坐标。`;
}

function linkToIssue(oldFact:Fact,newExtraction:ReturnType<typeof extract>,issues:Finding[],newText:string,newClauses:Clause[]) {
  const oldClause=clauseRef(oldFact);
  let bestClause:Clause|null=null;
  let bestScore=0;
  if (oldClause){
    for (const c of newClauses){
      const score=lcsRatio(layoutKey(oldClause.span.text),layoutKey(c.range.text));
      if (score>bestScore){bestScore=score;bestClause=c;}
    }
  }
  if (!bestClause||bestScore<0.45){
    return {anchors:[] as EvidenceAnchor[],guards:[] as SemanticHit[],sentence:null as SentenceLoc|null,
      explanation:'新原文中未找到与旧条款足够接近的片段。'};
  }
  const clauseIssues=issues.filter(i=>i.clause===bestClause!.number);
  const issueRefs=clauseIssues.flatMap(i=>i.evidence);
  const pseudoNew:Fact={...oldFact,id:'__issue__',references:issueRefs};
  const anchors=pairAnchors(oldFact,pseudoNew);
  const guards=dedupeHits(anchors.flatMap(a=>a.semanticHits));
  const sentence=sentenceOf(newText,newClauses,bestClause.number);
  const codes=[...new Set(clauseIssues.map(i=>i.code))].join(',');
  return {
    anchors,guards,sentence,
    explanation:`对齐到新条款第 ${bestClause.number} 条（相似度 ${Math.round(bestScore*100)}%），但新抽取只留下问题证据（${codes||'无'}）；${describeDrift([],guards)}`
  };
}

/* ============================== 核心分析 ============================== */

interface Analysis {
  report:ReexportReport;
  newSnapshot:Snapshot;
  sheet:Manifest|null;
  returned:ReturnDecision[];
}

function analyze(oldSnapshot:Snapshot,packageRaw:unknown):Analysis {
  const pkg=readReexportPackage(packageRaw);
  const proof=pkg.proof;
  need(proof.oldFingerprint===undefined||proof.oldFingerprint===oldSnapshot.fingerprint,
    'proof-binding','来件来源证明中的旧快照指纹与当前旧快照不一致');
  const newSnapshot=buildSnapshot(pkg.corpus);
  need(proof.newFingerprint===undefined||proof.newFingerprint===newSnapshot.fingerprint,
    'proof-binding','来件来源证明中的新原文指纹与重新计算结果不一致（来件语料可能被改动）');

  const oldDoc=oldSnapshot.corpus.documents.find(d=>d.id===proof.document&&d.version===proof.version);
  need(oldDoc,'reexport-source','旧快照中找不到来源证明指向的通知：'+proof.document+'@'+proof.version);
  const newDoc=newSnapshot.corpus.documents.find(d=>d.id===proof.document&&d.version===proof.version);
  need(newDoc,'reexport-source','来件新语料中找不到同一通知：'+proof.document+'@'+proof.version);

  const oldPlaces=new Places(oldSnapshot.corpus.districts);
  const newPlaces=new Places(newSnapshot.corpus.districts);
  const oldExtraction=extract(oldDoc,oldPlaces);
  const newExtraction=extract(newDoc,newPlaces);

  // 在途交接单与回单必须仍绑定旧快照。
  let sheet:Manifest|null=null;
  let returned:ReturnDecision[]=[];
  if (pkg.inFlight){
    sheet=readManifest(oldSnapshot,pkg.inFlight.manifest);
    if (pkg.inFlight.receipt!==undefined){
      returned=readReturn(sheet,pkg.inFlight.receipt).decisions;
    }
  }
  const manifestById=new Map(sheet?.entries.map(e=>[e.id,e])??[]);
  const receiptById=new Map(returned.map(d=>[d.fact,d]));
  const oldReviewById=new Map(oldSnapshot.review.map(r=>[r.fact,r]));

  const oldFacts=oldSnapshot.facts.filter(f=>f.document===oldDoc.id&&f.version===oldDoc.version)
    .sort((a,b)=>a.clause-b.clause||lex(a.id,b.id));
  const newFacts=newSnapshot.facts.filter(f=>f.document===newDoc.id&&f.version===newDoc.version);

  const links:FactLink[]=[];
  const coveredNew=new Set<string>();
  let linkSeq=0;

  for (const oldFact of oldFacts){
    linkSeq++;
    const linkId=`L-${hash({package:proof.package,oldFact:oldFact.id,seq:linkSeq}).slice(0,12)}`;
    const previousSentence=sentenceOf(oldDoc.text,oldExtraction.clauses,oldFact.clause);

    // 候选：语义身份相同者优先；再辅以证据片段与条款语境相似者。
    const identity=semanticIdentity(oldFact);
    const scored=newFacts.map(nf=>({
      nf,
      candidate:buildCandidate(oldFact,nf,false,newDoc.text,newExtraction.clauses),
      strong:semanticIdentity(nf)===identity
    }));
    const strong=scored.filter(row=>row.strong)
      .sort((a,b)=>b.candidate.score-a.candidate.score||lex(a.nf.id,b.nf.id));
    const fuzzy=scored.filter(row=>!row.strong&&(row.candidate.anchorScore>=0.5||row.candidate.clauseScore>=0.55))
      .sort((a,b)=>b.candidate.score-a.candidate.score||lex(a.nf.id,b.nf.id));
    const ranked=[...strong,...fuzzy];
    for (const row of ranked) coveredNew.add(row.nf.id);

    const manifestEntry=manifestById.get(oldFact.id)??null;
    const receiptDecision=receiptById.get(oldFact.id)??null;
    const oldReview=oldReviewById.get(oldFact.id)??null;
    const inFlight:InFlightStatus={
      batch:sheet?.batch??null,manifestDigest:sheet?.digest??null,
      inManifest:manifestEntry!==null,receiptReturned:receiptDecision!==null,
      decision:receiptDecision
    };

    let kind:LinkKind;
    let candidates:CandidateLink[]=[];
    let newFactId:string|null=null;
    let suggestedNewFactId:string|null=null;
    let anchors:EvidenceAnchor[]=[];
    let semanticDiffs:FieldDiff[]=[];
    let guards:SemanticHit[]=[];
    let context=emptyContext();
    let currentSentence:SentenceLoc|null=null;
    let judgmentCode:string|undefined;
    let judgmentExplanation:string|undefined;
    let carryReason='';
    let blockedCode:string|undefined;
    let eligible=false;
    let decisionSource:CarryAssessment['decisionSource']=null;

    if (strong.length>=2){
      kind='duplicate-choice';
      candidates=strong.map((row,i)=>({...row.candidate,suggested:i===0}));
      suggestedNewFactId=candidates[0]?.factId??null;
      newFactId=suggestedNewFactId;
      const primary=strong[0];
      anchors=primary.candidate.anchors;semanticDiffs=primary.candidate.semanticDiffs;guards=primary.candidate.guards;
      context=contextMatch(oldFact,primary.nf);
      currentSentence=primary.candidate.sentence;
      judgmentCode='duplicate-amount-choice';
      judgmentExplanation=`旧事实“${factLabel(oldFact)}”的同一金额在新原文两个（或多个）小标题下出现，附近范围、日期与条款语境同样吻合；机器按语境给出排序建议，出处对应保持待人工选择。`;
      blockedCode='duplicate-awaiting-correspondence';
      carryReason='存在两个同额且同语境的候选证据，未经编辑手工确认对应关系前不得沿用旧结论。';
    } else if (strong.length===1){
      const row=strong[0];
      candidates=[{...row.candidate,suggested:true}];
      newFactId=row.nf.id;suggestedNewFactId=row.nf.id;
      anchors=row.candidate.anchors;semanticDiffs=row.candidate.semanticDiffs;guards=row.candidate.guards;
      context=contextMatch(oldFact,row.nf);
      currentSentence=row.candidate.sentence;
      const semanticDrift=semanticDiffs.length>0||guards.length>0||
        anchors.some(a=>a.match==='missing'&&a.role!=='clause'&&a.role!=='heading');
      if (semanticDrift){
        kind='semantic-change';
        judgmentCode='semantic-drift';
        judgmentExplanation=describeDrift(semanticDiffs,guards);
        blockedCode='semantic-change-needs-recheck';
        carryReason='重定位虽找到邻近片段，但金额符号、否定、单位、归属、辖区或事实字段发生语义变化，旧决定不能沿用，新事实回到待核对。';
      } else {
        kind='layout-relocated';
        carryReason=layoutCarryReason(anchors);
      }
    } else if (ranked.length>0){
      const row=ranked[0];
      kind='semantic-change';
      candidates=ranked.map(r=>({...r.candidate,suggested:r===row}));
      newFactId=row.nf.id;suggestedNewFactId=row.nf.id;
      anchors=row.candidate.anchors;semanticDiffs=row.candidate.semanticDiffs;guards=row.candidate.guards;
      context=contextMatch(oldFact,row.nf);
      currentSentence=row.candidate.sentence;
      judgmentCode='semantic-drift';
      judgmentExplanation=describeDrift(semanticDiffs,guards)||'新旧条款语境相近但事实语义身份不一致。';
      blockedCode='semantic-change-needs-recheck';
      carryReason='规范化只用于定位；对齐片段存在语义差异，必须重新核对，不能按纯排版沿用。';
    } else {
      const issue=linkToIssue(oldFact,newExtraction,newSnapshot.issues,newDoc.text,newExtraction.clauses);
      kind='missing-in-new';
      anchors=issue.anchors;guards=issue.guards;currentSentence=issue.sentence;
      judgmentCode='evidence-missing-or-invalid';
      judgmentExplanation=issue.explanation;
      blockedCode='source-missing';
      carryReason='新原文中没有可承接该事实的有效条款；若对应片段变成无效或问题证据，需按差异重新核对。';
    }

    const decisionPayload=oldReview??receiptDecision;
    if (kind==='layout-relocated'&&decisionPayload){
      eligible=true;
      decisionSource=oldReview?'old-review':'in-flight-receipt';
      carryReason+=(oldReview?` 旧快照已有 ${oldReview.reviewer} 的${oldReview.decision==='approve'?'批准':'退回'}记录；`
        :` 在途回单（批次 ${sheet?.batch??''}）含 ${receiptDecision!.reviewer} 的${receiptDecision!.decision==='approve'?'批准':'退回'}决定；`)
        +'范围与证据完整保留，可在接收时沿用。';
    } else if (kind==='layout-relocated'){
      carryReason+=' 旧快照与在途回单均无该事实的决定；重定位结果可供正常核对，暂无决定可沿用。';
    }

    links.push({
      linkId,kind,oldFactId:oldFact.id,newFactId,suggestedNewFactId,
      candidates,previousSentence,currentSentence,anchors,semanticDiffs,guards,context,
      inFlight,oldReview:oldReview??null,
      carry:{eligible,decisionSource,reason:carryReason,...(blockedCode?{blockedCode}:{})},
      ...(judgmentCode?{judgmentCode}:{}),...(judgmentExplanation?{judgmentExplanation}:{})
    });
  }

  const added:AddedRow[]=newFacts.filter(f=>!coveredNew.has(f.id)).map(f=>({
    factId:f.id,kind:f.kind,summary:factLabel(f),clause:f.clause,
    sentence:sentenceOf(newDoc.text,newExtraction.clauses,f.clause),
    evidence:f.references.map(refLoc)
  })).sort((a,b)=>a.clause-b.clause||lex(a.factId,b.factId));

  const count=(k:LinkKind)=>links.filter(l=>l.kind===k).length;
  const summary:ReexportSummary={
    oldFacts:oldFacts.length,newFacts:newFacts.length,
    layoutRelocated:count('layout-relocated'),semanticChange:count('semantic-change'),
    duplicateChoice:count('duplicate-choice'),missingInNew:count('missing-in-new'),
    addedInExport:added.length,
    judgmentRequired:links.filter(l=>l.kind==='semantic-change'||l.kind==='duplicate-choice').length,
    carryableWithDecision:links.filter(l=>l.carry.eligible).length,
    inFlightEntries:sheet?.entries.length??0,
    receiptDecisions:returned.length
  };

  const report:ReexportReport={
    schema:1,package:proof.package,proof,
    old:{fingerprint:oldSnapshot.fingerprint,edition:oldSnapshot.corpus.edition},
    current:{fingerprint:newSnapshot.fingerprint,edition:newSnapshot.corpus.edition},
    target:{document:oldDoc.id,version:oldDoc.version},
    summary,links,added,
    inFlight:{batch:sheet?.batch??null,manifestDigest:sheet?.digest??null,
      receiptReceived:returned.length,valid:sheet!==null},
    notes:[
      '所有新坐标均为新原文的 JavaScript UTF-16 字符串下标（含起点、不含终点），并以 slice 复核；规范化字符串索引未用于任何坐标。',
      'layoutKey 仅用于定位与版式比对；负号、否定词、数字单位、引语归属和辖区变化由语义守卫拦截，不按纯排版处理。'
    ]
  };
  return {report,newSnapshot,sheet,returned};
}

export function relocate(oldSnapshot:Snapshot,packageRaw:unknown):ReexportReport {
  return analyze(oldSnapshot,packageRaw).report;
}

/* ============================== 手工对应台账 ============================== */

export interface CorrespondenceMapping {
  oldFact:string;
  newFact:string;
  reviewer:string;
  reason:string;
  linkId:string;
}
export interface CorrespondenceLedger {
  schema:1;
  id:string;
  package:string;
  oldFingerprint:string;
  newFingerprint:string;
  mappings:CorrespondenceMapping[];
  digest:string;
}

export function readCorrespondenceRequest(raw:unknown):{package:string;mappings:Array<{oldFact:string;newFact:string;reviewer:string;reason:string}>} {
  const fields=props(raw,['package','mappings']);
  const packageId=key(fields.package,'来件编号');
  const mappings=unique(array(fields.mappings,0,100,(v)=>{
    const row=props(v,['oldFact','newFact','reviewer','reason']);
    return {
      oldFact:key(row.oldFact,'旧事实编号'),
      newFact:key(row.newFact,'新事实编号'),
      reviewer:string(row.reviewer,'对应确认人',80).trim(),
      reason:string(row.reason,'对应确认说明',1200).trim()
    };
  }),m=>m.oldFact);
  unique(mappings,m=>m.newFact);
  return {package:packageId,mappings};
}

export function correspondLedger(oldSnapshot:Snapshot,packageRaw:unknown,requestRaw:unknown):CorrespondenceLedger {
  const pkg=readReexportPackage(packageRaw);
  const request=readCorrespondenceRequest(requestRaw);
  need(request.package===pkg.proof.package,'correspond-package','对应记录的来件编号与来件证明不一致');
  const {report}=analyze(oldSnapshot,packageRaw);
  const mappings:CorrespondenceMapping[]=request.mappings.map(m=>{
    const link=report.links.find(l=>l.oldFactId===m.oldFact);
    need(link&&link.kind==='duplicate-choice','correspond-target','该旧事实不是双份候选待选择项：'+m.oldFact);
    need(link.candidates.some(c=>c.factId===m.newFact),'correspond-candidate','手工选定的新事实不在该条的候选证据中：'+m.newFact);
    return {...m,linkId:link.linkId};
  });
  const body={schema:1 as const,package:pkg.proof.package,
    oldFingerprint:oldSnapshot.fingerprint,newFingerprint:report.current.fingerprint,mappings};
  const digest=hash(body);
  return {id:digest.slice(0,32),...body,digest};
}

export function readLedger(raw:unknown):CorrespondenceLedger {
  const fields=props(raw,['schema','id','package','oldFingerprint','newFingerprint','mappings','digest']);
  need(fields.schema===1,'ledger-schema','对应台账版本不受支持');
  const id=key(fields.id,'台账编号');
  const packageId=key(fields.package,'来件编号');
  const oldFingerprint=string(fields.oldFingerprint,'旧快照指纹',64);
  const newFingerprint=string(fields.newFingerprint,'新快照指纹',64);
  need(HEX64.test(oldFingerprint)&&HEX64.test(newFingerprint),'ledger-fingerprint','台账指纹格式无效');
  const mappings=unique(array(fields.mappings,0,100,v=>{
    const row=props(v,['oldFact','newFact','reviewer','reason','linkId']);
    return {
      oldFact:key(row.oldFact,'旧事实编号'),newFact:key(row.newFact,'新事实编号'),
      reviewer:string(row.reviewer,'对应确认人',80).trim(),reason:string(row.reason,'对应确认说明',1200).trim(),
      linkId:key(row.linkId,'重定位链接')
    };
  }),m=>m.oldFact);
  unique(mappings,m=>m.newFact);
  const body={schema:1 as const,package:packageId,oldFingerprint,newFingerprint,mappings};
  const digest=hash(body);
  need(fields.digest===digest,'ledger-digest','对应台账摘要不一致，台账可能被改动');
  need(id===digest.slice(0,32),'ledger-id','台账编号与内容摘要不匹配');
  return {schema:1,id,package:packageId,oldFingerprint,newFingerprint,mappings,digest};
}

/* ============================== 回单接收与沿用 ============================== */

export interface AppliedCarry {
  linkId:string;oldFactId:string;newFactId:string;
  via:ReviewOrigin['via'];
  decision:'approve'|'reject';reviewer:string;reason:string;
  carryReason:string;
}
export interface BlockedCarry {
  linkId:string;oldFactId:string|null;newFactId:string|null;
  code:string;explanation:string;
}
export interface CorrespondenceOnly {
  linkId:string;oldFactId:string;newFactId:string;reviewer:string;reason:string;
}
export interface CarryOutcome {
  snapshot:Snapshot;
  carry:{
    schema:1;package:string;ledgerId:string;
    oldFingerprint:string;newFingerprint:string;
    applied:AppliedCarry[];blocked:BlockedCarry[];correspondenceOnly:CorrespondenceOnly[];
    unhandledReceipts:Array<{fact:string;reason:string}>;
    counts:{applied:number;blocked:number;correspondenceOnly:number};
  };
}

export function carryOutcome(oldSnapshot:Snapshot,packageRaw:unknown,ledgerRaw:unknown):CarryOutcome {
  const pkg=readReexportPackage(packageRaw);
  const ledger=readLedger(ledgerRaw);
  const analysis=analyze(oldSnapshot,packageRaw);
  const report=analysis.report;
  need(ledger.package===pkg.proof.package,'ledger-package','台账不属于该来件');
  need(ledger.oldFingerprint===oldSnapshot.fingerprint,'ledger-fingerprint','台账绑定的旧快照与当前旧快照不一致');
  need(ledger.newFingerprint===report.current.fingerprint,'ledger-fingerprint','台账绑定的新原文与当前重定位结果不一致');
  for (const m of ledger.mappings){
    const link=report.links.find(l=>l.linkId===m.linkId);
    need(link&&link.oldFactId===m.oldFact&&link.kind==='duplicate-choice',
      'ledger-link','台账对应关系找不到有效的双候选链接：'+m.linkId);
    need(link.candidates.some(c=>c.factId===m.newFact),'ledger-candidate','台账选定的新事实不在候选中：'+m.newFact);
  }

  const newSnapshot=analysis.newSnapshot;
  const newFactById=new Map(newSnapshot.facts.map(f=>[f.id,f]));
  const oldReviewById=new Map(oldSnapshot.review.map(r=>[r.fact,r]));
  const receiptById=new Map(analysis.returned.map(d=>[d.fact,d]));
  const ledgerByOld=new Map(ledger.mappings.map(m=>[m.oldFact,m]));

  const items:ReviewItem[]=[];
  const applied:AppliedCarry[]=[];
  const blocked:BlockedCarry[]=[];
  const correspondenceOnly:CorrespondenceOnly[]=[];
  const handledReceipts=new Set<string>();

  for (const link of report.links){
    if (!link.oldFactId) continue;
    if (link.inFlight.decision) handledReceipts.add(link.oldFactId);
    const mapping=ledgerByOld.get(link.oldFactId);
    let targetId:string|null=link.newFactId;

    if (link.kind==='duplicate-choice'){
      if (!mapping){
        blocked.push({linkId:link.linkId,oldFactId:link.oldFactId,newFactId:link.suggestedNewFactId,
          code:'duplicate-awaiting-correspondence',explanation:link.judgmentExplanation??'双份候选待人工选择'});
        continue;
      }
      targetId=mapping.newFact;
    } else if (link.kind!=='layout-relocated'){
      blocked.push({linkId:link.linkId,oldFactId:link.oldFactId,newFactId:link.newFactId,
        code:link.carry.blockedCode??'semantic-change-needs-recheck',
        explanation:link.judgmentExplanation??link.carry.reason});
      continue;
    }
    if (!targetId){
      blocked.push({linkId:link.linkId,oldFactId:link.oldFactId,newFactId:null,
        code:'target-missing',explanation:'重定位没有给出新事实目标'});
      continue;
    }
    const targetFact=newFactById.get(targetId);
    need(targetFact,'carry-target','沿用目标事实在新快照中不存在：'+targetId);

    const oldReview=oldReviewById.get(link.oldFactId)??null;
    const receipt=receiptById.get(link.oldFactId)??null;
    if (oldReview&&receipt&&oldReview.decision!==receipt.decision){
      throw new InputError('carry-conflict',`旧快照核对记录与在途回单对 ${link.oldFactId} 结论冲突（${oldReview.decision} / ${receipt.decision}），请先向原核对人确认`);
    }
    const payload=oldReview??receipt;

    const carryReason=mapping
      ?`编辑 ${mapping.reviewer} 已手工确认对应关系（台账 ${ledger.id}，链接 ${link.linkId}），在 ${link.candidates.length} 个同额候选中选定新事实 ${targetId}：${mapping.reason}`
      :link.carry.reason;

    if (!payload){
      if (mapping){
        correspondenceOnly.push({linkId:link.linkId,oldFactId:link.oldFactId,newFactId:targetId,
          reviewer:mapping.reviewer,reason:mapping.reason});
      }
      continue;
    }

    const via:ReviewOrigin['via']=mapping?'manual-correspondence':oldReview?'old-review':'in-flight-receipt';
    const origin:ReviewOrigin={
      via,oldFact:link.oldFactId,oldFingerprint:oldSnapshot.fingerprint,linkId:link.linkId,
      ...(mapping?{ledgerId:ledger.id,correspondence:{reviewer:mapping.reviewer,reason:mapping.reason}}:{}),
      carryReason
    };
    items.push({
      decision:payload.decision,fact:targetId,
      fingerprint:factFingerprint(newSnapshot,targetFact),
      reviewer:payload.reviewer,reason:payload.reason,origin
    });
    applied.push({linkId:link.linkId,oldFactId:link.oldFactId,newFactId:targetId,via,
      decision:payload.decision,reviewer:payload.reviewer,reason:payload.reason,carryReason});
  }

  const targetOldIds=new Set(report.links.map(l=>l.oldFactId).filter((x):x is string=>x!==null));
  const unhandledReceipts=analysis.returned
    .filter(d=>!targetOldIds.has(d.fact)||!handledReceipts.has(d.fact))
    .map(d=>({fact:d.fact,reason:'该回单项不属于本通知重定位链接；如对应其他来源，请在相应快照上用 receive 接收，或其重定位差异需单独处理。'}));

  const snapshot=appendReviews(newSnapshot,items);
  return {
    snapshot,
    carry:{
      schema:1,package:pkg.proof.package,ledgerId:ledger.id,
      oldFingerprint:oldSnapshot.fingerprint,newFingerprint:newSnapshot.fingerprint,
      applied,blocked,correspondenceOnly,unhandledReceipts,
      counts:{applied:applied.length,blocked:blocked.length,correspondenceOnly:correspondenceOnly.length}
    }
  };
}
