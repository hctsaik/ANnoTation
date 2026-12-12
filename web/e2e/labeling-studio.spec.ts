import { expect, test as base, type CDPSession, type Page } from "@playwright/test";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../../", import.meta.url));
const python = process.env.ANNOTATION_PYTHON ?? (process.platform === "win32" ? "py" : "python3");
const pythonArgs = !process.env.ANNOTATION_PYTHON && process.platform === "win32" ? ["-3.14"] : [];
const run = promisify(execFile);
const imageSize = { width: 960, height: 640 };
const boxPoints = [[165, 145], [425, 330]];

const fixtureScript = `from pathlib import Path
import json
import sys
from PIL import Image, ImageDraw

source = Path(sys.argv[1])
for index in range(1, 8):
    image = Image.new("RGB", (960, 640), "#233139")
    draw = ImageDraw.Draw(image)
    for x in range(-640, 960, 42):
        draw.line((x, 0, x + 640, 640), fill="#2d3e47", width=1)
    draw.rounded_rectangle((78, 84, 892, 563), radius=55, fill="#596d73", outline="#9db0b0", width=4)
    draw.rounded_rectangle((91, 98, 872, 551), radius=44, fill="#839696", outline="#bfd1ca", width=2)
    for x, y in [(144, 152), (809, 152), (144, 492), (809, 492)]:
        draw.ellipse((x - 18, y - 18, x + 18, y + 18), fill="#36484d", outline="#d2e0d8", width=3)
        draw.ellipse((x - 7, y - 7, x + 7, y + 7), fill="#667b7c")
    draw.line([(234, 191), (263, 244), (325, 238), (386, 286)], fill="#536662", width=4 + index % 3)
    draw.ellipse((566, 186, 695, 270), fill="#647974", outline="#90a59b", width=5)
    draw.ellipse((601, 211, 655, 244), fill="#5a706a")
    draw.polygon([(391, 398), (436, 375), (488, 401), (509, 461), (451, 486), (404, 460)], fill="#71897e")
    draw.text((36, 32), f"QA  /  SURFACE INSPECTION  /  PANEL {index:02}", fill="#dbe8e0")
    image.save(source / f"part-{index:02}.png")

(source / "part-07.json").write_text(json.dumps({
    "imagePath": "part-07.png",
    "imageWidth": 960,
    "imageHeight": 640,
    "shapes": [
        {"label": "scratch", "shape_type": "rectangle", "points": [[209, 166], [411, 309]]},
        {"label": "dent", "shape_type": "rectangle", "points": [[543, 164], [717, 293]]},
        {"label": "stain", "shape_type": "rectangle", "points": [[364, 352], [534, 510]]},
    ],
}), encoding="utf-8")`;

async function readPort(service: ChildProcess): Promise<number> {
  const lines = createInterface({ input: service.stdout! });
  try {
    const [line] = await once(lines, "line", { signal: AbortSignal.timeout(10_000) });
    const event = JSON.parse(line) as { event?: string; port?: number };
    if (event.event !== "ready" || !event.port) throw new Error("Annotation service did not report a ready port");
    return event.port;
  } finally {
    lines.close();
  }
}

const test = base.extend<{ studio: { origin: string; source: string } }>({
  studio: async ({}, use) => {
    const temporary = await mkdtemp(join(tmpdir(), "annotation-labeling-studio-"));
    const source = join(temporary, "Panel inspection");
    let service: ChildProcess | undefined;
    try {
      await mkdir(source);
      await run(python, [...pythonArgs, "-c", fixtureScript, source], { timeout: 10_000 });
      service = spawn(python, [
        ...pythonArgs, "-m", "annotation_web.server", "--port", "0",
        "--app-data-dir", join(temporary, "app data"),
        "--web-dir", process.env.ANNOTATION_E2E_WEB_DIST ?? join(root, "web", "dist"),
      ], { cwd: root, stdio: ["ignore", "pipe", "inherit"] });
      await once(service, "spawn");
      await use({ origin: `http://127.0.0.1:${await readPort(service)}`, source });
    } finally {
      if (service?.pid && service.exitCode === null && service.signalCode === null) {
        const exited = once(service, "exit");
        service.kill();
        await exited;
      }
      await rm(temporary, { recursive: true, force: true });
    }
  },
});

async function openStudio(page: Page, origin: string, source: string) {
  await page.goto(origin);
  const navigation = page.getByRole("navigation", { name: "工作流程" });
  await navigation.getByRole("button", { name: "資料集", exact: true }).click();
  await page.getByLabel("資料夾路徑").fill(source);
  await page.getByLabel("資料集名稱").fill("外觀品質檢查");
  await page.getByRole("button", { name: /建立資料集並開始標注/ }).click();
  await expect(page.getByLabel("圖片與標注框")).toBeVisible();
  await navigation.getByRole("button", { name: "資料集", exact: true }).click();
  await page.getByRole("button", { name: "標籤管理", exact: true }).click();
  await page.getByLabel("框選標籤").fill("scratch\ndent\nstain");
  await page.getByLabel("整張圖片分類").fill("OK\nNG");
  await page.getByRole("button", { name: /保存工作區設定/ }).click();
  await expect(page.getByText("工作區設定已保存")).toBeVisible();
  await navigation.getByRole("button", { name: "標注工作台", exact: true }).click();
  await expect(page.getByRole("tab", { name: "物件", exact: true })).toHaveAttribute("aria-selected", "true");
  const notice = page.getByRole("button", { name: "關閉訊息" });
  if (await notice.isVisible()) await notice.click();
}

async function paintedCanvas(page: Page, imageName: string) {
  const canvas = page.getByLabel("圖片與標注框");
  await expect(page.locator(".image-header")).toContainText(imageName);
  await expect(canvas).toBeVisible();
  await expect.poll(() => canvas.evaluate((element: HTMLCanvasElement) =>
    element.getContext("2d")?.getImageData(element.width / 2, element.height / 2, 1, 1).data[3],
  )).toBe(255);
  return canvas;
}

async function imageToScreen(page: Page, points: number[][]) {
  const bounds = await page.getByLabel("圖片與標注框").boundingBox();
  if (!bounds) throw new Error("Image canvas has no visible bounds");
  return points.map(([x, y]) => ({
    x: bounds.x + bounds.width * x / imageSize.width,
    y: bounds.y + bounds.height * y / imageSize.height,
  }));
}

async function dragTouch(touch: CDPSession, start: { x: number; y: number }, end: { x: number; y: number }) {
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [start] });
  for (const step of [0.25, 0.5, 0.75, 1]) {
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: start.x + (end.x - start.x) * step, y: start.y + (end.y - start.y) * step }],
    });
  }
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

async function visualPosition(page: Page) {
  return page.locator(".canvas-frame").evaluate((frame) => ({
    top: frame.getBoundingClientRect().top,
    scrollY: window.scrollY,
  }));
}

async function expectSavedBox(sidecar: string, imageName: string, label: string, tolerance: number) {
  const annotation = JSON.parse(await readFile(sidecar, "utf-8")) as {
    shapes: Array<{ points: number[][] }>;
  };
  expect(annotation).toMatchObject({
    imagePath: imageName,
    imageWidth: imageSize.width,
    imageHeight: imageSize.height,
    shapes: [{ label, shape_type: "rectangle" }],
  });
  const points = annotation.shapes[0].points;
  for (const [index, coordinate] of boxPoints.entries()) {
    expect(Math.abs(points[index][0] - coordinate[0])).toBeLessThanOrEqual(tolerance);
    expect(Math.abs(points[index][1] - coordinate[1])).toBeLessThanOrEqual(tolerance);
  }
}

test("labels six images without losing the canvas or its active class, and retries a failed save", async ({ page, studio }, testInfo) => {
  test.setTimeout(60_000);
  const browserErrors: Error[] = [];
  page.on("pageerror", (error) => browserErrors.push(error));
  await openStudio(page, studio.origin, studio.source);
  const objectTab = page.getByRole("tab", { name: "物件", exact: true });
  const settingsTab = page.getByRole("tab", { name: "設定", exact: true });
  await objectTab.focus();
  await page.keyboard.press("End");
  await expect(settingsTab).toBeFocused();
  await expect(settingsTab).toHaveAttribute("aria-selected", "true");
  await page.getByRole("checkbox", { name: "保存標注後開啟下一張" }).check();
  await objectTab.click();
  const canvas = await paintedCanvas(page, "part-01.png");
  await expect(canvas).toBeInViewport({ ratio: 0.95 });
  const initialPosition = await visualPosition(page);
  const activeClass = page.getByLabel("目前類別");
  const firstBox = page.getByLabel("第 1 個框選類別");
  const labels = ["dent", "dent", "scratch", "scratch", "stain", "stain"];

  let rejectSave = false;
  await page.route("**/annotation", async (route) => {
    if (rejectSave && route.request().method() === "PUT") {
      rejectSave = false;
      await route.fulfill({ status: 503, json: { error: "暫時無法保存測試標注" } });
      return;
    }
    await route.continue();
  });

  for (const [index, label] of labels.entries()) {
    const imageName = `part-0${index + 1}.png`;
    const previousLabel = index === 0 ? "scratch" : labels[index - 1];
    const sidecar = join(studio.source, imageName.replace(".png", ".json"));
    await expect(activeClass).toHaveValue(previousLabel);
    if (index > 0) await expect(canvas).toBeFocused();
    const [start, end] = await imageToScreen(page, boxPoints);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 4 });
    await page.mouse.up();
    await expect(firstBox).toHaveValue(previousLabel);
    if (label !== previousLabel) await page.keyboard.press(String(["scratch", "dent", "stain"].indexOf(label) + 1));
    await expect(firstBox).toHaveValue(label);
    await expect(firstBox).toBeInViewport();
    await expect(canvas).toBeFocused();

    if (index === 2) {
      rejectSave = true;
      await page.keyboard.press("Control+s");
      await expect(page.getByRole("alert")).toContainText("暫時無法保存測試標注");
      await expect(page.locator(".image-header")).toContainText(imageName);
      await expect(firstBox).toHaveValue(label);
      await expect(page.getByRole("button", { name: "保存標注", exact: true })).toBeEnabled();
      await expect(readFile(sidecar)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(canvas).toBeFocused();
    }

    await page.keyboard.press("Control+s");
    await paintedCanvas(page, `part-0${index + 2}.png`);
    await expect(canvas).toBeFocused();
    const position = await visualPosition(page);
    expect(Math.abs(position.top - initialPosition.top)).toBeLessThanOrEqual(2);
    expect(Math.abs(position.scrollY - initialPosition.scrollY)).toBeLessThanOrEqual(2);
    await expectSavedBox(sidecar, imageName, label, 3);
  }

  const thirdBox = page.getByRole("button", { name: "選取第 3 個框選", exact: true });
  await thirdBox.focus();
  await page.keyboard.press("Enter");
  await expect(thirdBox).toBeFocused();
  await expect(thirdBox).toHaveAttribute("aria-pressed", "true");
  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByLabel("第 3 個框選類別")).toHaveValue("stain");
    await expect(page.getByLabel("第 3 個框選類別")).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    const filenames = page.locator(".item-list .item-meta strong");
    await expect(filenames).toHaveCount(7);
    await expect.poll(() => filenames.evaluateAll((names) => names
      .filter((name) => [name, ...name.querySelectorAll("[aria-hidden='true']")]
        .some((part) => part.scrollWidth > part.clientWidth))
      .map((name) => name.getAttribute("title")))).toEqual([]);
    const path = testInfo.outputPath(`studio-${width}.png`);
    await page.screenshot({ path, animations: "disabled" });
    await testInfo.attach(`Studio at ${width}px`, { path, contentType: "image/png" });
  }
  await page.getByRole("tabpanel", { name: "物件" }).getByRole("button", { name: "聚焦畫布", exact: true }).click();
  await expect(canvas).toBeFocused();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("tab", { name: "設定" }).click();
  const layout = page.getByLabel("清單與畫布版面");
  await layout.selectOption("balanced");
  const workbench = page.locator("#annotation-workbench");
  await expect.poll(() => workbench.evaluate((element) => {
    const [queue, editor] = getComputedStyle(element).gridTemplateColumns.split(" ").map(Number.parseFloat);
    return Math.abs(queue - editor);
  })).toBeLessThanOrEqual(1);
  await page.reload();
  await page.getByRole("tab", { name: "設定" }).click();
  await expect(layout).toHaveValue("balanced");
  expect(browserErrors).toEqual([]);
});

test("switches object labels, skips completed images and classifies without leaving the canvas", async ({ page, studio }) => {
  await writeFile(join(studio.source, "part-02.json"), JSON.stringify({
    imagePath: "part-02.png", imageWidth: imageSize.width, imageHeight: imageSize.height, shapes: [
      { label: "scratch", shape_type: "rectangle", points: boxPoints },
    ],
  }));
  await openStudio(page, studio.origin, studio.source);
  const canvas = await paintedCanvas(page, "part-01.png");
  const activeClass = page.getByLabel("目前類別");
  const classification = page.getByLabel("分類結果");
  await page.getByRole("tab", { name: "物件", exact: true }).focus();
  await page.keyboard.press("2");
  await expect(classification).toHaveValue("");
  await expect(page.locator(".image-header")).toContainText("part-01.png");

  await canvas.focus();
  await page.keyboard.press("2");
  await expect(activeClass).toHaveValue("dent");
  await expect(classification).toHaveValue("");
  await page.keyboard.press("/");
  const classSearch = page.getByRole("combobox", { name: "搜尋框選類別" });
  await expect(classSearch).toBeFocused();
  await classSearch.fill("a");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(activeClass).toHaveValue("stain");
  await expect(canvas).toBeFocused();
  const [start, end] = await imageToScreen(page, boxPoints);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 4 });
  await page.mouse.up();
  await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("stain");

  await page.keyboard.press("Shift+N");
  await paintedCanvas(page, "part-03.png");
  await expect(canvas).toBeFocused();
  await expect(activeClass).toHaveValue("stain");
  await expectSavedBox(join(studio.source, "part-01.json"), "part-01.png", "stain", 3);

  await page.keyboard.press("Shift+Digit2");
  await paintedCanvas(page, "part-04.png");
  await expect(canvas).toBeFocused();
  await expect(page.getByRole("button", { name: /part-03\.png/ })).toContainText("NG");
  await page.keyboard.press("Shift+Digit1");
  await paintedCanvas(page, "part-05.png");
  await expect(canvas).toBeFocused();
  await expect(page.getByRole("button", { name: /part-04\.png/ })).toContainText("OK");
  await page.keyboard.press("P");
  await paintedCanvas(page, "part-04.png");
  await expect(classification).toHaveValue("OK");
  await expect(canvas).toBeFocused();
  await page.keyboard.press("N");
  await paintedCanvas(page, "part-05.png");
  await expect(canvas).toBeFocused();
  const filenameSearch = page.getByRole("textbox", { name: "搜尋影像名稱或資料夾" });
  await filenameSearch.focus();
  await page.keyboard.press("Shift+Digit1");
  await expect(classification).toHaveValue("");
  await expect(page.locator(".image-header")).toContainText("part-05.png");
});

test("exports only approved images when completed annotations include rejected and pending images", async ({ page, studio }) => {
  for (const image of ["part-01", "part-02"]) {
    await writeFile(join(studio.source, `${image}.json`), JSON.stringify({
      imagePath: `${image}.png`, imageWidth: imageSize.width, imageHeight: imageSize.height,
      shapes: [{ label: "scratch", shape_type: "rectangle", points: boxPoints }],
    }));
  }
  await openStudio(page, studio.origin, studio.source);
  const navigation = page.getByRole("navigation", { name: "工作流程" });
  const exportTab = navigation.getByRole("button", { name: "匯出", exact: true });
  const reviewTab = navigation.getByRole("button", { name: "審核", exact: true });
  const exportTarget = page.getByLabel("匯出對象");
  const startExport = page.getByRole("button", { name: /檢查並開始匯出/ });

  await exportTab.click();
  await expect(exportTarget).toHaveValue("all");
  await exportTarget.selectOption("approved");
  await expect(page.getByText("目前沒有已核准的影像。完成審核後，請重新檢查。", { exact: true })).toBeVisible();
  await expect(startExport).toBeDisabled();

  await reviewTab.click();
  for (const [filename, decision, feedback] of [
    ["part-01.png", "核准標注", "已核准這張圖片"],
    ["part-02.png", "退回修正", "已退回這張圖片"],
  ]) {
    await page.getByRole("button", { name: `詳細檢視 ${filename}`, exact: true }).click();
    const detail = page.getByRole("dialog", { name: `詳細檢視 · ${filename}` });
    if (decision === "退回修正") await detail.getByLabel("審核備註").fill("需重畫邊界");
    await detail.getByRole("button", { name: decision, exact: true }).click();
    await expect(detail.getByText(feedback, { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
  }
  await page.getByLabel("我已完成必要抽查與異常處理").check();

  await exportTab.click();
  await expect(exportTarget).toHaveValue("approved");
  await expect(page.locator(".preflight-metric").filter({ hasText: "已核准影像" }).locator("strong")).toHaveText("1");
  await expect(page.getByLabel("允許部分匯出")).toHaveCount(0);
  const output = join(dirname(studio.source), "approved export");
  await page.getByLabel("資料夾路徑").fill(output);
  await startExport.click();
  await expect(page.getByRole("heading", { name: "匯出完成" })).toBeVisible();
  const coco = JSON.parse(await readFile(join(output, "coco_json", "all.json"), "utf8")) as {
    images: Array<{ file_name: string }>;
  };
  expect(coco.images.map((image) => basename(image.file_name))).toEqual(["part-01.png"]);
});

test("compares original and annotated thumbnails in desktop list layouts", async ({ page, studio }) => {
  const longName = "surface-check-000000485317.png";
  await copyFile(join(studio.source, "part-06.png"), join(studio.source, longName));
  await openStudio(page, studio.origin, studio.source);
  await page.setViewportSize({ width: 1024, height: 900 });
  const longFilename = page.getByRole("button", { name: new RegExp(longName.replace(".", "\\.")) });
  const suffix = longFilename.locator(".queue-filename-suffix");
  await expect(suffix).toHaveText("485317.png");
  await expect.poll(() => suffix.evaluate((element) => element.clientWidth >= element.scrollWidth)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  const selectImage = page.getByRole("button", { name: /part-07\.png/ });
  const row = page.locator(".item-entry").filter({ has: selectImage });
  await selectImage.scrollIntoViewIfNeeded();
  const original = row.locator(".item-thumb > img");
  await expect(original).toHaveAttribute("src", /^blob:/);
  const originalUrl = (await original.getAttribute("src"))!;
  const preview = row.getByTitle("標注縮圖", { exact: true });
  await expect(preview).toHaveCount(0);

  await page.getByRole("tab", { name: "設定" }).click();
  const layout = page.getByLabel("清單與畫布版面");
  for (const [value, width] of [["standard", 1024], ["balanced", 1440]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await layout.selectOption(value);
    await expect(preview).toBeVisible();
    await expect(preview.locator("img")).toHaveAttribute("src", originalUrl);
    await expect(preview.locator("svg")).toHaveAttribute("viewBox", "0 0 960 640");
    await expect(preview.locator("rect")).toHaveCount(3);
    await expect(row.getByTitle("原圖縮圖").locator("svg")).toHaveCount(0);
    await expect.poll(() => row.locator(".queue-filename > [aria-hidden='true']")
      .evaluateAll((parts) => parts.every((part) => part.scrollWidth <= part.clientWidth))).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  await expect(row.getByRole("button", { name: "在 X-AnyLabeling 開啟" })).toBeVisible();
  await preview.click();
  await expect(selectImage).toHaveAttribute("aria-current", "true");

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(preview).toBeHidden();
  await expect(row.getByTitle("原圖縮圖")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test.describe("narrow touch workspace", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("touch draws, pans and saves with the inspector and navigation in reach", async ({ page, studio, browserName }, testInfo) => {
    test.skip(browserName !== "chromium", "Touch drags use Chrome DevTools Protocol");
    test.setTimeout(60_000);
    await openStudio(page, studio.origin, studio.source);
    await paintedCanvas(page, "part-01.png");
    await page.evaluate(() => window.scrollTo(0, 0));
    const save = page.getByRole("button", { name: "保存標注", exact: true });
    const next = page.getByRole("button", { name: "下一張影像", exact: true });
    const objectTab = page.getByRole("tab", { name: "物件", exact: true });
    const modelTab = page.getByRole("tab", { name: "AI 預標注", exact: true });
    const settingsTab = page.getByRole("tab", { name: "設定", exact: true });

    for (const control of [save, next, objectTab, modelTab, settingsTab]) {
      await expect(control).toBeInViewport({ ratio: 1 });
      const bounds = await control.boundingBox();
      expect(bounds?.width).toBeGreaterThanOrEqual(44);
      expect(bounds?.height).toBeGreaterThanOrEqual(44);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

    const touch = await page.context().newCDPSession(page);
    const [start, end] = await imageToScreen(page, boxPoints);
    await dragTouch(touch, start, end);
    const firstBox = page.getByLabel("第 1 個框選類別");
    await expect(firstBox).toHaveValue("scratch");
    await firstBox.selectOption("dent");

    const zoom = page.getByRole("button", { name: "放大影像", exact: true });
    for (let step = 0; step < 7; step += 1) await zoom.tap();
    const frame = page.locator(".canvas-frame");
    await expect.poll(() => frame.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeGreaterThan(100);
    const pan = page.getByRole("button", { name: "平移", exact: true });
    await pan.tap();
    await expect(pan).toHaveAttribute("aria-pressed", "true");
    const frameBounds = await frame.boundingBox();
    if (!frameBounds) throw new Error("Zoomed canvas does not have a visible frame");
    const scrollBefore = await frame.evaluate((element) => element.scrollLeft);
    const mid = { x: frameBounds.x + frameBounds.width / 2, y: frameBounds.y + frameBounds.height / 2 };
    const direction = scrollBefore > 40 ? 1 : -1;
    await dragTouch(touch, mid, { x: mid.x + direction * 80, y: mid.y });
    await expect.poll(async () => Math.abs(await frame.evaluate((element) => element.scrollLeft) - scrollBefore)).toBeGreaterThan(25);
    await expect(firstBox).toHaveValue("dent");
    await expect(page.getByLabel("第 2 個框選類別")).toHaveCount(0);
    await pan.tap();
    await expect(pan).toHaveAttribute("aria-pressed", "false");

    await save.tap();
    await expect(page.getByText("已同步", { exact: true })).toBeVisible();
    await expectSavedBox(join(studio.source, "part-01.json"), "part-01.png", "dent", 5);
    await modelTab.tap();
    await expect(page.getByRole("region", { name: "AI 預標注" }).getByLabel("模型來源")).toBeVisible();
    await objectTab.tap();
    await expect(firstBox).toHaveValue("dent");
    await page.getByRole("button", { name: "全圖", exact: true }).tap();
    await page.evaluate(() => window.scrollTo(0, 0));
    const path = testInfo.outputPath("studio-390.png");
    await page.screenshot({ path, animations: "disabled" });
    await testInfo.attach("Studio at 390px after touch annotation", { path, contentType: "image/png" });
    await next.tap();
    await paintedCanvas(page, "part-02.png");
    await expect(page.getByLabel("第 1 個框選類別")).toHaveCount(0);

    await page.getByRole("button", { name: "影像清單", exact: true }).tap();
    await expect(page.getByRole("heading", { name: "影像清單", exact: true })).toBeInViewport();
    await page.getByRole("button", { name: /part-03\.png/ }).tap();
    const canvas = await paintedCanvas(page, "part-03.png");
    await expect(canvas).toBeInViewport({ ratio: 0.95 });
  });
});
