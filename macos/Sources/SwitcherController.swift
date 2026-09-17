import AppKit
import Foundation

final class SwitcherController {
    static let overlayDelay: TimeInterval = 0.18

    private(set) var state: SwitcherState
    private let panel: SwitcherPanel
    private let activate: (Int, Int?) -> Void
    private var overlayWorkItem: DispatchWorkItem?
    private var latestSnapshot: TabsSnapshot?
    private var pendingPreviews: [Int: TabPreviewImage] = [:]
    private var pendingFavicons: [Int: TabFaviconImage] = [:]
    private var pendingMaximumTabs: Int?

    init(
        panel: SwitcherPanel,
        maximumTabs: Int,
        activate: @escaping (Int, Int?) -> Void
    ) {
        self.panel = panel
        state = SwitcherState(maximumTabs: maximumTabs)
        self.activate = activate
        panel.onHoverTab = { [weak self] tabId in
            self?.hover(tabId: tabId)
        }
        panel.onActivateTab = { [weak self] tabId in
            self?.activateClickedTab(tabId)
        }
    }

    func update(snapshot: TabsSnapshot) {
        latestSnapshot = snapshot
        guard !state.isSwitching else {
            return
        }
        state.update(snapshot)
        panel.update(state: state)
    }

    func update(preview: TabPreviewImage) {
        guard !state.isSwitching else {
            pendingPreviews[preview.tabId] = preview
            return
        }
        panel.update(preview: preview)
    }

    func update(favicon: TabFaviconImage) {
        guard !state.isSwitching else {
            pendingFavicons[favicon.tabId] = favicon
            return
        }
        panel.update(favicon: favicon)
    }

    func setMaximumTabs(_ maximumTabs: Int) {
        guard !state.isSwitching else {
            pendingMaximumTabs = maximumTabs
            return
        }
        state.setMaximumTabs(maximumTabs, snapshot: latestSnapshot)
        panel.updateLayout(state: state)
    }

    func beginSwitch() -> Bool {
        guard state.begin() else {
            return false
        }

        let workItem = DispatchWorkItem { [weak self] in
            guard let self, self.state.isSwitching else {
                return
            }
            self.panel.show(state: self.state)
        }
        overlayWorkItem = workItem
        DispatchQueue.main.asyncAfter(
            deadline: .now() + Self.overlayDelay,
            execute: workItem
        )
        return true
    }

    func move(by offset: Int) {
        guard state.isSwitching else {
            return
        }

        state.move(by: offset)
        overlayWorkItem?.cancel()
        if panel.isVisible {
            panel.update(state: state)
        } else {
            panel.show(state: state)
        }
    }

    private func hover(tabId: Int) {
        guard state.select(tabId: tabId) else {
            return
        }
        panel.update(state: state)
    }

    private func activateClickedTab(_ tabId: Int) {
        guard state.isSwitching else {
            return
        }

        overlayWorkItem?.cancel()
        overlayWorkItem = nil
        panel.orderOut(nil)
        _ = state.finish()
        applyPendingVisualUpdates()
        activate(tabId, windowId(for: tabId))
    }

    func finishSwitch() {
        overlayWorkItem?.cancel()
        overlayWorkItem = nil
        panel.orderOut(nil)

        if let tabId = state.finish() {
            applyPendingVisualUpdates()
            activate(tabId, windowId(for: tabId))
        }
    }

    /// The window that owns a tab, from the latest snapshot. The extension
    /// falls back to its own lookup when this is nil, so a missing snapshot
    /// only costs a little latency.
    private func windowId(for tabId: Int) -> Int? {
        latestSnapshot?.tabs.first(where: { $0.id == tabId })?.windowId
    }

    func cancelSwitch() {
        overlayWorkItem?.cancel()
        overlayWorkItem = nil
        panel.orderOut(nil)
        _ = state.finish()
        applyPendingVisualUpdates()
    }

    private func applyPendingVisualUpdates() {
        if let maximumTabs = pendingMaximumTabs {
            state.setMaximumTabs(maximumTabs, snapshot: latestSnapshot)
            pendingMaximumTabs = nil
        } else if let latestSnapshot {
            state.update(latestSnapshot)
        }

        for preview in pendingPreviews.values {
            panel.update(preview: preview)
        }
        pendingPreviews.removeAll()
        for favicon in pendingFavicons.values {
            panel.update(favicon: favicon)
        }
        pendingFavicons.removeAll()
    }
}
