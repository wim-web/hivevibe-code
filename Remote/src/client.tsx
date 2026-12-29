import { StrictMode, startTransition } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import { StartClient } from "@tanstack/react-start/client";
import { getRouter } from "./router";
import { phone, readAccess, remoteFetch, usingRtc } from "./peer/connection";

// Tailscale delivers server-rendered HTML. The personal Worker can only serve
// public static assets, so load the same route tree entirely on the phone.
async function mountPhone() {
  readAccess();
  Object.assign(window, { __TSS_START_OPTIONS__: { serverFns: { fetch: remoteFetch } } });
  const router = getRouter();
  window.addEventListener("pagehide", () => phone.reset());
  await router.load();
  createRoot(document).render(<RouterProvider router={router} />);
}

if (usingRtc) void mountPhone();
else startTransition(() => { hydrateRoot(document, <StrictMode><StartClient /></StrictMode>); });
