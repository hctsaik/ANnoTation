import { createHash } from "node:crypto";
import { expect, test as base, type CDPSession, type Page } from "@playwright/test";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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

const test = base.extend<{ studio: { origin: string; source: string; restart: () => Promise<string> } }, { webDir: string }>({
  webDir: [process.env.ANNOTATION_E2E_WEB_DIST ?? join(root, "web", "dist"), { scope: "worker" }],
  studio: async ({ webDir }, use) => {
    const temporary = await mkdtemp(join(tmpdir(), "annotation-labeling-studio-"));
    const source = join(temporary, "Panel inspection");
    let service: ChildProcess | undefined;
    try {
      await mkdir(source);
      await run(python, [...pythonArgs, "-c", fixtureScript, source], { timeout: 10_000 });
      const restart = async () => {
        if (service && service.exitCode === null && service.signalCode === null) {
          const exit = once(service, "exit");
          service.kill();
          await exit;
        }
        service = spawn(python, [
          ...pythonArgs, "-m", "annotation_web.server", "--port", "0",
          "--app-data-dir", join(temporary, "app data"),
          "--web-dir", webDir,
        ], { cwd: root, stdio: ["ignore", "pipe", "inherit"] });
        await once(service, "spawn");
        return `http://127.0.0.1:${await readPort(service)}`;
      };
      await use({ origin: await restart(), source, restart });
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

async function openFolder(page: Page, origin: string, source: string) {
  await page.goto(origin);
  const navigation = page.getByRole("navigation", { name: "工作流程" });
  await navigation.getByRole("button", { name: "資料集", exact: true }).click();
  await page.getByLabel("資料夾路徑").fill(source);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await expect(page.getByLabel("圖片與標注框")).toBeVisible();
  return navigation;
}

async function openStudio(page: Page, origin: string, source: string, labels = "scratch\ndent\nstain") {
  const navigation = await openFolder(page, origin, source);
  await navigation.getByRole("button", { name: "資料集", exact: true }).click();
  await page.getByRole("button", { name: "標籤管理", exact: true }).click();
  await page.getByLabel("框選標籤").fill(labels);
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

async function imageToScreen(page: Page, points: number[][], size = imageSize) {
  const bounds = await page.getByLabel("圖片與標注框").boundingBox();
  if (!bounds) throw new Error("Image canvas has no visible bounds");
  return points.map(([x, y]) => ({
    x: bounds.x + bounds.width * x / size.width,
    y: bounds.y + bounds.height * y / size.height,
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

// The normal suite builds all workflow pages. Only this group needs the released navigation.
const releaseTest = test.extend<{}, { webDir: string }>({
  webDir: [async ({ webDir }, use) => {
    if (webDir !== process.env.ANNOTATION_E2E_FULL_WORKFLOW_DIST) return use(webDir);
    const outDir = await mkdtemp(join(tmpdir(), "annotation-release-e2e-"));
    try {
      const { build } = await import("vite");
      await build({ root: join(root, "web"), mode: "production", build: { outDir } });
      await use(outDir);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, { scope: "worker" }],
});

async function checkStudioGeometry(page: Page) {
  const metrics = await page.locator("#annotation-workbench").evaluate((workspace) => {
    const issues: string[] = [];
    const groups = [
      ".image-header", ".image-meta", ".image-header-actions", ".image-navigator", ".canvas-toolbar",
      ".canvas-edit-controls", ".canvas-view-controls", ".annotation-inspector-tabs", ".box-row.selected",
      ".filter-row", ".confidence-filter-row", ".annotation-object-geometry",
    ];
    for (const group of workspace.querySelectorAll(groups.join(","))) {
      const fields = [...group.children].map((field) => field.getBoundingClientRect()).filter((r) => r.width && r.height);
      for (const [i, a] of fields.entries()) {
        for (const b of fields.slice(i + 1)) {
          if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 &&
              Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5) issues.push(group.className + " overlap");
        }
      }
    }
    const editor = workspace.querySelector(".editor-column")!.getBoundingClientRect();
    const queue = workspace.querySelector(".item-sidebar:not([hidden])");
    const inspector = workspace.querySelector(".annotation-inspector:not([hidden])");
    if (inspector && inspector.getBoundingClientRect().left < editor.right) issues.push("inspector overlaps editor");
    if (queue) {
      const bounds = queue.getBoundingClientRect();
      if (getComputedStyle(queue).position === "absolute") {
        const header = workspace.querySelector(".image-header")!.getBoundingClientRect();
        if (bounds.top < header.bottom - 1) issues.push("drawer overlaps header");
      } else if (bounds.right > editor.left) issues.push("queue overlaps editor");
    }
    const actions = workspace.querySelectorAll(".image-header button");
    for (const button of actions) {
      const r = button.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      if (r.left < 0 || r.right > innerWidth || r.top < 0 || r.bottom > innerHeight || !button.contains(hit)) {
        issues.push((button.getAttribute("aria-label") ?? button.textContent) + " obscured");
      }
    }
    return {
      workspace: workspace.getBoundingClientRect().width,
      editor: editor.width,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      buttons: actions.length, issues,
    };
  });
  expect(metrics).toMatchObject({ overflow: 0, buttons: 5, issues: [] });
  await expect(page.getByRole("button", { name: "保存並下一張", exact: true })).toBeInViewport();
  return metrics;
}

for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768]] as const) {
  releaseTest(`UI-01A UI-01B released studio at ${width}x${height} with 20 objects`, async ({ page, studio }, testInfo) => {
    await page.setViewportSize({ width, height });
    const labels = ["scratch", "dent", "stain", "crack", "chip", "pit", "hole", "mark", "burr"];
    const shapes = Array.from({ length: 20 }, (_, index) => {
      const x = 120 + (index % 5) * 153;
      const y = 120 + Math.floor(index / 5) * 119;
      return { label: labels[index % 3], shape_type: "rectangle", points: [[x, y], [x + 100, y + 65]] };
    });
    const sidecar = join(studio.source, "part-02.json");
    await writeFile(sidecar, JSON.stringify({ imagePath: "part-02.png", imageWidth: 960, imageHeight: 640, shapes }));
    const nav = page.getByRole("navigation", { name: "工作流程" }).getByRole("button");
    const stages = ["資料集", "標注工作台", "匯出"];
    await page.goto(studio.origin);
    await expect(nav).toHaveText(stages);
    await openStudio(page, studio.origin, studio.source, labels.join("\n"));
    await expect(nav).toHaveText(stages);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await paintedCanvas(page, "part-01.png");
    await button("下一張影像").click();
    const canvas = await paintedCanvas(page, "part-02.png");
    await expect(page.locator(".box-row")).toHaveCount(20);
    await expect(page.locator("#annotation-workbench")).toHaveAttribute("data-layout", "image");
    const compact = width === 1024;
    const left = button(compact ? "影像清單" : "影像側欄");
    const right = button("檢查器");
    const queue = page.getByRole("complementary", { name: "影像佇列" });
    const inspector = page.getByRole("complementary", { name: "標注檢查器" });
    const capture = async (suffix = "") => {
      const name = `UI-01-${width}x${height}${suffix}.png`;
      const path = testInfo.outputPath(name);
      await page.screenshot({ path, animations: "disabled" });
      await testInfo.attach(name, { path, contentType: "image/png" });
    };
    await expect(left).toHaveAttribute("aria-expanded", String(!compact));
    await expect(inspector).toBeInViewport();
    const metrics = await checkStudioGeometry(page);
    console.log(`UI-01 ${width}x${height}`, metrics);
    if (width === 1440) expect(metrics.editor / metrics.workspace).toBeGreaterThanOrEqual(0.70);
    await capture();

    await expect(page.locator(".image-header")).not.toContainText(/X-AnyLabeling|匯入 CV/);
    await expect(page.getByRole("button", { name: /匯入 CV 判定/ })).toHaveCount(0);
    await button("工具").click();
    const external = page.getByRole("menuitem", { name: "外部工具 · X-AnyLabeling 開啟目前影像" });
    await expect(external).toBeFocused();
    await expect(external).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(button("工具")).toBeFocused();
    await button("選取").click();
    await expect(canvas).toBeFocused();
    await button("框選").click();
    await expect(button("框選")).toHaveAttribute("aria-pressed", "true");
    for (const [index, label] of labels.entries()) {
      await page.keyboard.press(String(index + 1));
      await expect(page.getByLabel("目前類別")).toHaveValue(label);
    }
    const view = page.locator(".canvas-view-menu > summary").filter({ hasText: "輔助" });
    await view.click();
    await button("原圖").click();
    await expect(page.locator(".canvas-inspection-status")).toContainText("原圖檢視");
    await button("標注結果").click();
    await view.click();

    const selected = button("選取第 20 個框選");
    await selected.click();
    await button("放大影像").click();
    await canvas.press("ArrowRight");
    await button("復原").click();
    await expect(button("復原")).toBeDisabled();
    await selected.click();
    await canvas.press("ArrowRight");
    const checkState = async () => {
      await expect(button("保存標注")).toBeEnabled();
      await expect(button("上一張影像")).toBeEnabled();
      await expect(button("下一張影像")).toBeEnabled();
      await expect(page.getByRole("group", { name: "影像縮放與平移" })).toContainText("110%");
      await expect(page.locator(".box-row.selected .box-select")).toHaveText("20");
      await checkStudioGeometry(page);
    };
    await checkState();
    await left.click();
    await expect(left).toHaveAttribute("aria-expanded", String(compact));
    await expect(inspector).toBeInViewport();
    await checkState();
    if (compact) {
      await expect(queue).toBeFocused();
      await capture("-drawer");
      await page.keyboard.press("Escape");
      await expect(left).toBeFocused();
    } else {
      await expect(queue).toBeHidden();
      await left.click();
      await expect(queue).toBeInViewport();
    }
    await right.click();
    await expect(inspector).toBeHidden();
    await expect(left).toHaveAttribute("aria-expanded", String(!compact));
    await checkState();
    await button("專注畫布").click();
    await expect(canvas).toBeFocused();
    await expect(queue).toBeHidden();
    await checkState();
    await button("還原工作台").click();
    await expect(left).toHaveAttribute("aria-expanded", String(!compact));
    await expect(right).toHaveAttribute("aria-expanded", "false");
    await right.click();
    await expect(inspector).toBeInViewport();
    await expect(selected).toHaveAttribute("aria-pressed", "true");
    await checkState();
    await button("保存標注").click();
    await expect(page.locator(".save-state")).toHaveText("已同步");
    const saved = JSON.parse(await readFile(sidecar, "utf-8"));
    expect(saved.shapes).toHaveLength(20);
    expect(saved.shapes[19].points[0][0]).toBe(shapes[19].points[0][0] + 1);
    await button("上一張影像").click();
    await paintedCanvas(page, "part-01.png");
  });
}

function observeItemRequests(page: Page) {
  const loads: string[] = [];
  const writes: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (!path.includes("/items/")) return;
    if (request.method() !== "GET") writes.push(basename(path));
    else if (/\/items\/[^/]+$/.test(path)) loads.push(path);
  });
  return { loads, writes };
}

releaseTest("UI-02A navigates without Tab, nudges once and keeps queue focus", async ({ page, studio }) => {
  const sidecar = join(studio.source, "part-01.json");
  await writeFile(sidecar, JSON.stringify({
    imagePath: "part-01.png", imageWidth: imageSize.width, imageHeight: imageSize.height,
    shapes: [{ label: "scratch", shape_type: "rectangle", points: boxPoints }],
  }));
  const { loads, writes } = observeItemRequests(page);
  await openFolder(page, studio.origin, studio.source);
  const canvas = await paintedCanvas(page, "part-01.png");
  await expect(canvas).not.toBeFocused();
  await page.keyboard.down("n");
  await expect(await paintedCanvas(page, "part-02.png")).toBeFocused();
  // Repeat after the new image is ready, so a busy guard cannot hide a second navigation.
  await page.keyboard.down("n");
  await page.keyboard.up("n");
  await page.keyboard.press("p");
  await expect(await paintedCanvas(page, "part-01.png")).toBeFocused();
  await page.keyboard.press("]");
  await expect(page.getByRole("button", { name: "選取第 1 個框選" })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.down("ArrowRight");
  await page.keyboard.down("ArrowRight");
  await page.keyboard.up("ArrowRight");
  await expect(page.locator(".image-meta")).toContainText("尚未儲存");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("已同步");
  const document = JSON.parse(await readFile(sidecar, "utf8"));
  expect(document.shapes).toHaveLength(1);
  expect(document.shapes[0].points).toEqual([[166, 145], [426, 330]]);

  await page.getByRole("button", { name: /part-01\.png/ }).focus();
  await page.keyboard.press("ArrowDown");
  await paintedCanvas(page, "part-02.png");
  await expect(page.getByRole("button", { name: /part-02\.png/ })).toBeFocused();
  expect(loads[0]).not.toBe(loads[1]);
  expect(loads).toEqual([loads[0], loads[1], loads[0], loads[1]]);
  expect(writes).toEqual(["annotation"]);
});

releaseTest("UI-02A UI-02C keeps Chinese composition and result navigation inside class search", async ({ page, studio }) => {
  await openStudio(page, studio.origin, studio.source, "scratch\n刮傷\n刮痕\n刮花");
  const canvas = await paintedCanvas(page, "part-01.png");
  const { loads, writes } = observeItemRequests(page);
  await canvas.focus();
  await page.keyboard.press("/");
  const search = page.getByRole("combobox", { name: "搜尋框選類別" });
  const highlighted = page.getByRole("listbox").getByRole("option", { selected: true });
  await expect(search).toBeFocused();
  const ime = await page.context().newCDPSession(page);
  await ime.send("Input.imeSetComposition", { text: "刮", selectionStart: 1, selectionEnd: 1 });
  await expect(highlighted).toHaveText("刮傷");
  // Raw key events leave text entry to the IME. Check Chromium actually marked them as composing.
  const composing = await search.evaluateHandle((input) => {
    const keys: string[] = [];
    input.addEventListener("keydown", (event) => {
      if (event instanceof KeyboardEvent && event.isComposing) keys.push(event.key);
    });
    return keys;
  });
  for (const key of ["n", "ArrowDown", "Enter"]) {
    await ime.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key });
    await ime.send("Input.dispatchKeyEvent", { type: "keyUp", key });
  }
  expect(await composing.jsonValue()).toEqual(["n", "ArrowDown", "Enter"]);
  await expect(search).toBeFocused();
  await expect(highlighted).toHaveText("刮傷");
  await ime.send("Input.insertText", { text: "刮" });
  await ime.detach();
  await page.keyboard.down("ArrowDown");
  await page.keyboard.down("ArrowDown");
  await page.keyboard.up("ArrowDown");
  await expect(highlighted).toHaveText("刮痕");
  await page.keyboard.press("ArrowUp");
  await expect(highlighted).toHaveText("刮傷");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("目前類別")).toHaveValue("刮痕");
  await expect(canvas).toBeFocused();
  await expect(page.getByLabel("分類結果")).toHaveValue("");
  expect(loads).toEqual([]);
  expect(writes).toEqual([]);
});

releaseTest("UI-02C keeps navigation and Enter local to a numeric field", async ({ page, studio }) => {
  for (const name of ["part-01", "part-02"]) {
    await writeFile(join(studio.source, name + ".json"), JSON.stringify({
      imagePath: name + ".png", imageWidth: imageSize.width, imageHeight: imageSize.height,
      shapes: [{ label: "scratch", shape_type: "rectangle", points: boxPoints, score: 0.45 }],
    }));
  }
  await openFolder(page, studio.origin, studio.source);
  await paintedCanvas(page, "part-01.png");
  await page.getByRole("button", { name: "篩選與排序" }).click();
  const modeSaved = page.waitForResponse("**/confidence-preferences");
  await page.getByLabel("物件模型分數", { exact: true }).selectOption("range");
  expect((await modeSaved).ok()).toBe(true);
  const field = page.getByRole("spinbutton", { name: "區間下限" });
  await field.fill("42");
  await expect(page.getByRole("button", { name: "下一張影像" })).toBeEnabled();
  const { loads, writes } = observeItemRequests(page);
  const preferences: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/confidence-preferences")) preferences.push(request.method());
  });
  await page.keyboard.press("n");
  await page.keyboard.press("ArrowRight");
  const rangeSaved = page.waitForResponse("**/confidence-preferences");
  await page.keyboard.press("Enter");
  expect((await rangeSaved).ok()).toBe(true);
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("42");
  await expect(page.getByRole("button", { name: "套用區間" })).toBeDisabled();
  await expect(page.locator(".image-header")).toContainText("part-01.png");
  expect(preferences).toEqual(["POST"]);
  expect(loads).toEqual([]);
  expect(writes).toEqual([]);
});

releaseTest("UI-02C cancels only the unfinished box and restores the previous selection", async ({ page, studio }) => {
  await openFolder(page, studio.origin, studio.source);
  const canvas = await paintedCanvas(page, "part-01.png");
  const { loads, writes } = observeItemRequests(page);
  await page.getByRole("button", { name: "新增置中框" }).click();
  const selected = page.getByRole("button", { name: "選取第 1 個框選" });
  const next = page.getByRole("button", { name: "下一張影像" });
  await expect(selected).toHaveAttribute("aria-pressed", "true");
  const [start, end] = await imageToScreen(page, boxPoints);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 3 });
  await expect(next).toBeDisabled();
  await expect(selected).toHaveAttribute("aria-pressed", "false");
  for (const key of ["n", "Enter", "Shift+Enter", "Control+k"]) await page.keyboard.press(key);
  await expect(canvas).toBeFocused();
  await expect(next).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(next).toBeEnabled();
  await expect(selected).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".box-row")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(selected).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Control+z");
  await expect(page.locator(".box-row")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "復原", exact: true })).toBeDisabled();
  expect(loads).toEqual([]);
  expect(writes).toEqual([]);
  await page.keyboard.press("ArrowRight");
  await expect(await paintedCanvas(page, "part-02.png")).toBeFocused();
  expect(loads).toHaveLength(1);
});

releaseTest("UI-02C handles Enter and Escape only in the open conflict dialog", async ({ page, studio }) => {
  await openFolder(page, studio.origin, studio.source);
  await paintedCanvas(page, "part-01.png");
  await page.getByRole("button", { name: "新增置中框" }).click();
  const sidecar = join(studio.source, "part-01.json");
  const external = JSON.stringify({ imagePath: "part-01.png", shapes: [] });
  await writeFile(sidecar, external);
  const { loads, writes } = observeItemRequests(page);
  await page.keyboard.press("Control+s");
  const compare = page.getByRole("button", { name: "檢視差異" });
  const dialog = page.getByRole("dialog", { name: /檢視差異/ });
  const reload = dialog.getByRole("button", { name: "重新載入" });
  const confirm = dialog.getByRole("button", { name: "確認放棄草稿並重新載入" });
  await compare.click();
  await reload.focus();
  await page.keyboard.press("n");
  await page.keyboard.down("Enter");
  await expect(confirm).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(confirm).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(page.locator(".image-header")).toContainText("part-01.png");
  await expect(page.locator(".image-meta")).toContainText("尚未儲存");
  await expect(page.getByRole("button", { name: "選取第 1 個框選" })).toHaveAttribute("aria-pressed", "true");
  expect(await readFile(sidecar, "utf8")).toBe(external);
  expect(loads).toHaveLength(1); // Opening the comparison reads the external document once.
  expect(writes).toEqual(["annotation"]);

  await compare.click();
  await reload.press("Enter");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).not.toBeVisible();
  await expect(page.locator(".image-meta")).toContainText("0 個圖形");
  await expect(page.locator(".save-state")).toHaveText("已同步");
  expect(writes).toEqual(["annotation"]);
});

// Give only the geometry tests a small image so individual source pixels are easy to target.
async function prepareGeometryImage(source: string, size: typeof imageSize, filename = "part-01.png") {
  await run(python, [...pythonArgs, "-c", [
    "import sys",
    "from PIL import Image",
    "with Image.open(sys.argv[1]) as image:",
    "    resized = image.resize((int(sys.argv[2]), int(sys.argv[3])))",
    "resized.save(sys.argv[1])",
  ].join("\n"), join(source, filename), String(size.width), String(size.height)]);
}

async function dragOnImage(page: Page, size: typeof imageSize, from: number[], to: number[]) {
  const [start, end] = await imageToScreen(page, [from, to], size);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 5 });
  await page.mouse.up();
}

async function saveGeometryAndReturn(page: Page, sidecar: string, expected: object) {
  const saved = page.waitForResponse((response) =>
    response.request().method() === "PUT" && response.url().endsWith("/annotation"));
  await page.keyboard.press("Control+s");
  expect((await saved).status()).toBe(200);
  await expect(page.locator(".save-state")).toHaveText("已同步");
  expect(JSON.parse(await readFile(sidecar, "utf8"))).toEqual(expected);
  await page.keyboard.press("n");
  await paintedCanvas(page, "part-02.png");
  await expect(page.locator(".canvas-outline-layer polygon")).toHaveCount(0);
  await page.keyboard.press("p");
  await paintedCanvas(page, "part-01.png");
  expect(JSON.parse(await readFile(sidecar, "utf8"))).toEqual(expected);
}

releaseTest("GEO-01A GEO-03C edits only B at 200% after panning, restores its slot and reopens the saved file", async ({ page, studio }) => {
  await page.setViewportSize({ width: 1550, height: 1020 });
  const size = { width: 320, height: 240 };
  await prepareGeometryImage(studio.source, size);
  const a = { label: "scratch", shape_type: "rectangle", points: [[20, 20], [300, 210]], flags: { reviewed: true } };
  const b = {
    label: "scratch", shape_type: "polygon", points: [[100, 85], [212, 85], [158, 170]],
    score: 0.45678, group_id: 72, flags: { verified: true }, attributes: { model: { lot: [1, 2] } }, id: "vendor-B",
  };
  const c = { label: "stain", shape_type: "custom", points: [[305, 64], [310, 124]], vendor: { tag: 2 } };
  const d = { ...a, points: [[12, 16], [50, 16], [50, 52], [12, 52]] };
  const document = {
    version: "5.4.1", imagePath: "part-01.png", imageData: null, imageWidth: size.width, imageHeight: size.height,
    flags: { batch: true }, vendor: { serial: 123 }, shapes: [a, b, c, d],
  };
  const sidecar = join(studio.source, "part-01.json");
  await writeFile(sidecar, JSON.stringify(document));
  await openStudio(page, studio.origin, studio.source);
  const canvas = await paintedCanvas(page, "part-01.png");
  const rows = page.getByRole("list", { name: "標注物件清單" }).getByRole("listitem");
  await expect(rows).toHaveCount(4);
  const ids = () => rows.evaluateAll((items) => items.map((item) => item.getAttribute("data-shape-id")));
  const before = await ids();
  expect(new Set(before).size).toBe(4);
  expect(before).not.toContain(null);
  await canvas.focus();
  await page.keyboard.press("v");
  // Zoom uses multiplicative steps. This combination reaches 200% on the toolbar.
  for (let i = 0; i < 15; i++) await page.keyboard.press("=");
  for (let i = 0; i < 7; i++) await page.keyboard.press("-");
  await expect(page.locator(".zoom-controls [aria-live]")).toHaveText("200%");
  const viewport = page.locator(".canvas-viewport");
  const frame = (await viewport.boundingBox())!;
  const scroll = () => viewport.evaluate((element) => [element.scrollLeft, element.scrollTop]);
  const [left, top] = await scroll();
  await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 2);
  await page.mouse.down({ button: "middle" });
  await page.mouse.move(frame.x + frame.width / 2 - 75, frame.y + frame.height / 2 - 42, { steps: 5 });
  await page.mouse.up({ button: "middle" });
  expect(await scroll()).toEqual([left + 75, top + 42]);

  await dragOnImage(page, size, [158, 116], [163, 116]);
  const selected = page.locator(".canvas-outline-layer [data-selected=true]");
  await expect(selected).toHaveAttribute("data-shape-id", before[1]!);
  await page.keyboard.press("2");
  const picker = page.getByLabel("第 2 個多邊形類別");
  await expect(picker).toHaveValue("dent");
  await expect(page.locator("[data-vertex-active=true]")).toHaveCount(0);
  await page.keyboard.press("Delete");
  await expect(rows).toHaveCount(3);
  expect(await ids()).toEqual([before[0], before[2], before[3]]);
  await page.keyboard.press("Control+z");
  await expect(rows).toHaveCount(4);
  expect(await ids()).toEqual(before);
  const selectB = page.getByRole("button", { name: "選取第 2 個多邊形" });
  await selectB.click();
  await expect(selected).toHaveAttribute("data-shape-id", before[1]!);
  const moved = { ...b, label: "dent", points: b.points.map(([x, y]) => [x + 5, y]) };
  await saveGeometryAndReturn(page, sidecar, { ...document, shapes: [a, moved, c, d] });
  await expect(rows).toHaveCount(4);
  await expect(picker).toHaveValue("dent");
  await selectB.click();
  await expect(selected).toHaveAttribute("data-shape-id", (await ids())[1]!);
  await expect(selected.locator("polygon")).toHaveAttribute("points", "105,85 217,85 163,170");
  await expect(page.locator(".canvas-caption-layer")).toContainText("dent 46%");
});

releaseTest("GEO-02A GEO-03A GEO-03B GEO-03C creates a triangle, repairs its edge and persists the restored vertex", async ({ page, studio }) => {
  const size = { width: 100, height: 80 };
  await prepareGeometryImage(studio.source, size);
  const sidecar = join(studio.source, "part-01.json");
  await openStudio(page, studio.origin, studio.source);
  await paintedCanvas(page, "part-01.png");
  await page.getByRole("button", { name: "多邊形", exact: true }).click();
  const outline = page.locator(".canvas-outline-layer polygon");
  const handles = page.locator("[data-vertex-index]");
  const triangle = [[10, 10], [50, 10], [30, 50]];
  for (const point of await imageToScreen(page, triangle, size)) await page.mouse.click(point.x, point.y);
  await page.keyboard.press("Shift+Enter");
  await expect(page.locator(".canvas-polygon-draft")).toBeVisible();
  await expect(page.locator(".image-header")).toContainText("part-01.png");
  await page.keyboard.press("Enter");
  await expect(outline).toHaveAttribute("points", "10,10 50,10 30,50");
  await expect(handles).toHaveCount(3);
  // dblclick is a MouseEvent with integer CSS coordinates. Start the subsequent
  // pointer drag at the projected click, even when the canvas origin is fractional.
  const [origin, mid] = await imageToScreen(page, [[0, 10], [30, 10]], size);
  const clickX = Math.round(mid.x);
  const pixelsPerSourcePixel = (mid.x - origin.x) / 30;
  const insertedX = (clickX - origin.x) / pixelsPerSourcePixel;
  await page.mouse.dblclick(clickX, mid.y);
  await expect(handles).toHaveCount(4);
  await expect(outline).toHaveAttribute("points", `10,10 ${insertedX},10 50,10 30,50`);
  await dragOnImage(page, size, [insertedX, 10], [30, 5]);
  const repaired = "10,10 30,5 50,10 30,50";
  await expect(outline).toHaveAttribute("points", repaired);
  await dragOnImage(page, size, [30, 5], [43, 45]);
  await expect(page.getByRole("alert")).toContainText("自交");
  await expect(outline).toHaveAttribute("points", repaired);
  const [vertex] = await imageToScreen(page, [[30, 5]], size);
  await page.mouse.click(vertex.x, vertex.y);
  await page.keyboard.press("Delete");
  await expect(handles).toHaveCount(3);
  await page.keyboard.press("Delete");
  await expect(page.getByRole("alert")).toContainText("至少需要三個頂點");
  await expect(handles).toHaveCount(3);
  await page.keyboard.press("Control+z");
  await expect(outline).toHaveAttribute("points", repaired);
  await expect(readFile(sidecar)).rejects.toMatchObject({ code: "ENOENT" });
  await saveGeometryAndReturn(page, sidecar, {
    version: "2.4.0", flags: {}, imagePath: "part-01.png", imageData: null, imageWidth: size.width, imageHeight: size.height,
    shapes: [{ label: "scratch", shape_type: "polygon", flags: {}, points: [[10, 10], [30, 5], [50, 10], [30, 50]] }],
  });
  await expect(outline).toHaveAttribute("points", repaired);
  await page.getByRole("button", { name: "選取第 1 個多邊形" }).click();
  await expect(handles).toHaveCount(4);
});

test("FND-03 sends consecutive versions and rejects an external edit without an unconditional retry", async ({ page, studio }) => {
  const puts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().endsWith("/annotation")) {
      puts.push(request.headers()["if-match"]);
    }
  });
  const initial = page.waitForResponse((response) => /\/items\/[^/]+$/.test(response.url()) && response.request().method() === "GET");
  await openStudio(page, studio.origin, studio.source);
  const detail = await (await initial).json();
  expect(detail.item.name).toBe("part-01.png");
  const add = page.getByRole("button", { name: "新增置中框" });
  const save = page.getByRole("button", { name: "保存標注", exact: true });
  const sidecar = join(studio.source, "part-01.json");
  async function addAndSave() {
    await add.click();
    const response = page.waitForResponse((res) => res.request().method() === "PUT" && res.url().endsWith("/annotation"));
    await save.click();
    return response;
  }
  let revision = detail.revision;
  for (const count of [1, 2]) {
    const response = await addAndSave();
    expect(response.status()).toBe(200);
    expect(puts.at(-1)).toBe(`"${revision}"`);
    const result = await response.json();
    expect(result.revision).toMatch(/^[0-9a-f]{64}$/);
    expect(result.revision).not.toBe(revision);
    revision = result.revision;
    await expect(save).toBeDisabled();
    const document = JSON.parse(await readFile(sidecar, "utf8"));
    expect(document.shapes).toHaveLength(count);
    expect(document).not.toHaveProperty("revision");
  }
  const external = JSON.stringify({ imagePath: "part-01.png", flags: { owner: "external" }, shapes: [] });
  await writeFile(sidecar, external);
  expect((await addAndSave()).status()).toBe(409);
  await expect(save).toBeEnabled();
  expect(puts).toHaveLength(3);
  expect(puts.at(-1)).toBe(`"${revision}"`);
  expect(await readFile(sidecar, "utf8")).toBe(external);
  const compare = page.getByRole("button", { name: "檢視差異" });
  const dialog = page.getByRole("dialog", { name: /檢視差異/ });
  await compare.click();
  await expect(dialog).toContainText("目前草稿 · 3 個圖形");
  await expect(dialog).toContainText("外部檔案 · 0 個圖形");
  await expect(dialog).toContainText("external");
  await dialog.getByRole("button", { name: "重新載入" }).click();
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole("button", { name: "選取第 3 個框選" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".image-meta")).toContainText("尚未儲存");
  await compare.click();
  await dialog.getByRole("button", { name: "重新載入" }).click();
  await dialog.getByRole("button", { name: "確認放棄草稿並重新載入" }).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.locator(".image-meta")).toContainText("0 個圖形");
  await expect(page.locator(".image-meta")).toContainText("已同步");
  expect(puts).toHaveLength(3);
  expect(await readFile(sidecar, "utf8")).toBe(external);
});

test("FND-03A reloads a replaced same-name image only after confirmation", async ({ page, studio }) => {
  await openStudio(page, studio.origin, studio.source);
  const original = join(studio.source, "part-01.png");
  const another = join(studio.source, "replacement.png");
  await run(python, [...pythonArgs, "-c",
    "from PIL import Image; import sys; Image.new('RGB',(960,640),(17,98,203)).save(sys.argv[1])", another]);
  await page.getByRole("button", { name: "新增置中框" }).click();
  await copyFile(another, original);
  const rejected = page.waitForResponse((r) => r.request().method() === "PUT" && r.url().endsWith("/annotation"));
  await page.getByRole("button", { name: "下一張影像" }).click();
  expect((await rejected).status()).toBe(409);
  await expect(page.locator(".image-header")).toContainText("part-01.png");
  await page.getByRole("button", { name: "檢視差異" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("原圖已變更");
  await dialog.getByRole("button", { name: "重新載入" }).click();
  const reloaded = page.waitForResponse((r) => r.request().method() === "GET" && r.url().endsWith("/image"));
  await dialog.getByRole("button", { name: "確認放棄草稿並重新載入" }).click();
  expect((await reloaded).status()).toBe(200);
  await expect(dialog).not.toBeVisible();
  const canvas = await paintedCanvas(page, "part-01.png");
  expect(await canvas.evaluate((element: HTMLCanvasElement) =>
    Array.from(element.getContext("2d")!.getImageData(480, 320, 1, 1).data))).toEqual([17, 98, 203, 255]);
  await expect(page.locator(".image-meta")).toContainText("0 個圖形");
  await expect(readFile(join(studio.source, "part-01.json"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(original)).toEqual(await readFile(another));
});

test("FND-03B retains the original file on a disk failure and advances once after manual retry", async ({ page, studio }) => {
  const sidecar = join(studio.source, "part-01.json");
  const before = JSON.stringify({ imagePath: "part-01.png", shapes: [], flags: { source: "original" } });
  await writeFile(sidecar, before);
  await openStudio(page, studio.origin, studio.source);
  const next = page.getByRole("button", { name: "下一張影像" });
  const puts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().endsWith("/annotation")) puts.push(request.headers()["if-match"]);
  });
  const mode = (await stat(studio.source)).mode & 0o777;
  try {
    await chmod(studio.source, 0o555);
    await page.getByRole("checkbox", { name: "自動保存" }).check();
    await page.getByRole("button", { name: "新增置中框" }).click();
    const failed = page.waitForResponse((r) => r.request().method() === "PUT" && r.url().endsWith("/annotation"));
    await next.click();
    expect((await failed).status()).toBe(500);
    await expect(page.getByRole("alert")).toContainText("切換圖片前無法保存");
    // Exceed two 900 ms auto-save intervals while the write fault is active.
    await page.waitForTimeout(2000);
    await expect(page.locator(".image-header")).toContainText("part-01.png");
    await expect(page.locator(".image-meta")).toContainText("尚未儲存");
    await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("scratch");
    expect(puts).toHaveLength(1);
    expect(await readFile(sidecar, "utf8")).toBe(before);
    expect(JSON.parse(await readFile(sidecar, "utf8")).shapes).toEqual([]);
  } finally {
    await chmod(studio.source, mode);
  }
  await next.click();
  await paintedCanvas(page, "part-02.png");
  expect(puts).toHaveLength(2);
  expect(puts[1]).toBe(puts[0]);
  expect(JSON.parse(await readFile(sidecar, "utf8"))).toMatchObject({ flags: { source: "original" }, shapes: [{ label: "scratch" }] });
  await page.getByRole("button", { name: "上一張影像" }).click();
  await paintedCanvas(page, "part-01.png");
  await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("scratch");
  await expect(page.locator(".image-meta")).toContainText("已同步");
  expect(puts).toHaveLength(2);
});

test("FND-04 guards pending image loads, unfinished gestures and unsaved edits separately", async ({ page, studio }) => {
  await openStudio(page, studio.origin, studio.source);
  // Evict the warm neighbour so this exercise really blocks a foreground read.
  const search = page.getByPlaceholder(/搜尋檔名/);
  await search.fill("part-02.png");
  await expect(page.getByText("篩選之外")).toBeVisible();
  const blocked = () => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  const next = page.getByRole("button", { name: "下一張影像" });
  const warning = page.locator(".close-warning");
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/image", async (route) => {
    await hold;
    await route.continue();
  }, { times: 1 });
  try {
    await next.click();
    await expect(page.locator(".image-header")).toContainText("part-02.png");
    expect(await blocked()).toBe(true);
    await expect(warning).toContainText("載入中，請稍後再關閉");
  } finally {
    release();
  }
  await paintedCanvas(page, "part-02.png");
  await search.clear();
  await expect(next).toBeEnabled();
  await expect(warning).toHaveCount(0);
  expect(await blocked()).toBe(false);

  const [start, end] = await imageToScreen(page, boxPoints);
  for (const cancel of [true, false]) {
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 3 });
    expect(await blocked()).toBe(true);
    await expect(warning).toContainText("Esc");
    await expect(next).toBeDisabled();
    if (cancel) await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(warning).toHaveCount(0);
    expect(await blocked()).toBe(!cancel);
  }
  await expect(warning).toContainText("標注尚未儲存");
  await page.getByRole("button", { name: "保存標注", exact: true }).click();
  await expect(page.locator(".image-meta")).toContainText("已同步");
  await expect(warning).toHaveCount(0);
  expect(await blocked()).toBe(false);
  await expectSavedBox(join(studio.source, "part-02.json"), "part-02.png", "scratch", 3);
});

for (const automatic of [false, true]) {
  test(`FND-03C keeps edits made during a delayed ${automatic ? "automatic" : "manual"} save`, async ({ page, studio }) => {
    await openStudio(page, studio.origin, studio.source);
    const sidecar = join(studio.source, "part-01.json");
    const save = page.getByRole("button", { name: "保存標注", exact: true });
    const label = page.getByLabel("第 1 個框選類別");
    const state = page.locator(".image-meta .save-state");
    if (automatic) await page.getByRole("checkbox", { name: "自動保存" }).check();
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let firstVersion = "";
    const versions: string[] = [];
    await page.route("**/annotation", async (route) => {
      versions.push(route.request().headers()["if-match"]);
      if (versions.length !== 1) return route.continue();
      const response = await route.fetch();
      firstVersion = (await response.json()).revision;
      await hold;
      await route.fulfill({ response });
    });
    try {
      await page.getByRole("button", { name: "新增置中框" }).click();
      if (!automatic) await save.click();
      await expect.poll(() => firstVersion).toMatch(/^[0-9a-f]{64}$/);
      await expect(state).toHaveText("保存中…");
      await expect(save).toBeDisabled();
      await expect(page.getByRole("button", { name: "下一張影像" })).toBeDisabled();
      await label.selectOption("dent");
      expect(JSON.parse(await readFile(sidecar, "utf8")).shapes[0].label).toBe("scratch");
    } finally {
      release();
    }
    await expect(state).toHaveText("尚未儲存");
    await expect(label).toHaveValue("dent");
    await expect(page.getByText("標注已保存")).toHaveCount(0);
    if (!automatic) await save.click();
    await expect(state).toHaveText("已同步");
    expect(versions).toHaveLength(2);
    expect(versions[1]).toBe(`"${firstVersion}"`);
    expect(JSON.parse(await readFile(sidecar, "utf8")).shapes[0].label).toBe("dent");
  });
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
  const openQueue = page.getByRole("button", { name: "影像清單", exact: true });
  const queue = page.getByRole("complementary", { name: "影像佇列" });
  const workbench = page.locator("#annotation-workbench");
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
    await expect.poll(() => workbench.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length)).toBe(width === 1440 ? 3 : 2);
    if (width === 1440) {
      await expect(queue).toBeInViewport();
      await expect(openQueue).toBeHidden();
    } else {
      await expect.poll(async () => (await canvas.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(650);
      await expect(openQueue).toBeInViewport();
    }
    const path = testInfo.outputPath(`studio-${width}.png`);
    await page.screenshot({ path, animations: "disabled" });
    await testInfo.attach(`Studio at ${width}px`, { path, contentType: "image/png" });
  }
  await openQueue.click();
  await expect(queue).toBeFocused();
  await expect(queue.getByRole("heading", { name: "影像清單" })).toBeInViewport();
  await queue.getByRole("button", { name: /part-06\.png/ }).click();
  await paintedCanvas(page, "part-06.png");
  await expect(canvas).toBeFocused();
  await expect(canvas).toBeInViewport({ ratio: 0.95 });
  await page.getByRole("button", { name: "選取第 1 個框選", exact: true }).click();
  await page.getByRole("tabpanel", { name: "物件" }).getByRole("button", { name: "聚焦畫布", exact: true }).click();
  await expect(canvas).toBeFocused();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("tab", { name: "設定" }).click();
  const layout = page.getByLabel("清單與畫布版面");
  await layout.selectOption("balanced");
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
  const openQueue = page.getByRole("button", { name: "影像清單", exact: true });
  await openQueue.click();
  const longFilename = page.getByRole("button", { name: new RegExp(longName.replace(".", "\\.")) });
  const suffix = longFilename.locator(".queue-filename-suffix");
  await expect(suffix).toHaveText("485317.png");
  await expect.poll(() => suffix.evaluate((element) => element.clientWidth >= element.scrollWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(openQueue).toHaveAttribute("aria-expanded", "false");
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
    const layoutNote = page.getByText("欄寬比例適用於寬版工作台。標準與並排都可對照縮圖。", { exact: true });
    if (width === 1024) await expect(layoutNote).toBeVisible();
    else await expect(layoutNote).toBeHidden();
    await layout.selectOption(value);
    if (width === 1024) await openQueue.click();
    await expect(preview).toBeVisible();
    await expect(preview.locator("img")).toHaveAttribute("src", originalUrl);
    await expect(preview.locator("svg")).toHaveAttribute("viewBox", "0 0 960 640");
    await expect(preview.locator("rect")).toHaveCount(3);
    await expect(row.getByTitle("原圖縮圖").locator("svg")).toHaveCount(0);
    await expect.poll(() => row.locator(".queue-filename > [aria-hidden='true']")
      .evaluateAll((parts) => parts.every((part) => part.scrollWidth <= part.clientWidth))).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    if (width === 1024) await page.keyboard.press("Escape");
  }
  await expect(row.getByRole("button", { name: "在 X-AnyLabeling 開啟" })).toBeVisible();
  await preview.click();
  await expect(selectImage).toHaveAttribute("aria-current", "true");

  await page.setViewportSize({ width: 390, height: 844 });
  await openQueue.click();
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
    await expect(page.locator(".box-row").filter({ has: firstBox })).toBeInViewport({ ratio: 1 });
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

releaseTest("Studio switches modes without losing the draft and reuses class slots and filters", async ({ page, studio }) => {
  const sidecar = join(studio.source, "part-01.json");
  await writeFile(sidecar, JSON.stringify({ imagePath: "part-01.png", imageWidth: 960, imageHeight: 640,
    shapes: [{ label: "scratch", shape_type: "rectangle", points: boxPoints, score: 0.47 }] }));
  await openStudio(page, studio.origin, studio.source);
  const canvas = await paintedCanvas(page, "part-01.png");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.locator(".box-row").first().hover();
  await expect(page.locator(".canvas-outline-layer [data-hovered]")).toHaveCount(1);
  await button("選取第 1 個框選").click();
  await page.locator(".strip-options > summary").first().click();
  await page.getByLabel("數字鍵 1", { exact: true }).selectOption("dent");
  await page.locator(".strip-options > summary").first().click();
  await canvas.focus();
  await page.keyboard.press("1");
  const label = page.getByLabel("第 1 個框選類別");
  await expect(label).toHaveValue("dent");
  for (const mode of ["複查", "探索", "標註"]) {
    await button(mode).click();
    await expect(button(mode)).toHaveAttribute("aria-pressed", "true");
    await expect(label).toHaveValue("dent");
    await expect(button("選取第 1 個框選")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".image-header")).toContainText("尚未儲存");
  }
  expect(JSON.parse(await readFile(sidecar, "utf8")).shapes[0].label).toBe("scratch");
  await canvas.focus();
  await page.keyboard.press("Control+z");
  await expect(label).toHaveValue("scratch");
  const pixel = () => canvas.evaluate((c: HTMLCanvasElement) => c.getContext("2d")!.getImageData(15, 10, 1, 1).data[0]);
  const raw = await pixel();
  await button("切換影像強化").click();
  await expect.poll(pixel).not.toEqual(raw);
  await page.keyboard.down("Shift");
  await page.keyboard.down("c");
  await expect.poll(pixel).toEqual(raw);
  await page.keyboard.up("c");
  await page.keyboard.up("Shift");
  await expect.poll(pixel).not.toEqual(raw);
  await button("探索").click();
  await page.locator(".score-bins button").nth(4).click();
  const chip = button("移除篩選 40–50%");
  await expect(chip).toBeVisible();
  await page.getByLabel("篩選組合名稱").fill("檢查低分");
  await page.locator(".filter-presets").getByRole("button", { name: "儲存", exact: true }).click();
  await chip.click();
  await expect(chip).toHaveCount(0);
  await page.reload();
  await paintedCanvas(page, "part-01.png");
  await button("篩選與排序").click();
  await button("檢查低分").click();
  await expect(chip).toBeVisible();
  await expect(button("篩選與排序")).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".label-slots button").first()).toContainText("dent");
});

releaseTest("Studio runs a trusted Python ROI preview and applies only the retained suggestion", async ({ page, studio }) => {
  const script = join(studio.source, "preview.py");
  await writeFile(script, [
    "import json, sys, struct",
    "from pathlib import Path",
    "w, h = struct.unpack('>II', Path(sys.argv[-1]).read_bytes()[16:24])",
    "assert 198 <= w <= 202 and 148 <= h <= 152, (w, h)",
    "print(json.dumps({'predictions': [{'label':'scratch','score':0.89,'points':[[5,5],[45,45]]},",
    "  {'label':'dent','score':0.92,'points':[[50,50],[96,96]]}]}))",
  ].join("\n"));
  await openStudio(page, studio.origin, studio.source);
  await paintedCanvas(page, "part-01.png");
  await page.getByRole("button", { name: "區域預框" }).click();
  await dragOnImage(page, imageSize, [400, 300], [200, 150]);
  await expect(page.locator(".roi-outline")).toHaveCount(1);
  await expect(page.locator(".image-header")).toContainText("0 個圖形");
  await page.getByLabel("模型來源", { exact: true }).selectOption("python");
  await page.getByLabel("Python 腳本路徑").fill(script);
  const runButton = page.getByRole("button", { name: /在選取區域預框/ });
  await expect(runButton).toBeDisabled();
  await page.getByLabel("我信任這個本機腳本並允許執行").check();
  await runButton.click();
  await expect(page.locator(".candidate-picker input")).toHaveCount(2);
  await expect(page.getByLabel("採納候選物件 1 scratch")).not.toBeChecked();
  await expect(page.getByLabel("採納候選物件 2 dent")).not.toBeChecked();
  await page.getByRole("button",{name:"拒絕候選 1"}).click();
  await page.getByLabel("採納候選物件 2 dent").check();
  await expect(page.locator(".canvas-suggestions-layer > *")).toHaveCount(1);
  const sidecar = join(studio.source, "part-01.json");
  await expect(stat(sidecar)).rejects.toMatchObject({ code: "ENOENT" });
  await page.getByRole("button", { name: "套用到 1 張影像" }).click();
  await expect(page.locator(".image-header")).toContainText("1 個圖形");
  const saved = JSON.parse(await readFile(sidecar, "utf8"));
  expect(saved.shapes).toHaveLength(1);
  expect(saved.shapes[0]).toMatchObject({ label: "dent", score: .92 });
  expect(Math.abs(saved.shapes[0].points[0][0] - 250)).toBeLessThanOrEqual(1);
  expect(Math.abs(saved.shapes[0].points[0][1] - 200)).toBeLessThanOrEqual(1);
});

for (const [scenario, width, height] of [["BAT-04A", 320, 240], ["BAT-04B", 640, 360]] as const) {
  releaseTest(`${scenario} cancels, pastes and reopens a rectangle and polygon at ${width}x${height}`, async ({ page, studio }, testInfo) => {
    const scaled = scenario === "BAT-04B";
    const from = join(studio.source, "part-01.json");
    const to = join(studio.source, "part-02.json");
    await prepareGeometryImage(studio.source, { width: 320, height: 240 });
    await prepareGeometryImage(studio.source, { width, height }, "part-02.png");
    const box = { label: "scratch", shape_type: "rectangle", points: [[20, 40], [120.25, 109.5]], description: "edge" };
    const polygon = { label: "dent", shape_type: "polygon", points: [[160, 20], [250.5, 44.25], [180, 110]], difficult: true };
    const sourceText = JSON.stringify({
      imagePath: "part-01.png", imageWidth: 320, imageHeight: 240, imageData: null,
      shapes: [box, polygon].map((shape, id) => ({
        ...shape, group_id: 7, id: "prediction-" + id, score: .46, confidence: .46, source: "detector",
        review_status: "approved", attributes: { side: "left", model: "fixture", verified: true },
      })),
    });
    const destination = {
      ...(scaled ? { version: "5.4.1" } : {}),
      imagePath: "part-02.png", imageWidth: width, imageHeight: height, imageData: null, flags: { inspected: false },
      shapes: [1, 7].map(group_id => ({
        label: "stain", shape_type: "rectangle", points: [[10 * group_id, 190], [10 * group_id + 30, 220]],
        group_id, score: .88, vendor: { original: true },
      })),
    };
    const destinationText = JSON.stringify(destination);
    await writeFile(from, sourceText);
    await writeFile(to, destinationText);
    await openStudio(page, studio.origin, studio.source);
    const canvas = await paintedCanvas(page, "part-01.png");
    const { writes } = observeItemRequests(page);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const rows = page.getByRole("list", { name: "標注物件清單" }).getByRole("listitem");
    const ids = () => rows.evaluateAll(elements => elements.map(el => el.getAttribute("data-shape-id")));
    // Select in reverse order. The source file order must win.
    await page.getByLabel("勾選第 2 個物件").check();
    await page.getByLabel("勾選第 1 個物件").check();
    await canvas.focus();
    await page.keyboard.press("Control+c");
    await expect(page.getByLabel("跨圖剪貼內容")).toContainText("已複製 2 個");
    await page.keyboard.press("n");
    const target = await paintedCanvas(page, "part-02.png");
    await expect(rows).toHaveCount(2);
    const before = await ids();
    const rect = scaled ? [[40, 60], [240.5, 164.25]] : box.points;
    const vertices = scaled ? [[320, 30], [501, 66.375], [360, 165]] : polygon.points;
    const preview = page.getByLabel("貼上預覽");
    const outline = page.locator(".paste-outlines");
    async function previewPaste() {
      await target.focus();
      await page.keyboard.press("Control+v");
      await expect(preview).toContainText(`320 × 240 → ${width} × ${height} px`);
      for (const field of ["confidence", "score", "source", "review_status", "attributes.model", "attributes.verified"]) {
        await expect(preview).toContainText(field);
      }
      await expect(button("下一張影像")).toBeDisabled();
      await expect(button("保存標注")).toBeDisabled();
      if (scaled) {
        await expect(button("確認貼上")).toBeDisabled();
        await expect(outline).toHaveCount(0);
        await button("按原像素").click();
        await expect(outline.locator("rect")).toHaveAttribute("x", "20");
        await button("依寬高比例縮放").click();
      } else {
        await expect(button("依寬高比例縮放")).toHaveCount(0);
      }
      await expect(outline.locator("rect")).toHaveAttribute("x", String(rect[0][0]));
      await expect(outline.locator("rect")).toHaveAttribute("y", String(rect[0][1]));
      await expect(outline.locator("polygon")).toHaveAttribute("points", vertices.join(" "));
      await expect(button("確認貼上")).toBeEnabled();
      expect(await ids()).toEqual(before);
    }
    await previewPaste();
    await page.keyboard.press("Escape");
    await expect(preview).toHaveCount(0);
    await expect(button("復原")).toBeDisabled();
    expect(await ids()).toEqual(before);
    expect(await readFile(to, "utf8")).toBe(destinationText);
    await previewPaste();
    const previewPath = testInfo.outputPath(scenario + "-preview.png");
    await page.screenshot({ path: previewPath, animations: "disabled" });
    await testInfo.attach(scenario + "-preview", { path: previewPath, contentType: "image/png" });
    await button("確認貼上").click();
    await expect(page.getByLabel("已選物件數量")).toHaveText("已選 2 / 4");
    const after = await ids();
    expect(after.slice(0, 2)).toEqual(before);
    expect(after).not.toContain(null);
    expect(new Set(after).size).toBe(4);
    await page.keyboard.press("Control+z");
    await expect(rows).toHaveCount(2);
    expect(await ids()).toEqual(before);
    await expect(button("復原")).toBeDisabled();
    await page.keyboard.press("Control+Shift+z");
    await expect(rows).toHaveCount(4);
    expect(await ids()).toEqual(after);
    expect(writes).toEqual([]);
    expect(await readFile(to, "utf8")).toBe(destinationText);

    const saved = page.waitForResponse(response => response.request().method() === "PUT" && response.url().endsWith("/annotation"));
    await button("保存標注").click();
    expect((await saved).status()).toBe(200);
    await expect(page.locator(".save-state")).toHaveText("已同步");
    const savedText = await readFile(to, "utf8");
    const stored = JSON.parse(savedText);
    const group = stored.shapes[2].group_id;
    expect(Number.isSafeInteger(group) && group > 0).toBe(true);
    expect([1, 7]).not.toContain(group);
    const common = { group_id: group, attributes: { side: "left" } };
    expect(stored).toEqual({ version: "2.4.0", ...destination, shapes: [
      ...destination.shapes, { ...box, ...common, points: rect }, { ...polygon, ...common, points: vertices },
    ] });
    await page.reload();
    await page.getByRole("button", { name: /part-02\.png/ }).click();
    await paintedCanvas(page, "part-02.png");
    await expect(rows).toHaveCount(4);
    const outlines = page.locator(".canvas-outline-layer");
    await expect(outlines.locator(".canvas-box").nth(2)).toHaveAttribute("x", String(rect[0][0]));
    await expect(outlines.locator(".canvas-box").nth(2)).toHaveAttribute("y", String(rect[0][1]));
    await expect(outlines.locator("polygon")).toHaveAttribute("points", vertices.join(" "));
    await expect(button("復原")).toBeDisabled();
    expect(writes).toEqual(["annotation"]);
    expect(await readFile(from, "utf8")).toBe(sourceText);
    expect(await readFile(to, "utf8")).toBe(savedText);
    const evidence = testInfo.outputPath(scenario + "-sidecars.json");
    await writeFile(evidence, JSON.stringify({ source: JSON.parse(sourceText), before: destination, after: stored, writes }, null, 2));
    await testInfo.attach(scenario + "-sidecars", { path: evidence, contentType: "application/json" });
  });
}

test("VAL-02B persists mixed instances, rejects stale and damaged files and reopens the same negative", async ({ page, studio }, info) => {
  const path = (name: string) => join(studio.source, name);
  const digest = async (name: string) => createHash("sha256").update(await readFile(path(name))).digest("hex");
  const imageHashes = () => Promise.all(Array.from({ length: 7 }, (_, i) => digest(`part-0${i + 1}.png`)));
  const hashes = await imageHashes();
  const box = { shape_type: "rectangle", points: boxPoints, label: "scratch", group_id: 42, flags: { manual: true }, custom: ["a", 9] };
  const mask = { shape_type: "mask", label: "scratch", group_id: 43, flags: {}, points: [[7, 6], [11, 9]],
    mask: "iVBORw0KGgoAAAANSUhEUgAAAAUAAAAECAAAAABjWKqcAAAAGklEQVR4nGNkZGD4z8DE8J+BgYGJgZEBChgBJGoCB2w3nsIAAAAASUVORK5CYII=" };
  const other = { ...box, group_id: 44, points: [[452, 180], [500, 228]] };
  const original = { version: "7.11.1", flags: { gold: true }, custom: { batch: "QA" }, imagePath: "part-01.png",
    imageData: null, imageWidth: 960, imageHeight: 640, shapes: [box, mask, other] };
  const sidecar = path("part-01.json");
  await writeFile(sidecar, JSON.stringify(original));
  await writeFile(path("part-03.json"), '{"shapes": [');
  const damaged = await digest("part-03.json");
  const input = await digest("part-01.json");
  await openStudio(page, studio.origin, studio.source);
  const label = page.getByLabel("第 1 個框選類別");
  await label.selectOption("dent");
  const save = page.getByRole("button", { name: "保存標注", exact: true });
  async function persist(status: number) {
    const put = page.waitForResponse(r => r.request().method() === "PUT" && r.url().endsWith("/annotation"));
    await save.click();
    expect((await put).status()).toBe(status);
  }
  await persist(200);
  const saved = { ...original, shapes: [{ ...box, label: "dent" }, mask, other] };
  expect(JSON.parse(await readFile(sidecar, "utf8"))).toEqual(saved);
  const external = { ...saved, custom: { ...saved.custom, inspected: true } };
  await writeFile(sidecar, JSON.stringify(external));
  const externalDigest = await digest("part-01.json");
  await label.selectOption("stain");
  await persist(409);
  await expect(label).toHaveValue("stain");
  expect(await digest("part-01.json")).toBe(externalDigest);
  await page.getByRole("button", { name: "檢視差異" }).click();
  const dialog = page.getByRole("dialog", { name: /檢視差異/ });
  await dialog.getByRole("button", { name: "重新載入" }).click();
  await dialog.getByRole("button", { name: "確認放棄草稿並重新載入" }).click();
  await expect(label).toHaveValue("dent");
  const choose = (name: string) => page.locator(".item-row").filter({ hasText: name }).click();
  const state = page.getByRole("group", { name: "工作狀態" });
  await choose("part-02.png");
  await state.getByRole("button", { name: "確認正常" }).click();
  await expect(state).toContainText("已確認正常");
  const negative = await digest("part-02.png.review.json");
  await choose("part-03.png");
  await expect(state).toContainText("待確認");
  await expect(save).toBeDisabled();
  await expect(page.getByRole("button", { name: "新增置中框" })).toBeDisabled();
  const origin = await studio.restart();
  await page.goto(origin);
  await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "標注工作台" }).click();
  await choose("part-01.png");
  await paintedCanvas(page, "part-01.png");
  await expect(label).toHaveValue("dent");
  await expect(page.locator("image.canvas-mask")).toHaveCount(1);
  expect(JSON.parse(await readFile(sidecar, "utf8"))).toEqual(external);
  expect(await digest("part-01.json")).toBe(externalDigest);
  await choose("part-02.png");
  await expect(state).toContainText("已確認正常");
  expect(await digest("part-02.png.review.json")).toBe(negative);
  expect(await digest("part-03.json")).toBe(damaged);
  expect(await imageHashes()).toEqual(hashes);
  const evidence = { hashes, input, externalDigest, negative, damaged, changed: ["shapes[0].label", "external custom.inspected"],
    unchanged: ["shapes[1] including all mask bytes", "shapes[2]", "instance order", "all images"] };
  await info.attach("VAL-02B", { body: JSON.stringify(evidence), contentType: "application/json" });
  console.log("VAL-02B", JSON.stringify(evidence));
});

releaseTest("VAL-03A reaches a decoded, interactive frame on at least 100 distinct preloaded images", async ({ page, studio, browser }, info) => {
  test.setTimeout(90_000);
  const source = join(studio.source, "timing");
  await mkdir(source);
  const { stdout } = await run(python, [...pythonArgs, "-c", `
import sys, json, hashlib
from pathlib import Path
from PIL import Image, ImageDraw
out = Path(sys.argv[1])
digest = hashlib.sha256()
for i in range(109):
    name = f"sample-{i:03d}"
    img = Image.new("RGB", (960,640), (i, 52, 69))
    ImageDraw.Draw(img).rectangle([20+i,50,300,250], fill=(186,162,97))
    path = out / (name+".png")
    img.save(path)
    doc = {"imagePath":path.name, "shapes":[{"shape_type":"rectangle", "label":f"part{i%9+1}",
            "points":[[20+i,50],[300,250]]}]}
    sidecar = path.with_suffix(".json")
    sidecar.write_text(json.dumps(doc))
    for f in (path, sidecar):
        digest.update(hashlib.sha256(f.read_bytes()).digest())
print(digest.hexdigest())`, source]);

  // Observe actual blob decodes and canvas draws. A hit requires the URL drawn
  // for this specific image to have finished decoding before the input event.
  await page.addInitScript(() => {
    const decoded = new Map<string, number>();
    const drawn = new WeakMap<HTMLCanvasElement, string>();
    const decode = HTMLImageElement.prototype.decode;
    HTMLImageElement.prototype.decode = async function () {
      const url = this.src;
      await decode.call(this);
      if (!decoded.has(url)) decoded.set(url, performance.now());
    };
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (this: CanvasRenderingContext2D, ...args: Parameters<typeof draw>) {
      Reflect.apply(draw, this, args);
      if (args[0] instanceof HTMLImageElement) drawn.set(this.canvas, args[0].src);
    } as typeof draw;
    const samples: { index: number; hit: boolean; ms: number; failed?: string }[] = [];
    Object.assign(window, { samples });
    const begin = () => {
      const start = performance.now();
      const index = samples.length;
      const name = "sample-" + String(index).padStart(3, "0") + ".png";
      function frame() {
        const canvas = document.querySelector<HTMLCanvasElement>("canvas.annotation-canvas");
        const box = document.querySelector("rect.canvas-box");
        const url = canvas && drawn.get(canvas);
        if (canvas && url && decoded.has(url) && document.querySelector(".image-header")?.textContent?.includes(name)
            && document.querySelector('.item-row[aria-current="true"]')?.textContent?.includes(name)
            && box?.getAttribute("x") === String(20 + index) && !box.hasAttribute("data-selected")
            && document.querySelector<HTMLSelectElement>('[aria-label="目前類別"]')?.disabled === false
            && (index === 0 || document.activeElement === canvas)
            && canvas.getContext("2d")?.getImageData(480, 320, 1, 1).data[0] === index) {
          samples.push({ index, hit: decoded.get(url)! < start, ms: performance.now() - start });
        } else if (performance.now() - start > 3000) {
          samples.push({ index, hit: false, ms: performance.now() - start, failed: name });
        } else requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    };
    window.addEventListener("click", event => {
      if ((event.target as Element)?.closest("button")?.textContent?.includes("開啟資料夾並開始標注")) begin();
    }, true);
    window.addEventListener("keydown", event => { if (event.key === "n") begin(); }, true);
  });
  await page.goto(studio.origin);
  await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(source);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  type Sample = { index: number; hit: boolean; ms: number; failed?: string };
  const results: Sample[] = [];
  for (let index = 0; index <= 108; index++) {
    if (index) {
      // Fixed idle time between trials, without waiting for a prefetch signal.
      await page.waitForTimeout(65);
      await page.keyboard.press("n");
    }
    await page.waitForFunction(i => (window as Window & { samples?: unknown[] }).samples?.[i] != null, index, { timeout: 5000 });
    const row = await page.evaluate(i => (window as Window & { samples?: Sample[] }).samples![i], index);
    results.push(row);
    if (row.failed) break;
  }
  const [cold, ...changes] = results;
  const hits = changes.filter(x => x.hit && !x.failed).map(x => x.ms).sort((a, b) => a - b);
  const failures = results.filter(x => x.failed);
  const stats = { digest: stdout.trim(), browser: browser.version(), viewport: page.viewportSize(), dpr: await page.evaluate(() => devicePixelRatio),
    cold: cold.ms, hits: hits.length, failures, misses: changes.filter(x => !x.hit && !x.failed),
    p50: hits[Math.ceil(hits.length * .5) - 1], p95: hits[Math.ceil(hits.length * .95) - 1] };
  console.log("VAL-03A", JSON.stringify(stats));
  await info.attach("VAL-03A", { body: JSON.stringify({ stats, results }), contentType: "application/json" });
  expect(failures).toEqual([]);
  expect(stats.viewport).toEqual({ width: 1440, height: 900 });
  expect(hits.length).toBeGreaterThanOrEqual(100);
  expect(stats.p95).toBeLessThan(100);
});

releaseTest("VAL-03A performs each common command in at most two actions", async ({ page, studio }) => {
  const labels = Array.from({ length: 9 }, (_, i) => "part" + (i + 1));
  await openStudio(page, studio.origin, studio.source, labels.join("\n"));
  await page.keyboard.press("n");
  const canvas = await paintedCanvas(page, "part-02.png");
  await expect(canvas).toBeFocused();
  await page.keyboard.press("v");
  await page.keyboard.press("b");
  await expect(page.getByRole("button", { name: "框選", exact: true })).toHaveAttribute("aria-pressed", "true");
  for (const [i, label] of labels.entries()) {
    await page.keyboard.press(String(i + 1));
    await expect(page.getByLabel("目前類別")).toHaveValue(label);
  }
  const view = page.locator(".canvas-view-menu > summary").filter({ hasText: "輔助" });
  await view.click();
  await page.getByRole("button", { name: "原圖", exact: true }).click();
  await expect(page.getByLabel("原始影像", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "標注結果", exact: true }).click();
  await view.click();
  const add = page.getByRole("button", { name: "新增置中框" });
  await add.click();
  await expect(page.locator("rect.canvas-box")).toHaveCount(1);
  await page.keyboard.press("Control+z");
  await expect(page.locator("rect.canvas-box")).toHaveCount(0);
  await add.click();
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("已同步");
  const saved = JSON.parse(await readFile(join(studio.source, "part-02.json"), "utf8"));
  expect(saved.shapes.map((shape: { label: string }) => shape.label)).toEqual(["part9"]);
});

releaseTest("GEO-04A rotates a new box by 30°, resizes along its axes and rotates again after reopening", async ({ page, studio }) => {
  await page.setViewportSize({ width: 1550, height: 1020 });
  const size = { width: 320, height: 240 };
  await prepareGeometryImage(studio.source, size);
  await openStudio(page, studio.origin, studio.source);
  await paintedCanvas(page, "part-01.png");
  await dragOnImage(page, size, [110,90], [210,150]);
  const handle = page.locator("[data-obb-rotate]");
  async function rotate(center: number[]) {
    await expect(handle).toBeVisible();
    const box = (await handle.boundingBox())!;
    const x = box.x + box.width/2, y = box.y + box.height/2;
    const [c] = await imageToScreen(page, [center], size);
    const theta = Math.atan2(y-c.y,x-c.x) + Math.PI/6;
    await page.mouse.move(x,y);
    await page.mouse.down();
    await page.keyboard.down("Shift");
    await page.mouse.move(c.x+80*Math.cos(theta),c.y+80*Math.sin(theta),{steps:8});
    await page.mouse.up();
    await page.keyboard.up("Shift");
  }
  await rotate([160,120]);
  const corners = page.locator("[data-obb-corner]");
  await expect(corners).toHaveCount(4);
  const toPoint = (i: number) => corners.nth(i).evaluate(el => ["cx","cy"].map(k=>Number(el.getAttribute(k))));
  const a = await toPoint(0);
  const c = await toPoint(2);
  await dragOnImage(page,size,c,[c[0]+12,c[1]+16]);
  expect(await toPoint(0)).toEqual(a);
  const after = await toPoint(2);
  expect(after[0]-c[0]).toBeCloseTo(12,0);
  expect(after[1]-c[1]).toBeCloseTo(16,0);
  const saved = page.waitForResponse(r => r.request().method()==="PUT" && r.url().endsWith("/annotation"));
  await page.keyboard.press("Control+s");
  expect((await saved).status()).toBe(200);
  const sidecar = join(studio.source,"part-01.json");
  const doc = JSON.parse(await readFile(sidecar,"utf8"));
  expect(doc.shapes).toHaveLength(1);
  expect(doc.shapes[0]).toMatchObject({shape_type:"polygon", flags:{annotation_obb:true}});
  const [u,v,w] = doc.shapes[0].points;
  expect(Math.atan2(v[1]-u[1],v[0]-u[0])).toBeCloseTo(Math.PI/6,7);
  expect((v[0]-u[0])*(w[0]-v[0])+(v[1]-u[1])*(w[1]-v[1])).toBeCloseTo(0,7);
  await page.reload();
  await paintedCanvas(page, "part-01.png");
  await page.getByRole("button",{name:"選取第 1 個旋轉框"}).click();
  await rotate([(u[0]+w[0])/2,(u[1]+w[1])/2]);
  const aa = await toPoint(0), bb = await toPoint(1);
  expect(Math.atan2(bb[1]-aa[1],bb[0]-aa[0])).toBeCloseTo(Math.PI/3,7);
  await page.keyboard.press("Control+z");
  await page.getByRole("button",{name:"選取第 1 個旋轉框"}).click();
  expect(await toPoint(0)).toEqual(u);
  await dragOnImage(page,size,w,[350,260]);
  expect(await toPoint(2)).toEqual(w);
  expect(JSON.parse(await readFile(sidecar,"utf8"))).toEqual(doc);
});

releaseTest("GEO-04B protects text entry and persists only applied attributes", async ({ page, studio }) => {
  await page.setViewportSize({width:1550,height:1020});
  await openStudio(page,studio.origin,studio.source);
  await paintedCanvas(page,"part-01.png");
  await dragOnImage(page,imageSize,[280,240],[480,390]);
  await page.getByRole("button",{name:"編輯物件屬性"}).click();
  const modal = page.getByRole("dialog",{name:"物件屬性"});
  const description = modal.getByLabel("描述");
  await description.pressSequentially("n123");
  await description.press("Enter");
  await description.pressSequentially("p");
  await expect(description).toHaveValue("n123\np");
  await modal.getByRole("button",{name:"新增屬性"}).click();
  await modal.getByLabel("新屬性名稱 1").fill("verified");
  await modal.getByLabel("新屬性 1 的型別").selectOption("boolean");
  await modal.getByLabel("新屬性 1 的值").selectOption("true");
  await modal.getByRole("button",{name:"套用"}).click();
  await expect(modal).toHaveCount(0);
  await expect(page.locator(".image-header")).toContainText("part-01.png");
  const saved = page.waitForResponse(r=>r.request().method()==="PUT" && r.url().endsWith("/annotation"));
  await page.getByRole("button",{name:"保存標注",exact:true}).click();
  expect((await saved).status()).toBe(200);
  const file = JSON.parse(await readFile(join(studio.source,"part-01.json"),"utf8"));
  expect(file.shapes).toHaveLength(1);
  expect(file.shapes[0]).toMatchObject({description:"n123\np",attributes:{verified:true}});
});

releaseTest("ENH-2a shares the two views at 200%, saves only the right-hand edit and keeps undo history", async ({ page, studio }) => {
  await page.setViewportSize({width:1550,height:1020});
  const size = {width:320,height:240};
  await prepareGeometryImage(studio.source, size);
  await openStudio(page, studio.origin, studio.source);
  const canvas = await paintedCanvas(page, "part-01.png");
  await page.getByText("輔助",{exact:true}).click();
  const split = page.getByRole("button",{name:"左右比較"});
  await expect(split).toBeVisible();
  await split.click();
  const left = page.locator(".comparison-original");
  const right = page.locator(".canvas-viewport:not(.comparison-original)");
  await expect(left.locator("img")).toBeVisible();
  await expect(left.locator("canvas,svg")).toHaveCount(0);
  await expect.poll(()=>right.evaluate(el => Math.abs(el.querySelector("canvas")!.getBoundingClientRect().width - el.clientWidth + 24))).toBeLessThan(1);
  const point = (await imageToScreen(page, [[120,90]], size))[0];
  await page.mouse.move(point.x, point.y);
  const mirror = (await left.locator(".comparison-cursor").boundingBox())!;
  expect(Math.abs(mirror.y + mirror.height / 2 - point.y)).toBeLessThan(1.1);
  const offset = (await right.boundingBox())!.x - (await left.boundingBox())!.x;
  expect(Math.abs(mirror.x + mirror.width / 2 + offset - point.x)).toBeLessThan(1.1);
  await canvas.focus();
  for(let i=0;i<15;i++) await page.keyboard.press("=");
  for(let i=0;i<7;i++) await page.keyboard.press("-");
  await expect(page.locator(".zoom-controls [aria-live]")).toHaveText("200%");
  const position = (el:Element) => [el.scrollLeft,el.scrollTop,el.scrollWidth,el.scrollHeight];
  await expect.poll(()=>left.evaluate(position)).toEqual(await right.evaluate(position));
  const bounds = (await left.boundingBox())!;
  await page.mouse.move(bounds.x+50, bounds.y+70);
  await page.mouse.down();
  await page.mouse.move(bounds.x+550, bounds.y+480,{steps:6});
  await page.mouse.up();
  expect((await right.evaluate(position)).slice(0,2)).toEqual([0,0]);
  await expect(page.locator(".image-header")).toContainText("0 個圖形");
  await dragOnImage(page,size,[10,20],[40,60]);
  await expect(page.locator(".canvas-caption")).toHaveCount(1);
  await expect(left.locator(".comparison-cursor")).toBeVisible();
  const before = await page.locator(".canvas-caption").evaluate(el=>getComputedStyle(el).fontSize);
  await right.evaluate(el=>el.scrollTo((el.scrollWidth-el.clientWidth)*.52,0));
  await expect.poll(()=>left.evaluate(position)).toEqual(await right.evaluate(position));
  const center = (el:Element) => (el.scrollLeft + el.clientWidth/2)/el.scrollWidth;
  const initial = await right.evaluate(center);
  await page.keyboard.press("c");
  await expect(left).toHaveCount(0);
  await expect.poll(()=>right.evaluate(center)).toBeCloseTo(initial,2);
  await expect(page.locator(".canvas-caption")).toHaveCSS("font-size",before);
  await page.keyboard.press("Control+z");
  await expect(page.locator(".image-header")).toContainText("0 個圖形");
  await page.keyboard.press("Control+Shift+z");
  await expect(page.locator(".image-header")).toContainText("1 個圖形");
  const saved = page.waitForResponse(r=>r.request().method()==="PUT" && r.url().endsWith("/annotation"));
  await page.keyboard.press("Control+s");
  expect((await saved).status()).toBe(200);
  const doc = JSON.parse(await readFile(join(studio.source,"part-01.json"),"utf8"));
  expect(doc.shapes).toHaveLength(1);
  expect(doc.shapes[0].points.flat().map(Math.round)).toEqual([10,20,40,60]);
});

releaseTest("GEO-05A saves point, line and circle edits and reopens native coordinates",async({page,studio})=>{
  const size={width:100,height:80};
  await prepareGeometryImage(studio.source,size);
  await openStudio(page,studio.origin,studio.source);
  await paintedCanvas(page,"part-01.png");
  async function draw(kind:string,points:number[][]) {
    await page.getByLabel("其他圖形").selectOption(kind);
    for(const p of await imageToScreen(page,points,size)) await page.mouse.click(p.x,p.y);
  }
  await draw("point",[[10,10]]);
  await dragOnImage(page,size,[10,10],[14,18]);
  await draw("line",[[20,40],[55,40]]);
  await dragOnImage(page,size,[55,40],[60,50]);
  await draw("circle",[[75,25],[85,25]]);
  await dragOnImage(page,size,[85,25],[90,25]);
  await saveGeometryAndReturn(page,join(studio.source,"part-01.json"),{
    version:"2.4.0",flags:{},imagePath:"part-01.png",imageData:null,imageWidth:100,imageHeight:80,
    shapes:[{label:"scratch",shape_type:"point",flags:{},points:[[14,18]]},
      {label:"scratch",shape_type:"line",flags:{},points:[[20,40],[60,50]]},
      {label:"scratch",shape_type:"circle",flags:{},points:[[75,25],[90,25]]}],
  });
  await expect(page.locator(".canvas-outline-layer [data-shape-id] circle[r='15']")).toHaveCount(1);
  await expect(page.getByLabel("選取第 1 個單點")).toBeEnabled();
  await expect(page.getByLabel("選取第 2 個線段")).toBeEnabled();
});

test("FLOW resumes a saved image, class and viewport across ports; Enter advances exactly once", async ({page, studio}) => {
  await openStudio(page, studio.origin, studio.source);
  const first = await paintedCanvas(page, "part-01.png");
  if (process.env.FLOW_CAPTURE) await page.screenshot({path: join(process.env.FLOW_CAPTURE, "studio.png")});
  await first.focus();
  await page.keyboard.press("Enter");
  const next = await paintedCanvas(page, "part-02.png");
  await expect(next).toBeFocused();
  await page.keyboard.press("2");
  await expect(page.getByLabel("目前類別", {exact:true})).toHaveValue("dent");
  await page.keyboard.press("b");
  const bounds = (await next.boundingBox())!;
  await page.mouse.move(bounds.x + 0.3*bounds.width, bounds.y + 0.25*bounds.height);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 0.6*bounds.width, bounds.y + 0.6*bounds.height, {steps: 5});
  await page.mouse.up();
  await expect(page.locator(".image-header")).toContainText("尚未儲存");
  await page.keyboard.press("Enter");
  await expect(await paintedCanvas(page, "part-03.png")).toBeFocused();
  const saved = JSON.parse(await readFile(join(studio.source, "part-02.json"), "utf8"));
  expect(saved.shapes.at(-1).label).toBe("dent");
  const before = (await next.boundingBox())!.width;
  const persisted = page.waitForResponse(r=>r.url().endsWith("/resume") && r.request().postDataJSON().zoom > 1 && r.ok());
  await page.keyboard.press("=");
  await page.keyboard.press("=");
  await persisted;
  const zoomed = (await next.boundingBox())!.width;
  expect(zoomed).toBeGreaterThan(before);
  const frame = page.locator(".canvas-frame").last();
  const panned = page.waitForResponse(r=>r.url().endsWith("/resume") &&
    r.request().postDataJSON().x > .7 && r.request().postDataJSON().y < .35 && r.ok());
  await frame.evaluate(el=>{
    el.scrollLeft = (el.scrollWidth-el.clientWidth)*.8;
    el.scrollTop = (el.scrollHeight-el.clientHeight)*.2;
  });
  await panned;
  const offset = () => frame.evaluate(el=>[el.scrollLeft, el.scrollTop]);
  const pan = await offset();
  const newOrigin = await studio.restart();
  await page.goto(newOrigin);
  await paintedCanvas(page, "part-03.png");
  await expect.poll(offset).toEqual(pan);
  await expect(page.getByLabel("目前類別", {exact:true})).toHaveValue("dent");
  await expect.poll(async () => Math.abs((await next.boundingBox())!.width - zoomed)).toBeLessThan(2);
  await page.getByRole("button",{name:"資料集", exact:true}).click();
  await page.getByRole("button",{name:/繼續上次工作/}).click();
  await paintedCanvas(page,"part-03.png");
});

releaseTest("FLOW reviews a Python batch by score, skips rejected candidates and writes only on apply", async ({page,studio})=>{
  const script = join(studio.source,"detector.py");
  await writeFile(script, [
    "import json",
    "print(json.dumps({'predictions':[{'label':'scratch','score':.45,'points':[[50,50],[100,100]]},",
    " {'label':'dent','score':.91,'points':[[200,200],[290,290]]}]}))",
  ].join("\n"));
  await openStudio(page,studio.origin,studio.source);
  await paintedCanvas(page,"part-01.png");
  await page.getByRole("button",{name:"AI 預框",exact:true}).click();
  await page.getByLabel("模型來源",{exact:true}).selectOption("python");
  await page.getByLabel("Python 腳本路徑").fill(script);
  const batch = page.getByRole("button",{name:/批次預框（7 張）/});
  await expect(batch).toBeDisabled();
  await page.getByLabel("我信任這個本機腳本並允許執行").check();
  await batch.click();
  await expect(page.getByText(/區間內待確認 6 個/)).toBeVisible();
  const nextReview = page.getByRole("button",{name:/下一個待確認/});
  await nextReview.click();
  await expect(page.getByLabel("採納候選物件 1 scratch")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  const second=page.getByLabel("採納候選物件 2 dent");
  await expect(second).toBeFocused();
  await page.keyboard.press("Space");
  await expect(second).toBeChecked();
  await page.keyboard.press("Space");
  await page.keyboard.press("x");
  await expect(page.locator(".review-overview")).toContainText("已拒絕 1");
  await page.keyboard.press("x");
  await expect(page.locator(".review-overview")).toContainText("待確認 12");
  await expect(page.locator(".review-apply button")).toBeInViewport();
  if(process.env.FLOW_CAPTURE) await page.screenshot({path:join(process.env.FLOW_CAPTURE,"ai-pre.png")});
  await page.getByRole("button",{name:"拒絕候選 2"}).click();
  await page.getByRole("button",{name:/勾選高於 60% .*（5）/}).click();
  await page.getByRole("button",{name:"查看區間下一個"}).click();
  await page.getByRole("button",{name:"查看區間下一個"}).click();
  await paintedCanvas(page,"part-02.png");
  await expect(page.getByLabel("採納候選物件 1 scratch")).not.toBeChecked();
  await expect(page.getByLabel("採納候選物件 2 dent")).toBeChecked();
  const path = join(studio.source,"part-02.json");
  await expect(stat(path)).rejects.toMatchObject({code:"ENOENT"});
  await page.getByRole("button",{name:"套用到 5 張影像"}).click();
  await expect(page.locator(".image-header")).toContainText("1 個圖形");
  await expect(page.locator(".review-list")).toHaveCount(0);
  await expect(page.locator(".review-overview")).toHaveCount(0);
  await expect(stat(join(studio.source,"part-01.json"))).rejects.toMatchObject({code:"ENOENT"});
  const saved = JSON.parse(await readFile(path,"utf8"));
  expect(saved.shapes).toHaveLength(1);
  expect(saved.shapes[0]).toMatchObject({label:"dent",score:.91,annotation_source:expect.any(Object)});
});

releaseTest("FLOW first visit lets a beginner practise without writing a file or creating a dataset", async ({page,studio})=>{
  await page.goto(studio.origin);
  const practice=page.locator(".first-practice");
  await expect(practice).toBeVisible();
  await practice.getByRole("button",{name:/defect/}).click();
  const frame=(await practice.locator("svg").boundingBox())!;
  const drag=async (x:number,y:number,w:number,h:number)=>{
    await page.mouse.move(frame.x+frame.width*x/420,frame.y+frame.height*y/176);
    await page.mouse.down();
    await page.mouse.move(frame.x+frame.width*(x+w)/420,frame.y+frame.height*(y+h)/176,{steps:8});
    await page.mouse.up();
  };
  await drag(100,60,28,30);
  await expect(practice).toContainText("再試一次");
  await drag(280,115,-60,-60);
  if(process.env.FLOW_CAPTURE) await page.screenshot({path:join(process.env.FLOW_CAPTURE,"practice.png")});
  await practice.getByRole("button",{name:"確認練習框"}).click();
  await expect(practice).toContainText("練習完成");
  const picker = practice.getByRole("button",{name:"選擇我的資料夾"});
  if (await picker.isVisible()) {
    await page.route("**/api/pick-directory",route=>route.fulfill({json:{path:studio.source}}));
    await picker.click();
    await expect(page.getByLabel("資料夾路徑")).toHaveValue(studio.source);
  }
  await expect(stat(join(studio.source,"part-01.json"))).rejects.toMatchObject({code:"ENOENT"});
  await practice.getByRole("button",{name:"重新練習"}).click();
  await page.keyboard.press("1");
  await expect(practice).toContainText("沿虛線拖曳");
  const target=(await practice.locator(".practice-frame").boundingBox())!;
  for (const [x,y] of [[224,59],[279,113]]) {
    await page.mouse.click(target.x+target.width*x/420,target.y+target.height*y/176);
  }
  await expect(practice.getByRole("button",{name:"確認練習框"})).toBeVisible();
  await page.route("**/api/session",async route=>{
    const response=await route.fetch();
    const data=await response.json();
    await route.fulfill({response,json:{...data,capabilities:{...data.capabilities,pick_directory:false}}});
  });
  await page.reload();
  await practice.getByRole("button",{name:/defect/}).press("1");
  await practice.getByRole("button",{name:"顯示範例框"}).click();
  await practice.getByRole("button",{name:"看懂了"}).click();
  await practice.getByRole("button",{name:"填入資料夾路徑"}).click();
  await expect(page.getByLabel("資料夾路徑")).toBeFocused();
  await expect(page.locator(".manifest-row")).toHaveCount(0);
});
