import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EnhancementPanel } from "./EnhancementPanel";
import { api, type RecipeTrace, type SavedRecipe } from "./api";

vi.mock("./api", () => ({api:{enhancements:vi.fn(),saveEnhancement:vi.fn(),previewEnhancement:vi.fn(),selectEnhancement:vi.fn()}}));
const row: SavedRecipe = { recipe_id:"day",version:2,recipe_digest:"a".repeat(64),
  recipe:{schema:1,name:"暗部",steps:[{op:"brightness",enabled:true,params:{offset:10}},{op:"invert",enabled:true,params:{}}]} };
beforeEach(()=>{
  vi.resetAllMocks();
  vi.mocked(api.enhancements).mockResolvedValue({recipes:[row],display_recipe_id:"day",clahe_available:false});
  vi.mocked(api.selectEnhancement).mockResolvedValue({display_recipe_id:null});
});
const button = (name:string)=>screen.getByRole("button",{name});

it("ENH-2b restores the active recipe, reorders with keyboard, disables, edits, removes and resets",async()=>{
  const user=userEvent.setup();
  render(<EnhancementPanel manifestId="m" />);
  await screen.findByDisplayValue("暗部");
  const up=button("上移反相");
  up.focus();
  await user.keyboard("{Enter}");
  expect(within(screen.getAllByRole("listitem")[0]).getByText("反相")).toBeVisible();
  expect(up).toHaveFocus();
  await user.click(screen.getByLabelText("啟用反相"));
  fireEvent.change(screen.getByLabelText("亮度參數"),{target:{value:"25"}});
  expect(screen.getByLabelText("亮度參數")).toHaveValue("25");
  await user.click(button("刪除反相"));
  await user.selectOptions(screen.getByLabelText("新增步驟"),"edges");
  expect(screen.getByText("邊緣")).toBeVisible();
  await user.click(button("重設"));
  await waitFor(()=>expect(api.selectEnhancement).toHaveBeenCalledWith("m",null));
  expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  await user.selectOptions(screen.getByLabelText("已存配方"),"day");
  expect(screen.getByLabelText("亮度參數")).toHaveValue("10");
});

it("ENH-1b ENH-2c explains missing OpenCV and preserves a stale draft for save as", async()=>{
  const user=userEvent.setup();
  vi.mocked(api.saveEnhancement).mockRejectedValueOnce(Object.assign(new Error("配方已更新，請另存"),{status:409}))
    .mockResolvedValueOnce({...row,recipe_id:"night",version:1,recipe:{...row.recipe,name:"夜間"}});
  render(<EnhancementPanel manifestId="m" />);
  const name = await screen.findByDisplayValue("暗部");
  expect(screen.getByRole("option",{name:/CLAHE.*OpenCV/})).toBeDisabled();
  fireEvent.change(name,{target:{value:"夜間"}});
  await user.click(button("保存配方"));
  expect(await screen.findByRole("alert")).toHaveTextContent("另存");
  expect(name).toHaveValue("夜間");
  expect(api.saveEnhancement).toHaveBeenCalledWith("m",{recipe_id:"day",version:2,recipe:{...row.recipe,name:"夜間"}});
  await user.click(button("另存新配方"));
  await waitFor(()=>expect(api.saveEnhancement).toHaveBeenLastCalledWith("m",{recipe:{...row.recipe,name:"夜間"}}));
  expect(screen.getByLabelText("已存配方")).toHaveValue("night");
});

it("ENH-1b saves only pinned parameters and explains a missing grant",async()=>{
  const entry={extension_id:"lamp",digest:"b".repeat(64),environment_label:"local",manifest:{
    api_version:1 as const,kind:"enhance" as const,id:"lamp",name:"補光",version:"1",
    parameters:{offset:{type:"integer" as const,default:10,min:0,max:50,step:1}}}};
  const {rerender}=render(<EnhancementPanel manifestId="m" access={{lamp:{entry,permit_id:"private"}}}/>);
  vi.mocked(api.saveEnhancement).mockImplementation(async(_,body)=>({...row,recipe:body.recipe}));
  fireEvent.change(await screen.findByLabelText("新增步驟"),{target:{value:"python:lamp"}});
  fireEvent.change(screen.getByLabelText("offset"),{target:{value:"99"}});
  expect(button("保存配方")).toBeDisabled();
  fireEvent.change(screen.getByLabelText("offset"),{target:{value:"11"}});
  fireEvent.click(button("保存配方"));
  await waitFor(()=>expect(button("保存配方")).toBeEnabled());
  const saved=vi.mocked(api.saveEnhancement).mock.calls[0][1].recipe;
  expect(saved.steps[2]).toEqual({op:"python",extension_id:"lamp",digest:entry.digest,enabled:true,params:{offset:11}});
  rerender(<EnhancementPanel manifestId="m"/>);
  expect(screen.getByText(/重新授權/)).toBeVisible();
});

it("appends a removable preset to the display draft without overwriting the saved recipe",async()=>{
  const openExtensions = vi.fn();
  render(<EnhancementPanel manifestId="m" openExtensions={openExtensions} />);
  await screen.findByDisplayValue("暗部");
  fireEvent.click(button("暗部細節"));
  expect(screen.getAllByRole("listitem")).toHaveLength(4);
  expect(screen.getByLabelText("Gamma（g）參數")).toHaveValue("0.7");
  expect(screen.getByLabelText("亮度參數")).toHaveValue("10");
  fireEvent.click(button("管理 Python 強化外掛 ↗"));
  expect(openExtensions).toHaveBeenCalledOnce();
  expect(api.saveEnhancement).not.toHaveBeenCalled();
  expect(api.selectEnhancement).not.toHaveBeenCalled();
});

const target = {item:"a", revision:"imageA", width:320, height:240};
const added = (op:string) => fireEvent.change(screen.getByLabelText("新增步驟"), {target:{value:op}});
const change = (label:string,value:string) => fireEvent.change(screen.getByLabelText(label), {target:{value}});
afterEach(()=>vi.unstubAllGlobals());

it("F12 makes a versioned copy without silently reinterpreting old gamma or overwriting the saved recipe", async()=>{
  const step = {op:"gamma" as const,enabled:true,params:{gamma:2}};
  const legacy = {...row,recipe:{...row.recipe,steps:[step]}};
  vi.mocked(api.enhancements).mockResolvedValue({recipes:[legacy],display_recipe_id:"day",clahe_available:true});
  vi.mocked(api.saveEnhancement).mockImplementation(async (_,body)=>({...row,recipe_id:"new",recipe:body.recipe}));
  render(<EnhancementPanel manifestId="m" target={target}/>);
  await screen.findByDisplayValue("暗部");
  expect(screen.queryByRole("option",{name:"加入 裁切"})).toBeNull();
  expect(screen.getByLabelText("Gamma（g）參數")).toHaveValue("2");
  fireEvent.click(button("建立新版副本"));
  added("gamma_inverse");
  change("Gamma（1/g）參數","2");
  fireEvent.click(button("保存配方"));
  await waitFor(()=>expect(screen.getByLabelText("已存配方")).toHaveValue("new"));
  expect(api.saveEnhancement).toHaveBeenCalledWith("m",{recipe:{schema:2,name:"暗部 副本",steps:[
    {...step,version:1},{...step,version:1,op:"gamma_inverse"},
  ]}});
  expect(legacy.recipe).toEqual({name:"暗部",schema:1,steps:[step]});
});

it("F12 uses ordered pixel geometry, blocks invalid inputs, and saves only explicit versioned steps", async()=>{
  vi.mocked(api.enhancements).mockResolvedValue({recipes:[],display_recipe_id:null,clahe_available:true});
  vi.mocked(api.saveEnhancement).mockImplementation(async (_,body)=>({...row,recipe:body.recipe}));
  const display = vi.fn();
  render(<EnhancementPanel manifestId="m" target={target} onDisplay={display}/>);
  await screen.findByLabelText("新增步驟");
  fireEvent.click(button("暗部細節"));
  expect(screen.getByLabelText("Gamma（1/g）參數")).toHaveValue("1.5");
  added("crop");
  expect(screen.getByLabelText("裁切寬")).toHaveValue(320);
  change("裁切左","20");
  expect(screen.getByRole("alert")).toHaveTextContent("裁切超出");
  expect(button("保存配方")).toBeDisabled();
  expect(display).toHaveBeenLastCalledWith(null);
  change("裁切寬","300");
  added("resize");
  expect(screen.getByLabelText("縮放寬")).toHaveValue(300);
  change("縮放寬","125.5");
  expect(button("保存配方")).toBeDisabled();
  change("縮放寬","150");
  change("縮放高","120");
  added("pad");
  change("補邊左","10");
  change("補邊上","7");
  fireEvent.click(button("上移補邊"));
  fireEvent.click(button("保存配方"));
  await waitFor(()=>expect(button("保存配方")).toBeEnabled());
  const saved = vi.mocked(api.saveEnhancement).mock.calls[0][1].recipe;
  expect(saved.schema).toBe(2);
  expect(saved.steps.every(s=>s.version===1)).toBeTruthy();
  expect(saved.steps.slice(2)).toEqual([
    {op:"crop",version:1,enabled:true,params:{left:20,top:0,width:300,height:240}},
    {op:"pad",version:1,enabled:true,params:{left:10,top:7,right:0,bottom:0}},
    {op:"resize",version:1,enabled:true,params:{width:150,height:120}},
  ]);
  expect(api.previewEnhancement).not.toHaveBeenCalled();
});

it("F12 verifies the requested output only, discards stale previews and releases image URLs", async()=>{
  const revokeObjectURL=vi.fn();
  vi.stubGlobal("URL",{createObjectURL:vi.fn().mockReturnValue("blob:out"),revokeObjectURL});
  const geometry:Pick<RecipeTrace,"input_size"|"output_size"|"affine"|"valid_box"> = {input_size:[320,240],output_size:[320,240],affine:[1,0,0,0,1,0],valid_box:[0,0,320,240]};
  const trace:RecipeTrace={...geometry,schema:1,algorithm:"rgb8-v1",bit_depth:8,
    channels:"RGB",coordinate_space:"displayed-pixel-edges",source_mode:"RGB",exif_orientation:1,raw_size:[320,240],
    displayed_to_raw:[1,0,0,0,1,0],steps:row.recipe.steps.map(s=>({...geometry,op:s.op,enabled:true,version:1,
      formula:s.op,quantization:"RGB8"}))};
  const result={trace,blob:new Blob(["png"]),converted:false};
  const preview=vi.mocked(api.previewEnhancement);
  preview.mockResolvedValueOnce({...result,trace:{...trace,schema:3}}).mockResolvedValueOnce(result);
  const {rerender} = render(<EnhancementPanel manifestId="m" target={target}/>);
  await screen.findByDisplayValue("暗部");
  expect(preview).not.toHaveBeenCalled();
  fireEvent.click(button("核對配方輸出"));
  expect(await screen.findByRole("alert")).toHaveTextContent("運算明細");
  expect(screen.queryByAltText("配方輸出預覽")).toBeNull();
  fireEvent.click(button("核對配方輸出"));
  expect(await screen.findByAltText("配方輸出預覽")).toHaveAttribute("src","blob:out");
  expect(preview).toHaveBeenLastCalledWith("m","a","imageA",row.recipe,2,expect.any(AbortSignal),{},"output");
  rerender(<EnhancementPanel manifestId="m" target={{...target,item:"b",revision:"imageB"}}/>);
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:out");
  expect(screen.queryByAltText("配方輸出預覽")).toBeNull();
  preview.mockImplementationOnce(()=>new Promise(()=>{}));
  fireEvent.click(button("核對配方輸出"));
  fireEvent.click(button("取消核對"));
  expect(preview.mock.calls.at(-1)![5].aborted).toBe(true);
  expect(api.saveEnhancement).not.toHaveBeenCalled();
});
