import { Input } from "../ui/input";
import { Button } from "../ui/button";
import { FieldSelect, SelectItem } from "../ui/FieldSelect";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ChevronLeft, FileText, Folder } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { t } from "../i18n";
import { sqlitePageRows, textPageLines, type FileInvoker, type FileLocation, type FilePreview, type FileRequest, type FileResponse } from "./contract";
import { parseDelimitedTable } from "./delimited";
import { FileFailure, FileIconButton, FileLoading, FilePager, fileErrorMessage, fileSize } from "./fileUi";
import { ImageView } from "./ImageView";
import { parseFileLink } from "./links";

const PdfView = lazy(() => import("./PdfView"));

function useFileResponse(invoke: FileInvoker, request: FileRequest | undefined) {
  const [result, setResult] = useState<{ request: FileRequest; response: FileResponse }>();
  useEffect(() => {
    if (!request) return;
    let active = true;
    void invoke(request).then((response) => {
      if (active) setResult({ request, response });
    }).catch(() => {
      if (active) setResult({ request, response: { kind: "error", code: "failed" } });
    });
    return () => { active = false; };
  }, [invoke, request]);
  return result?.request === request ? result?.response : undefined;
}

export function DataTable({ columns, rows, label }: { columns: string[]; rows: string[][]; label: string }) {
  return <div className="hvc-files-table-scroll" tabIndex={0} aria-label={label}>
    <table className="hvc-files-data-table">
      <thead><tr>{columns.map((column, index) => <th key={index} scope="col">{column}</th>)}</tr></thead>
      <tbody>{rows.map((row, rowIndex) => <tr key={rowIndex}>
        {columns.map((_, column) => <td key={column}>{row[column] ?? ""}</td>)}
      </tr>)}</tbody>
    </table>
  </div>;
}

export function RenderedMarkdown({ text, onOpenFile, onOpenExternalLink }: {
  text: string; onOpenFile(path: string): void; onOpenExternalLink?: (url: string) => void;
}) {
  return <div className="hvc-files-markdown" aria-label={t("Rendered Markdown", "レンダリングしたMarkdown")}>
    <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{
      a: ({ href, children }) => {
        if (!href) return <>{children}</>;
        if (href.startsWith("#")) return <>{children}</>;
        const external = /^https?:\/\/|^mailto:/i.test(href);
        if (external && !onOpenExternalLink) return <>{children}</>;
        if (!external && !parseFileLink(href)) return <>{children}</>;
        return <a href={href} onClick={(event) => {
          event.preventDefault();
          if (external) onOpenExternalLink?.(href);
          else onOpenFile(href);
        }}>{children}</a>;
      },
      img: ({ alt }) => <>{alt}</>,
    }}>{text}</ReactMarkdown>
  </div>;
}

export function DelimitedFileTable({ text, tabSeparated }: { text: string; tabSeparated: boolean }) {
  const table = useMemo(() => parseDelimitedTable(text, tabSeparated), [tabSeparated, text]);
  const [page, setPage] = useState(0);
  if (table.kind === "error") {
    const index = table.row;
    return <FileFailure message={table.issue === "quote"
      ? t(`Unclosed quoted field in row ${index}.`, `${index}行目の引用符が閉じられていません。`)
      : t(`Unexpected characters after a quoted field in row ${index}.`, `${index}行目の引用符で囲まれたフィールドの後に無効な文字があります。`)} />;
  }
  if (!table.rows.length) return <div className="hvc-files-empty">{t("This table has no rows.", "このテーブルには行がありません。")}</div>;
  const rowsPerPage = Math.min(100, Math.floor(4000 / Math.max(1, table.columns)));
  const pages = Math.ceil(table.rows.length / rowsPerPage);
  const current = Math.min(page, pages - 1);
  const begin = current * rowsPerPage;
  const end = Math.min(begin + rowsPerPage, table.rows.length);
  return <div className="hvc-files-media">
    {table.clipped && <div className="hvc-files-notice">{t("Only the first 1,024 columns are shown.", "先頭の1,024列を表示しています。")}</div>}
    {pages > 1 && <FilePager previous={current > 0 ? () => setPage(current - 1) : undefined}
      next={current < pages - 1 ? () => setPage(current + 1) : undefined}>
      {begin + 1}–{end} / {table.rows.length}
    </FilePager>}
    <DataTable columns={Array.from({ length: table.columns }, (_, index) => String(index + 1))}
      rows={table.rows.slice(begin, end)} label={t("Delimited text", "区切りテキスト")} />
  </div>;
}

interface PreviewProps {
  invoke: FileInvoker;
  threadID: string;
  location: FileLocation;
  preview: Exclude<FilePreview, { kind: "text" }>;
  wrap: boolean;
  retry: () => void;
  savePdf: () => void;
}

function LargeTextView({ invoke, threadID, location, revision, size, wrap, retry }: {
  invoke: FileInvoker; threadID: string; location: FileLocation; revision: string; size: number; wrap: boolean; retry: () => void;
}) {
  const [line, setLine] = useState(location.line ?? 1);
  const [lineInput, setLineInput] = useState("");
  const selected = useRef<HTMLSpanElement>(null);
  const request = useMemo(() => ({
    action: "textPage" as const, threadID, path: location.path, revision, line,
  }), [line, location.path, revision, threadID]);
  const result = useFileResponse(invoke, request);
  useEffect(() => { setLine(location.line ?? 1); }, [location]);
  useEffect(() => { selected.current?.scrollIntoView?.({ block: "nearest" }); }, [result]);
  const go = (event: FormEvent) => {
    event.preventDefault();
    const value = Number(lineInput);
    if (Number.isInteger(value) && value > 0 && value <= 2_147_483_647) setLine(value);
  };
  const first = result?.kind === "textPage" ? result.firstLine : line - (line - 1) % textPageLines;
  return <div className="hvc-files-media">
    <div className="hvc-files-notice">{t(`Read-only large file · ${fileSize(size)}`, `読み取り専用の大きなファイル · ${fileSize(size)}`)}</div>
    <form className="hvc-files-controls hvc-files-line-input" onSubmit={go}>
      <Input nativeInput size="sm" className="w-28" type="number" min={1} max={2_147_483_647} required aria-label={t("Line number", "行番号")}
        placeholder={t("Line number", "行番号")} value={lineInput} onChange={(event) => setLineInput(event.target.value)} />
      <Button type="submit" size="sm" variant="outline">{t("Go to Line", "行へ移動")}</Button>
    </form>
    <FilePager previous={first > 1 ? () => setLine(first - textPageLines) : undefined}
      next={result?.kind === "textPage" && result.hasNext ? () => setLine(first + textPageLines) : undefined}
      previousLabel={t("Previous Page", "前のページ")} nextLabel={t("Next Page", "次のページ")}>
      {result?.kind === "textPage" ? `${first}–${first + result.lines.length - 1}` : first}
    </FilePager>
    {result?.kind === "textPage" && <>
      {result.clipped && <div className="hvc-files-notice">{t("Long lines are clipped at 16 KiB.", "長い行は16 KiBで省略されます。")}</div>}
      <pre className="hvc-files-pre" data-wrap={wrap}>{result.lines.map((text, index) => {
        const number = first + index;
        return <span key={number} ref={number === line ? selected : undefined} data-selected={number === line && line !== first}>
          <span className="hvc-files-line-number" aria-hidden>{number}</span>{text || " "}
        </span>;
      })}</pre>
    </>}
    {result?.kind === "error" && <FileFailure message={fileErrorMessage(result.code)} retry={retry} />}
    {!result && <FileLoading />}
  </div>;
}

function SQLiteView({ invoke, threadID, path, preview, retry }: {
  invoke: FileInvoker; threadID: string; path: string; preview: Extract<FilePreview, { kind: "sqlite" }>; retry: () => void;
}) {
  const [selection, setSelection] = useState({ table: 0, page: 0 });
  const table = preview.tables[selection.table];
  const request = useMemo(() => table ? ({
    action: "sqlitePage" as const, threadID, path, revision: preview.revision, ...selection,
  }) : undefined, [table, threadID, path, preview.revision, selection]);
  const result = useFileResponse(invoke, request);
  const begin = selection.page * sqlitePageRows;
  return <div className="hvc-files-media">
    <div className="hvc-files-notice">{t("Read-only SQLite preview", "読み取り専用のSQLiteプレビュー")}</div>
    {table ? <>
      <div className="hvc-files-select-row"><FieldSelect aria-label={t("Table", "テーブル")} value={selection.table}
        onValueChange={picked => setSelection({ table: Number(picked), page: 0 })}>
        {preview.tables.map((item, index) => <SelectItem value={String(index)} key={index}>{item.name} ({t(`${item.rowCount} rows`, `${item.rowCount}行`)})</SelectItem>)}
      </FieldSelect></div>
      <FilePager previous={selection.page > 0 ? () => setSelection({ ...selection, page: selection.page - 1 }) : undefined}
        next={begin + sqlitePageRows < table.rowCount ? () => setSelection({ ...selection, page: selection.page + 1 }) : undefined}
        previousLabel={t("Previous Rows", "前の行")} nextLabel={t("Next Rows", "次の行")}>
        {table.rowCount ? `${begin + 1}–${Math.min(begin + sqlitePageRows, table.rowCount)} / ${table.rowCount}` : t("0 rows", "0行")}
      </FilePager>
      {result?.kind === "sqlitePage" && (result.rows.length
        ? <DataTable columns={result.columns} rows={result.rows} label={t("SQLite rows", "SQLiteの行")} />
        : <div className="hvc-files-empty">{t("This table has no rows.", "このテーブルには行がありません。")}</div>)}
      {result?.kind === "error" && <FileFailure message={fileErrorMessage(result.code)} retry={retry} />}
      {!result && <FileLoading label={t("Loading rows", "行を読み込み中")} />}
    </> : <div className="hvc-files-empty">{t("No tables to preview.", "プレビューできるテーブルがありません。")}</div>}
  </div>;
}

function ArchiveView({ invoke, threadID, path, preview, retry }: {
  invoke: FileInvoker; threadID: string; path: string; preview: Extract<FilePreview, { kind: "archive" }>; retry: () => void;
}) {
  const [folder, setFolder] = useState<string[]>([]);
  const [member, setMember] = useState<number>();
  const request = useMemo(() => member === undefined ? undefined : ({
    action: "archiveEntry" as const, threadID, path, revision: preview.revision, index: member,
  }), [member, path, preview.revision, threadID]);
  const result = useFileResponse(invoke, request);
  const rows = useMemo(() => {
    const folders = new Set<string>();
    const files: { name: string; index: number; size: number }[] = [];
    for (const entry of preview.entries) {
      const parts = entry.path.split("/").filter(Boolean);
      const name = parts[folder.length];
      if (!name || !folder.every((part, index) => parts[index] === part)) continue;
      if (parts.length > folder.length + 1 || entry.kind === "directory") folders.add(name);
      else files.push({ name, index: entry.index, size: entry.size });
    }
    return { folders: [...folders].sort((a, b) => a.localeCompare(b)), files: files.sort((a, b) => a.name.localeCompare(b.name)) };
  }, [folder, preview.entries]);
  const name = member === undefined ? undefined : preview.entries[member]?.path;
  return <div className="hvc-files-media">
    <div className="hvc-files-controls hvc-files-archive-header">
      <FileIconButton label={member === undefined ? t("Parent Folder", "親フォルダー") : t("Back to Archive", "アーカイブに戻る")}
        disabled={!folder.length && member === undefined}
        onClick={() => member === undefined ? setFolder(folder.slice(0, -1)) : setMember(undefined)}>
        <ChevronLeft size={16} />
      </FileIconButton>
      <span>{name ?? (folder.length ? `${folder.join("/")}/` : t("Archive contents", "アーカイブの内容"))}</span>
      <span className="hvc-files-image-size">{t(`${preview.entries.length} entries`, `${preview.entries.length}項目`)}</span>
    </div>
    {member === undefined ? <div className="hvc-files-archive-rows">
      {rows.folders.map((child) => <button key={child} type="button" onClick={() => setFolder([...folder, child])}><Folder size={15} />{child}</button>)}
      {rows.files.map((entry) => <button key={entry.index} type="button" onClick={() => setMember(entry.index)}>
        <FileText size={15} /><span>{entry.name}</span><span className="hvc-files-image-size">{fileSize(entry.size)}</span>
      </button>)}
      {!rows.folders.length && !rows.files.length && <div className="hvc-files-empty">{t("This folder is empty.", "このフォルダーは空です。")}</div>}
    </div> : <>
      {result?.kind === "text" && <>
        {result.clipped && <div className="hvc-files-notice">{t("Preview limited to the first 1 MiB.", "先頭の1 MiBをプレビューしています。")}</div>}
        <pre className="hvc-files-pre" data-wrap="true">{result.text}</pre>
      </>}
      {result?.kind === "image" && <ImageView key={member} media={result} name={name ?? ""} retry={retry} />}
      {result?.kind === "error" && <FileFailure message={fileErrorMessage(result.code)}
        retry={result.code === "unsupportedArchiveEntry" ? undefined : retry} />}
      {!result && <FileLoading />}
    </>}
  </div>;
}

function binaryDump(bytes: Uint8Array): string {
  const lines: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 16) {
    const group = [...bytes.subarray(offset, offset + 16)];
    const hex = group.map((byte) => byte.toString(16).padStart(2, "0")).join(" ");
    const ascii = group.map((byte) => byte >= 32 && byte < 127 ? String.fromCharCode(byte) : ".").join("");
    lines.push(`${offset.toString(16).padStart(8, "0")}  ${hex.padEnd(47)}  ${ascii}`);
  }
  return lines.join("\n");
}

export function PreviewBody({ invoke, threadID, location, preview, retry, wrap, savePdf }: PreviewProps) {
  const name = location.path.split("/").at(-1) ?? location.path;
  switch (preview.kind) {
    case "image": return <ImageView media={preview} name={name} retry={retry} />;
    case "pdf": return <Suspense fallback={<FileLoading />}>
      <PdfView bytes={preview.bytes} positionKey={JSON.stringify([threadID, location.path])} retry={retry} save={savePdf} />
    </Suspense>;
    case "largeText": return <LargeTextView invoke={invoke} threadID={threadID} location={location} revision={preview.revision} size={preview.size} wrap={wrap} retry={retry} />;
    case "sqlite": return <SQLiteView invoke={invoke} threadID={threadID} path={location.path} preview={preview} retry={retry} />;
    case "archive": return <ArchiveView invoke={invoke} threadID={threadID} path={location.path} preview={preview} retry={retry} />;
    case "binary": return <>
      <div className="hvc-files-notice">{t(`Binary file (${fileSize(preview.size)}). Showing ${preview.bytes.length} bytes.`,
        `バイナリファイル（${fileSize(preview.size)}）。${preview.bytes.length}バイトを表示しています。`)}</div>
      <pre className="hvc-files-pre">{binaryDump(preview.bytes)}</pre>
    </>;
  }
}
