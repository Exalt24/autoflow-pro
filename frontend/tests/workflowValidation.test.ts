import { describe, expect, it } from "vitest";
import { validateStepConfig } from "@/lib/workflowValidation";
import type { WorkflowStep } from "@/lib/api";

const step = (type: string, config: Record<string, unknown>) => ({ id: "s1", type, config }) as unknown as WorkflowStep;

describe("validateStepConfig", () => {
  it("wants a selector for a click", () => {
    expect(validateStepConfig(step("click", {}))?.message).toBe("Selector is required for click step");
    expect(validateStepConfig(step("click", { selector: "#go" }))).toBeNull();
  });

  it("wants a selector and a value for a fill", () => {
    expect(validateStepConfig(step("fill", { value: "a" }))?.message).toBe("Selector is required for fill step");
    expect(validateStepConfig(step("fill", { selector: "#name" }))?.message).toBe("Value is required for fill step");
    expect(validateStepConfig(step("fill", { selector: "#name", value: "a" }))).toBeNull();
  });

  it("refuses an address that is not a URL", () => {
    expect(validateStepConfig(step("navigate", { url: "shop" }))?.message).toBe("Invalid URL format");
    expect(validateStepConfig(step("navigate", { url: "https://example.com" }))).toBeNull();
  });
});
