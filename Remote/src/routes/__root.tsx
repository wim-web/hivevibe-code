import { HeadContent, Outlet, Scripts, createRootRoute, useRouter } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, type ReactNode } from "react";
import { accessStorageUnavailable, readAccess, rememberMacName, unknownDevice } from "../peer/access";
import { usingRtc } from "../peer/connection";
import { discardUpload, getSession } from "../api";
import styles from "../styles.css?url";
import { attachments } from "../ui/attachments";
import { live } from "../ui/live";
import { Pairing } from "../ui/Pairing";
import { MacConnections } from "../ui/MacConnections";
import { LanguageProvider } from "../ui/text";

export const Route = createRootRoute({
  loader: async () => {
    const access = usingRtc ? readAccess() : undefined;
    const session = await getSession();
    if (access && session.paired && session.macName) rememberMacName(access, session.macName);
    return session;
  },
  staleTime: 30_000,
  head: ({ loaderData }) => ({
    meta: [
      { charSet: "utf-8" },
      // Typing in a 14px field must not zoom the page.
      { name: "viewport", content: "width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover" },
      { name: "color-scheme", content: "dark light" },
      { name: "theme-color", media: "(prefers-color-scheme: dark)", content: "#000000" },
      { name: "theme-color", media: "(prefers-color-scheme: light)", content: "#fcfcfc" },
      { name: "apple-mobile-web-app-capable", content: "yes" },
      { name: "mobile-web-app-capable", content: "yes" },
      { name: "format-detection", content: "telephone=no" },
      { title: loaderData?.appName ?? "HiveVibe Code" },
    ],
    links: [
      { rel: "stylesheet", href: styles },
      { rel: "manifest", href: "/manifest.webmanifest" },
      { rel: "apple-touch-icon", href: "/icon-180.png" },
      { rel: "icon", type: "image/png", href: "/icon-180.png" },
    ],
  }),
  component: Root,
  pendingComponent: usingRtc ? Connecting : undefined,
  errorComponent: Unreachable,
  notFoundComponent: () => <Shell japanese={false}><main className="center"><p className="muted">404</p><a href="/">HiveVibe Code</a></main></Shell>,
});

function Root() {
  const session = Route.useLoaderData();
  const router = useRouter();
  useEffect(() => {
    // Tailscale can refuse streams while the Mac app restarts. Keep the page and its retry loop
    // mounted until the server actually tells us the pairing is gone.
    live.onRefused = () => void getSession().then(current => {
      if (!current.paired) return router.invalidate();
    }).catch(() => {});
    return () => {
      live.onRefused = null;
    };
  }, [router]);
  useEffect(() => {
    if (!session.paired) live.disconnect();
  }, [session.paired]);
  const discard = useServerFn(discardUpload);
  useEffect(() => {
    if (!session.paired) return;
    attachments.discard = (id) => void discard({ data: { id } }).catch(() => {});
    // A reload forgets what was being written; the files it had sent ahead are given back.
    attachments.reclaim();
  }, [discard, session.paired]);
  return (
    <Shell japanese={session.japanese}>
      <LanguageProvider value={session.japanese}>
        {session.paired ? <Outlet /> : <Pairing appName={session.appName} />}
      </LanguageProvider>
    </Shell>
  );
}

function Shell({ japanese, children }: { japanese: boolean; children: ReactNode }) {
  useEffect(() => {
    // The keyboard covers the bottom of the page without resizing it: the screen is sized to what stays visible.
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    const fit = () => {
      const { height, scale, offsetTop } = viewport;
      // Allow for browser toolbar changes when estimating whether the keyboard is open.
      const keyboardOpen = scale === 1 && root.clientHeight - height > 120;
      root.style.setProperty("--app-height", `${height}px`);
      root.toggleAttribute("data-keyboard-open", keyboardOpen);
      if (offsetTop > 0) window.scrollTo(0, 0);
    };
    fit();
    viewport.addEventListener("resize", fit);
    viewport.addEventListener("scroll", fit);
    return () => {
      viewport.removeEventListener("resize", fit);
      viewport.removeEventListener("scroll", fit);
      root.removeAttribute("data-keyboard-open");
    };
  }, []);
  return (
    <html lang={japanese ? "ja" : "en"}>
      <head><HeadContent /></head>
      <body>{children}{!usingRtc && <Scripts />}</body>
    </html>
  );
}

function Unreachable() {
  const router = useRouter();
  useEffect(() => {
    if (!usingRtc || !readAccess()) return;
    const retry = () => { if (document.visibilityState === "visible") void router.invalidate(); };
    const timer = setInterval(retry, 10_000);
    window.addEventListener("online", retry);
    return () => { clearInterval(timer); window.removeEventListener("online", retry); };
  }, [router]);
  return <ConnectionScreen retry={() => void router.invalidate()} />;
}

function Connecting() {
  return <ConnectionScreen />;
}

function ConnectionScreen({ retry }: { retry?: () => void }) {
  const japanese = typeof navigator !== "undefined" && navigator.language.startsWith("ja");
  const access = usingRtc ? readAccess() : undefined;
  const t = (english: string, translated: string) => japanese ? translated : english;
  const heading = usingRtc && accessStorageUnavailable
    ? t("Site storage is unavailable", "サイトのストレージを使用できません")
    : !retry ? t("Connecting to your Mac…", "Mac に接続中…")
    : !usingRtc || access ? t("Can’t reach your Mac.", "Mac に接続できません。")
    : unknownDevice() ? t("This Mac isn’t paired.", "この Mac はペアリングされていません。")
    : t("Connect to a Mac", "接続する Mac を選択");
  return (
    <Shell japanese={japanese}>
      <LanguageProvider value={japanese}>
        <main className="center">
          <h1>{heading}</h1>
          {usingRtc && accessStorageUnavailable ? <p className="muted">
            {t("Allow this site to store its pairings, then reload the page.", "このサイトのストレージを許可してから、ページを再読み込みしてください。")}
          </p> : usingRtc ? <>
            {retry && access && <p className="muted">{t("Check that your Mac is awake.", "Mac が起動中か確認してください。")}</p>}
            <MacConnections unreachable={Boolean(retry)} showPairingLink={!access} />
          </> : <p className="muted">
            {japanese ? "Mac で HiveVibe Code が開いていること、両方のデバイスで Tailscale が接続されていることを確かめてください。"
              : "Check that HiveVibe Code is open on your Mac and that Tailscale is connected on both devices."}
          </p>}
          {retry && (!usingRtc || access) &&
            <button type="button" className="primary" onClick={retry}>{japanese ? "再試行" : "Try again"}</button>}
        </main>
      </LanguageProvider>
    </Shell>
  );
}
