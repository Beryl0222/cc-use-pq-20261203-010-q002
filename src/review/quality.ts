
import { guard, type Priority, type Raster, type Rect, rect } from '../raster.js';
import { layout, type Layout } from '../transform/lifting.js';
import { SUPPORT_JOINT, SUPPORT_NONE } from '../transform/evidence.js';
import type { EvidenceReport } from '../codec/decode.js';

type Region=Rect & {name:string};
class ErrorStats {
  paired=0;
  absent=0;
  unexpected=0;
  squared=0;
  absolute=0;
  sum=0;
  peak=0;
  equal=0;

  add(first:Raster,second:Raster,i:number):void {
    if(!first.valid[i] || !second.valid[i]) {
      this.absent+=Number(Boolean(first.valid[i]));
      this.unexpected+=Number(Boolean(second.valid[i]));
      return;
    }
    const delta=second.pixels[i]-first.pixels[i];
    const amount=Math.abs(delta);
    this.paired++;
    this.sum+=delta;
    this.equal+=Number(delta===0);
    this.absolute+=amount;
    this.squared+=delta*delta;
    this.peak=Math.max(this.peak,amount);
  }

  summary(max:number) {
    const rmse=this.paired?Math.sqrt(this.squared/this.paired):null;
    return {
      paired:this.paired,
      absent:this.absent,
      unexpected:this.unexpected,
      exact:this.equal,
      maxError:this.paired?this.peak:null,
      averageError:this.paired?this.sum/this.paired:null,
      meanAbsoluteError:this.paired?this.absolute/this.paired:null,
      rootMeanSquaredError:rmse,
      psnrDb:rmse===null || rmse===0?null:20*Math.log10(max/rmse),
    };
  }
}

class EdgeBucket {
  count=0;
  horizontal=0;
  vertical=0;
  sourceEnergy=0;
  observedEnergy=0;
  absError=0;
  reversed=0;
}

type Reliability='joint'|'oneSide'|'unverifiable';

class Edges {
  private readonly aware:boolean;
  private readonly total=new EdgeBucket();
  private readonly buckets:Record<Reliability,EdgeBucket>={
    joint:new EdgeBucket(),
    oneSide:new EdgeBucket(),
    unverifiable:new EdgeBucket(),
  };

  constructor(evidenceAware:boolean) {
    this.aware=evidenceAware;
  }

  add(first:Raster,second:Raster,i:number,neighbor:number,down:boolean,
      key:Reliability|null):void {
    if(!(first.valid[i] && first.valid[neighbor] && second.valid[i] && second.valid[neighbor])) {
      return;
    }
    const source=first.pixels[neighbor]-first.pixels[i];
    const observed=second.pixels[neighbor]-second.pixels[i];
    const accumulate=(bucket:EdgeBucket)=>{
      bucket.count++;
      bucket.vertical+=Number(down);
      bucket.horizontal+=Number(!down);
      bucket.sourceEnergy+=source*source;
      bucket.observedEnergy+=observed*observed;
      bucket.absError+=Math.abs(source-observed);
      bucket.reversed+=Number(source*observed<0);
    };
    accumulate(this.total);
    if(this.aware && key) {
      accumulate(this.buckets[key]);
    }
  }

  summary() {
    const dump=(bucket:EdgeBucket)=>({
      compared:bucket.count,
      horizontal:bucket.horizontal,
      vertical:bucket.vertical,
      meanGradientError:bucket.count?bucket.absError/bucket.count:null,
      gradientEnergyRatio:bucket.sourceEnergy?bucket.observedEnergy/bucket.sourceEnergy:null,
      reversed:bucket.reversed,
    });
    const all=this.total;
    return {
      compared:all.count,
      horizontal:all.horizontal,
      vertical:all.vertical,
      meanGradientError:all.count?all.absError/all.count:null,
      gradientEnergyRatio:all.sourceEnergy?all.observedEnergy/all.sourceEnergy:null,
      reversed:all.reversed,
      reliability:this.aware?{
        joint:dump(this.buckets.joint),
        oneSide:dump(this.buckets.oneSide),
        unverifiable:dump(this.buckets.unverifiable),
      }:null,
    };
  }
}

interface EdgeIndex {
  plan:Layout;
  support:Uint8Array;
}

// A horizontal adjacency is a level-1 HL coefficient, a vertical one an LH one.
// With this 2x lifting the coarse sample index equals the left/top position.
function edgeReliability(index:EdgeIndex,stride:number,i:number,neighbor:number):Reliability {
  const horizontal=i+1===neighbor;
  const x=i%stride;
  const y=Math.floor(i/stride);
  const band=index.plan.bands.find(row=>row.level===1 && row.orientation===(horizontal?'HL':'LH'));
  if(!band) {
    return 'unverifiable';
  }
  const code=index.support[(band.y+y)*stride+band.x+x];
  return code===SUPPORT_JOINT?'joint':code===SUPPORT_NONE?'unverifiable':'oneSide';
}

function evidenceSupportInArea(evidence:EvidenceReport,stride:number,area:Rect) {
  const tally={joint:0,oneSide:0,none:0};
  for(let y=area.y;y<area.y+area.height;y++) {
    for(let x=area.x;x<area.x+area.width;x++) {
      const code=evidence.pixelSupport[y*stride+x];
      if(code===SUPPORT_JOINT) {
        tally.joint++;
      } else if(code===SUPPORT_NONE) {
        tally.none++;
      } else {
        tally.oneSide++;
      }
    }
  }
  return tally;
}

function counts(first:Raster,second:Raster,area:Region,evidence?:EvidenceReport|null) {
  const stats=new ErrorStats();
  const edges=new Edges(Boolean(evidence));
  const index:EdgeIndex|undefined=evidence
    ? {plan:layout(first.width,first.height,evidence.levels),support:evidence.coefficientSupport}
    : undefined;
  const endX=area.x+area.width;
  const endY=area.y+area.height;
  for(let y=area.y;y<endY;y++) {
    for(let x=area.x;x<endX;x++) {
      const i=y*first.width+x;
      stats.add(first,second,i);
      if(x+1<endX) {
        const neighbor=i+1;
        edges.add(first,second,i,neighbor,false,
          index?edgeReliability(index,first.width,i,neighbor):null);
      }
      if(y+1<endY) {
        const neighbor=i+first.width;
        edges.add(first,second,i,neighbor,true,
          index?edgeReliability(index,first.width,i,neighbor):null);
      }
    }
  }
  return {name:area.name,area:{x:area.x,y:area.y,width:area.width,height:area.height},
    pixels:stats.summary((1<<first.depth)-1),edges:edges.summary(),
    evidence:evidence?evidenceSupportInArea(evidence,first.width,area):null};
}

export function compare(first:Raster,second:Raster,regions:Priority[]=first.regions,
                        evidence?:EvidenceReport|null) {
  guard(first.width===second.width && first.height===second.height && first.depth===second.depth,
    '只能比较使用同样尺寸和精度的图像');
  const full=counts(first,second,{x:0,y:0,width:first.width,height:first.height,name:'frame'},evidence);
  const areas=regions.map(area=>counts(first,second,{...rect(area,first.width,first.height),name:area.id},evidence));
  return {width:first.width,height:first.height,depth:first.depth,
    evidenceMode:evidence?true:false,full,regions:areas};
}
