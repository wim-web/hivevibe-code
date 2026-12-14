import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { WorkspaceDisk } from "./disk";
import { markdownImage } from "./markdownImage";

const fake = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: fake.lookup }));
vi.mock("node:http", () => ({ request: fake.request }));
vi.mock("node:https", () => ({ request: fake.request }));

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=", "base64",
);
let path: string;
let disk: WorkspaceDisk;
beforeEach(async () => {
  vi.resetAllMocks();
  path = await mkdtemp(join(tmpdir(), "hvc-markdown-image-"));
  disk = new WorkspaceDisk(path);
});
afterEach(async () => {
  disk.close();
  await rm(path, { force: true, recursive: true });
});

test("the HTTP stream uses a checked address, anonymous headers and no shared agent", async () => {
  fake.lookup.mockResolvedValue([{ address: "192.168.0.5", family: 4 }, { address: "93.184.215.14", family: 4 }]);
  fake.request.mockImplementation((url, options, receive) => {
    expect(url.href).toBe("https://image.example.test/plot.png");
    expect(options).toMatchObject({ family: 4, agent: false, headers: { Accept: "image/*", "Accept-Encoding": "identity" } });
    expect(Object.keys(options.headers).sort()).toEqual(["Accept", "Accept-Encoding"]);
    const connect = vi.fn();
    options.lookup("image.example.test", {}, connect);
    expect(connect).toHaveBeenCalledExactlyOnceWith(null, "93.184.215.14", 4);
    return {
      once: vi.fn(),
      end: () => receive(Object.assign(Readable.from([png]), {
        statusCode: 200, headers: { "content-type": "image/png" },
      })),
    };
  });
  expect(await markdownImage(disk, "https://image.example.test/plot.png#fragment"))
    .toMatchObject({ mimeType: "image/png" });
  expect(fake.lookup).toHaveBeenCalledExactlyOnceWith("image.example.test", { all: true });
  expect(fake.request).toHaveBeenCalledTimes(1);
});

test("a hostname that resolves only to private addresses never starts a request", async () => {
  fake.lookup.mockResolvedValue([{ address: "192.168.0.5", family: 4 }, { address: "fe80::1", family: 6 }]);
  await expect(markdownImage(disk, "https://image.example.test/plot.png")).rejects.toThrow("no public address");
  expect(fake.request).not.toHaveBeenCalled();
});
