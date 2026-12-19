import {render,screen,waitFor} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {api,type ExtensionEntry} from "./api";
import {ExtensionPanel} from "./ExtensionPanel";
import * as host from "./host";

const entry:ExtensionEntry={extension_id:"bright",digest:"a".repeat(64),environment_label:"lab · python",
  manifest:{api_version:1,id:"bright",name:"亮度工具",kind:"enhance",version:"1.0",parameters:{}}};
beforeEach(()=>{
  vi.spyOn(api,"extensions").mockResolvedValue({extensions:[]});
  vi.spyOn(host,"supportsNativeFolderPicker").mockReturnValue(true);
  vi.spyOn(host,"isNativeAppHost").mockReturnValue(true);
});
afterEach(()=>vi.restoreAllMocks());
const button=(name:string)=>screen.getByRole("button",{name});
it("EXT-1a/b cancels, refuses unmanaged paths and reselects a folder after grants expire",async()=>{
  const pick=vi.spyOn(host,"pickDirectory").mockResolvedValueOnce(null).mockResolvedValueOnce("/private/path")
    .mockResolvedValue({grantId:"new",displayName:"code"});
  const discover=vi.spyOn(api,"discoverExtensions").mockRejectedValueOnce(new Error("請重新選擇資料夾"))
    .mockResolvedValue({sources:[{source_id:"s",name:"one.py"}]});
  const add=vi.spyOn(api,"registerExtension").mockResolvedValue(entry);
  render(<ExtensionPanel/>);
  const user=userEvent.setup();
  await user.click(button("選擇外掛資料夾"));
  expect(discover).not.toHaveBeenCalled();
  await user.click(button("選擇外掛資料夾"));
  expect(discover).not.toHaveBeenCalled();
  await user.click(button("選擇外掛資料夾"));
  expect(await screen.findByRole("alert")).toHaveTextContent("請重新選擇資料夾");
  await user.click(button("選擇外掛資料夾"));
  expect(pick).toHaveBeenCalledTimes(4);
  expect(discover).toHaveBeenCalledWith({folder_grant_id:"new"});
  expect(add).not.toHaveBeenCalled();
  await user.click(button("加入 one.py"));
  expect(add).toHaveBeenCalledWith({source_id:"s"});
  expect(await screen.findByText("亮度工具")).toBeVisible();
});
it("EXT-1c imports just one file, confirms changes and unregisters",async()=>{
  const user=userEvent.setup();
  const upload=vi.spyOn(api,"uploadPythonScript").mockResolvedValue({name:"one.py",script_ref:"ref",size_bytes:1});
  const add=vi.spyOn(api,"registerExtension").mockRejectedValueOnce(Object.assign(new Error("確認更新"),{status:409})).mockResolvedValue(entry);
  const remove=vi.spyOn(api,"removeExtension").mockResolvedValue({removed:true});
  vi.spyOn(window,"confirm").mockReturnValue(true);
  render(<ExtensionPanel/>);
  const file=new File(["x"],"one.py");
  await user.upload(screen.getByLabelText("加入 Python 單檔"),file);
  expect(upload).toHaveBeenCalledWith(file);
  await screen.findByText("亮度工具");
  expect(add).toHaveBeenLastCalledWith({script_ref:"ref",confirm_update:true});
  await user.click(button("移除亮度工具"));
  expect(remove).toHaveBeenCalledWith(entry.extension_id,entry.digest);
  await waitFor(()=>expect(screen.queryByText("亮度工具")).toBeNull());
});

it("EXT-1c validates all fields and leaves keyboard input inside the parameters",async()=>{
  const {dispatchWorkbenchCommand}=await import("./workbenchCommands");
  const keys=vi.fn();
  const listener=(event:KeyboardEvent)=>dispatchWorkbenchCommand(event,{},keys);
  const parameters={
    offset:{type:"integer",min:-50,max:50,step:1,default:10},
    scale:{type:"number",min:0,max:1,step:.1,default:.3},
    invert:{type:"boolean",default:false},
    color:{type:"enum",choices:["red","green"],default:"red"},
  } as const;
  vi.mocked(api.extensions).mockResolvedValue({extensions:[{...entry,manifest:{...entry.manifest,
    parameters:{...parameters,color:{...parameters.color,choices:["red","green"]}}}}]});
  const user=userEvent.setup();
  render(<ExtensionPanel/>);
  const offset=await screen.findByLabelText("offset");
  expect(offset).toHaveValue(10);
  window.addEventListener("keydown",listener);
  try{
    await user.clear(offset); await user.type(offset,"51");
    expect(offset).toHaveAttribute("aria-invalid","true");
    expect(screen.getByRole("alert")).toHaveTextContent("offset");
    await user.clear(offset); await user.type(offset,"-2");
    const scale=screen.getByLabelText("scale");
    await user.clear(scale); await user.type(scale,"0.35");
    expect(screen.getByRole("alert")).toHaveTextContent("步進");
    await user.clear(scale); await user.type(scale,"0.7");
    await user.tab();await user.keyboard(" ");
    expect(screen.getByLabelText("invert")).toBeChecked();
    await user.selectOptions(screen.getByLabelText("color"),"green");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(keys).not.toHaveBeenCalled();
  } finally {window.removeEventListener("keydown",listener);}
});

it("EXT-2a/b requires trust each session, retries failures and ignores previous image replies",async()=>{
  const user=userEvent.setup();
  vi.mocked(api.extensions).mockResolvedValue({extensions:[{...entry,manifest:{...entry.manifest,kind:"inspect"}}]});
  const authorize=vi.spyOn(api,"authorizeExtension").mockResolvedValue({permit_id:"secret"});
  let release!:()=>void;
  const trial=vi.spyOn(api,"tryExtension").mockRejectedValueOnce(new Error("請安裝套件"))
    .mockImplementationOnce(()=>new Promise(resolve=>{release=()=>resolve({revision:"rev",kind:"inspect",result:{issues:[{message:"舊圖"}]}});}))
    .mockResolvedValue({revision:"next",kind:"inspect",result:{issues:[{message:"新圖"}]}});
  const current={manifest:"m",item:"first",revision:"rev"};
  const panel=render(<ExtensionPanel current={current}/>);
  await screen.findByText("亮度工具");
  expect(button("試跑目前影像")).toBeDisabled();
  expect(authorize).not.toHaveBeenCalled();
  await user.click(screen.getByLabelText(/我信任這個外掛/));
  await user.click(button("允許執行"));
  await user.click(button("試跑目前影像"));
  expect(await screen.findByRole("alert")).toHaveTextContent("請安裝套件");
  await user.click(button("重新試跑"));
  panel.rerender(<ExtensionPanel current={{...current,item:"second",revision:"next"}}/>);
  release();
  await user.click(button("試跑目前影像"));
  expect(await screen.findByText(/新圖/)).toBeVisible();
  expect(screen.queryByText(/舊圖/)).toBeNull();
  expect(trial).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(localStorage)).not.toContain("secret");
  panel.unmount();
  render(<ExtensionPanel current={current}/>);
  await screen.findByText("亮度工具");
  expect(button("試跑目前影像")).toBeDisabled();
});

it("EXT-2a switches an interpreter only on request and drops the previous permission",async()=>{
  const user=userEvent.setup();
  vi.mocked(api.extensions).mockResolvedValue({extensions:[entry]});
  vi.spyOn(api,"authorizeExtension").mockResolvedValue({permit_id:"old"});
  const register=vi.spyOn(api,"registerExtension").mockResolvedValue({...entry,environment_label:"new · python"});
  vi.spyOn(api,"pickLocalFile").mockResolvedValue("/tmp/venv/bin/python");
  render(<ExtensionPanel current={{manifest:"m",item:"i",revision:"r"}}/>);
  await screen.findByText("亮度工具");
  await user.click(screen.getByLabelText(/我信任這個外掛/));
  await user.click(button("允許執行"));
  expect(button("試跑目前影像")).toBeEnabled();
  await user.click(screen.getByText("Python 環境"));
  await user.click(button("選擇直譯器"));
  expect(register).not.toHaveBeenCalled();
  await user.click(button("切換環境"));
  expect(register).toHaveBeenCalledWith({script_ref:`local-script:${entry.digest}.py`,python_path:"/tmp/venv/bin/python"});
  expect(button("試跑目前影像")).toBeDisabled();
});
