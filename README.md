# ANnoTation React Web

[標註工作台操作指引](docs/annotation-toolbox.md)涵蓋快標、批次 SAM、自訂推論、漏報覆核、版本及訓練前健檢。

ANnoTation is being rebuilt as a local React application with a Python service
for dataset scanning, annotations, review, exports, external tools, and local
model inference. The React app does not launch Streamlit. Legacy Streamlit pages
remain in the source tree as migration references and are not part of this
runtime.

**Migration status:** local-folder and remote Service ingestion, synthetic HTTP
iWISC task listing and claim, the rectangle Canvas workflow with eight-handle
and symmetric resize, keyboard fine adjustment, zoom and pan with viewport-resize
retention, classification, review, a COCO
export path, and a confirmed label-merge impact preview are implemented. The
remote Service browser journey now lists and downloads a synthetic dataset,
saves a local annotation, and reads it back after restarting the local service.
The iWISC path saves React sidecars into the local task record
and supports local task completion. A connection can opt into JSON result
delivery by configuring its relative API path and method; without a path,
external delivery remains unsupported. The local workflow has a synthetic real-service browser
journey, and iWISC has a separate browser-to-service journey against a local HTTP
fixture. This branch is not release-complete:
see the
[migration acceptance matrix](docs/react-migration-test-cases.md) for pending
source modes, packaged desktop integration, and remaining end-to-end coverage.

## Run the built local app

From PowerShell at the repository root:

```powershell
py -m pip install -r requirements-web.txt
Set-Location web
npm ci
npm run build
Set-Location ..
py -m annotation_web.server --host 127.0.0.1 --port 4173
```

Open the local address printed by the server. The service binds only to loopback
and uses a per-process session token for its API. Set `APP_DATA_DIR` before
launching to choose the local database and settings directory; by default they
are stored in `~/.annotation-standalone`.

## Develop the React UI

Use a Node release supported by Vitest 5: Node 22.12.x, 24.x, or 26+.

### Windows browser development

Run the Python service on port 4173 in one terminal, then start Vite in another:

```powershell
Set-Location web
npm run dev
```

### macOS source development

The React app and loopback Python service can be developed from a macOS checkout
in a browser. Use Python 3.11 and a Node release supported by Vitest 5 (22.12.x,
24.x, or 26+):

```bash
python3.11 -m venv .venv-web-dev
source .venv-web-dev/bin/activate
python -m pip install -r requirements-web-test.txt
npm --prefix web ci
npm --prefix web run build
```

Start the service from the repository root in one terminal:

```bash
python -m annotation_web.server --host 127.0.0.1 --port 4173
```

Start the browser UI in another terminal:

```bash
npm --prefix web run dev
```

For local verification, run the focused Python tests and React checks used by
this project, then run Playwright with Chromium:

```bash
python -m pytest tests/test_annotation_web_service.py tests/annotation/test_configurable_rest_delivery.py -q
npm --prefix web test
npm --prefix web run build
cd web
npx playwright install chromium
npm run e2e
```

The repository-wide default pytest collection still encounters two legacy
module tests that import a Windows-only sibling path; the focused commands above
avoid those unrelated legacy modules. These steps run the source app in a
browser. The NSIS package below targets Windows. The acceptance matrix records
the separate NativeApp Host and installer checks.

Vite proxies API requests to the local Python service. When the service can open
a system folder dialog, use **選擇影像資料夾** or **選擇匯出資料夾** in the browser.
You can also type the directory path directly.

Existing `config/external_systems.yaml` declarations can be loaded from
`CIM_LOG_DIR` or the app data directory. For the iWISC Label Server, set the
result path to `/tasks/{ant_id}/result`, select `POST`, and select
`platform_task_id` as the result's platform ID field.

### Windows Tauri and NativeApp development

The Tauri development host exposes native folder and file pickers and starts the
loopback Python service. In a NativeApp public web host, React uses
same-origin `/api` requests and `cimHost.chooseFile` for local dataset and export
folders. A browser file input uploads YOLO models through that same-origin API;
native model and external-tool executable pickers remain Tauri-only. Browser
journeys cover local dataset creation through the injected NativeApp folder
contract and model upload through the local service, but do not verify a
packaged NativeApp host:

```powershell
py -3.11-64 -m pip install -r requirements-web.txt
Set-Location web
npm ci
npm run tauri:dev
```

Set `ANNOTATION_PYTHON` to a Python 3.11 executable if the Python launcher does
not select the intended environment or architecture. The development host stores
its service log and app data in the operating system's per-user app-data
directory. The Windows NSIS candidate bundles a separate Python service runtime;
the release host starts that bundled executable and does not fall back to a
machine-installed Python. The candidate has been built and its installed host
was observed launching the bundled service. This does not establish full desktop
UI parity, native ARM64 support, model-runtime support, or release readiness.

## Build the Windows Python service bundle

The bundle profile contains CPython 3.11 x64, the locked service dependencies,
and the built React assets. YOLO/PyTorch/OpenCV are optional and are excluded from
this base profile. From a clean checkout on Windows:

```powershell
py -3.11-64 -m venv .venv-web-package
& .\.venv-web-package\Scripts\python.exe -m pip install -r requirements-web-package.txt
npm --prefix web ci
& .\.venv-web-package\Scripts\python.exe scripts\build_annotation_web_bundle.py
& .\.venv-web-package\Scripts\python.exe scripts\smoke_annotation_web_bundle.py
npm --prefix web run tauri -- build --bundles nsis
```

The build script rejects a Python environment whose installed versions differ
from the lock. The smoke test launches the frozen service, loads its React page,
creates a local dataset, saves an annotation, then stops and restarts the service
and verifies the dataset and annotation read back. It also starts the service
with a parent PID, terminates that parent, and verifies the service exits. Output
is written to
`dist/annotation-web/`; it is a local build artifact and is not committed. This
profile has only been built and exercised as CPython 3.11 AMD64 on Windows ARM64
emulation. The NSIS candidate uses current-user install mode and was 16.37 MiB
in the observed build. It launched its bundled service after installation in a
temporary directory; force-terminating the installed host also caused that
service process to exit. Screen interaction, native picker use, native ARM64,
and the optional model runtime remain unverified.

## Annotation and review

Search the image list by filename or relative folder. Thumbnails load as their
rows become visible, and the selected image keeps its relative path in the
editor. **專注畫布** expands the editor. **Ctrl/⌘+K** restores the list and focuses
search. **P / N** moves between images and **Shift+N** opens the next unannotated
image in the filtered queue. Moving to another image saves the current draft.
On the canvas, **B** switches to box drawing, **V** switches to select, and
**1–9** sets the box label. Press **/** to search all box labels, use **↑ / ↓**
to pick a result, and press **Enter** to apply it and return to the canvas.
**Shift+1–9** classifies the entire image. **Ctrl/⌘+S** saves the current draft.

In **審核**, select the count for pending, approved, or returned images to open
that queue. Use **Shift+A** to approve and **Shift+R** to return an image. With
**保存後自動開啟下一張** enabled, a successful decision moves to the next image.
The all-status queue skips items with a saved decision. **回到上次審核** opens the
last saved decision for correction. Unsubmitted notes survive navigation during
the current session. In **匯出**, select **只匯出已核准影像** under **匯出對象**
to use the approved images as the input for the selected formats and splits.

## X-AnyLabeling and other external tools

In **標注工作台**, use the tool button by the image name to open that image.
Under **標注設定**, choose X-AnyLabeling, LabelMe, or ISAT-SAM. The app looks for
an installed executable. You can also save a different path for each tool,
including a macOS app bundle. X-AnyLabeling opens with the dataset's labels
and saves annotations beside the image.

The local Python service launches the X-AnyLabeling desktop window on the
machine running the service. React can use the service from a browser or from
the NativeApp host. For help installing the desktop tool, see the
[X-AnyLabeling installation guide](https://xanylabeling.com/docs/x-anylabeling/get_started).

**以 X-AnyLabeling 開啟整個資料集** opens a working copy with the dataset's
images and labels. The contrast and saturation option enhances those copies.
Use **同步回原圖** to bring annotations back or **同步並結束** to finish.
Synchronization preserves the original image bytes and keeps the working copy
available if an annotation conflict needs manual resolution.

To verify the full desktop flow, build React and run Playwright from `web/` on
a machine with an active graphical session. Set `ANNOTATION_E2E_XANYLABELING`
to the console executable from a Python installation of X-AnyLabeling 4.3.4.
The test draws and saves boxes in the Qt window and checks both single-image
reload and enhanced-folder synchronization in React.

```bash
npm --prefix web run build
cd web
ANNOTATION_E2E_XANYLABELING=/absolute/path/to/bin/xanylabeling npm run e2e -- xanylabeling.spec.ts
```

## Additional workspaces

- **資料集 → 資料來源** offers extension selection, a folder scan preview
  before import, a preview of the first 20 images in the current imported
  dataset, and pending VisualLatent handoffs where available.
- **審核 → 縮圖網格** offers overlays and individual approval and rejection
  actions without opening the editor.
- **分析 → 資料集健康度** shows annotation and classification progress, review
  counts, annotation file health, and CIM sync and export records. **匯出** shows
  actual split counts and can open a recorded output folder.
- **資料集 → CIM Service** offers Sync Back, submission history, and local
  re-ingestion of downloaded batches. It uses the configured target Service.
- **資料集 → 影片追蹤** takes a local video, propagates manual boxes across a
  selected frame range, and exports X-AnyLabeling, LabelMe, or ISAT files.
  Video tracking requires OpenCV in the local Python service environment.
  DINO tracking also requires PyTorch, Transformers, and a local model folder
  with the model configuration, image processor configuration, and weights.
- **資料集 → 匯入舊版紀錄** can restore the saved anchor and tracked frames from
  a selected Streamlit 008 workspace into the app's video workspace.

## Local model support

In **標注工作台 → AI 預標注**, select **Ultralytics YOLO**, **PyTorch 分類器**,
or **自訂 Python**.
**試看一張範例** shows how suggestions appear on the current image without a
checkpoint or any saved annotations. **檢查模型設定** checks the selected files
and Python environment without loading the model or running the script.
Start with the current image. Check the suggestions on the canvas, map the model's
classes to the project's labels, and select **套用** to write them. For more images,
set a workbench filter and choose **篩選清單**. The panel previews a batch of up to
100 images, lets you exclude individual images, and reports which images need a
retry. Previews expire after 15 minutes.

Existing annotations are skipped by default. You can opt in to append suggestions
to existing labels. Approved images and confirmed negative samples are skipped,
and an image changed after preview must be previewed again. A result with no
predictions stays unlabelled; use the review stage to confirm negative samples.

**YOLO** accepts compatible `.pt`, `.onnx`, and `.engine` exports, with a 256 MiB
upload limit. Install `requirements-web-ai.txt` in the Python environment running
the service. ONNX and TensorRT exports depend on compatible runtimes, and TensorRT
engines require compatible NVIDIA hardware. Ultralytics detection boxes and
segmentation polygons can use the same preview. For a YOLO classification
checkpoint, select **推論類型 → 整張圖片分類**.

**PyTorch 分類器** runs trusted `.pt` or `.pth` TorchScript classifiers and
torchvision ResNet50 checkpoints on CPU, including saved ResNet50 model objects
from the Streamlit workflow. The classifier receives a single
RGB image resized and center cropped to 224 px with ImageNet normalization. A
TorchScript model should return logits shaped `[1, classes]` or `[classes]`.
ResNet50 checkpoints can include `class_names` or `labels`. TorchScript models
can embed a `class_names.json` array. When selecting a model by its original path,
a same-name `.json` array or `.txt` list can also supply the class names. Without
names, map numbered outputs to the project's **整張圖片分類** labels in the preview.
Use a custom Python adapter for architectures or preprocessing that differ.

Classification previews show the predicted class and confidence for each image.
They skip existing classifications by default and preserve existing geometry.
Select **推論選項 → 允許更換已有的影像分類** to review a proposed replacement.
Approved images remain excluded, and changes made after preview require a new
preview before applying.

**Custom Python** accepts a local `.py` script. In the browser, use **匯入 Python 檔案**
to copy a stand-alone script into local application data. Use its original path if
it loads models or modules beside the script. **下載 Python 範例** provides a runnable
adapter using Pillow, which is included in the service environment. Select the
Python executable in your model's virtual environment if it needs extra packages.
The **最近使用的模型** menu restores settings from successful trials in this browser.
Python execution permission is confirmed again after restoring a preset. The service runs
the script from its own folder with `--image` pointing to a temporary copy of the
image. The script runs with the current user's OS permissions. Confirm trust only
for scripts you intend to execute locally. Return a UTF-8 JSON object on stdout.
Send diagnostic logs to stderr and use a nonzero exit code on failure. For example,
the following script can test the integration with a compatible sample image:

```python
import argparse
import json

parser = argparse.ArgumentParser()
parser.add_argument("--image", required=True)
args = parser.parse_args()

# Replace this example with inference on args.image. Coordinates use original pixels.
print(json.dumps({"predictions": [
    {"label": "scratch", "score": 0.9, "points": [[10, 20], [30, 40]]}
]}))
```

Each prediction has a label, a score from 0 to 1, and points in original image
pixels. `shape_type` defaults to `rectangle` with top-left and bottom-right points.
Use `shape_type: "polygon"` with 3–256 vertices for segmentation. Return
`{"predictions": []}` when nothing is detected. Each script invocation has a
60-second timeout. An adapter can run a model or call your own inference service,
provided it returns the same JSON.

For an adapter that classifies the whole image, select **推論類型 → 整張圖片分類**
and return `{"classification": {"label": "defect", "score": 0.91}}`. Use
`{"classification": null}` when there is no suggestion. The download button
offers a runnable example for the selected task.

## Verification

```powershell
py -m pip install -r requirements-web-test.txt
Set-Location web
npm test
npm run build
npx playwright install chromium
npm run e2e
Set-Location ..
py -m pytest tests/test_annotation_web_service.py tests/test_annotation_model_preview.py tests/test_annotation_thumbnails.py tests/test_react_export_scope.py tests/test_lv_handoff_closeout.py tests/annotation/test_configurable_rest_delivery.py -q
```

The browser E2E suite includes a real local-folder → React → Python service
journey. It uses a temporary nested image folder, creates and edits a rectangle,
preserves existing polygon sidecars during a React rectangle edit, applies and
clears image classification across image navigation, saves review
data including approval and rejection with comments, saves and restores the
configured external tool, and checks COCO, YOLO, Pascal VOC, ImageFolder, and CSV
exports with a 100/0/0 split. The test checks that partial export excludes unfinished
images, and that an explicitly reviewed negative can be included. COCO exports also
check 50/50/0, validation-only 0/100/0, and test-only 0/0/100; each included image
is assigned to exactly one split. After restarting the service, it reads the annotation, cleared classification,
external tool, review decisions and comments back, and verifies that the recent
export history contains all five formats. It also confirms an invalid Windows
output path is reported as a failed attempt without replacing the previous
successful export records. The API is not mocked for this case, and the source
image hash is checked for changes. A second browser journey registers a synthetic iWISC
HTTP service, lists and claims a task, downloads its ZIP, opens the image, saves
annotation sidecars, delivers the configured JSON result, and verifies the
read-only editor. A third browser journey lists and downloads a dataset from a
synthetic remote Service, annotates the downloaded image, and verifies the
annotation after restarting the local service. Python tests also verify the
unconfigured unsupported state.
Build `web/dist` before running the
suite. On Windows the tests start the
service with `py -3.14`; set `ANNOTATION_PYTHON` to another executable when needed.
Set `ANNOTATION_E2E_CHROME` to use an installed Chrome. Set
`ANNOTATION_E2E_YOLO_MODEL` and `ANNOTATION_E2E_YOLO_IMAGE` to opt in to the real
CPU YOLO browser test with a trusted detection checkpoint and a sample image.

## Architecture and project context

- [Workspace architecture](docs/annotation-workspace-architecture.md)
- [React workflow scorecard](docs/react-workflow-scorecard.md)
- [Streamlit-to-React acceptance cases](docs/react-migration-test-cases.md)
- [Historical Streamlit E2E scorecard](docs/annotation-app-e2e-scorecard.md)
- [External tool packaging](external-tools/README.md)
- [Plugin asset manifest](plugin.manifest.yaml)

The existing process modules are reused behind the local service boundary, and
the connector contracts are owned by this repository so it can run independently
of a NativeApp checkout. The React runtime supports local folders, remote Service
dataset downloads, and iWISC task ingestion and result delivery. An isolated
iWISC Label Server instance verified task claim, annotation delivery, and
platform ID readback. Target deployment and desktop release checks are recorded
in the [migration acceptance matrix](docs/react-migration-test-cases.md).
