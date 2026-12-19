import {afterEach,expect,it,vi} from "vitest";
import {act,fireEvent,render,screen,waitFor} from "@testing-library/react";
import {api,type SampleResult} from "./api";
import {SampleQueues} from "./SampleQueues";

const props={manifest:"m",selected:"a",items:[{item_id:"a",name:"a.png"},{item_id:"b",name:"b.png"}],onApply:vi.fn()};
const result:SampleResult={total:1,matches:[{item_id:"a",reason:"依規則未警報",evidence:{count:2,highest:.34,gap:.01}}],
  unavailable:[{item_id:"b",reason:"候選被截斷"}],source:{kind:"near_threshold",model_id:"detector",run_id:"r",
  lower:.2,upper:.35,alarm:.35,operator:"gte",floors:[.1]}};
afterEach(()=>{vi.restoreAllMocks();vi.clearAllMocks();});
const change=(label:string,value:string)=>fireEvent.change(screen.getByLabelText(label),{target:{value}});
const submit=()=>fireEvent.click(screen.getByText("套用佇列"));
async function setup(){
  vi.spyOn(api,"predictionRuns").mockResolvedValue({runs:[{model_id:"detector",run_id:"r",task:"detection",created_at:"today",item_count:2}]});
  const query=vi.spyOn(api,"sampleQueue").mockResolvedValue(result);
  const view=render(<SampleQueues {...props}/>);
  fireEvent.click(screen.getByText("樣本佇列"));
  await screen.findByRole("option",{name:/detector/});
  change("推論批次","r");
  return {query,view};
}
it("QUE-01B submits all percentages once, invalid edits keep prior evidence",async()=>{
  const {query,view}=await setup();
  change("區間下限 %","20");change("區間上限 %","35");change("警報門檻 %","35");change("警報條件","gte");
  expect(query).not.toHaveBeenCalled();
  submit();await waitFor(()=>expect(props.onApply).toHaveBeenCalledWith(result));
  expect(query.mock.calls[0][1]).toEqual({kind:"near_threshold",run_id:"r",lower:.2,upper:.35,alarm:.35,operator:"gte"});
  view.rerender(<SampleQueues {...props} active={result}/>);
  for(const input of ["","45"]){
    change("區間下限 %",input);submit();
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByText(/任一物件 ≥ 35%/)).toBeVisible();
  }
  expect(query).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/保留下限 10%/)).toBeVisible();
  expect(screen.getByText(/最高 34%/)).toBeVisible();
  fireEvent.click(screen.getByText(/無法判定 1 張/));
  expect(screen.getByText(/b.png.*候選被截斷/)).toBeVisible();
});
it("QUE-02A discards responses after changing dataset",async()=>{
  const {query,view}=await setup();
  let finish!:(r:SampleResult)=>void;
  query.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
  submit();view.rerender(<SampleQueues {...props} manifest="new"/>);
  await act(async()=>finish(result));
  expect(props.onApply).not.toHaveBeenCalled();
});
