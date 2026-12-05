
import { guard, type Rect } from '../raster.js';
import type { Layout, Level } from './lifting.js';

// Evidence classes for a coefficient or reconstructed sample.
// NONE: every reading the value can trace to is missing, so it is pure fill.
// SIDE: exactly one side of the local lifting stencil carries observations.
// JOINT: real observations on both sides participate, so the value is cross-checkable.
export const SUPPORT_NONE=0;
export const SUPPORT_SIDE=1;
export const SUPPORT_JOINT=2;

export const supportLabels=['none','one-side','joint'] as const;
export type SupportLabel=typeof supportLabels[number];

export function labelOf(code:number):SupportLabel {
  return supportLabels[code] ?? 'none';
}

// Strongest available evidence across several paths.
export function combineAll(codes:ArrayLike<number>):number {
  let best=SUPPORT_NONE;
  for(let i=0;i<codes.length;i++) {
    if(codes[i]>best) {
      best=codes[i];
    }
  }
  return best;
}

// Detail (high) support. The primary is the odd sample being predicted; the
// prediction is the average of its even neighbors. Two independently observed
// sides make the detail cross-checkable (JOINT). A collapsed/clamped stencil
// supplies no second side.
export function mergeDetail(primary:number,prediction:number):number {
  if(primary===SUPPORT_NONE && prediction===SUPPORT_NONE) {
    return SUPPORT_NONE;
  }
  if(primary!==SUPPORT_NONE && prediction!==SUPPORT_NONE) {
    return SUPPORT_JOINT;
  }
  return SUPPORT_SIDE;
}

// A coarse/low coefficient reuses its even sample and adjacent detail paths
// without forming a new left/right pairing, so it only inherits the strongest.
export function mergeLow(codes:ArrayLike<number>):number {
  return combineAll(codes);
}

// Mirrors forwardLine in lifting.ts, but on support codes instead of samples.
export function forwardSupport(source:Uint8Array,size:number,out:Uint8Array):void {
  if(size<=1) {
    out[0]=source[0];
    return;
  }
  const low=Math.ceil(size/2);
  const high=size-low;
  for(let j=0;j<high;j++) {
    const leftIndex=2*j;
    const rightIndex=Math.min(2*j+2,2*(low-1));
    // Clamping reuses the same sample, so it cannot act as a second observed side.
    const prediction=rightIndex===leftIndex
      ? SUPPORT_NONE
      : combineAll([source[leftIndex],source[rightIndex]]);
    out[low+j]=mergeDetail(source[2*j+1],prediction);
  }
  for(let j=0;j<low;j++) {
    const left=out[low+Math.max(0,j-1)];
    const right=out[low+Math.min(j,high-1)];
    out[j]=mergeLow([source[2*j],left,right]);
  }
}

// Conservative inverse: an output sample inherits the strongest evidence of the
// coefficients that reconstruct it. Where an observed mask is supplied, positions
// that were never measured are forced back to NONE so fill is never reported as
// checkable evidence.
export function inverseSupport(source:Uint8Array,size:number,out:Uint8Array,
                                observed?:Uint8Array):void {
  if(size<=1) {
    out[0]=observed && !observed[0]?SUPPORT_NONE:source[0];
    return;
  }
  const low=Math.ceil(size/2);
  const high=size-low;
  for(let j=0;j<low;j++) {
    const left=source[low+Math.max(0,j-1)];
    const right=source[low+Math.min(j,high-1)];
    out[2*j]=mergeLow([source[j],left,right]);
  }
  for(let j=0;j<high;j++) {
    const previous=out[2*j];
    const next=out[Math.min(2*j+2,2*(low-1))];
    out[2*j+1]=mergeLow([source[low+j],previous,next]);
  }
  if(observed) {
    for(let i=0;i<size;i++) {
      if(!observed[i]) {
        out[i]=SUPPORT_NONE;
      }
    }
  }
}

type SupportLine=(source:Uint8Array,size:number,out:Uint8Array,observed?:Uint8Array)=>void;

class SupportWorkspace {
  private readonly input:Uint8Array;
  private readonly output:Uint8Array;
  constructor(private readonly values:Uint8Array,private readonly stride:number,side:number) {
    this.input=new Uint8Array(side);
    this.output=new Uint8Array(side);
  }

  apply(start:number,step:number,length:number,operation:SupportLine,observed?:Uint8Array):void {
    for(let index=start,i=0;i<length;i++,index+=step) {
      this.input[i]=this.values[index];
    }
    operation(this.input,length,this.output,observed);
    for(let index=start,i=0;i<length;i++,index+=step) {
      this.values[index]=this.output[i];
    }
  }

  rows(level:Level,operation:SupportLine,observed?:Uint8Array):void {
    for(let y=0;y<level.height;y++) {
      this.apply(y*this.stride,1,level.width,operation,
        observed?observed.subarray(y*level.width,y*level.width+level.width):undefined);
    }
  }

  columns(level:Level,operation:SupportLine,observed?:Uint8Array):void {
    for(let x=0;x<level.width;x++) {
      const line=observed?Uint8Array.from({length:level.height},(_,y)=>observed[y*level.width+x]):undefined;
      this.apply(x,this.stride,level.height,operation,line);
    }
  }
}

// Sub-samples an observation mask through one lifting scale, keeping the layout
// of the numeric transform (even/even positions form the next coarse grid).
function subMask(valid:Uint8Array,level:Level):Uint8Array {
  const out=new Uint8Array(level.lowWidth*level.lowHeight);
  for(let y=0;y<level.lowHeight;y++) {
    for(let x=0;x<level.lowWidth;x++) {
      out[y*level.lowWidth+x]=valid[(2*y)*level.width+2*x];
    }
  }
  return out;
}

// Propagates the observation mask through the same row/column lifting passes the
// numeric transform uses. The result lives in coefficient-plane coordinates and
// depends only on the mask, so block boundaries never change it.
export function forwardSupportPlane(valid:Uint8Array,plan:Layout):Uint8Array {
  guard(valid.length===plan.width*plan.height,'支持分析输入大小不匹配');
  const values=Uint8Array.from(valid,observed=>observed?SUPPORT_SIDE:SUPPORT_NONE);
  const workspace=new SupportWorkspace(values,plan.width,Math.max(plan.width,plan.height));
  for(const level of plan.levels) {
    workspace.rows(level,forwardSupport);
    workspace.columns(level,forwardSupport);
  }
  return values;
}

// Coefficient support back to full-resolution pixel support. Each scale is pinned
// to the observation sub-mask available at that scale, so unmeasured positions can
// never inherit checkable evidence from neighboring fill.
export function inverseSupportPlane(coefficientSupport:Uint8Array,plan:Layout,
                                    valid:Uint8Array):Uint8Array {
  guard(coefficientSupport.length===plan.width*plan.height,'支持分析输入大小不匹配');
  const values=coefficientSupport.slice();
  const workspace=new SupportWorkspace(values,plan.width,Math.max(plan.width,plan.height));
  const masks:Uint8Array[]=[valid];
  for(const level of plan.levels) {
    masks.push(subMask(masks.at(-1)!,level));
  }
  for(let index=plan.levels.length-1;index>=0;index--) {
    const level=plan.levels[index];
    const mask=masks[index];
    workspace.columns(level,inverseSupport,mask);
    workspace.rows(level,inverseSupport,mask);
  }
  return values;
}

export interface SupportTally {
  joint:number;
  oneSide:number;
  none:number;
  weakest:SupportLabel;
}

export function emptyTally():SupportTally {
  return {joint:0,oneSide:0,none:0,weakest:'none'};
}

export function tallyCodes(codes:Uint8Array,offsets?:ArrayLike<number>):SupportTally {
  const tally=emptyTally();
  const count=offsets?offsets.length:codes.length;
  for(let p=0;p<count;p++) {
    const code=codes[offsets?offsets[p]:p];
    if(code===SUPPORT_JOINT) {
      tally.joint++;
    } else if(code===SUPPORT_SIDE) {
      tally.oneSide++;
    } else {
      tally.none++;
    }
  }
  tally.weakest=tally.none>0?'none':tally.oneSide>0?'one-side':'joint';
  return tally;
}

export function tallyArea(codes:Uint8Array,stride:number,area:Rect):SupportTally {
  const offsets:number[]=[];
  for(let y=area.y;y<area.y+area.height;y++) {
    for(let x=area.x;x<area.x+area.width;x++) {
      offsets.push(y*stride+x);
    }
  }
  return tallyCodes(codes,offsets);
}
