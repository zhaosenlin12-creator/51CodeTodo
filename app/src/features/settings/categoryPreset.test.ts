import { describe, expect, it } from "vitest";
import {
  CATEGORY_PRESET_MAX_LENGTH,
  CATEGORY_PRESET_MAX_OPTIONS,
  validateCategoryPreset,
} from "./settingsModel";

describe("validateCategoryPreset", () => {
  it("接受合法分类并去掉首尾空格", () => {
    const result = validateCategoryPreset("  设计  ", ["开发"]);
    expect(result).toEqual({ ok: true, value: "设计" });
  });

  it("拒绝空分类", () => {
    const result = validateCategoryPreset("   ", []);
    expect(result.ok).toBe(false);
  });

  it("拒绝超长分类", () => {
    const long = "字".repeat(CATEGORY_PRESET_MAX_LENGTH + 1);
    const result = validateCategoryPreset(long, []);
    expect(result.ok).toBe(false);
  });

  it("忽略大小写去重", () => {
    const result = validateCategoryPreset("abc", ["ABC"]);
    expect(result.ok).toBe(false);
  });

  it("达到上限后拒绝新增", () => {
    const existing = Array.from({ length: CATEGORY_PRESET_MAX_OPTIONS }, (_, i) => `分类${i}`);
    const result = validateCategoryPreset("新分类", existing);
    expect(result.ok).toBe(false);
  });
});
