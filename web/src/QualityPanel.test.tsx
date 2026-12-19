import {afterEach,expect,it,vi} from "vitest";
import {act,fireEvent,render,screen,waitFor} from "@testing-library/react";
import {api,type QualityRow} from "./api";
import {QualityPanel} from "./QualityPanel";

const items=["a","b","c"].map(item_id=>({item_id,name:item_id+".png",image_url:item_id}));
const props={manifest:"m",selected:"a",version:"v",shapeIds:["s1","s2"],items,
  blocked:false,locate:vi.fn(),navigate:vi.fn(),flag:vi.fn()};
const row:QualityRow={item_id:"a",work_revision:"v",status:"complete",unavailable_rules:{},issues:[
  {code:"tiny",issue_id:"x",severity:"warning",shape_indices:[1],message:"尺寸太小",evidence:{width:2},dismissed:false}]};
afterEach(()=>{vi.restoreAllMocks();vi.clearAllMocks();});
const click=(name:string)=>fireEvent.click(screen.getByText(name));
it("QC-03A checks revision before resolving a saved slot to an editor ID",async()=>{
  vi.spyOn(api,"qualityCheck").mockResolvedValue({items:[row]});
  const detail=vi.spyOn(api,"detail").mockResolvedValue({work_revision:"v",annotation:{shapes:[{},{}]}} as Awaited<ReturnType<typeof api.detail>>);
  const view=render(<QualityPanel {...props}/>);
  click("檢查此圖");await screen.findByText("尺寸太小");
  click("定位物件 2");
  await waitFor(()=>expect(props.locate).toHaveBeenCalledWith("s2"));
  view.rerender(<QualityPanel {...props} version="changed"/>);
  click("定位物件 2");await screen.findByText(/版本已變更/);
  expect(detail).toHaveBeenCalledTimes(1);
  expect(props.locate).toHaveBeenCalledTimes(1);
});
it("QC-03A ignores a late detail response after switching and blocks drafts",async()=>{
  vi.spyOn(api,"qualityCheck").mockResolvedValue({items:[row]});
  let finish!:(d:Awaited<ReturnType<typeof api.detail>>)=>void;
  vi.spyOn(api,"detail").mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
  const view=render(<QualityPanel {...props}/>);
  click("檢查此圖");await screen.findByText("尺寸太小");click("定位物件 2");
  view.rerender(<QualityPanel {...props} selected="b" blocked/>);
  await act(async()=>finish({work_revision:"v",annotation:{shapes:[{},{}]}} as Awaited<ReturnType<typeof api.detail>>));
  expect(screen.getByText("定位物件 2")).toBeDisabled();
  expect(props.locate).not.toHaveBeenCalled();
});
it("QC-03B cancels after the first 100 and reports remaining items",async()=>{
  const batch=Array.from({length:101},(_,n)=>({...items[0],item_id:String(n)}));
  const check=vi.spyOn(api,"qualityCheck").mockImplementation(async(_,body)=>({items:body.item_ids.map(item_id=>
    ({...row,item_id,issues:[]}))}));
  render(<QualityPanel {...props} items={batch}/>);
  click("檢查清單 101 張");await screen.findByText(/未完成 1$/);click("取消檢查");
  await new Promise(resolve=>setTimeout(resolve,380));
  expect(check).toHaveBeenCalledTimes(1);
  expect(check.mock.calls[0][1].item_ids).toHaveLength(100);
});
