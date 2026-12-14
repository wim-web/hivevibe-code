// The desktop document is granted no clipboard permission (see allowLocalFonts in main/origin.ts),
// so navigator.clipboard rejects there. Copying goes through the main process instead.
export async function writeClipboard(text: string) {
  if (window.hvc?.workspace) await window.hvc.workspace({ action: "copy", text });
  else await navigator.clipboard.writeText(text);
}
