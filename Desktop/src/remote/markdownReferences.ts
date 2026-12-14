import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";
import { basename } from "node:path";
import { parseFileLinkDestination } from "../files/links";

const imageExtension = /\.(?:avif|bmp|gif|ico|heic|heif|jpeg|jpg|png|tif|tiff|webp|svg)$/i;
const directive = /^\uE200visualize\uE202(.+)\uE201[ \t]*$/u;

function localPath(value: string): string | undefined {
  const path = parseFileLinkDestination(value)?.path;
  return path && !path.startsWith("//") && !/[\\\u0000-\u001f]/u.test(path) ? path : undefined;
}

export function referencedImages(markdown: string): Set<string> {
  const root = fromMarkdown(markdown);
  const paths = new Set<string>();
  const definitions = new Map<string, string>();
  const visit = (node: Nodes, collect: boolean) => {
    switch (node.type) {
      case "definition":
        if (!collect && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
        break;
      default:
        if (collect) {
          const image = node.type === "image" || node.type === "imageReference";
          const url = node.type === "image" || node.type === "link" ? node.url
            : node.type === "imageReference" || node.type === "linkReference" ? definitions.get(node.identifier) : undefined;
          const path = url && localPath(url);
          if (path && (image || imageExtension.test(path))) paths.add(path);
        }
        if ("children" in node) {
          for (const child of node.children) visit(child, collect);
        }
    }
  };
  visit(root, false);
  visit(root, true);
  return paths;
}

export function visualizationReferences(text: string): { line: number; path: string; title: string }[] {
  if (!text.includes("\uE200visualize\uE202")) return [];
  const lines = text.split(/\r\n|\r|\n/);
  return fromMarkdown(text).children.flatMap((node) => {
    if (node.type !== "paragraph" || node.position?.start.column !== 1) return [];
    const line = node.position.start.line - 1;
    const match = directive.exec(lines[line] ?? "")?.[1];
    if (!match) return [];
    try {
      const { path, title }: { path?: unknown; title?: unknown } = JSON.parse(match);
      if (typeof path !== "string" || !path || /[\r\n\0]/.test(path)) return [];
      if (title != null && (typeof title !== "string" || /[\r\n\0]/.test(title))) return [];
      return [{ line, path, title: title || basename(path) }];
    } catch {
      return [];
    }
  });
}
