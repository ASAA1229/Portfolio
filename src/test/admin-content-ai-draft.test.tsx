import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "@/routes/admin.content";

vi.mock("@/components/AdminNavigation", () => ({ AdminNavigation: () => null }));

const Page = Route.options.component as () => React.JSX.Element;
const emptyDoc = { draft: null, history: [], publishedVersion: 0 };

type Calls = { url: string; method: string }[];
let calls: Calls;

function stubServer(draftResponse: () => Response | Promise<Response>) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET" });
      if (url.startsWith("/api/admin/ai/draft")) return draftResponse();
      return Response.json({ document: emptyDoc });
    }),
  );
}

function headlineInput() {
  return screen.getByLabelText("Headline") as HTMLInputElement;
}

async function openPage() {
  render(<Page />);
  const button = await screen.findByRole("button", { name: "Suggest with JARVIS: headline" });
  // Let the initial document load settle so it cannot overwrite the suggestion.
  await waitFor(() => expect(calls.some((c) => c.url.startsWith("/api/admin/content"))).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 50));
  return button;
}

beforeEach(() => {
  vi.spyOn(window, "prompt").mockReturnValue("make it warmer");
});
afterEach(() => vi.unstubAllGlobals());

describe("admin content JARVIS drafting", () => {
  it("offers suggestion buttons for headline, summary and story only", async () => {
    stubServer(() => Response.json({}));
    await openPage();
    expect(screen.getByRole("button", { name: "Suggest with JARVIS: summary" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Suggest with JARVIS: story / about" })).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /Suggest with JARVIS: (location|public email)/i }),
    ).toBeNull();
  });

  it("fills the field with the suggestion without saving or publishing", async () => {
    stubServer(() => Response.json({ suggestion: "A warm headline.", applied: false }));
    fireEvent.click(await openPage());
    await waitFor(() => expect(headlineInput().value).toBe("A warm headline."));
    expect(screen.getByTestId("ai-draft-status").textContent).toMatch(/nothing has been saved/);
    expect(calls.filter((c) => c.url.includes("/api/admin/content/"))).toEqual([]);
  });

  it("does nothing when the admin cancels the instruction prompt", async () => {
    stubServer(() => Response.json({ suggestion: "x" }));
    vi.spyOn(window, "prompt").mockReturnValue(null);
    fireEvent.click(await openPage());
    expect(calls.some((c) => c.url.startsWith("/api/admin/ai/draft"))).toBe(false);
  });

  it.each([
    [503, "NOT_YET_AVAILABLE", /not yet available/i],
    [504, "TIMEOUT", /too long/i],
    [502, "UPSTREAM_ERROR", /could not draft/i],
  ])("shows a clear state for %s %s and keeps the text", async (status, code, pattern) => {
    stubServer(() => Response.json({ code }, { status }));
    fireEvent.click(await openPage());
    await waitFor(() => expect(screen.getByTestId("ai-draft-status").textContent).toMatch(pattern));
    expect(headlineInput().value).toBe("");
  });

  it.each([
    ["an upstream error", () => Response.json({ code: "UPSTREAM_ERROR" }, { status: 502 })],
    ["an unavailable gateway", () => Response.json({ code: "NOT_YET_AVAILABLE" }, { status: 503 })],
    [
      "a network failure",
      () => {
        throw new TypeError("offline");
      },
    ],
    ["an empty suggestion", () => Response.json({ suggestion: "   ", applied: false })],
  ])("keeps what the admin already typed after %s", async (_label, respond) => {
    stubServer(respond);
    const button = await openPage();
    fireEvent.change(headlineInput(), { target: { value: "My existing headline" } });
    fireEvent.click(button);
    await waitFor(() =>
      expect(calls.some((c) => c.url.startsWith("/api/admin/ai/draft"))).toBe(true),
    );
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    expect(headlineInput().value).toBe("My existing headline");
    // A failed request never writes anything.
    expect(calls.filter((c) => c.url.includes("/api/admin/content/"))).toEqual([]);
  });

  it("shows a network failure state", async () => {
    stubServer(() => {
      throw new TypeError("offline");
    });
    fireEvent.click(await openPage());
    await waitFor(() =>
      expect(screen.getByTestId("ai-draft-status").textContent).toMatch(/could not reach/i),
    );
  });
});
