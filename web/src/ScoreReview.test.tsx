import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ScoreReview } from "./ScoreReview";
import type { ModelPreview } from "./modelPreview";

it("reviews inclusive unrounded scores across images and marks only pending candidates strictly above the upper bound",()=>{
  const row = (item_id:string, scores:(number|null)[])=>({
    item_id,name:item_id,status:"ready" as const,
    predictions:scores.map((score,i)=>({label:"defect",shape_type:"rectangle",points:[[1,1],[5,5]],candidate_id:String(i),score})),
  });
  const preview: ModelPreview = { preview_id:"p", model_name:"test", labels:["defect"],
    items:[row("a",[.39999,.4,null,.60001,.85]),row("b",[.6,.91,.98])] };
  const jump = vi.fn(), mark = vi.fn();
  render(<ScoreReview preview={preview} decisions={{preview:"p",rows:{a:{"4":"reject"},b:{"2":"accept"}}}}
    active={{item:"a",id:"1"}} defaults={[40,60]} threshold={.5} disabled={false} jump={jump} mark={mark}/>);
  expect(screen.getByRole("status")).toHaveTextContent("區間內待確認 2 個");
  expect(screen.getByText(/可能缺少低分候選/)).toBeVisible();
  fireEvent.click(screen.getByRole("button",{name:"查看區間下一個"}));
  expect(jump).toHaveBeenCalledWith(expect.objectContaining({item:"b",id:"0"}));
  expect(mark).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button",{name:/勾選高於 60%/}));
  expect(mark).toHaveBeenCalledWith([{item:"a",id:"3",score:.60001},{item:"b",id:"1",score:.91}]);
  fireEvent.change(screen.getByLabelText("複查下限百分比"),{target:{value:"70"}});
  expect(screen.getByRole("alert")).toBeVisible();
  expect(screen.queryByRole("button",{name:/勾選高於/})).toBeNull();
});
