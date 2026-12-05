
import { crop, fillValues, guard, intersects, rect, type Raster, type Rect } from '../raster.js';
import { layout, transform } from '../transform/lifting.js';
import { cursors, partition, regionEnergy, summarize } from '../transform/blocks.js';
import { emptyTally, forwardSupportPlane, tallyCodes } from '../transform/evidence.js';
import { layerOffsets, unpack, type Profile } from '../codec/archive.js';
import { fromArchive, readCoefficients } from '../codec/decode.js';
import { compare } from './quality.js';

export function spectrum(raster:Raster,profile:Profile) {
  const plan=layout(raster.width,raster.height,profile.levels);
  const values=transform(fillValues(raster),plan);
  const support=profile.evidence?forwardSupportPlane(raster.valid,plan):undefined;
  const blocks=partition(plan,profile.block);
  const summaries=blocks.map(block=>summarize(block,raster.width,values,raster.regions,support));
  const bands=plan.bands.map(band=>{
    const rows=blocks.filter(block=>block.band.index===band.index).map(block=>summaries[block.id]);
    return {
      orientation:band.orientation,level:band.level,width:band.width,height:band.height,
      blocks:rows.length,coefficients:band.width*band.height,
      energy:rows.reduce((n,row)=>n+row.energy,0),
      nonzero:rows.reduce((n,row)=>n+row.nonzero,0),
      peak:Math.max(0,...rows.map(row=>row.peak)),
      support:support
        ? tallyCodes(support,rows.flatMap(row=>cursors(blocks[row.block],raster.width)))
        : null,
    };
  });
  return {evidence:profile.evidence??false,bands,blocks:blocks.length,
    regions:regionEnergy(blocks,summaries,raster.regions)};
}

export function inspect(bytes:Uint8Array,area?:Rect) {
  const archive=unpack(bytes);
  const {plan,blocks,state,coefficientSupport}=readCoefficients(archive);
  const areaBox=area ? rect(area,plan.width,plan.height) : undefined;
  const bands=plan.bands.map(band=>{
    const members=blocks.filter(block=>block.band.index===band.index);
    const seen=members.filter(block=>state.has(block.id));
    const offsets=members.flatMap(block=>cursors(block,plan.width));
    return {
      band:band.orientation,level:band.level,blocks:members.length,
      covered:seen.length,packetCount:seen.reduce((total,block)=>total+state.get(block.id)!.packets,0),
      range:seen.reduce<{first:number;last:number}|null>((range,block)=>{
        const item=state.get(block.id)!;
        return range===null?{first:item.first,last:item.last}:
          {first:Math.max(range.first,item.first),last:Math.min(range.last,item.last)};
      },null),
      support:coefficientSupport?tallyCodes(coefficientSupport,offsets):null,
    };
  });
  const local=areaBox ? blocks.filter(block=>intersects(block.support,areaBox)).map(block=>{
    const entry=state.get(block.id);
    const offsets=cursors(block,plan.width);
    return {id:block.id,band:block.band.orientation,level:block.band.level,support:block.support,
      coefficients:offsets.length,knownPlanes:entry?.packets??0,
      highest:entry?.first??null,lowest:entry?.last??null,
      evidence:coefficientSupport?tallyCodes(coefficientSupport,offsets):null};
  }) : undefined;
  const frame=coefficientSupport
    ? tallyCodes(coefficientSupport)
    : emptyTally();
  return {header:archive.header,evidence:archive.header.evidence??false,bytes:archive.length,
    headerBytes:archive.prefixBytes,
    observed:archive.mask.reduce((count,n)=>count+n,0),packetCount:archive.packets.length,
    bands,frameEvidence:coefficientSupport?frame:null,area:areaBox,local};
}

export function progression(bytes:Uint8Array,original:Raster,stages:number[]) {
  guard(stages.length>0 && stages.length<=12,'复核最多接受十二个层次');
  const archive=unpack(bytes);
  const sizes=layerOffsets(bytes);
  let prior=-1;
  return stages.map(n=>{
    guard(Number.isSafeInteger(n) && n>prior && n<=archive.packets.length,'层次必须递增且在封装范围内');
    prior=n;
    const decoded=fromArchive(archive,n);
    return {packets:n,bytes:sizes[n],clipped:decoded.clipped,
      evidence:decoded.evidence?{frame:decoded.evidence.frame,estimated:decoded.evidence.estimated.length}:null,
      comparison:compare(original,decoded.raster,original.regions,decoded.evidence)};
  });
}

export interface PreviewResult {
  raster:Raster;
  estimated:number[]|null;
}

export function preview(bytes:Uint8Array,area:Rect,limit?:number):PreviewResult {
  const archive=unpack(bytes);
  const decoded=fromArchive(archive,limit);
  const box=rect(area,archive.header.width,archive.header.height);
  const raster=crop(decoded.raster,box);
  let estimated:number[]|null=null;
  if(decoded.evidence) {
    const missing=new Set(decoded.evidence.estimated);
    estimated=[];
    for(let y=0;y<box.height;y++) {
      for(let x=0;x<box.width;x++) {
        if(missing.has((box.y+y)*archive.header.width+box.x+x)) {
          estimated.push(y*box.width+x);
        }
      }
    }
  }
  return {raster,estimated};
}

