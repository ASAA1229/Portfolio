import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AdminNavigation } from "@/components/AdminNavigation";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

/** Regression guards for defects found in the real-browser review (PRT-D08 / PRT-T05). */
describe("admin accessibility regressions", () => {
  it("offers a skip link as the first focusable control, targeting a focusable anchor", () => {
    const { container } = render(<AdminNavigation current="/admin/content" />);
    const first = container.querySelector("a, button") as HTMLAnchorElement;
    expect(first.textContent).toBe("Skip to admin content");
    expect(first.getAttribute("href")).toBe("#admin-content");
    const target = container.querySelector("#admin-content");
    expect(target?.getAttribute("tabindex")).toBe("-1");
    expect(screen.getByRole("navigation", { name: "Admin workspace" })).toBeTruthy();
  });

  it("does not use text colours below 4.5:1 on the dark admin background (white/30, /35, /40)", () => {
    const dir = path.resolve(__dirname, "../routes");
    for (const file of readdirSync(dir).filter((f) => f.startsWith("admin"))) {
      const source = readFileSync(path.join(dir, file), "utf8");
      expect(source, file).not.toMatch(/(?<!border-|bg-|ring-)\btext-white\/(30|35|40)\b/);
      expect(source, file).not.toMatch(/placeholder:text-white\/(30|35|40)\b/);
    }
  });

  it("keeps interactive controls out of form labels (the field name must be only its label)", () => {
    const source = readFileSync(path.resolve(__dirname, "../routes/admin.content.tsx"), "utf8");
    // The JARVIS suggestion button sits beside the label, never inside it, and its accessible name
    // contains its visible text (WCAG 2.5.3 label in name).
    expect(source).toContain("<label htmlFor={fieldId}>{field.label}</label>");
    expect(source).toContain("Suggest with JARVIS: ");
  });
});
