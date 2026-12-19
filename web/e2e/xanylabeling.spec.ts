import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const python = process.env.ANNOTATION_PYTHON ?? "python3";

function startService(temporary: string, env = process.env) {
  return spawn(python, [
    "-m", "annotation_web.server", "--port", "0", "--app-data-dir", join(temporary, "app data"),
    "--web-dir", process.env.ANNOTATION_E2E_WEB_DIST ?? join(ROOT, "web", "dist"),
  ], { cwd: ROOT, env, stdio: ["ignore", "pipe", "inherit"] });
}

async function servicePort(service: ChildProcess): Promise<number> {
  const lines = createInterface({ input: service.stdout! });
  try {
    const timeout = once(AbortSignal.timeout(10_000), "abort").then(() => ({ done: true } as const));
    const iterator = lines[Symbol.asyncIterator]();
    for (;;) {
      const result = await Promise.race([iterator.next(), timeout]);
      if (result.done) throw new Error("Local service did not become ready");
      try {
        const event = JSON.parse(result.value) as { event?: string; port?: number };
        if (event.event === "ready" && event.port) return event.port;
      } catch {
        // Ignore non-JSON startup messages.
      }
    }
  } finally {
    lines.close();
  }
}

async function configureTool(page: Page, service: ChildProcess, source: string, launcher: string) {
  await page.goto(`http://127.0.0.1:${await servicePort(service)}`);
  const nav = page.getByRole("navigation", { name: "工作流程" });
  await nav.getByRole("button", { name: "資料集", exact: true }).click();
  await page.getByLabel("資料夾路徑").fill(source);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
  await nav.getByRole("button", { name: "資料集", exact: true }).click();
  await page.getByRole("button", { name: "標籤管理", exact: true }).click();
  await page.getByLabel("框選標籤").fill("scratch\ndent");
  await page.getByRole("button", { name: /保存工作區設定/ }).click();
  await expect(page.getByText("工作區設定已保存")).toBeVisible();
  await nav.getByRole("button", { name: "標注工作台", exact: true }).click();
  await page.getByRole("tab", { name: "設定", exact: true }).click();
  await expect(page.getByLabel("外部標注工具")).toHaveValue("x-anylabeling");
  await page.getByLabel("工具執行檔（選填）").fill(launcher);
  await page.getByRole("button", { name: "儲存工具路徑" }).click();
  await expect(page.getByText("已儲存工具路徑。")).toBeVisible();
}

async function cleanup(service: ChildProcess, temporary: string) {
  if (service.exitCode === null && service.signalCode === null) {
    const exited = once(service, "exit");
    service.kill();
    await exited;
  }
  await rm(temporary, { recursive: true, force: true });
}

test("passes the expected X-AnyLabeling CLI arguments and syncs a stand-in tool's output", async ({ page }) => {
  test.skip(process.platform === "win32", "The stand-in command uses a POSIX shebang");
  test.setTimeout(35_000);
  const temporary = await mkdtemp(join(tmpdir(), "annotation-xany-e2e-"));
  const source = join(temporary, "input images");
  const image = join(source, "part.png");
  const sidecar = join(source, "part.json");
  const launcher = join(temporary, "xanylabeling");
  await mkdir(source);
  const imageBytes = await readFile(join(ROOT, "web", "e2e", "fixtures", "image-format-matrix", "root-2.png"));
  await writeFile(image, imageBytes);
  await writeFile(launcher, `#!/usr/bin/env python3
import argparse, json, time
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--filename", type=Path, required=True)
parser.add_argument("--output", type=Path, required=True)
parser.add_argument("--labels", type=Path, required=True)
parser.add_argument("--validatelabel", required=True)
parser.add_argument("--work-dir", type=Path)
for flag in ("--nodata", "--autosave", "--nosortlabels", "--no-auto-update-check"):
    parser.add_argument(flag, action="store_true")
args = parser.parse_args()
assert args.nodata and args.autosave and args.nosortlabels
assert args.validatelabel == "exact"
classes = args.labels.read_text(encoding="utf-8").splitlines()
assert classes == ["scratch", "dent"], classes
folder = args.filename.is_dir()
images = sorted(args.filename.glob("*.jpg")) if folder else [args.filename]
assert images
for image in images:
    value = {
        "imagePath": image.name,
        "imageData": None,
        "shapes": [{"label": classes[int(folder)], "shape_type": "rectangle",
                    "points": [[2, 2], [8, 7]]}],
    }
    (args.output / (image.stem + ".json")).write_text(json.dumps(value), encoding="utf-8")
if folder:
    assert args.work_dir.is_dir()
    Path(__file__ + ".folder-ready").touch()
    time.sleep(12)
`);
  await chmod(launcher, 0o755);
  const service = startService(temporary);

  try {
    await configureTool(page, service, source, launcher);
    await page.getByRole("button", { name: "工具", exact: true }).click();
    await page.getByRole("menuitem", { name: /外部工具.*X-AnyLabeling/ }).click();
    await expect(page.getByText(/已要求本機標注工具/)).toBeVisible();
    await expect.poll(async () => readFile(sidecar, "utf-8").catch(() => "")).toContain("scratch");
    await page.getByRole("tab", { name: "物件", exact: true }).click();
    // Simulate returning to ANnoTation after editing in a separate tool window.
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("scratch");

    await page.getByRole("tab", { name: "設定", exact: true }).click();
    await page.getByRole("checkbox", { name: "使用對比與飽和度強化副本" }).check();
    await page.getByRole("button", { name: "以 X-AnyLabeling 開啟整個資料集" }).click();
    await expect(page.getByText(/標注工具執行中.*1 張強化圖/)).toBeVisible();
    await expect.poll(async () => readFile(launcher + ".folder-ready").then(() => true, () => false)).toBe(true);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByRole("tab", { name: "物件", exact: true }).click();
    await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("dent");
    expect(JSON.parse(await readFile(sidecar, "utf-8"))).toMatchObject({ imagePath: "part.png", imageData: null, shapes: [{ label: "dent" }] });
    expect(await readFile(image)).toEqual(imageBytes);
    await page.getByRole("tab", { name: "設定", exact: true }).click();
    await page.getByRole("button", { name: "同步並結束" }).click();
    await expect(page.getByRole("button", { name: "以 X-AnyLabeling 開啟整個資料集" })).toBeVisible();
  } finally {
    await cleanup(service, temporary);
  }
});

test("opens native X-AnyLabeling, jumps between staged images, and syncs rectangles", async ({ page }, testInfo) => {
  const launcher = process.env.ANNOTATION_E2E_XANYLABELING;
  test.skip(!launcher, "Set ANNOTATION_E2E_XANYLABELING to the official Python-installed xanylabeling executable");
  test.setTimeout(170_000);
  expect(basename(launcher!)).toBe("xanylabeling");
  const run = promisify(execFile);
  const version = (await run(launcher!, ["version"], { timeout: 30_000 })).stdout.trim();
  expect(version).toMatch(/^\d+\.\d+\.\d+/);
  const temporary = await mkdtemp(join(tmpdir(), "annotation-xany-gui-"));
  const source = join(temporary, "input images");
  const image = join(source, "part.png");
  const sidecar = join(source, "part.json");
  const secondImage = join(source, "second.png");
  const secondSidecar = join(source, "second.json");
  await mkdir(source);
  await run(python, ["-c", `from PIL import Image, ImageDraw
import sys
image = Image.new("RGB", (820, 520), "#23354c")
draw = ImageDraw.Draw(image)
draw.rounded_rectangle((52, 56, 770, 467), radius=28, fill="#adc0d3", outline="#e1eaf3", width=6)
draw.line((121, 113, 285, 220), fill="#4b6079", width=7)
draw.ellipse((498, 267, 668, 382), fill="#8299af", outline="#607791", width=7)
image.save(sys.argv[1])`, image]);
  const imageBytes = await readFile(image);
  await writeFile(secondImage, imageBytes);
  const driver = join(ROOT, "web", "e2e", "fixtures", "xanylabeling-qt");
  const service = startService(temporary, {
    ...process.env,
    PYTHONPATH: [driver, process.env.PYTHONPATH].filter(Boolean).join(delimiter),
    PYTHONDONTWRITEBYTECODE: "1",
    ANNOTATION_XANY_QT_OUTPUT: temporary,
  });

  const singleShape = { label: "scratch", shape_type: "rectangle" };
  const folderShape = { label: "dent", shape_type: "rectangle" };

  async function nativeResult(mode: "single" | "folder" | "jump" | "browse") {
    const resultPath = join(temporary, `${mode}.json`);
    await expect.poll(() => readFile(resultPath, "utf-8").catch(() => ""), { timeout: 65_000 }).not.toBe("");
    const result = JSON.parse(await readFile(resultPath, "utf-8"));
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ version, title: expect.stringMatching(/anylabeling/i) });
    expect(["offscreen", "minimal"]).not.toContain(result.platform);
    await testInfo.attach(`X-AnyLabeling ${mode} window`, { path: join(temporary, `${mode}.png`), contentType: "image/png" });
    return result;
  }

  try {
    await configureTool(page, service, source, launcher!);
    const navigation = page.getByRole("navigation", { name: "工作流程" });
    await navigation.getByRole("button", { name: "審核", exact: true }).click();
    await page.getByRole("button", { name: "詳細檢視 part.png", exact: true }).click();
    const detail = page.getByRole("dialog", { name: "詳細檢視 · part.png" });
    const launch = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/launch"));
    await detail.getByRole("button", { name: "在 X-AnyLabeling 開啟", exact: true }).click();
    expect((await launch).ok()).toBe(true);
    const single = await nativeResult("single");
    expect(single.image).toBe(await realpath(image));
    expect(single.annotation).toMatchObject({ version, imagePath: "part.png", imageData: null, shapes: [singleShape] });
    expect(single.annotation.shapes[0].points).toHaveLength(4);
    expect(single.annotation.shapes[0].points[0][1]).toBe(single.annotation.shapes[0].points[1][1]);
    await expect.poll(() => readFile(sidecar, "utf-8").catch(() => "")).toContain("scratch");
    await detail.getByRole("button", { name: "重新讀取標注" }).click();
    await expect(detail.getByText("scratch", { exact: true })).toBeVisible();
    await detail.getByRole("button", { name: "關閉詳細檢視" }).click();
    await navigation.getByRole("button", { name: "標注工作台", exact: true }).click();
    await page.getByRole("tab", { name: "物件", exact: true }).click();
    await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("scratch");
    await expect(page.locator(".box-coordinates").first()).toHaveText(/^[1-9]\d* × [1-9]\d*$/);

    await page.getByRole("tab", { name: "設定", exact: true }).click();
    await page.getByRole("checkbox", { name: "自動重新掃描標注" }).uncheck();
    await page.getByRole("checkbox", { name: "使用對比與飽和度強化副本" }).check();
    await page.getByRole("button", { name: "以 X-AnyLabeling 開啟整個資料集" }).click();
    await expect(page.getByText(/標注工具執行中.*2 張強化圖/)).toBeVisible();
    const folder = await nativeResult("folder");
    expect(basename(folder.image)).toBe("000001-part.jpg");
    expect(folder.annotation).toMatchObject({ version, imagePath: "000001-part.jpg", shapes: [singleShape, folderShape] });
    expect(folder.annotation.shapes[1].points).toHaveLength(4);

    const jumpResponse = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/launch"));
    await page.getByTitle("在 X-AnyLabeling 開啟 second.png").click();
    expect(await (await jumpResponse).json()).toMatchObject({ launched: true, managed_folder: true });
    await expect(page.locator(".image-header .crumbs")).toHaveText("second.png");
    const jump = await nativeResult("jump");
    expect(basename(jump.image)).toBe("000002-second.jpg");
    expect(jump.annotation).toMatchObject({ imagePath: "000002-second.jpg", shapes: [singleShape] });
    expect(JSON.parse(await readFile(sidecar, "utf-8")).shapes).toHaveLength(1);
    await expect(readFile(secondSidecar, "utf-8")).rejects.toMatchObject({ code: "ENOENT" });

    await page.getByRole("tab", { name: "設定", exact: true }).click();
    await page.getByRole("button", { name: "瀏覽整個工作資料夾" }).click();
    const browse = await nativeResult("browse");
    expect(browse.files).toEqual([folder.image, jump.image]);
    expect(browse.annotation.shapes).toEqual(folder.annotation.shapes);
    // The native window closes after the screenshot. With browser auto-scan off,
    // both source sidecars must be updated by the service's exit watcher alone.
    await expect.poll(async () => {
      try {
        const first = JSON.parse(await readFile(sidecar, "utf-8"));
        const second = JSON.parse(await readFile(secondSidecar, "utf-8"));
        return [first.shapes.length, second.shapes.length];
      } catch {
        return null;
      }
    }).toEqual([2, 1]);
    await page.getByRole("button", { name: /重新掃描/ }).click();
    await page.getByRole("tab", { name: "物件", exact: true }).click();
    await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("scratch");
    await page.getByRole("button", { name: /part\.png/ }).click();
    await expect(page.getByLabel("第 2 個框選類別")).toHaveValue("dent");
    await expect(page.locator(".box-coordinates").nth(1)).toHaveText(/^[1-9]\d* × [1-9]\d*$/);
    const saved = JSON.parse(await readFile(sidecar, "utf-8"));
    expect(saved).toMatchObject({ imagePath: "part.png", imageData: null, shapes: [singleShape, folderShape] });
    expect(saved.shapes.map((shape: { points: number[][] }) => shape.points)).toEqual(
      folder.annotation.shapes.map((shape: { points: number[][] }) => shape.points),
    );
    expect(JSON.parse(await readFile(secondSidecar, "utf-8"))).toMatchObject({ imagePath: "second.png", imageData: null, shapes: [singleShape] });
    expect(await readFile(image)).toEqual(imageBytes);
    expect(await readFile(secondImage)).toEqual(imageBytes);
    const second = JSON.parse(await readFile(secondSidecar,"utf8"));
    expect(second.shapes[0].points).toEqual(jump.annotation.shapes[0].points);
    const evidence = {
      version, platform: single.platform, input_sha256: createHash("sha256").update(imageBytes).digest("hex"),
      first: saved.shapes.map(({label,points}:{label:string;points:number[][]})=>({label,points})),
      second: second.shapes.map(({label,points}:{label:string;points:number[][]})=>({label,points})),
    };
    const coordinates = testInfo.outputPath("coordinates.json");
    await writeFile(coordinates,JSON.stringify(evidence));
    await testInfo.attach("X-AnyLabeling coordinates",{path:coordinates,contentType:"application/json"});
    await page.getByRole("tab", { name: "設定", exact: true }).click();
    await page.getByRole("button", { name: "同步並結束", exact: true }).click();
    await expect(page.getByRole("button", { name: "以 X-AnyLabeling 開啟整個資料集" })).toBeVisible();
    await page.getByRole("tab", { name: "物件", exact: true }).click();
    await page.evaluate(() => window.scrollTo(0, 0));
    await testInfo.attach("React after native annotation sync", { body: await page.screenshot(), contentType: "image/png" });
  } finally {
    await cleanup(service, temporary);
  }
});
