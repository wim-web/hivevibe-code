import { describe, expect, it } from "vitest";
import { resolveBrowserAddress, searchTemplateIssue, webURL } from "./address";
import { browserRequest } from "./contract";
import { floatingControl, floatingDocument } from "./floating";

describe("browser addresses", () => {
  it.each([
    ["localhost:5173", "http://localhost:5173/"],
    ["127.0.0.2:443/path", "http://127.0.0.2:443/path"],
    ["127.example:1234", "https://127.example:1234/"],
    ["[::1]:3000", "http://[::1]:3000/"],
    ["0.0.0.0:3000", "http://0.0.0.0:3000/"],
    ["devbox:8080", "https://devbox:8080/"],
    ["192.168.1.5:3000", "https://192.168.1.5:3000/"],
    ["fixture.example/https://next.example", "https://fixture.example/https://next.example"],
    [" https://fixture.example/a b ", "https://fixture.example/a%20b"],
    ["weather", "https://duckduckgo.com/?q=weather"],
    ["note: café & #/?+%", "https://duckduckgo.com/?q=note%3A%20caf%C3%A9%20%26%20%23%2F%3F%2B%25"],
  ])("resolves %s", (input, output) => {
    expect(resolveBrowserAddress(input)).toBe(output);
  });

  it.each([
    "file:///tmp/page", "mailto:a@example.test", "tel:5551234", "test+app://open",
    "javascript:alert('hello')", "chrome://settings", "data:text/html,hello", "https://@example.test/",
    "https://user:pass@example.test/", "https:///example.test/", "http://localhost:0", "http://localhost:65536",
    "https://example.test\\@localhost", "http://local\nthost/", " ",
  ])("rejects %s", input => {
    expect(resolveBrowserAddress(input)).toBeUndefined();
    expect(webURL(input)).toBeUndefined();
  });

  it("escapes custom search terms and falls back while a template is unfinished", () => {
    expect(resolveBrowserAddress("fixture & terms", { engine: "Google", customURL: "" }))
      .toBe("https://www.google.com/search?q=fixture%20%26%20terms");
    expect(resolveBrowserAddress("café & hello", { engine: "Custom", customURL: " http://localhost:5173/%s?q=%s " }))
      .toBe("http://localhost:5173/caf%C3%A9%20%26%20hello?q=caf%C3%A9%20%26%20hello");
    for (const input of ["https://%s.example/", "https://example.test/search?q=", "file:///%s"]) {
      expect(searchTemplateIssue(input)).toBe("incomplete");
      expect(resolveBrowserAddress("fixture", { engine: "Custom", customURL: input })).toBe("https://duckduckgo.com/?q=fixture");
    }
    expect(searchTemplateIssue("https://%s@example.test/")).toBe("credentials");
    expect(searchTemplateIssue("x".repeat(2049))).toBe("tooLong");
  });
});

describe("browser boundaries", () => {
  it("parses strict thread commands, rejects forged fields and constrains bounds", () => {
    expect(browserRequest.safeParse({ type: "openServer", threadID: "thread", serverID: "2:80", external: false }).success).toBe(true);
    expect(browserRequest.safeParse({ type: "openServer", threadID: "thread", serverID: "2:80", external: false, address: "http://one.test" }).success).toBe(false);
    expect(browserRequest.safeParse({ type: "stopServer", threadID: "thread", pid: 2 }).success).toBe(false);
    expect(browserRequest.safeParse({ type: "bounds", threadID: "thread", tabID: "id", surface: "panel", bounds: { x: 0, y: 0, width: -1, height: 5 } }).success).toBe(false);
  });

  it("escapes the floating page and accepts only its fixed control URL", () => {
    const injection = '"><script>alert(1)</script>';
    const html = decodeURIComponent(floatingDocument({
      id: "id", profile: "standard", surface: "floating", address: injection, title: injection,
      canGoBack: false, canGoForward: false, loading: false, zoom: 100,
    }));
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(floatingControl("https://hvc.invalid/action?value=dock")).toEqual({ type: "action", action: "dock" });
    expect(floatingControl("https://hvc.invalid/find?value=a&direction=previous")).toEqual({ type: "find", query: "a", direction: "previous" });
    expect(floatingControl("https://hvc.invalid.example.test/action?value=dock")).toBeUndefined();
    expect(floatingControl("https://name@hvc.invalid/action?value=dock")).toBeUndefined();
    expect(floatingControl("https://hvc.invalid/action?value=execute")).toBeUndefined();
  });
});
