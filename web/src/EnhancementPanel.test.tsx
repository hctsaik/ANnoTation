import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { EnhancementPanel } from "./EnhancementPanel";
import { api, type SavedRecipe } from "./api";

vi.mock("./api", () => ({api:{enhancements:vi.fn(),saveEnhancement:vi.fn(),selectEnhancement:vi.fn()}}));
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
  expect(screen.getByLabelText("Gamma參數")).toHaveValue("0.65");
  expect(screen.getByLabelText("亮度參數")).toHaveValue("10");
  fireEvent.click(button("管理 Python 強化外掛 ↗"));
  expect(openExtensions).toHaveBeenCalledOnce();
  expect(api.saveEnhancement).not.toHaveBeenCalled();
  expect(api.selectEnhancement).not.toHaveBeenCalled();
});
