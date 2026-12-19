import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { InlineSamPanel } from "./InlineSamPanel";

describe("SAM-01 capabilities", () => {
  it.each([
    [true, false, false, "此服務只接受框"],
    [true, true, true, ""],
    [false, false, false, "尚未配置已授權的 SAM 模型"],
  ] as const)("offers only supported prompts (box %s, points %s, seed %s)", (box, points, mask_prompt, reason) => {
    const onStart = vi.fn();
    const onClose = vi.fn();
    render(<InlineSamPanel capabilities={{ box, points, mask_prompt, reasons: reason ? [reason] : [] }}
      target="新增 defect" onStart={onStart} onClose={onClose} />);
    for (const [name, mode, enabled] of [["框提示", "box", box], ["前景點", "fg", points], ["修正既有遮罩", "seed", false]] as const) {
      const button = screen.getByRole("button", { name });
      expect(button).toHaveProperty("disabled", !enabled);
      onStart.mockClear();
      fireEvent.click(button);
      expect(onStart.mock.calls).toEqual(enabled ? [[mode]] : []);
    }
    if (reason) expect(screen.getByText(reason)).toBeVisible();
    if (!box) expect(screen.getByText(/手動畫框/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "關閉 SAM" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("requires a selected saved mask to enable the seed operation", () => {
    const onStart = vi.fn();
    render(<InlineSamPanel capabilities={{ box: true, points: true, mask_prompt: true, reasons: [] }}
      target="取代第 2 個物件" hasMask onStart={onStart} onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "修正既有遮罩" }));
    expect(onStart).toHaveBeenCalledWith("seed");
  });
});
