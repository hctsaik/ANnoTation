import {describe,expect,it} from "vitest";
import {bounds,maskWarnings,mergeRows,signature,type Result} from "./labelPipeline";
import {prefetchWindow} from "./modelPrefetch";
import type {AnnotationDetail} from "./api";

const box={label:"dent",shape_type:"rectangle",points:[[6,8],[1.5,2.5]]};
const mask={...box,shape_type:"mask",mask:"test"};
const detail:AnnotationDetail={item:{item_id:"a",name:"a",image_url:""},annotation:{shapes:[box,box]},
  work_revision:"w",revision:"r",image_revision:"i"};
const result:Result={id:"a",name:"a",width:20,height:20,ms:5,revision:"r",work:"w",
  rows:[{source:box,index:1,shape:mask,warnings:[],checked:true},{source:box,index:0,shape:mask,warnings:[],checked:false}]};

describe("batch proposals",()=>{
  it("normalizes reversed corners without accepting out-of-bounds prompts",()=>{
    expect(bounds(box,20,20)).toEqual([1,2,6,8]);
    expect(()=>bounds(box,5,8)).toThrow();
    expect(()=>bounds(mask,10,10)).toThrow();
  });
  it("replaces only selected instances or retains their source rectangles",()=>{
    expect(mergeRows(detail,result,false).shapes).toEqual([box,mask]);
    expect(mergeRows(detail,result,true).shapes).toEqual([box,box,mask]);
    expect(detail.annotation.shapes).toEqual([box,box]);
  });
  it("rejects stale, read-only or reviewed items",()=>{
    for(const changes of [{work_revision:"x"},{revision:"y"},{annotation_read_only_reason:"changed"},
      {item:{...detail.item,work_state:"verified" as const}}])expect(()=>mergeRows({...detail,...changes},result,true)).toThrow();
  });
  it("flags isolated islands, tiny and outlying masks",()=>{
    const m={x:0,y:0,width:20,height:20,pixels:new Uint8Array(400).fill(255)};
    expect(maskWarnings(m,[0,0,20,20])).toEqual([]);
    expect(maskWarnings(m,[0,0,5,5])).toContain("超出框線");
    m.pixels.fill(0);
    for(let i=0;i<16;i++)m.pixels[40*Math.floor(i/4)+(i%4)*2]=255;
    expect(maskWarnings(m,[0,0,20,20])).toEqual(["面積過小","可能破碎"]);
  });
  it("does not persist Python trust, credentials or machine paths in preset signatures",()=>{
    const s=signature({provider:"python",existing:"append",confidence:.25,script_path:"private.py",
      python_path:"local/bin",permit_id:"secret",permits:{example:"secret"},trust_local_script:true});
    expect(s).not.toMatch(/private|local|secret|trust/);
  });
  it("shrinks the prefetch window for very large images",()=>{
    expect(prefetchWindow(Array(10).fill({width:200,height:100}))).toBe(6);
    expect(prefetchWindow(Array(10).fill({width:12000,height:9000}))).toBe(1);
  });
});
