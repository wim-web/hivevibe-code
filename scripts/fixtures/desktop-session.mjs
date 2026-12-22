export function requireDedicatedDesktop() {
  if (process.env.TNCODE_TEST_DESKTOP !== "dedicated") {
    throw new Error("This test controls macOS windows or input. Use node scripts/verify-headless.mjs on this desktop.");
  }
}
