import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type {
  AssistantCitation,
  MessageId,
  OrchestrationV2ThreadShell,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { create } from "zustand";

import { resolveAssistantCitationRange } from "~/lib/assistantTextSelection";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { environmentThreadShells } from "../../state/threads";

/** A passage of a reply that a side chat was asked about. */
export interface SideChatSource {
  /** Null while the side chat is still being created. */
  readonly threadId: ThreadId | null;
  readonly citation: AssistantCitation;
}

const EMPTY: ReadonlyArray<SideChatSource> = Object.freeze([]);

const sameSources = (a: ReadonlyArray<SideChatSource>, b: ReadonlyArray<SideChatSource>) =>
  a.length === b.length &&
  a.every((source, index) => {
    const other = b[index]!;
    return (
      source.threadId === other.threadId &&
      source.citation.messageId === other.citation.messageId &&
      source.citation.start === other.citation.start &&
      source.citation.end === other.citation.end &&
      source.citation.text === other.citation.text
    );
  });

function selectSideChatSources(
  threadId: ThreadId,
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyArray<SideChatSource> {
  const sources: SideChatSource[] = [];
  for (const thread of threads) {
    const { lineage } = thread;
    if (lineage.sideChat !== true || lineage.parentThreadId !== threadId) continue;
    if (lineage.sideChatSource === undefined) continue;
    sources.push({ threadId: thread.id, citation: lineage.sideChatSource });
  }
  return sources.length === 0 ? EMPTY : sources;
}

const sideChatSourcesAtomFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  let previous = EMPTY;
  return Atom.make((get) => {
    const next = selectSideChatSources(
      ref.threadId,
      get(environmentThreadShells.environmentThreadsAtom(ref.environmentId)),
    );
    if (sameSources(previous, next)) return previous;
    previous = next;
    return next;
  }).pipe(Atom.withLabel(`web-side-chat-sources:${key}`));
});

const EMPTY_ATOM = Atom.make(EMPTY);

/**
 * Side chats still being created, by parent thread key. The highlight shows on the click that
 * asks, not after the fork's round trip; the server's shell takes over once it arrives.
 */
const usePendingSideChatSources = create<{
  readonly byThreadKey: Readonly<Record<string, ReadonlyArray<SideChatSource>>>;
}>(() => ({ byThreadKey: {} }));

export function addPendingSideChatSource(ref: ScopedThreadRef, citation: AssistantCitation) {
  const key = threadKey(ref);
  const source: SideChatSource = { threadId: null, citation };
  usePendingSideChatSources.setState(({ byThreadKey }) => ({
    byThreadKey: { ...byThreadKey, [key]: [...(byThreadKey[key] ?? EMPTY), source] },
  }));
  return () =>
    usePendingSideChatSources.setState(({ byThreadKey }) => {
      const rest = (byThreadKey[key] ?? EMPTY).filter((entry) => entry !== source);
      const next = { ...byThreadKey };
      if (rest.length === 0) delete next[key];
      else next[key] = rest;
      return { byThreadKey: next };
    });
}

/** The side chat sources inside one reply of `threadRef`. */
export function useMessageSideChatSources(
  threadRef: ScopedThreadRef | undefined,
  messageId: MessageId,
): ReadonlyArray<SideChatSource> {
  const key = threadRef === undefined ? null : threadKey(threadRef);
  const stored = useAtomValue(key === null ? EMPTY_ATOM : sideChatSourcesAtomFamily(key));
  const pending = usePendingSideChatSources((state) =>
    key === null ? EMPTY : (state.byThreadKey[key] ?? EMPTY),
  );
  if (stored.length === 0 && pending.length === 0) return EMPTY;
  const inMessage = [...stored, ...pending].filter(
    (source) => source.citation.messageId === messageId,
  );
  return inMessage.length === 0 ? EMPTY : inMessage;
}

/** The side chat open in `threadRef`'s right panel, whose source shows as active. */
export function useActiveSideChatId(threadRef: ScopedThreadRef | undefined): string | null {
  return useRightPanelStore((state) => {
    if (threadRef === undefined) return null;
    const panel = state.byThreadKey[scopedThreadKey(rightPanelHostRef(threadRef))];
    const surface = panel?.isOpen ? panel.activeSurfaceId : null;
    return surface?.startsWith("thread:") ? surface.slice("thread:".length) : null;
  });
}

const HIGHLIGHT = "t3-side-chat-source";
const ACTIVE_HIGHLIGHT = "t3-side-chat-source-active";
/** On the root while any source is painted; the `::highlight` rules match only under it. */
const MARKER = "data-side-chat-sources";
const FORMULA_ATTRIBUTE = "data-side-chat-source";
const MATH_SELECTOR = "[data-markdown-math]";

/** Per window: a popped-out thread paints in its own document's registry. */
const registries = new WeakMap<
  Window,
  { readonly normal: Highlight; readonly active: Highlight; painters: number }
>();

function windowRegistry(view: (Window & typeof globalThis) | null) {
  if (!view) return null;
  const existing = registries.get(view);
  if (existing) return existing;
  if (typeof view.Highlight === "undefined" || !view.CSS?.highlights) return null;
  const registry = { normal: new view.Highlight(), active: new view.Highlight(), painters: 0 };
  // Beneath find matches and citation pulses, which carry their own stronger colours.
  registry.normal.priority = -1;
  registry.active.priority = -1;
  view.CSS.highlights.set(HIGHLIGHT, registry.normal);
  view.CSS.highlights.set(ACTIVE_HIGHLIGHT, registry.active);
  registries.set(view, registry);
  return registry;
}

interface PaintedSource {
  readonly source: SideChatSource;
  readonly ranges: Range[];
  readonly formulas: HTMLElement[];
}

/**
 * Paints `sources` in the reply under `root` and repaints when its DOM changes, as when code
 * highlighting or a formula renders late. Formulas take a whole tint instead of a text highlight,
 * which would paint through their SVG strokes. Returns the clean-up and a hit test for clicks.
 */
export function paintSideChatSources(
  root: HTMLElement,
  sources: ReadonlyArray<SideChatSource>,
  activeThreadId: string | null,
): { dispose: () => void; sourceAt: (event: MouseEvent) => SideChatSource | null } {
  const document = root.ownerDocument;
  const shared = windowRegistry(document.defaultView);
  let painted: PaintedSource[] = [];
  const clear = () => {
    for (const entry of painted) {
      for (const range of entry.ranges) {
        shared?.normal.delete(range);
        shared?.active.delete(range);
      }
      for (const formula of entry.formulas) formula.removeAttribute(FORMULA_ATTRIBUTE);
    }
    painted = [];
  };
  const paint = () => {
    clear();
    const formulaTints = new Map<HTMLElement, boolean>();
    for (const source of sources) {
      const range = resolveAssistantCitationRange(root, source.citation);
      if (!range) continue;
      const active = source.threadId !== null && source.threadId === activeThreadId;
      const entry: PaintedSource = { source, ranges: [], formulas: [] };
      const ancestor = range.commonAncestorContainer;
      const container = ancestor instanceof Element ? ancestor : ancestor.parentElement;
      let rest = range.cloneRange();
      for (const formula of container?.querySelectorAll<HTMLElement>(MATH_SELECTOR) ?? []) {
        if (!range.intersectsNode(formula)) continue;
        rest.setEndBefore(formula);
        if (!rest.collapsed) entry.ranges.push(rest);
        entry.formulas.push(formula);
        formulaTints.set(formula, (formulaTints.get(formula) ?? false) || active);
        rest = range.cloneRange();
        rest.setStartAfter(formula);
      }
      if (!rest.collapsed) entry.ranges.push(rest);
      for (const part of entry.ranges) (active ? shared?.active : shared?.normal)?.add(part);
      painted.push(entry);
    }
    for (const [formula, active] of formulaTints) {
      formula.setAttribute(FORMULA_ATTRIBUTE, active ? "active" : "");
    }
  };

  if (shared) shared.painters += 1;
  document.documentElement.setAttribute(MARKER, "");
  paint();
  // Attribute changes are not observed, so the formula tints do not repaint in a loop.
  const observer = new MutationObserver(paint);
  observer.observe(root, { childList: true, subtree: true, characterData: true });

  return {
    dispose: () => {
      observer.disconnect();
      clear();
      if (shared) shared.painters -= 1;
      if (!shared || shared.painters === 0) document.documentElement.removeAttribute(MARKER);
    },
    sourceAt: (event) => {
      // Overlapping passages open the narrowest one.
      let hit: PaintedSource | null = null;
      for (const entry of painted) {
        const inFormula = entry.formulas.some((formula) =>
          formula.contains(event.target as Node | null),
        );
        const inText =
          inFormula ||
          entry.ranges.some((range) =>
            Array.from(range.getClientRects()).some(
              (rect) =>
                event.clientX >= rect.left &&
                event.clientX <= rect.right &&
                event.clientY >= rect.top &&
                event.clientY <= rect.bottom,
            ),
          );
        if (!inText) continue;
        if (!hit || entry.source.citation.text.length < hit.source.citation.text.length) {
          hit = entry;
        }
      }
      return hit?.source ?? null;
    },
  };
}
