import {api,type AnnotationDetail} from "./api";
import type {Item,Shape} from "./types";
import type {ModelPreviewRequest} from "./modelPreview";
import {displayMask} from "./maskBitmap";
import {maskPoints,type MaskRaster} from "./maskEditing";

export type Setup=Omit<ModelPreviewRequest,"item_ids">;
export type Flow={name:string;model:boolean;sam:boolean;filter:boolean;min:number;area:number;label:string;after:boolean;digest?:string;recipe?:string;signature?:string};
export const initialFlow:Flow={name:"框轉遮罩",model:false,sam:true,filter:false,min:0,area:0,label:"",after:false};
export type Candidate={index:number;source:Shape;shape?:Shape;warnings:string[];checked:boolean};
export type Result={id:string;name:string;width:number;height:number;revision:string;work?:string;rows:Candidate[];ms:number;note?:string;run?:string;done?:boolean};
type Box=[number,number,number,number];
export function bounds(s:Shape,w:number,h:number):Box{
  if(s.shape_type!=="rectangle"||![2,4].includes(s.points?.length)) throw new Error("僅接受矩形提示");
  const xs=s.points.map(p=>p[0]),ys=s.points.map(p=>p[1]);
  const b:Box=[Math.floor(Math.min(...xs)),Math.floor(Math.min(...ys)),Math.ceil(Math.max(...xs)),Math.ceil(Math.max(...ys))];
  if(!b.every(Number.isFinite)||b[0]<0||b[1]<0||b[2]>w||b[3]>h||b[2]<=b[0]||b[3]<=b[1])throw new Error("無效或越界的矩形");
  return b;
}
export function maskWarnings(m:MaskRaster,[l,t,r,b]:Box){
  const warnings:string[]=[];
  let count=0,out=0,starts=0;
  for(let i=0;i<m.pixels.length;i++){
    if(!m.pixels[i])continue;
    const x=i%m.width+m.x,y=Math.floor(i/m.width)+m.y;
    count++;
    if(x<l||x>=r||y<t||y>=b)out++;
    if((i%m.width===0||!m.pixels[i-1])&&(i<m.width||!m.pixels[i-m.width]))starts++;
  }
  if(count<.08*(r-l)*(b-t))warnings.push("面積過小");
  if(out>count*.15)warnings.push("超出框線");
  if(starts>Math.max(10,Math.sqrt(count)*.7))warnings.push("可能破碎");
  return warnings;
}
export function writable(d:AnnotationDetail){
  return !d.annotation_read_only_reason && d.item.review_status!=="approved" &&
    !["verified","excluded","negative"].includes(d.item.work_state??"");
}
export function mergeRows(d:AnnotationDetail,result:Result,keep:boolean){
  if(!writable(d)||result.id!==d.item.item_id||result.revision!==d.revision||result.work!==d.work_revision)
    throw new Error("影像、標註或審核狀態已變更，請重跑。");
  const shapes=d.annotation.shapes.slice();
  for(const row of result.rows){
    if(!row.checked||!row.shape)continue;
    if(row.index<0||keep)shapes.push(row.shape);
    else shapes[row.index]=row.shape;
  }
  return {...d.annotation,shapes};
}
export function signature(s:Setup){
  return JSON.stringify([s.provider,s.task,s.confidence,s.iou,s.candidate_floor,s.digest,s.params,s.inference_recipe?.recipe_digest]);
}
export async function processImage(mid:string,item:Item,flow:Flow,setup:Setup|undefined,locked:ReadonlySet<string>,labels:string[],signal:AbortSignal,progress:(s:string)=>void,batch:{token?:string}={}){
  const start=performance.now(),id=item.item_id;
  const d=await api.detail(mid,id,signal);
  if(!writable(d))throw new Error("略過唯讀、已確認或已排除的影像");
  const w=d.item.width!,h=d.item.height!;
  if(!w||!h)throw new Error("缺少原圖尺寸");
  let source=d.annotation.shapes,run:string|undefined;
  if(flow.model){
    if(!setup||setup.task==="classification")throw new Error("請先在 AI 面板設定偵測模型");
    progress("執行模型與影像配方");
    const opts={...setup,item_ids:[id],existing:"append" as const,include_approved:false};
    const ctx=await api.prefetchContext(mid,opts,signal);
    if(flow.digest&&ctx.model_digest!==flow.digest)throw new Error("模型已變更，請重新儲存流程");
    if(ctx.targets[0]?.revision!==d.revision)throw new Error("標註已變更");
    signal.throwIfAborted();
    const result=await api.previewModel(mid,{...opts,continuation_id:batch.token,
      pipeline_target:{target:ctx.targets[0],model_digest:ctx.model_digest}});
    batch.token=result.continuation_id;
    signal.throwIfAborted();
    const row=result.items[0];run=result.run_id;
    if(!row||row.item_id!==id||row.status==="error"||row.status==="skipped")throw new Error(row?.message||"預框失敗");
    if((result.recipe_digest??null)!==(setup.inference_recipe?.recipe_digest??null))throw new Error("影像配方不符");
    source=row.predictions;
  }
  const rows:Candidate[]=[];
  const exact=new Set(d.annotation.shapes.map(s=>JSON.stringify([s.label,s.shape_type,s.points])));
  for(const [index,s] of source.entries()){
    signal.throwIfAborted();
    if(!flow.model&&s.shape_type!=="rectangle")continue;
    if(locked.has(s.label)||s.flags?.locked||s.locked)continue;
    if(flow.model&&exact.has(JSON.stringify([s.label,s.shape_type,s.points])))continue;
    const row:Candidate={source:s,index:flow.model?-1:index,warnings:[],checked:false};
    try{
      if(flow.model&&labels.length&&!labels.includes(s.label))throw new Error("類別尚未對應");
      const box=bounds(s,w,h);
      const filter=(area:number)=> !flow.filter||((!flow.label||s.label===flow.label)&&
        (flow.min===0||(s.score!=null&&s.score>=flow.min/100))&&area>=flow.area);
      const area=(box[2]-box[0])*(box[3]-box[1]);
      if((!flow.after||!flow.sam)&&!filter(area))continue;
      if(flow.sam){
        progress("SAM 遮罩 "+(index+1)+" / "+source.length);
        const request_id=crypto.randomUUID();
        const cancel=()=>{void api.samCancel(mid,id,request_id).catch(()=>{});};
        signal.addEventListener("abort",cancel,{once:true});
        try{
          const result=await api.samPropose(mid,id,{request_id,revision:d.revision,points:[],roi_xyxy:box},signal);
          const p=result.mask_patch;
          if(![p.width,p.height,p.x,p.y].every(Number.isSafeInteger)||p.width<=0||p.height<=0||p.x<0||p.y<0||
            p.width*p.height>32000000||p.x+p.width>w||p.y+p.height>h)throw new Error("遮罩尺寸異常");
          const raster=await displayMask(p,"#2cb99f");
          signal.throwIfAborted();
          if(flow.after&&!filter(raster.pixels.reduce((n,v)=>n+(v?1:0),0)))continue;
          row.warnings=maskWarnings(raster,box);
          row.shape={...s,shape_type:"mask",mask:p.png_base64,points:maskPoints(p),sam_source_box:s.points};
        }finally{signal.removeEventListener("abort",cancel);}
      }else row.shape=s;
      if(flow.model&&row.shape)exact.add(JSON.stringify([s.label,s.shape_type,s.points]));
    }catch(e){
      signal.throwIfAborted();row.warnings.push(e instanceof Error?e.message:"處理失敗");
    }
    rows.push(row);
  }
  return {id,name:item.name,width:w,height:h,revision:d.revision,work:d.work_revision,rows,run,ms:Math.round(performance.now()-start),
    note:rows.length?undefined:"沒有可用候選"} satisfies Result;
}
