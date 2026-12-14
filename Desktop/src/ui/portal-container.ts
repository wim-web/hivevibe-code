// Adapted from T3 Code v0.1.16, apps/web/src/components/ui/portal-container.ts (MIT).
import { createContext, use } from "react";

/**
 * Where popups mount. Unset means this document's body. A thread pop-out sets its own window's
 * body, because a popup left in the main window opens on the wrong screen.
 */
export const PortalContainerContext = createContext<HTMLElement | undefined>(undefined);

export const usePortalContainer = () => use(PortalContainerContext);
