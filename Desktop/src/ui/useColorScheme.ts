import { useSyncExternalStore } from "react";

function watchTheme(update: () => void) {
  const observer = new MutationObserver(update);
  observer.observe(document.documentElement, {attributes: true, attributeFilter: ["class"]});
  return () => observer.disconnect();
}

function activeTheme() {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

export function useColorScheme() {
  return useSyncExternalStore(watchTheme, activeTheme);
}
