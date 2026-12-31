import { create } from "zustand";
import { persist } from "zustand/middleware";

export type LayoutMode = "sidebar" | "tabs";

export interface SessionTabItem {
  readonly id: string;
  readonly kind: "captain" | "thread" | "draft";
  readonly title: string;
  readonly path: string;
  readonly captainId?: string | undefined;
  readonly environmentId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly draftId?: string | undefined;
  readonly pinned?: boolean | undefined;
}

interface SessionTabsState {
  layoutMode: LayoutMode;
  // Keep the classic collapse shortcut until the user first chooses Tabs.
  hasUsedTabs: boolean;
  tabs: readonly SessionTabItem[];
  closedTabs: readonly SessionTabItem[];
  setLayoutMode(mode: LayoutMode): void;
  ensureTab(tab: SessionTabItem): void;
  closeTab(id: string): SessionTabItem | null;
  reopenClosedTab(): SessionTabItem | null;
  reorderTabs(orderedIds: readonly string[]): void;
  togglePinTab(id: string): void;
  renameOrSyncTabTitle(id: string, title: string): void;
}

function matches(a: SessionTabItem, b: SessionTabItem) {
  return (
    a.id === b.id ||
    (!!a.captainId && a.captainId === b.captainId) ||
    (!!a.threadId && a.threadId === b.threadId && a.environmentId === b.environmentId) ||
    (!!a.draftId && a.draftId === b.draftId)
  );
}

function pinnedFirst(tabs: readonly SessionTabItem[]) {
  return [...tabs.filter((tab) => tab.pinned), ...tabs.filter((tab) => !tab.pinned)];
}

export const useSessionTabsStore = create<SessionTabsState>()(
  persist(
    (set, get) => ({
      layoutMode: "sidebar",
      hasUsedTabs: false,
      tabs: [],
      closedTabs: [],
      setLayoutMode: (layoutMode) =>
        set({ layoutMode, hasUsedTabs: layoutMode === "tabs" || get().hasUsedTabs }),
      ensureTab: (tab) => {
        const { tabs, closedTabs } = get();
        const index = tabs.findIndex((item) => matches(item, tab));
        const previous = tabs[index];
        const next = previous ? { ...tab, pinned: previous.pinned } : tab;
        const updated = previous
          ? tabs.flatMap((item, i) => (i === index ? [next] : matches(item, tab) ? [] : [item]))
          : [...tabs, next];
        set({
          tabs: pinnedFirst(updated),
          closedTabs: closedTabs.filter((item) => !matches(item, tab)),
        });
      },
      closeTab: (id) => {
        const { tabs, closedTabs } = get();
        const index = tabs.findIndex((item) => item.id === id);
        const removed = tabs[index];
        if (!removed) return null;
        const remaining = tabs.filter((item) => item.id !== id);
        set({ tabs: remaining, closedTabs: [...closedTabs, removed].slice(-20) });
        return remaining[index] ?? remaining[index - 1] ?? null;
      },
      reopenClosedTab: () => {
        const tab = get().closedTabs.at(-1);
        if (!tab) return null;
        get().ensureTab(tab);
        return tab;
      },
      reorderTabs: (ids) => {
        const remaining = new Map(get().tabs.map((item) => [item.id, item]));
        const ordered: SessionTabItem[] = [];
        for (const id of ids) {
          const item = remaining.get(id);
          if (item) ordered.push(item);
          remaining.delete(id);
        }
        set({ tabs: pinnedFirst([...ordered, ...remaining.values()]) });
      },
      togglePinTab: (id) =>
        set(({ tabs }) => ({
          tabs: pinnedFirst(
            tabs.map((item) => (item.id === id ? { ...item, pinned: !item.pinned } : item)),
          ),
        })),
      renameOrSyncTabTitle: (id, title) =>
        set(({ tabs }) => ({
          tabs: tabs.map((item) => (item.id === id ? { ...item, title } : item)),
        })),
    }),
    { name: "t3code:layout-tabs:v1" },
  ),
);
