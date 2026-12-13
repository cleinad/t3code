import { createContext } from "react";

/**
 * The panel tab strip's spot for the active tab's own buttons, so a side chat needs no header
 * row of its own.
 */
export const RightPanelTabActionsSlot = createContext<HTMLElement | null>(null);
