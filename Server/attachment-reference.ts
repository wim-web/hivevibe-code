export const maxStoredFileBytes = 2 * 1024 ** 3;
export const attachmentKeyPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?:\.[a-z0-9]{1,16})?$/i;

export interface StoredFile {
  key: string;
  sizeBytes: number;
}
