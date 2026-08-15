import type { TabsSnapshot } from "./protocol.js";

export type NavigationAction =
  | "previous"
  | "next"
  | "activate"
  | "quit"
  | null;

export function actionForKey(
  keyName: string | undefined,
  text: string | undefined,
  control: boolean
): NavigationAction {
  if ((control && keyName === "c") || keyName === "q") {
    return "quit";
  }
  if (keyName === "up" || keyName === "k") {
    return "previous";
  }
  if (keyName === "down" || keyName === "j") {
    return "next";
  }
  if (keyName === "right" || keyName === "space" || text === " ") {
    return "activate";
  }
  return null;
}

export function initialSelection(snapshot: TabsSnapshot): number {
  if (snapshot.tabs.length === 0) {
    return -1;
  }

  const previousTab = snapshot.tabs.findIndex(
    (tab) => tab.id !== snapshot.activeTabId
  );
  return previousTab === -1 ? 0 : previousTab;
}

export function movedSelection(
  selectedIndex: number,
  offset: number,
  tabCount: number
): number {
  if (tabCount === 0) {
    return -1;
  }

  return (selectedIndex + offset + tabCount) % tabCount;
}
