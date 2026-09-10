import Foundation

struct SwitcherState: Equatable {
    static let defaultMaximumTabs = 5

    private(set) var tabs: [TabSummary] = []
    private(set) var activeTabId: Int?
    private(set) var selectedIndex: Int?
    private(set) var isSwitching = false
    private(set) var maximumTabs: Int

    init(maximumTabs: Int = Self.defaultMaximumTabs) {
        self.maximumTabs = maximumTabs
    }

    var selectedTab: TabSummary? {
        guard let selectedIndex, tabs.indices.contains(selectedIndex) else {
            return nil
        }
        return tabs[selectedIndex]
    }

    mutating func update(_ snapshot: TabsSnapshot) {
        guard !isSwitching else {
            return
        }

        let selectedTabId = selectedTab?.id
        tabs = Array(snapshot.tabs.prefix(maximumTabs))
        activeTabId = snapshot.activeTabId

        if isSwitching,
           let selectedTabId,
           let retainedIndex = tabs.firstIndex(where: { $0.id == selectedTabId }) {
            selectedIndex = retainedIndex
        } else {
            selectedIndex = initialSelectionIndex()
        }
    }

    mutating func begin() -> Bool {
        guard tabs.contains(where: { $0.id != activeTabId }) else {
            return false
        }

        isSwitching = true
        selectedIndex = initialSelectionIndex()
        return selectedIndex != nil
    }

    mutating func setMaximumTabs(
        _ maximumTabs: Int,
        snapshot: TabsSnapshot?
    ) {
        self.maximumTabs = maximumTabs
        if let snapshot {
            update(snapshot)
        } else if tabs.count > maximumTabs {
            tabs = Array(tabs.prefix(maximumTabs))
            selectedIndex = initialSelectionIndex()
        }
    }

    mutating func move(by offset: Int) {
        guard isSwitching, !tabs.isEmpty else {
            return
        }

        let currentIndex = selectedIndex ?? 0
        selectedIndex = (currentIndex + offset + tabs.count) % tabs.count
    }

    @discardableResult
    mutating func select(tabId: Int) -> Bool {
        guard isSwitching,
              let index = tabs.firstIndex(where: { $0.id == tabId }),
              selectedIndex != index else {
            return false
        }

        selectedIndex = index
        return true
    }

    mutating func finish() -> Int? {
        guard isSwitching else {
            return nil
        }

        isSwitching = false
        let selectedTabId = selectedTab?.id
        selectedIndex = initialSelectionIndex()
        return selectedTabId
    }

    private func initialSelectionIndex() -> Int? {
        tabs.firstIndex(where: { $0.id != activeTabId })
    }
}
