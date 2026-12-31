import { beforeEach, describe, expect, it } from "vite-plus/test";
import { useSessionTabsStore as store, type SessionTabItem } from "./sessionTabsStore";

const state = store.getState;
const thread = (threadId: string, environmentId = "local"): SessionTabItem => ({
  id: `thread:${environmentId}:${threadId}`,
  threadId,
  environmentId,
  kind: "thread",
  title: threadId,
  path: `/${environmentId}/${threadId}`,
});
const a = thread("a"),
  b = thread("b"),
  c = thread("c");
const ids = () => state().tabs.map((item) => item.id);
beforeEach(() => store.setState(store.getInitialState(), true));

describe("session tabs", () => {
  it("defaults to the sidebar and preserves sessions across mode changes", () => {
    expect(state().layoutMode).toBe("sidebar");
    expect(state().hasUsedTabs).toBe(false);
    state().setLayoutMode("tabs");
    expect(state().layoutMode).toBe("tabs");
    state().ensureTab(a);
    state().setLayoutMode("sidebar");
    expect(state().hasUsedTabs).toBe(true);
    expect(state().layoutMode).toBe("sidebar");
    expect(state().tabs).toEqual([a]);
  });
  it("updates a scoped thread without conflating machines", () => {
    [a, b, thread("a", "remote")].forEach(state().ensureTab);
    state().ensureTab({ ...a, title: "Updated", path: "/updated" });
    expect(state().tabs).toEqual([
      { ...a, title: "Updated", path: "/updated" },
      b,
      thread("a", "remote"),
    ]);
    state().renameOrSyncTabTitle(b.id, "Renamed");
    expect(state().tabs[1]?.title).toBe("Renamed");
  });
  it("promotes a draft in place and follows a Captain across coordinators", () => {
    const draft = {
      id: "draft:d",
      kind: "draft",
      draftId: "d",
      title: "Draft",
      path: "/draft/d",
    } as const;
    [a, draft, c].forEach(state().ensureTab);
    state().ensureTab({ ...b, draftId: "d" });
    expect(ids()).toEqual([a.id, b.id, c.id]);
    const captain = { ...b, kind: "captain", id: "captain:k", captainId: "k" } as const;
    state().ensureTab(captain);
    state().togglePinTab(captain.id);
    state().ensureTab({ ...captain, threadId: "new", path: "/local/new", title: "Captain" });
    expect(ids()).toEqual([captain.id, a.id, c.id]);
    expect(state().tabs[0]).toMatchObject({ pinned: true, title: "Captain", path: "/local/new" });
  });
  it("selects the right then left neighbor and reopens in reverse order", () => {
    [a, b, c].forEach(state().ensureTab);
    expect(state().closeTab(b.id)).toEqual(c);
    expect(state().closeTab(c.id)).toEqual(a);
    expect(state().closeTab("missing")).toBeNull();
    expect(state().reopenClosedTab()).toEqual(c);
    expect(state().reopenClosedTab()).toEqual(b);
    expect(state().reopenClosedTab()).toBeNull();
    expect(ids()).toEqual([a.id, c.id, b.id]);
  });
  it("caps history at 20 and removes manually reopened sessions", () => {
    for (let i = 0; i < 22; i++) {
      const item = thread(String(i));
      state().ensureTab(item);
      expect(state().closeTab(item.id)).toBeNull();
    }
    expect(state().closedTabs).toHaveLength(20);
    expect(state().closedTabs[0]).toEqual(thread("2"));
    state().ensureTab(thread("21"));
    expect(state().reopenClosedTab()).toEqual(thread("20"));
  });
  it("keeps pinned tabs first through reorders and explicit close", () => {
    [a, b, c].forEach(state().ensureTab);
    state().togglePinTab(c.id);
    expect(ids()).toEqual([c.id, a.id, b.id]);
    state().reorderTabs([b.id, b.id, "missing", c.id]);
    expect(ids()).toEqual([c.id, b.id, a.id]);
    state().closeTab(c.id);
    state().reopenClosedTab();
    expect(ids()).toEqual([c.id, b.id, a.id]);
    state().togglePinTab(c.id);
    state().reorderTabs([a.id, b.id, c.id]);
    expect(ids()).toEqual([a.id, b.id, c.id]);
  });
});
