export function fixtureCli(): string;
export function fixturePi(options: { directory: string; preload?: string; env?: Record<string, string> }): {
  binary: string;
  version: string;
};
