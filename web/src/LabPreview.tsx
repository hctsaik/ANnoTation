import { useEffect, useState } from "react";
import { loadThumbnailUrl } from "./api";
import type { Shape } from "./types";
import { displayMask } from "./maskBitmap";
import { maskFromShape } from "./maskEditing";

function Mask({shape,w,h,color}:{shape:Shape;w:number;h:number;color:string}){
  const [url,setUrl]=useState("");
  const patch=maskFromShape(shape,w,h);
  useEffect(()=>{
    let disposed=false;
    setUrl("");
    if(patch) void displayMask(patch,color).then(m=>{if(!disposed) setUrl(m.href);}).catch(()=>{});
    return ()=>{disposed=true;};
  },[shape,w,h,color]);
  return patch && url ? <image href={url} {...{x:patch.x,y:patch.y,width:patch.width,height:patch.height}} opacity=".6"/> : null;
}

export function LabPreview({mid,id,w,h,shapes,color="#39e6af",url:original}:{mid:string;id:string;w:number;h:number;shapes:Shape[];color?:string;url?:string}){
  const [src,set]=useState("");
  useEffect(()=>{
    if(original) return;
    const controller=new AbortController();
    let url="";
    set("");
    void loadThumbnailUrl(mid,id,controller.signal).then(value=>{
      if(controller.signal.aborted) URL.revokeObjectURL(value);
      else {url=value;set(url);}
    }).catch(()=>{});
    return ()=>{controller.abort();if(url) URL.revokeObjectURL(url);};
  },[mid,id,original]);
  return <svg className="lab-preview" viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`預覽 ${shapes.length} 個物件`}>
    {(original||src)&&<image href={original||src} width={w} height={h} preserveAspectRatio="none"/>}
    {shapes.map((s,i)=>{
      if(s.shape_type==="mask") return <Mask key={i} shape={s} w={w} h={h} color={color}/>;
      if(!s.points?.length) return null;
      const xs=s.points.map(p=>p[0]),ys=s.points.map(p=>p[1]),x=Math.min(...xs),y=Math.min(...ys);
      const line={stroke:color,strokeWidth:2,vectorEffect:"non-scaling-stroke",fill:"none"};
      return <g key={i}><title>{s.label}</title>
        {s.shape_type==="rectangle"?<rect x={x} y={y} width={Math.max(...xs)-x} height={Math.max(...ys)-y} {...line}/>:
        s.points.length===1?<circle cx={x} cy={y} r={w*.008} fill={color}/>:<polygon points={s.points.map(p=>p.join(",")).join(" ")} {...line}/>}
        <text x={x} y={Math.max(y-h*.012,h*.06)} fontSize={w*.032} stroke="#142232" strokeWidth={w*.006} paintOrder="stroke" fill="white">{s.label}</text>
      </g>;
    })}
  </svg>;
}
