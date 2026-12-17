import { z } from "zod";
import { notificationKinds } from "../../../Remote/src/shared/protocol";

// A paired browser can supply arbitrary JSON. Only allow the Web Push services we support.
const origins = new Set(["https://web.push.apple.com", "https://fcm.googleapis.com", "https://updates.push.services.mozilla.com"]);
export const pushSubscription = z.strictObject({
  endpoint: z.string().max(4096).refine(value => {
    const url = URL.parse(value);
    return url && origins.has(url.origin) && url.protocol === "https:" && !url.username && !url.password &&
      !url.hash && url.pathname.length > 1 && url.href === value;
  }),
  keys: z.strictObject({
    p256dh: z.string().regex(/^B[A-Za-z0-9_-]{86}$/),
    auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  }),
});

export type BrowserSubscription = z.infer<typeof pushSubscription>;

export const pushKinds = z.array(z.enum(notificationKinds)).max(notificationKinds.length)
  .refine(kinds => new Set(kinds).size === kinds.length);

export const pushUpdate = z.object({
  subscription: pushSubscription.nullish(), kinds: pushKinds.optional(), thisDeviceOnly: z.boolean().optional(),
});
