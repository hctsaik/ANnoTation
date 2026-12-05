import { expect, test } from "@playwright/test";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const E2E_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(E2E_DIR, "../..");
const WEB_DIST = process.env.ANNOTATION_E2E_WEB_DIST ?? resolve(REPO_ROOT, "web/dist");
const python = process.env.ANNOTATION_PYTHON ?? (process.platform === "win32" ? "py" : "python3");
const pythonVersion = !process.env.ANNOTATION_PYTHON && process.platform === "win32" ? ["-3.14"] : [];
const runPython = promisify(execFile);

const DESTINATION = "SMM_Issue_cim_fixture";
const ACCOUNT = "cim-fixture-only";
const IMAGE = "inspection.png";
const SHAPE = { label: "scratch", shape_type: "rectangle", points: [[2, 3], [9, 8]] };

function json(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
}

test("submits, queries and reimports a CIM batch through the real Annotation API", async ({ page, request }, testInfo) => {
  test.setTimeout(60_000);
  const root = await mkdtemp(join(tmpdir(), "annotation-cim-e2e-"));
  const data = join(root, "app-data");
  const source = join(root, "source");
  const decoy = join(root, "decoy");
  const imageBytes = await readFile(join(E2E_DIR, "fixtures/image-format-matrix/root-2.png"));
  const sourceImage = join(source, IMAGE);
  await Promise.all([mkdir(source), mkdir(decoy)]);
  await Promise.all([writeFile(sourceImage, imageBytes), writeFile(join(decoy, "unselected.png"), imageBytes)]);

  const sidecar = { imagePath: IMAGE, imageWidth: imageBytes.readUInt32BE(16), imageHeight: imageBytes.readUInt32BE(20),
    shapes: [SHAPE], flags: { classification: "NG" } };
  const sidecarPath = join(root, "fixture-sidecar.json");
  const archivePath = join(root, "fixture-download.zip");
  await writeFile(sidecarPath, JSON.stringify(sidecar));
  await runPython(python, [...pythonVersion, "-c", `
from sys import argv
from zipfile import ZipFile
with ZipFile(argv[1], "w") as archive:
    archive.write(argv[2], "images/inspection.png")
    archive.write(argv[3], "annotations/inspection.json")
`, archivePath, sourceImage, sidecarPath], { cwd: REPO_ROOT });
  const archive = await readFile(archivePath);
  const fixtureCalls: string[] = [];
  const fixtureFailures: unknown[] = [];
  const submitPath = `/api/v1/datasets/${DESTINATION}/submissions`;
  let sent: { submit_id: string; items: unknown[]; metadata: unknown } | undefined;
  let uploaded: { name: string; format: FormDataEntryValue | null; bytes: Buffer } | undefined;
  let queryParams: URLSearchParams | undefined;
  let downloadAccount: string | null = null;
  const remote = createServer(async (incoming, response) => {
    try {
      const url = new URL(incoming.url ?? "/", "http://127.0.0.1");
      fixtureCalls.push(`${incoming.method} ${url.pathname}`);
      if (incoming.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of incoming) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        if (url.pathname === submitPath) {
          sent = JSON.parse(body.toString());
          return json(response, {});
        }
        if (sent && url.pathname === `${submitPath}/${sent.submit_id}/exports`) {
          const form = await new Response(new Uint8Array(body), {
            headers: { "Content-Type": incoming.headers["content-type"] ?? "" },
          }).formData();
          const file = form.get("file");
          if (!file || typeof file === "string") throw new Error("Expected a COCO ZIP file");
          uploaded = { name: file.name, format: form.get("format"), bytes: Buffer.from(await file.arrayBuffer()) };
          return json(response, {});
        }
      }
      if (incoming.method === "GET" && sent && uploaded) {
        if (url.pathname === "/api/v1/submissions") {
          queryParams = url.searchParams;
          return json(response, {
            total: 1, page: 1, page_size: 20, items: [{
              submit_id: sent.submit_id, dataset_id: DESTINATION, nt_account: ACCOUNT, status: "success", item_count: 1,
              system_name: "SMM", data_type: "Issue",
            }],
          });
        }
        if (url.pathname === `/api/v1/submissions/${sent.submit_id}/download`) {
          downloadAccount = url.searchParams.get("nt_account");
          response.writeHead(200, { "Content-Type": "application/zip", "Content-Length": archive.length }).end(archive);
          return;
        }
      }
      json(response, { error: "Unexpected request to CIM test fixture" }, 404);
    } catch (error) {
      fixtureFailures.push(error);
      json(response, { error: "Invalid CIM fixture request" }, 500);
    }
  });

  try {
    const listening = once(remote, "listening");
    remote.listen(0, "127.0.0.1");
    await listening;
    const remoteUrl = `http://127.0.0.1:${(remote.address() as AddressInfo).port}`;
    const service = spawn(python, [...pythonVersion, "-m", "annotation_web.server", "--host", "127.0.0.1",
      "--port", "0", "--app-data-dir", data, "--web-dir", WEB_DIST], {
      cwd: REPO_ROOT,
      env: { ...process.env, NATIVEAPP_APP_ID: "", NATIVEAPP_INSTANCE_ID: "", NO_PROXY: "127.0.0.1,localhost",
        no_proxy: "127.0.0.1,localhost", PYTHONDONTWRITEBYTECODE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let logs = "";
    service.stderr.on("data", (chunk) => { logs += chunk; });
    const lines = createInterface({ input: service.stdout });
    try {
      const [startup] = await Promise.race([
        once(lines, "line", { signal: AbortSignal.timeout(15_000) }),
        once(service, "exit").then(([code]) => { throw new Error(`Annotation API exited before startup (${code})`); }),
      ]);
      const ready = JSON.parse(startup);
      expect(ready.event).toBe("ready");
      const origin = `http://127.0.0.1:${ready.port}`;
      const headers = { "X-Annotation-Token": ready.token };
      const makeDataset = async (folderPath: string, name: string) => {
        const response = await request.post(`${origin}/api/manifests`, {
          headers, data: { mode: "local", folder_path: folderPath, manifest_name: name },
        });
        await expect(response).toBeOK();
        return (await response.json()).manifest_id;
      };
      const targetId = await makeDataset(source, "Selected CIM dataset");
      const initialWorkspace = await request.get(`${origin}/api/manifests/${targetId}/workspace`, { headers });
      await expect(initialWorkspace).toBeOK();
      const sourceItemId = (await initialWorkspace.json()).items[0].item_id;
      const sourceItemUrl = `${origin}/api/manifests/${targetId}/items/${sourceItemId}`;
      await expect(await request.put(`${sourceItemUrl}/annotation`, { headers, data: sidecar })).toBeOK();
      await expect(await request.put(`${sourceItemUrl}/classification`, { headers, data: { label: "NG" } })).toBeOK();
      const decoyId = await makeDataset(decoy, "Unselected CIM dataset");

      await page.goto(origin);
      await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "資料集", exact: true }).click();
      await page.getByRole("button", { name: "CIM Service", exact: true }).click();
      const panel = page.getByRole("region", { name: "CIM Service" });
      const datasets = page.getByRole("combobox", { name: "目前資料集" });
      await datasets.selectOption(decoyId);
      await expect(panel.getByText("目前資料集 · Unselected CIM dataset", { exact: true })).toBeVisible();
      await datasets.selectOption(targetId);
      await expect(panel.getByText("目前資料集 · Selected CIM dataset", { exact: true })).toBeVisible();
      await panel.getByRole("textbox", { name: "Service URL" }).fill(remoteUrl);
      await panel.getByRole("textbox", { name: "NT Account" }).fill(ACCOUNT);
      await panel.getByLabel("系統名稱").selectOption("SMM");
      await panel.getByLabel("資料類型").selectOption("Issue");
      await panel.getByLabel("訓練格式").selectOption("coco_json");
      await panel.getByRole("textbox", { name: "遠端資料集 ID" }).fill(DESTINATION);
      const submit = panel.getByRole("button", { name: "送出標注至 Service", exact: true });
      const history = panel.getByRole("region", { name: "本機同步紀錄" });
      await expect(history).toContainText("本資料集尚無同步紀錄");
      await expect(submit).toBeDisabled();
      await panel.getByRole("button", { name: "預覽並驗證送出範圍" }).click();
      await expect(panel.getByRole("status")).toContainText("1 / 1 張影像符合送出範圍");
      await expect(submit).toBeEnabled();
      expect(fixtureCalls).toEqual([]);
      await expect(history).toContainText("本資料集尚無同步紀錄");

      await submit.click();
      await expect(panel.getByRole("status")).toContainText("1 張成功 · 0 張失敗");
      await expect(panel.getByRole("status")).toContainText("訓練格式包已上傳");
      expect(sent).toMatchObject({
        submit_id: expect.any(String), metadata: { nt_account: ACCOUNT, system_name: "SMM", data_type: "Issue" },
        items: [{ file_name: IMAGE, classification: "NG", shapes: [
          { shape_type: "rectangle", label: "scratch", x1: 2, y1: 3, x2: 9, y2: 8 },
        ] }],
      });
      expect(JSON.stringify(sent)).not.toContain(source);
      if (!sent || !uploaded) throw new Error("The fixture did not receive both CIM uploads");
      const submitId = sent.submit_id;
      expect(uploaded).toMatchObject({ name: "coco_json.zip", format: "coco_json" });
      const uploadedPath = join(root, "received-coco.zip");
      await writeFile(uploadedPath, uploaded.bytes);
      const { stdout } = await runPython(python, [...pythonVersion, "-c", `
from sys import argv
from zipfile import ZipFile
with ZipFile(argv[1]) as archive:
    print(archive.read("annotations.json").decode("utf-8"))
`, uploadedPath], { cwd: REPO_ROOT });
      expect(JSON.parse(stdout)).toMatchObject({
        images: [{ file_name: IMAGE }], categories: [{ name: "scratch" }], annotations: [{ bbox: [2, 3, 7, 5] }],
      });
      await expect(history.getByRole("listitem")).toHaveCount(1);
      await expect(history.getByRole("listitem")).toContainText(DESTINATION);
      await expect(history.getByRole("listitem")).toContainText("1 張成功 · 0 張失敗");
      await expect(history.getByRole("listitem")).toContainText("SMM / Issue");
      await expect(history.getByRole("listitem")).toContainText(ACCOUNT);
      await expect(history.getByRole("listitem")).toContainText("全部影像");
      await expect(history.getByRole("listitem")).toContainText("1 / 1");
      await expect(history.getByRole("listitem")).toContainText("COCO JSON");

      await panel.getByRole("button", { name: "上傳批次紀錄" }).click();
      await panel.getByRole("button", { name: "查詢上傳批次" }).click();
      const uploads = panel.getByRole("region", { name: "上傳批次 · 1 筆" });
      await expect(uploads).toContainText(DESTINATION);
      expect(queryParams?.get("nt_account")).toBe(ACCOUNT);
      const downloadComplete = page.waitForResponse((response) => response.url() === `${origin}/api/cim/submissions/download`);
      await uploads.getByRole("button", { name: `重新下載 ${submitId}` }).click();
      const downloaded = await downloadComplete;
      expect(downloaded.ok()).toBe(true);
      const receipt = await downloaded.json();
      await expect(panel.getByRole("status")).toContainText("已匯入 1 張影像");
      expect(receipt.manifest.manifest_id).not.toBe(targetId);
      expect(await readFile(receipt.zip_path)).toEqual(archive);
      await panel.getByRole("button", { name: "開啟下載的資料集" }).click();
      await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
      await expect(datasets).toHaveValue(receipt.manifest.manifest_id);
      await expect(page.getByRole("button", { name: /inspection\.png/ })).toBeVisible();
      await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("scratch");
      await expect(page.getByLabel("分類結果")).toHaveValue("NG");

      const importedOrigin = `${origin}/api/manifests/${receipt.manifest.manifest_id}`;
      const contents = await request.get(`${importedOrigin}/workspace`, { headers });
      await expect(contents).toBeOK();
      const reimported = (await contents.json()).items;
      expect(reimported).toMatchObject([{ name: IMAGE, classification: "NG" }]);
      const importedItem = `${importedOrigin}/items/${reimported[0].item_id}`;
      const detail = await request.get(importedItem, { headers });
      expect((await detail.json()).annotation.shapes).toMatchObject([SHAPE]);
      const returnedImage = await request.get(`${importedItem}/image`, { headers });
      await expect(returnedImage).toBeOK();
      expect(await returnedImage.body()).toEqual(imageBytes);
      expect(await readFile(sourceImage)).toEqual(imageBytes);

      await datasets.selectOption(targetId);
      await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "分析", exact: true }).click();
      await page.getByRole("button", { name: "資料集健康度" }).click();
      const reportHistory = page.getByRole("region", { name: "同步至 Service" });
      await expect(reportHistory).toContainText(DESTINATION);
      await expect(reportHistory).toContainText(ACCOUNT);
      await expect(reportHistory).toContainText("COCO JSON");
      expect(downloadAccount).toBe(ACCOUNT);
      expect(fixtureFailures).toEqual([]);
      expect(fixtureCalls).toEqual([
        `POST ${submitPath}`, `POST ${submitPath}/${submitId}/exports`, "GET /api/v1/submissions",
        `GET /api/v1/submissions/${submitId}/download`,
      ]);
    } catch (error) {
      if (logs) await testInfo.attach("annotation-cim-service", { body: logs, contentType: "text/plain" });
      throw error;
    } finally {
      lines.close();
      if (service.exitCode === null && service.signalCode === null) {
        const exited = once(service, "exit", { signal: AbortSignal.timeout(5_000) });
        service.kill();
        try { await exited; } catch { service.kill("SIGKILL"); }
      }
    }
  } finally {
    remote.closeAllConnections();
    await new Promise<void>((done) => remote.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
});
