import type {SourceRef} from '../model.js';

/**
 * 版式比对用的规范化键：NFKC 收拢全角数字/标点，再去掉全部空白
 * （换行、缩进、全角空格）。它只用于“定位与比对”，任何对外坐标都必须
 * 回到原文字符串上的真实 UTF-16 下标，不能用本键的索引代替。
 */
export function layoutKey(text:string):string {
  return text.normalize('NFKC').replace(/\s+/g,'');
}

/** 仅做 NFKC 与空白折叠，保留可读的规范化文本（用于语义标记比较）。 */
export function softNormalize(text:string):string {
  return text.normalize('NFKC').replace(/\s+/g,' ').trim();
}

export interface NormalizedMap {
  key:string;
  /** key 中每个 UTF-16 码元对应到原文的起始下标。 */
  starts:number[];
  /** key 中每个 UTF-16 码元对应到原文的结束下标（不含）。 */
  ends:number[];
}

/**
 * 把原文按“NFKC + 删除空白”逐码元映射到规范化键。
 * 一个原字符的规范化展开可能产生多个码元，它们共享同一原文区间。
 */
export function normalizedMap(text:string):NormalizedMap {
  const key:string[]=[];
  const starts:number[]=[];
  const ends:number[]=[];
  let i=0;
  for (const code of text) {
    const start=i;
    const end=i+code.length;
    const parts=code.normalize('NFKC');
    for (const unit of parts) {
      if (/\s/.test(unit)) continue;
      key.push(unit);
      starts.push(start);
      ends.push(end);
    }
    i=end;
  }
  return {key:key.join(''),starts,ends};
}

/** 在原文中定位规范化片段，返回覆盖到的真实原文区间（UTF-16 下标）。 */
export function locateLayout(haystack:string,needle:string):{start:number;end:number} | null {
  const needleKey=layoutKey(needle);
  if (!needleKey) return null;
  const map=normalizedMap(haystack);
  const at=map.key.indexOf(needleKey);
  if (at<0) return null;
  const start=map.starts[at];
  const end=map.ends[at+needleKey.length-1];
  return {start,end};
}

export type SemanticFlag='sign'|'negation'|'unit'|'attribution'|'jurisdiction';

export interface SemanticHit {
  code:SemanticFlag;
  detail:string;
  previous:string;
  current:string;
}

const NEGATION_TOKENS=/不|未|非|无|否|莫|勿|禁止|不得|不予|没有/g;
const SIGN_NUMBER=/(?<![\d.])([+-]?)(\d[\d,]*\d|\d)(?:\.\d+)?/g;
const MONEY_UNIT=/(?:[+-]?\d[\d,]*\d|\d)(?:\.\d+)?\s*(元(?:\s*\/\s*(?:月|小时))?|块钱|圆)/g;
const ATTRIBUTION_FRAME=/报道提到|据报道|转述称|报道称|职工称|员工称|编者按|引语|引用|转引|据称|据悉/g;

function tokens(text:string,re:RegExp):string[] {
  return [...text.normalize('NFKC').matchAll(re)].map(m=>m[0]);
}

/**
 * 片段级语义守卫：规范化可以帮助定位，但以下差异绝不能判为纯排版：
 * 负号、否定词、数字单位、引语归属、辖区文字。
 */
export function semanticFragmentDiff(previous:string,current:string,role?:SourceRef['role']):SemanticHit[] {
  const hits:SemanticHit[]=[];
  const before=softNormalize(previous);
  const after=softNormalize(current);
  if (before===after) return hits;

  // 负号：数字前的 + / -（含全角－、U+2212）有无或方向变化。
  const signOf=(text:string)=>{
    const signs=new Set<string>();
    for (const m of text.matchAll(SIGN_NUMBER)) {
      if (m[1]==='-'||m[1]==='+') signs.add(m[1]);
    }
    return [...signs].sort().join('');
  };
  const sb=signOf(before);
  const sa=signOf(after);
  if (sb!==sa && /[-+－−]/.test(before+after)) {
    hits.push({code:'sign',detail:`数字符号变化：${sb||'无符号'} → ${sa||'无符号'}`,previous,current});
  }

  // 否定词：否定语素的数量或集合变化。
  const neg= (text:string)=> {
    const found=tokens(text,NEGATION_TOKENS);
    return [...new Set(found)].sort();
  };
  const nb=neg(before);
  const na=neg(after);
  if (nb.join('|')!==na.join('|')) {
    hits.push({code:'negation',detail:`否定表述变化：${nb.join('、')||'（无）'} → ${na.join('、')||'（无）'}`,previous,current});
  }

  // 数字单位：金额后缀（元/月、元/小时、块钱等）变化。
  const units=(text:string)=>[...new Set(tokens(text,MONEY_UNIT).map(u=>u.replace(/\s+/g,'')))].sort();
  const ub=units(before);
  const ua=units(after);
  if (ub.join('|')!==ua.join('|') && (ub.length||ua.length)) {
    hits.push({code:'unit',detail:`计量单位变化：${ub.join('、')||'（无）'} → ${ua.join('、')||'（无）'}`,previous,current});
  }

  // 引语归属：转述/引语框架或归属主体变化。
  const attr=(text:string)=>[...new Set(tokens(text,ATTRIBUTION_FRAME))].sort();
  const ab=attr(before);
  const aa=attr(after);
  if (ab.join('|')!==aa.join('|') && (ab.length||aa.length||role==='clause')) {
    // 仅在确实出现归属框架差异时报告，避免普通条款误报。
    if (ab.join('|')!==aa.join('|') && (ab.length&&aa.length===0 || aa.length&&ab.length===0 ||
        (ab.length&&aa.length&&ab.join('|')!==aa.join('|')))) {
      hits.push({code:'attribution',detail:`引语归属或转述框架变化：${ab.join('、')||'（无）'} → ${aa.join('、')||'（无）'}`,previous,current});
    }
  }

  // 辖区文字：地区类证据片段的文字变化。
  if (role==='scope' && layoutKey(previous)!==layoutKey(current)) {
    hits.push({code:'jurisdiction',detail:`适用地区文字变化：${previous} → ${current}`,previous,current});
  }
  return hits;
}

/** 两段短文本的字符级相似度（基于最长公共子序列，0..1）。 */
export function lcsRatio(a:string,b:string):number {
  if (!a.length||!b.length) return 0;
  const dp=new Array<number>(b.length+1).fill(0);
  let best=0;
  for (let i=1;i<=a.length;i++){
    let diagonal=0;
    for (let j=1;j<=b.length;j++){
      const tmp=dp[j];
      if (a[i-1]===b[j-1]) dp[j]=diagonal+1;
      else dp[j]=Math.max(dp[j],dp[j-1]);
      diagonal=tmp;
      best=Math.max(best,dp[j]);
    }
  }
  return (2*best)/(a.length+b.length);
}

/** 描述两个片段之间的版式差异标签（仅在 layoutKey 相等时有意义）。 */
export function layoutTransforms(previous:string,current:string):string[] {
  if (previous===current) return ['identical'];
  const tags:string[]=[];
  const widthChars=/[！-～　]/; // 全角 ASCII 区与全角空格
  if (widthChars.test(previous)||widthChars.test(current)) {
    tags.push('全角数字或标点转写');
  }
  const wsP=previous.replace(/\s+/g,'');
  const wsC=current.replace(/\s+/g,'');
  if (wsP===wsC && /\s/.test(previous+current)) tags.push('换行或空白重排');
  if (tags.length===0) tags.push('规范化后等价的版式差异');
  return tags;
}
