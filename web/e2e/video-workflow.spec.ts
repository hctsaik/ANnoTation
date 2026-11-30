import { expect, test } from "@playwright/test";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const dist = process.env.ANNOTATION_E2E_WEB_DIST || resolve(repository, "web/dist");
const python = process.env.ANNOTATION_PYTHON || (process.platform === "win32" ? "py" : "python3");
const version = !process.env.ANNOTATION_PYTHON && process.platform === "win32" ? ["-3.14"] : [];
const execute = promisify(execFile);

const fixture = `
import sys
try:
    import cv2
    import numpy as np
except ImportError:
    sys.exit(12)
writer = cv2.VideoWriter(sys.argv[1], cv2.VideoWriter_fourcc(*'MJPG'), 12, (80, 56))
if not writer.isOpened():
    sys.exit(12)
for index in range(9):
    image = np.zeros((56, 80, 3), dtype=np.uint8)
    x = 18 + index * 2
    cv2.rectangle(image, (x, 14), (x + 23, 38), (210, 200, 215), -1)
    cv2.circle(image, (x + 8, 23), 3, (25, 20, 30), -1)
    cv2.line(image, (x + 12, 30), (x + 18, 20), (40, 35, 25), 2)
    writer.write(image)
writer.release()
`;

test("tracks and repairs a local video, exports portable files, and fits a narrow screen", async ({ page }) => {
  test.setTimeout(60_000);
  page.setDefaultTimeout(12_000);
  const root = await mkdtemp(join(tmpdir(), "annotation-browser-video-"));
  const input = join(root, "sample mover.avi");
  const output = join(root, "exports");
  let service: ReturnType<typeof spawn> | undefined;
  try {
    try {
      await execute(python, [...version, "-c", fixture, input], { timeout: 15_000 });
    } catch (reason) {
      if ((reason as { code?: number }).code === 12) test.skip(true, "OpenCV with MJPEG encoding is optional");
      throw reason;
    }
    const original = await readFile(input);
    await mkdir(output);
    service = spawn(python, [...version, "-m", "annotation_web.server", "--port", "0", "--web-dir", dist, "--app-data-dir", join(root, "app data")], {
      cwd: repository, stdio: ["ignore", "pipe", "inherit"],
    });
    const lines = createInterface({ input: service.stdout! });
    const [line] = await once(lines, "line");
    const { port } = JSON.parse(line);
    await page.goto(`http://127.0.0.1:${port}`);
    await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "資料集" }).click();
    await page.getByRole("button", { name: "影片追蹤", exact: true }).click();
    const panel = page.getByRole("region", { name: "影片追蹤" });
    await panel.getByLabel("本機影片路徑").fill(input);
    await panel.getByRole("button", { name: "開啟影片" }).click();
    await expect(panel.getByRole("heading", { name: "sample mover.avi" })).toBeVisible();
    await panel.getByLabel("影格編號").fill("5");
    await panel.getByRole("button", { name: "前往" }).click();
    const canvas = panel.getByLabel("圖片與標注框");
    await expect(canvas).toBeVisible();
    await canvas.scrollIntoViewIfNeeded();
    await expect.poll(() => canvas.evaluate((node: HTMLCanvasElement) => node.getContext("2d")?.getImageData(5, 5, 1, 1).data[3])).toBe(255);
    const bounds = (await canvas.boundingBox())!;
    await page.mouse.move(bounds.x + bounds.width * .325, bounds.y + bounds.height * .25);
    await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width * .61, bounds.y + bounds.height * .68);
    await page.mouse.up();
    await panel.getByRole("button", { name: "儲存影格" }).click();
    await expect(panel.getByText("已儲存第 5 格。")).toBeVisible();
    await panel.getByLabel("向前格數").fill("2");
    await panel.getByLabel("向後格數").fill("2");
    await panel.getByRole("button", { name: "開始追蹤" }).click();
    await expect(panel.getByText(/追蹤完成 · 已處理 4 格/)).toBeVisible();
    await expect(panel.getByRole("heading", { name: "已標注影格 · 5 格" })).toBeVisible();
    await panel.getByRole("button", { name: "第 7 格 追蹤" }).click();
    await expect(panel.getByLabel("第 1 個框選類別")).toHaveValue("物件");
    await panel.getByRole("button", { name: "採用目前的框" }).click();
    await expect(panel.getByRole("button", { name: "第 7 格 人工" })).toBeVisible();

    await panel.getByLabel("影片標注匯出格式").selectOption("labelme");
    await panel.getByLabel("影片匯出資料夾").fill(output);
    await panel.getByRole("button", { name: "匯出標注與影格" }).click();
    await expect(panel.getByText(/已匯出 5 格至/)).toBeVisible();
    const [folder] = await readdir(output);
    const annotation = JSON.parse(await readFile(join(output, folder, "frame_000004.json"), "utf8"));
    expect(annotation.imagePath).toBe("frames/frame_000004.jpg");
    expect((await readFile(join(output, folder, annotation.imagePath))).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(await readFile(input)).toEqual(original);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(panel).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  } finally {
    if (service && service.exitCode === null) {
      const exited = once(service, "exit");
      service.kill();
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});
