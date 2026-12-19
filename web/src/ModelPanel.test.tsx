import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { ModelPanel } from "./ModelPanel";
import { api } from "./api";
import type { ModelPreview, PredictionRun } from "./modelPreview";

const props:ComponentProps<typeof ModelPanel> = {
  manifestId:"m", selectedId:"i", items:[], datasetItems:[{item_id:"i"}], labels:["defect","scratch"],
  classificationLabels:[],busy:false,dirty:false,readOnly:false, setBusy:vi.fn(),
  onApplied:vi.fn(),onOverlayChange:vi.fn(),onSelectItem:vi.fn(),queuePreviewRequest:null,onQueuePreviewHandled:vi.fn(),
};
const candidates=[.59999,.95].map((score,index)=>({candidate_id:"c"+index,label:"defect",score,
  shape_type:"rectangle",points:[[index,1],[4,5]]}));
const run:PredictionRun={run_id:"r",item_id:"i",manifest_id:"m",created_at:"2026-01-01T00:00:00Z",task:"detection",
  provider:"yolo",model_id:"parts.pt",image_revision:"rev",model_digest:"abc",options_digest:"opts",recipe_digest:null,
  iou:null,candidate_floor:.25,coverage:"partial",status:"ready",candidates,label_map:{}};
const preview:ModelPreview = {run_id:"r",preview_id:"p",model_name:"parts.pt",labels:["defect"],task:"detection",
  items:[{item_id:"i",name:"a.png",status:"ready",predictions:[candidates[1]],coverage:"partial",candidate_floor:.25}]};

function change(name:string,value:string) { fireEvent.change(screen.getByLabelText(name),{target:{value}}); }
function click(text:string) { fireEvent.click(screen.getByText(text)); }
afterEach(()=>{ localStorage.clear(); vi.restoreAllMocks(); vi.clearAllMocks(); });

it("AI-1a separates displayed suggestions from recorded low scores; removing a batch needs confirmation", async()=>{
  const predict=vi.spyOn(api,"previewModel").mockResolvedValue(preview);
  render(<ModelPanel {...props}/>);
  change("模型檔案路徑","parts.pt");
  change("建議顯示門檻","0.6");
  change("收集下限","0.25");
  click("試跑並預覽此圖");
  await screen.findByText("推論預覽");
  expect(predict).toHaveBeenCalledWith("m",expect.objectContaining({confidence:.6,candidate_floor:.25}));
  expect(props.onOverlayChange).toHaveBeenCalledWith(expect.objectContaining({shapes:[candidates[1]]}));
  expect(screen.queryByText(/59\.999%/)).toBeNull();
  expect(screen.getByText(/部分覆蓋/)).toBeVisible();
  vi.spyOn(api,"predictionRuns").mockResolvedValue({runs:[{...run,item_count:1}]});
  vi.spyOn(api,"predictionDetail").mockResolvedValue(run);
  const remove=vi.spyOn(api,"removePredictionRun").mockResolvedValue({removed:1});
  const confirm=vi.spyOn(window,"confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  click("候選紀錄");
  expect(await screen.findByText(/59\.999%/)).toBeVisible();
  click("刪除此批紀錄");
  expect(confirm).toHaveBeenCalledOnce();
  expect(remove).not.toHaveBeenCalled();
  click("刪除此批紀錄");
  await waitFor(()=>expect(remove).toHaveBeenCalledWith("m","r"));
  await waitFor(()=>expect(screen.queryByText("推論預覽")).toBeNull());
});

it("AI-1b reports unknown coverage even when no suggestions are visible",async()=>{
  vi.spyOn(api,"previewModel").mockResolvedValue({...preview,labels:[],items:[{item_id:"i",name:"a.png",status:"empty",
    predictions:[],coverage:"unknown",candidate_floor:null,run_status:"ready",history_error:"本張無歷史紀錄。"}]});
  render(<ModelPanel {...props}/>);
  change("模型檔案路徑","parts.pt");
  click("試跑並預覽此圖");
  expect(await screen.findByText(/覆蓋未知/)).toBeVisible();
  expect(screen.getByText(/本張無歷史紀錄/)).toBeVisible();
  expect(screen.getByText(/有候選，未達顯示門檻/)).toBeVisible();
});

it("AI-2a/b keeps independent decisions and submits only accepted mapped IDs", async()=>{
  const {decideCandidates,candidateRequest}=await import("./modelPreview");
  const a={...preview.items[0],predictions:candidates};
  const b={...a,item_id:"j",predictions:[{...candidates[0],candidate_id:"other"}]};
  const batch={...preview,items:[a,b]};
  const mapping=new Map([["defect","scratch"]]);
  const select=decideCandidates({},batch,a,"accept","c1");
  expect(candidateRequest(batch,select,mapping)).toEqual({preview_id:"p",item_ids:["i"],
    label_map:{defect:"scratch"},selected_candidate_ids:{i:["c1"]}});
  const all=decideCandidates(select,batch,b,"accept");
  expect(candidateRequest(batch,all,mapping)?.selected_candidate_ids).toEqual({i:["c1"],j:["other"]});
  const rejected=decideCandidates(all,batch,a,"reject");
  expect(candidateRequest(batch,rejected,mapping)?.item_ids).toEqual(["j"]);
  expect(candidateRequest(batch,decideCandidates(rejected,batch,b,"pending"),mapping)).toBeNull();
  expect(candidateRequest(batch,select,new Map([["defect",null]]))).toBeNull();
  expect(candidateRequest(batch,select,new Map())).toBeNull();
  expect(candidateRequest({...batch,preview_id:"new"},select,mapping)).toBeNull();
  expect(candidateRequest({...batch,demo:true},select,mapping)).toBeNull();
  expect(candidateRequest(batch,decideCandidates({},batch,b,"accept","c1"),mapping)).toBeNull();
});

it("AI-2a/c/d starts pending, rejects without writing, previews counts and retries only a failed image",async()=>{
  const row={...preview.items[0],predictions:candidates};
  const predict=vi.spyOn(api,"previewModel").mockResolvedValue({...preview,items:[row]});
  const apply=vi.spyOn(api,"applyModel").mockResolvedValue({applied:0,detected:0,errors:1,skipped:0,
    items:[{item_id:"i",name:"a.png",status:"error",message:"版本變更"}]});
  const {rerender}=render(<ModelPanel {...props}/>);
  change("模型檔案路徑","parts.pt");
  click("試跑並預覽此圖");
  await screen.findByText("推論預覽");
  const box=screen.getByLabelText("採納候選物件 2 defect");
  expect(box).not.toBeChecked();
  expect(screen.getByText("套用到 0 張影像")).toBeDisabled();
  click("全部拒絕");
  expect(apply).not.toHaveBeenCalled();
  expect(props.onOverlayChange).toHaveBeenLastCalledWith(expect.objectContaining({shapes:[]}));
  click("復原決定");
  fireEvent.click(box);
  expect(screen.getByText("已選 1 張 · 1 個建議")).toBeVisible();
  for(const guard of [{dirty:true},{readOnly:true}]) {
    rerender(<ModelPanel {...props} {...guard}/>);
    expect(screen.getByText("套用到 1 張影像")).toBeDisabled();
  }
  rerender(<ModelPanel {...props}/>);
  click("套用到 1 張影像");
  expect(apply).toHaveBeenCalledWith("m",expect.objectContaining({selected_candidate_ids:{i:["c1"]}}));
  fireEvent.click(await screen.findByRole("button",{name:"重試 a.png"}));
  expect(predict).toHaveBeenLastCalledWith("m",expect.objectContaining({item_ids:["i"]}));
  await screen.findByText("推論預覽");
});

it("ENH-3a/b pins inference separately, discards old previews and rejects mismatches",async()=>{
  const r={recipe_id:"one",version:1,recipe_digest:"a".repeat(64),recipe:{name:"補光",schema:1 as const,steps:[]}};
  const predict=vi.spyOn(api,"previewModel").mockResolvedValue(preview);
  const panel=render(<ModelPanel {...props} recipes={[r]}/>);
  change("模型檔案路徑","parts.pt");
  expect(screen.getByLabelText("推論輸入")).toHaveValue("");
  click("試跑並預覽此圖");
  await screen.findByText("推論預覽");
  expect(predict.mock.calls[0][1]).not.toHaveProperty("inference_recipe");
  click("調整推論設定");
  change("推論輸入","one");
  expect(screen.queryByText("推論預覽")).toBeNull();
  click("試跑並預覽此圖");
  await screen.findByText(/回傳配方與推論輸入不符/);
  const next={...r,version:2};
  panel.rerender(<ModelPanel {...props} recipes={[next]}/>);
  expect(screen.getByText("試跑並預覽此圖")).toBeDisabled();
  change("推論輸入","one");
  predict.mockResolvedValue({...preview,recipe_digest:r.recipe_digest});
  click("試跑並預覽此圖");
  await screen.findByText("輸入 · 補光 v2");
  expect(predict.mock.calls[2][1].inference_recipe).toEqual({recipe_id:"one",version:2,recipe_digest:r.recipe_digest});
});

it("AI-3c exposes optional IoU only for detection YOLO",async()=>{
  const predict=vi.spyOn(api,"previewModel").mockResolvedValue(preview);
  render(<ModelPanel {...props}/>);
  change("模型檔案路徑","parts.pt");
  fireEvent.click(screen.getByLabelText("自訂 NMS IoU"));
  change("NMS IoU","0");
  click("試跑並預覽此圖");
  await screen.findByText("推論預覽");
  expect(predict.mock.calls[0][1].iou).toBe(0);
  click("調整推論設定");
  change("推論類型","classification");
  expect(screen.queryByLabelText("自訂 NMS IoU")).toBeNull();
  change("推論類型","detection");
  change("模型來源","python");
  expect(screen.queryByLabelText("自訂 NMS IoU")).toBeNull();
});

it("AI-3c submits only the selected predict grant and clears its overlay on revocation",async()=>{
  const predict=vi.spyOn(api,"previewModel").mockResolvedValue(preview);
  const entry={extension_id:"probe",environment_label:"local",digest:"a".repeat(64),manifest:{
    api_version:1 as const,name:"探測",id:"probe",version:"1",task:"detection" as const,kind:"predict" as const,
    parameters:{offset:{type:"integer" as const,min:0,max:10,default:1,step:1}}}};
  const panel=render(<ModelPanel {...props} access={{probe:{entry,permit_id:"secret"}}}/>);
  change("模型來源","extension");
  expect(screen.getByText("試跑並預覽此圖")).toBeDisabled();
  change("預測外掛","probe");
  change("offset","11");
  expect(screen.getByText("試跑並預覽此圖")).toBeDisabled();
  change("offset","7");
  click("試跑並預覽此圖");
  await screen.findByText("推論預覽");
  expect(predict.mock.calls[0][1]).toMatchObject({provider:"extension",extension_id:"probe",permit_id:"secret",
    digest:entry.digest,params:{offset:7}});
  expect(predict.mock.calls[0][1]).not.toHaveProperty("model_path");
  expect(JSON.stringify(localStorage)).not.toContain("secret");
  panel.rerender(<ModelPanel {...props} access={{}}/>);
  expect(screen.queryByText("推論預覽")).toBeNull();
  expect(screen.getByText("試跑並預覽此圖")).toBeDisabled();
});

it("AI-3b auto previews only, prioritizes the selected image and drops late model replies",async()=>{
  const items=["i","j","k","l"].map(item_id=>({item_id,name:item_id,image_url:item_id}));
  const context=vi.spyOn(api,"prefetchContext").mockImplementation(async(_,body)=>({ttl:900,model_digest:"sha",
    targets:body.item_ids.map(item_id=>({item_id,image_revision:"im",revision:"doc",review_revision:"review"}))}));
  const requests:{id:string;resolve:(v:ModelPreview)=>void}[]=[];
  vi.spyOn(api,"previewModel").mockImplementation((_,body)=>new Promise(resolve=>requests.push({resolve,id:body.item_ids[0]})));
  const apply=vi.spyOn(api,"applyModel");
  const panel=render(<ModelPanel {...props} items={items}/>);
  change("模型檔案路徑","a.pt");
  const toggle=screen.getByLabelText("自動預覽並預取後 5 張");
  expect(toggle).not.toBeChecked();
  expect(context).not.toHaveBeenCalled();
  fireEvent.click(toggle);
  await waitFor(()=>expect(requests[0]?.id).toBe("i"));
  requests[0].resolve(preview);
  await screen.findByText(/唯讀預覽 · 1/);
  await waitFor(()=>expect(requests[1]?.id).toBe("j"));
  panel.rerender(<ModelPanel {...props} items={items} selectedId="k"/>);
  await waitFor(()=>expect(context).toHaveBeenCalledTimes(2));
  requests[1].resolve({...preview,items:[{...preview.items[0],item_id:"j"}]});
  await waitFor(()=>expect(requests[2]?.id).toBe("k"));
  change("模型檔案路徑","b.pt");
  requests[2].resolve({...preview,items:[{...preview.items[0],item_id:"k"}]});
  await waitFor(()=>expect(toggle).not.toBeChecked());
  expect(requests).toHaveLength(3);
  expect(props.onOverlayChange).toHaveBeenLastCalledWith(null);
  expect(apply).not.toHaveBeenCalled();
});

it("AI-3b single retry and manual cancellation stop the queued images",async()=>{
  const i={item_id:"i",name:"a",image_url:"a"};
  vi.spyOn(api,"prefetchContext").mockResolvedValue({ttl:900,model_digest:"sha",
    targets:[{item_id:"i",image_revision:"im",revision:"doc",review_revision:"work"}]});
  const predict=vi.spyOn(api,"previewModel").mockRejectedValueOnce(new Error("暫時失敗")).mockResolvedValue(preview);
  render(<ModelPanel {...props} items={[i]}/>);
  change("模型檔案路徑","a.pt");
  fireEvent.click(screen.getByLabelText("自動預覽並預取後 5 張"));
  await screen.findByText(/暫時失敗/);
  click("重試目前影像");
  await screen.findByText(/唯讀預覽 · 1/);
  click("取消預取");
  expect(predict).toHaveBeenCalledTimes(2);
  expect(props.onOverlayChange).toHaveBeenLastCalledWith(null);
});
