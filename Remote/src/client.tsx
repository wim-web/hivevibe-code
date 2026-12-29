import { StrictMode, startTransition } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import { StartClient } from "@tanstack/react-start/client";
import { getRouter } from "./router";
import { acceptAccessFragment, startAccess } from "./peer/access";
import { phone, remoteFetch, usingRtc } from "./peer/connection";

// Tailscale delivers server-rendered HTML. The personal Worker can only serve
// public static assets, so load the same route tree entirely on the phone.
function mountPhone() {
  startAccess();
  window.addEventListener("hashchange", () => {
    if (!acceptAccessFragment(location.hash)) return;
    phone.reset();
    location.reload();
  });
  Object.assign(window, { __TSS_START_OPTIONS__: { serverFns: { fetch: remoteFetch } } });
  const router = getRouter();
  window.addEventListener("pagehide", () => phone.reset());
  createRoot(document).render(<RouterProvider router={router} />);
}

if (usingRtc) mountPhone();
else startTransition(() => { hydrateRoot(document, <StrictMode><StartClient /></StrictMode>); });
