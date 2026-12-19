import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

export default async function setup() {
  if (process.env.ANNOTATION_E2E_WEB_DIST) return;

  const outDir = await mkdtemp(join(tmpdir(), "annotation-workflow-e2e-"));
  const removeBuild = () => rm(outDir, { recursive: true, force: true });

  try {
    await build({ root: fileURLToPath(new URL("../", import.meta.url)), mode: "full-workflow", build: { outDir } });
  } catch (error) {
    await removeBuild();
    throw error;
  }

  process.env.ANNOTATION_E2E_WEB_DIST = outDir;
  process.env.ANNOTATION_E2E_FULL_WORKFLOW_DIST = outDir;
  return removeBuild;
}
