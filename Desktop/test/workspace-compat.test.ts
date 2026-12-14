import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { WorkspaceStore } from "../src/workspace/store";

test("an edit keeps the original index as the backup and preserves older settings", () => {
  const root = mkdtempSync(join(tmpdir(), "hvc-compat-"));
  const id = "819D9B8C-81B0-4FEB-8699-59BB363C4013";
  const selected = "069B76AF-EB4A-4720-9E2B-217513ED14AD";
  const file = join(root, "workspace.json");
  const original = JSON.stringify({
    projects: [{ id, path: "/fixture", title: "Legacy", allowEdits: false, selectedConversation: selected,
      conversations: [{ id: selected, title: "Previous thread", archived: false, composerText: "書きかけ" }] }],
    selectedProject: id, model: { provider: "openai", model: "gpt-5-mini", endpoint: "", contextWindow: 8192 },
  }, null, 2);
  writeFileSync(file, original);
  try {
    const store = new WorkspaceStore(root);
    try {
      const data = store.load();
      expect(data.selectedProject).toBe(id);
      store.save(data);
      expect(readFileSync(file, "utf8")).toBe(original);
      data.projects[0]!.conversations[0]!.title = "Renamed";
      store.save(data);
      expect(readFileSync(join(root, "workspace.previous.json"), "utf8")).toBe(original);
    } finally {
      store.close();
    }
    const next = new WorkspaceStore(root);
    try {
      expect(next.load().projects[0]).toMatchObject({
        selectedConversation: selected,
        conversations: [{ id: selected, title: "Renamed", archived: false, composerText: "書きかけ" }],
      });
    } finally {
      next.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
