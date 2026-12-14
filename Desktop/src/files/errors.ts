import type { FileErrorCode } from "./contract";

export class FileError extends Error {
  constructor(readonly code: FileErrorCode) {
    super(code);
  }
}

export function fileErrorCode(error: unknown): FileErrorCode {
  if (error instanceof FileError) return error.code;
  if (typeof error === "object" && error !== null && "code" in error) {
    switch (error.code) {
      case "ENOENT": return "missing";
      case "ELOOP": case "ENOTDIR": case "EISDIR": case "ENAMETOOLONG": return "unsupportedPath";
      case "EACCES": case "EPERM": case "EROFS": return "readOnly";
    }
  }
  return "failed";
}
