import { describe, expect, it, vi } from "vitest";
import { GithubCLI } from "./cli";
import { githubRef } from "./contract";
import { markdownSections } from "./GithubMarkdown";
import { loadGithubMedia, type GithubMediaFetch } from "./media";
import { markdownWebUrl, resolveMarkdownMedia, supportedGithubMedia } from "./mediaUrl";

const ref = githubRef("pullRequest", "octo/widget", 42);
const head = "a".repeat(40);
const raw = "https://raw.githubusercontent.com/octo/widget/" + head + "/photo.png";
const upload = "https://github.com/user-attachments/assets/one-two";
const cdn = "https://private-user-images.githubusercontent.com/path/asset?jwt=signed-placeholder&y=two";

function cli() {
  const run = vi.fn(async () => ({ stdout: "test-secret" }));
  return { cli: new GithubCLI("/fixtures", {}, run), run };
}

function response(type: string, body = "bytes", status = 200) {
  return new Response(body, { status, headers: { "Content-Type": type } });
}

function authorization(init: RequestInit) {
  return new Headers(init.headers).get("authorization");
}

describe("GitHub Markdown URLs", () => {
  it("maps revision-relative paths and GitHub blob links to raw media", () => {
    const revision = { repository: ref.repository, head };
    expect(resolveMarkdownMedia("photo.png", ref.url, revision)?.href).toBe(raw);
    expect(resolveMarkdownMedia("https://github.com/Octo/Widget/blob/" + head + "/photo.png?raw=true", ref.url)?.href).toBe(raw);
    expect(resolveMarkdownMedia("../photo.png", ref.url, revision)).toBeUndefined();
    expect(resolveMarkdownMedia("//example.com/other.png", ref.url, revision)).toBeUndefined();
    expect(markdownWebUrl("javascript:alert(1)", ref.url)).toBeUndefined();
    expect(supportedGithubMedia(new URL("https://raw.githubusercontent.com.attacker.example/octo/widget/sha/file.png"))).toBe(false);
  });

  it("captures nested disclosures and media while keeping tags inside code fences literal", () => {
    const sections = markdownSections([
      "<details open>", "<summary>Outer</summary>", "Markdown **here**", "<details>", "<summary>Inner</summary>",
      '<img src="photo.png" width="420" alt="A &amp; B" onclick="test()" />',
      "<video controls>", '<source src="/user-attachments/assets/123-test" type="video/mp4">', "</video>",
      "</details>", "```html", "<details>", "```", "</details>",
    ].join("\n"));
    expect(sections).toEqual([{ kind: "disclosure", summary: "Outer", open: true, children: [
      { kind: "markdown", text: "Markdown **here**" },
      { kind: "disclosure", summary: "Inner", open: false, children: [
        { kind: "media", media: "image", src: "photo.png", width: 420, alt: "A & B" },
        { kind: "media", media: "video", src: "/user-attachments/assets/123-test" },
      ] },
      { kind: "markdown", text: "```html\n<details>\n```" },
    ] }]);
  });
});

describe("scoped GitHub media loading", () => {
  it("requests a signed private attachment and only authorizes GitHub endpoints", async () => {
    const context = cli();
    const fetch = vi.fn<GithubMediaFetch>(async (url, init) => {
      expect(init.redirect).toBe("manual");
      expect(init.credentials).toBe("omit");
      if (url.href === upload) return authorization(init) ? response("text/html", "<body>GitHub</body>") : response("text/plain", "Missing", 404);
      if (url.href === "https://api.github.com/markdown") {
        expect(authorization(init)).toBe("Bearer test-secret");
        expect(JSON.parse(String(init.body))).toMatchObject({ context: ref.repository, text: "![](" + upload + ")" });
        return response("text/html", `<img src="https://untrusted.example/injection"><img src="${cdn.replace("&", "&amp;")}">`);
      }
      expect(url.href).toBe(cdn);
      expect(authorization(init)).toBeNull();
      return response("video/mp4", "fake-video");
    });
    const media = await loadGithubMedia(context.cli, fetch, ref, upload, "attachment");
    expect(media?.mimeType).toBe("video/mp4");
    expect(new TextDecoder().decode(media?.bytes)).toBe("fake-video");
    expect(context.run).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("follows a private Git LFS pointer within GitHub's attachment hosts", async () => {
    const context = cli();
    const fetch = vi.fn<GithubMediaFetch>(async (url, init) => {
      if (url.hostname === "raw.githubusercontent.com") {
        if (!authorization(init)) return response("text/plain", "Missing", 404);
        return response("text/plain", "version https://git-lfs.github.com/spec/v1\noid sha256:gone");
      }
      expect(url.href).toBe("https://media.githubusercontent.com/media/octo/widget/" + head + "/photo.png");
      expect(authorization(init)).toBe("Bearer test-secret");
      return response("image/png", "fake-image");
    });
    const media = await loadGithubMedia(context.cli, fetch, ref, raw, "image");
    expect(media?.mimeType).toBe("image/png");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not use credentials on other repositories or follow private network redirects", async () => {
    const context = cli();
    const blocked = vi.fn<GithubMediaFetch>(async (url, init) => {
      expect(url.href).toBe(raw);
      if (authorization(init)) expect(authorization(init)).toBe("Bearer test-secret");
      return new Response("", { status: 302, headers: { Location: "https://localhost/internal" } });
    });
    await expect(loadGithubMedia(context.cli, blocked, ref, raw, "image")).resolves.toBeUndefined();
    expect(blocked).toHaveBeenCalledTimes(2);
    const foreign = vi.fn<GithubMediaFetch>(async (_url, init) => {
      expect(authorization(init)).toBeNull();
      return response("text/plain", "Missing", 404);
    });
    await expect(loadGithubMedia(context.cli, foreign, ref, raw.replace("octo/widget", "other/repo"), "image")).resolves.toBeUndefined();
    await expect(loadGithubMedia(context.cli, foreign, ref, cdn, "image")).resolves.toBeUndefined();
    expect(context.run).toHaveBeenCalledOnce();
  });

  it("rejects oversized images and never loads a page of HTML into the renderer", async () => {
    const context = cli();
    const oversized = vi.fn<GithubMediaFetch>(async () =>
      new Response("large", { headers: { "Content-Type": "image/png", "Content-Length": String(13 * 1024 * 1024) } }));
    await expect(loadGithubMedia(context.cli, oversized, ref, raw, "image")).resolves.toBeUndefined();
    const html = vi.fn<GithubMediaFetch>(async () => response("text/html", "<script>no()</script>"));
    await expect(loadGithubMedia(context.cli, html, ref, raw, "attachment")).resolves.toBeUndefined();
  });
});
