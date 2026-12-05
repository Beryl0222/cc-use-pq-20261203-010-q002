
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRaster, plain } from '../src/raster.js';
import {
  SUPPORT_JOINT, SUPPORT_NONE, SUPPORT_SIDE, forwardSupport, forwardSupportPlane,
  inverseSupport, inverseSupportPlane, labelOf, tallyCodes,
} from '../src/transform/evidence.js';
import { layout } from '../src/transform/lifting.js';
import { partition, cursors } from '../src/transform/blocks.js';
import { encode } from '../src/codec/schedule.js';
import { decode } from '../src/codec/decode.js';
import { unpack } from '../src/codec/archive.js';
import { compare } from '../src/review/quality.js';
import { inspect, preview, spectrum, progression } from '../src/review/inspect.js';

// A thin vertical missing band between columns 3 and 4, splitting several blocks.
function bandScene(width=12,height=10) {
  const pixels=([] as (number|null)[]);
  for(let y=0;y<height;y++) {
    for(let x=0;x<width;x++) {
      if(x===3) {
        pixels.push(null);
      } else {
        // Bright branch crossing the gap on rows 2..4.
        const branch=y>=2 && y<=4 ? 900 : 40;
        pixels.push(branch+((x*7+y*13)%30));
      }
    }
  }
  return parseRaster({width,height,depth:10,pixels,regions:[
    {id:'cross',x:0,y:1,width:width,height:5,weight:5},
    {id:'oneSide',x:5,y:0,width:4,height:height,weight:2},
    {id:'dark',x:7,y:6,width:3,height:3,weight:1},
  ]});
}

test('1D support keeps measured sides, marks the gap side, and joins both sides',()=>{
  // A missing block touching a high input forces a one-side detail, while
  // observed samples on both sides still produce a joint detail elsewhere.
  const source=Uint8Array.of(SUPPORT_SIDE,SUPPORT_NONE,SUPPORT_NONE,SUPPORT_SIDE,SUPPORT_SIDE);
  const out=new Uint8Array(5);
  forwardSupport(source,5,out);
  const labels=[...out].map(labelOf);
  assert.ok(labels.includes('one-side'));
  assert.ok(out.some(code=>code===SUPPORT_JOINT));
  // A detail built from a missing sample can never be joint (index 3 is a high).
  assert.notEqual(out[3],SUPPORT_JOINT);
  // The inverse pass pins every unmeasured position back to none.
  const inv=new Uint8Array(5);
  inverseSupport(out,5,inv,source);
  assert.equal(inv[1],SUPPORT_NONE);
  assert.equal(inv[2],SUPPORT_NONE);
  // An intact line is joint everywhere.
  const intact=new Uint8Array(5).fill(SUPPORT_SIDE);
  const full=new Uint8Array(5);
  forwardSupport(intact,5,full);
  assert.ok([...full].every(code=>code===SUPPORT_JOINT));
  // A fully missing line stays none.
  const empty=new Uint8Array(5);
  const blank=new Uint8Array(5);
  forwardSupport(empty,5,blank);
  assert.ok([...blank].every(code=>code===SUPPORT_NONE));
});

test('full evidence archive restores observed pixels exactly and keeps null distinct from black',()=>{
  const source=bandScene();
  const packed=encode(source,{levels:3,block:5,evidence:true});
  assert.equal(unpack(packed.bytes).header.evidence,true);
  const decoded=decode(packed.bytes);
  assert.ok(decoded.evidence);
  assert.deepEqual(plain(decoded.raster),plain(source));
  // Every gap index is reported as an estimate, never as a reading.
  const gap=[];
  for(let y=0;y<10;y++) {
    gap.push(y*12+3);
  }
  assert.deepEqual(decoded.evidence!.estimated.sort((a,b)=>a-b),gap);
  // A measured black cell is a valid observation with support, not an estimate.
  const dark=parseRaster({width:3,height:1,depth:8,pixels:[0,null,7]});
  const darkDecode=decode(encode(dark,{levels:1,block:4,evidence:true}).bytes);
  assert.equal(darkDecode.raster.valid[0],1);
  assert.equal(darkDecode.raster.pixels[0],0);
  assert.deepEqual(darkDecode.evidence!.estimated,[1]);
  assert.notEqual(darkDecode.evidence!.pixelSupport[0],SUPPORT_NONE);
  assert.equal(darkDecode.evidence!.pixelSupport[1],SUPPORT_NONE);
});

// Same frame plus scattered holes, so some lifting stencils have no observed
// input at all and must be reported as no checkable support.
function holeScene() {
  const base=bandScene();
  const holes=[0,1,12,13, base.width*base.height-2, base.width*base.height-1];
  const pixels=Array.from(base.pixels,(value,i)=>holes.includes(i)?null:value);
  return parseRaster({width:base.width,height:base.height,depth:base.depth,pixels,regions:base.regions});
}

test('coefficient support classes separate joint, one-side and no-support bands',()=>{
  const source=bandScene();
  const plan=layout(source.width,source.height,3);
  const support=forwardSupportPlane(source.valid,plan);
  const tally=tallyCodes(support);
  assert.ok(tally.joint>0,'away-from-gap coefficients have joint support');
  assert.ok(tally.oneSide>0,'boundary coefficients rely on one observed side');
  // Scattered holes leave whole stencils without any observed input.
  const holed=holeScene();
  const holeTally=tallyCodes(forwardSupportPlane(holed.valid,plan));
  assert.ok(holeTally.none>0,'hole-only stencils have no checkable support');
  // The missing column itself is never a joint observation after inverse support.
  const pixels=inverseSupportPlane(support,plan,source.valid);
  for(let y=0;y<source.height;y++) {
    assert.equal(pixels[y*source.width+3],SUPPORT_NONE);
  }
  // Every measured pixel keeps at least one-side evidence.
  for(let i=0;i<pixels.length;i++) {
    if(source.valid[i]) {
      assert.notEqual(pixels[i],SUPPORT_NONE);
    }
  }
});

test('moving block boundaries does not change which observations support a coefficient',()=>{
  const source=bandScene();
  const plan=layout(source.width,source.height,3);
  const support=forwardSupportPlane(source.valid,plan);
  for(const edge of [4,5,7,16]) {
    const blocks=partition(plan,edge);
    for(const block of blocks) {
      const offsets=cursors(block,plan.width);
      for(const offset of offsets) {
        // Support comes from the mask-only plane, independent of partitioning.
        assert.ok([SUPPORT_NONE,SUPPORT_SIDE,SUPPORT_JOINT].includes(support[offset]));
      }
    }
    const decoded=decode(encode(source,{levels:3,block:edge,evidence:true}).bytes);
    assert.deepEqual(decoded.evidence!.coefficientSupport,support,`block edge ${edge}`);
  }
});

test('legacy archives without the flag keep the old interpretation',()=>{
  const source=bandScene();
  const legacy=encode(source,{levels:3,block:5});
  // The flag is omitted from the wire header; readers normalize it to false.
  assert.ok(!new TextDecoder().decode(legacy.bytes).includes('evidence'));
  assert.equal(unpack(legacy.bytes).header.evidence,false);
  const decoded=decode(legacy.bytes);
  assert.equal(decoded.evidence,null);
  const report=compare(source,decoded.raster);
  assert.equal(report.evidenceMode,false);
  assert.equal(report.full.edges.reliability,null);
  assert.deepEqual(plain(decoded.raster),plain(source));
});

test('inspect, spectrum, preview and quality explain evidence for the three review scenes',()=>{
  const source=bandScene();
  const packed=encode(source,{levels:3,block:5,evidence:true}).bytes;

  const info=inspect(packed);
  assert.equal(info.evidence,true);
  assert.ok(info.frameEvidence);
  for(const band of info.bands) {
    assert.ok(band.support);
    // Support counts partition every coefficient of the band's blocks.
    assert.ok(band.support.joint+band.support.oneSide+band.support.none>0);
  }
  const local=inspect(packed,{x:0,y:1,width:12,height:5}).local!;
  assert.ok(local.every(row=>row.evidence!==null));

  const report=spectrum(source,{levels:3,block:5,evidence:true});
  assert.equal(report.evidence,true);
  assert.ok(report.bands.every(band=>band.support!==null));

  const decoded=decode(packed);
  const quality=compare(source,decoded.raster,source.regions,decoded.evidence);
  assert.equal(quality.evidenceMode,true);
  const reliability=quality.full.edges.reliability!;
  const total=reliability.joint.compared+reliability.oneSide.compared+reliability.unverifiable.compared;
  assert.equal(total,quality.full.edges.compared);
  // Exact full encoding means every still-comparable edge has zero error.
  assert.equal(quality.full.pixels.maxError,0);
  // Crossing region has joint edges; the one-side region has one-side edges.
  const cross=quality.regions.find(row=>row.name==='cross')!;
  assert.ok(cross.edges.reliability!.joint.compared>0);
  const oneSide=quality.regions.find(row=>row.name==='oneSide')!;
  assert.ok(oneSide.edges.reliability!.oneSide.compared>0);
  // The fully measured dark region: no none-support cells despite black values.
  const dark=quality.regions.find(row=>row.name==='dark')!;
  assert.equal(dark.evidence!.none,0);
  assert.ok(dark.edges.reliability!.unverifiable.compared===0);

  const view=preview(packed,{x:1,y:1,width:6,height:4});
  assert.ok(view.estimated!.length>0);
  // Estimates remain null pixels, so they cannot be re-read as observations.
  assert.ok(view.estimated!.every(i=>view.raster.valid[i]===0));
});

test('partial previews keep estimates marked and progress reports weakening evidence',()=>{
  const source=bandScene();
  const fullBytes=encode(source,{levels:3,block:5,evidence:true}).bytes.length;
  const packed=encode(source,{levels:3,block:5,evidence:true},Math.floor(fullBytes*0.4)).bytes;
  const stages=progression(packed,source,[0,Math.max(1,unpack(packed).packets.length)]);
  assert.ok(stages.every(stage=>stage.evidence!==null));
  const last=stages.at(-1)!;
  assert.equal(last.evidence!.estimated,10);
  assert.ok(last.comparison.evidenceMode);
  // Coarser/partial stage still classifies every compared edge by evidence.
  const reliability=last.comparison.full.edges.reliability!;
  const sum=reliability.joint.compared+reliability.oneSide.compared+reliability.unverifiable.compared;
  assert.equal(sum,last.comparison.full.edges.compared);
});
