import AppKit
import SwiftUI

final class SwitcherPanel: NSPanel {
    private let model = SwitcherPanelModel()
    private lazy var hostingView = NSHostingView(
        rootView: SwitcherView(model: model)
    )

    init() {
        super.init(
            contentRect: .zero,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )

        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        level = .popUpMenu
        collectionBehavior = [
            .canJoinAllSpaces,
            .fullScreenAuxiliary,
            .transient
        ]
        hidesOnDeactivate = false
        isMovable = false
        acceptsMouseMovedEvents = true
        contentView = hostingView
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    override func orderOut(_ sender: Any?) {
        model.resetPointer()
        NSCursor.arrow.set()
        super.orderOut(sender)
    }

    var onHoverTab: ((Int) -> Void)? {
        get { model.onHoverTab }
        set { model.onHoverTab = newValue }
    }

    var onActivateTab: ((Int) -> Void)? {
        get { model.onActivateTab }
        set { model.onActivateTab = newValue }
    }

    func show(state: SwitcherState) {
        updateLayout(state: state)
        model.armHover(at: NSEvent.mouseLocation)
        orderFrontRegardless()
    }

    func updateLayout(state: SwitcherState) {
        let screen = currentScreen()
        guard let screen else {
            return
        }

        let availableWidth = screen.visibleFrame.width - 48
        let layout = SwitcherLayout.calculate(
            tabCount: state.tabs.count,
            availableWidth: availableWidth
        )
        let size = NSSize(
            width: layout.width,
            height: layout.height
        )
        model.update(state: state, layout: layout)
        setContentSize(size)
        setFrameOrigin(
            NSPoint(
                x: screen.visibleFrame.midX - size.width / 2,
                y: screen.visibleFrame.midY - size.height / 2
            )
        )
    }

    func update(state: SwitcherState) {
        guard isVisible else {
            return
        }
        model.update(state: state)
    }

    func update(preview: TabPreviewImage) {
        model.update(preview: preview, notify: isVisible)
    }

    func update(favicon: TabFaviconImage) {
        model.update(favicon: favicon, notify: isVisible)
    }

    private func currentScreen() -> NSScreen? {
        NSScreen.screens.first {
            $0.frame.contains(NSEvent.mouseLocation)
        } ?? NSScreen.main
    }
}

private final class SwitcherPanelModel: ObservableObject {
    @Published var state = SwitcherState()
    @Published var layout = SwitcherLayout.calculate(
        tabCount: 0,
        availableWidth: 0
    )
    private let previewStore = PreviewImageStore()
    private let faviconStore = FaviconImageStore()
    private var hoveredTabId: Int?
    private var hoverGate = PointerHoverGate()
    var onHoverTab: ((Int) -> Void)?
    var onActivateTab: ((Int) -> Void)?

    func update(state: SwitcherState, layout: SwitcherLayout) {
        self.layout = layout
        update(state: state)
    }

    func update(state: SwitcherState) {
        guard self.state != state else {
            return
        }
        self.state = state
        previewStore.update(state: state)
        faviconStore.update(state: state)
    }

    func update(preview: TabPreviewImage, notify: Bool) {
        guard previewStore.update(preview: preview) else {
            return
        }
        // Images must still land in the store while the panel is closed so
        // the next show renders them, but a hidden panel has nothing to
        // redraw.
        if notify {
            objectWillChange.send()
        }
    }

    func previewImage(for tab: TabSummary) -> NSImage? {
        previewStore.image(for: tab)
    }

    func update(favicon: TabFaviconImage, notify: Bool) {
        guard faviconStore.update(favicon: favicon) else {
            return
        }
        if notify {
            objectWillChange.send()
        }
    }

    func faviconImage(for tab: TabSummary) -> NSImage? {
        faviconStore.image(for: tab)
    }

    func armHover(at location: CGPoint) {
        hoverGate.arm(at: location)
    }

    func hover(tabId: Int, at location: CGPoint) {
        guard hoverGate.allowsHover(at: location),
              hoveredTabId != tabId else {
            return
        }

        hoveredTabId = tabId
        onHoverTab?(tabId)
        DispatchQueue.main.async { [weak self] in
            if self?.hoveredTabId == tabId {
                NSCursor.pointingHand.set()
            }
        }
    }

    func hoverEnded(tabId: Int) {
        if hoveredTabId == tabId {
            resetPointer()
        }
    }

    func activate(tabId: Int) {
        onActivateTab?(tabId)
    }

    func resetPointer() {
        hoveredTabId = nil
        NSCursor.arrow.set()
    }
}

private struct SwitcherView: View {
    @ObservedObject var model: SwitcherPanelModel

    var body: some View {
        VStack(spacing: SwitcherLayout.spacing) {
            ForEach(
                Array(model.layout.rowRanges.enumerated()),
                id: \.offset
            ) { _, rowRange in
                HStack(spacing: 8) {
                    ForEach(rowRange, id: \.self) { index in
                        let tab = model.state.tabs[index]
                        Button {
                            model.activate(tabId: tab.id)
                        } label: {
                            TabCard(
                                tab: tab,
                                isSelected:
                                    index == model.state.selectedIndex,
                                previewImage: model.previewImage(for: tab),
                                faviconImage: model.faviconImage(for: tab)
                            )
                        }
                        .buttonStyle(.plain)
                        .onContinuousHover { phase in
                            switch phase {
                            case .active:
                                model.hover(
                                    tabId: tab.id,
                                    at: NSEvent.mouseLocation
                                )
                            case .ended:
                                model.hoverEnded(tabId: tab.id)
                            }
                        }
                        .accessibilityLabel(tab.title)
                        .accessibilityValue(
                            index == model.state.selectedIndex
                                ? "Selected"
                                : ""
                        )
                    }
                }
                .frame(maxWidth: .infinity, alignment: .center)
            }
        }
        .padding(SwitcherLayout.padding)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.regularMaterial)
        .clipShape(RoundedRectangle(cornerRadius: 30, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 30, style: .continuous)
                .stroke(.white.opacity(0.22), lineWidth: 1)
        }
        .padding(1)
    }
}

private struct TabCard: View {
    let tab: TabSummary
    let isSelected: Bool
    let previewImage: NSImage?
    let faviconImage: NSImage?

    var body: some View {
        VStack(spacing: 9) {
            preview
                .frame(width: 202, height: 126)
                .background(.white.opacity(0.88))
                .clipShape(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
                .overlay {
                    RoundedRectangle(
                        cornerRadius: 12,
                        style: .continuous
                    )
                    .stroke(.black.opacity(0.10), lineWidth: 1)
                }

            HStack(spacing: 7) {
                favicon
                    .frame(width: 19, height: 19)
                    .clipShape(
                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                    )
                Text(tab.title)
                    .font(.system(size: 13, weight: .medium))
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(8)
        .frame(width: 218)
        .foregroundStyle(isSelected ? Color.white : Color.primary)
        .background {
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(
                    isSelected
                        ? Color.gray.opacity(0.76)
                        : Color.clear
                )
        }
        .contentShape(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
        )
    }

    @ViewBuilder
    private var preview: some View {
        if let previewImage {
            Image(nsImage: previewImage)
                .resizable()
                .scaledToFill()
                .clipped()
        } else {
            Color.white.opacity(0.82)
        }
    }

    @ViewBuilder
    private var favicon: some View {
        if let faviconImage {
            Image(nsImage: faviconImage)
                .resizable()
                .scaledToFit()
        } else {
            fallbackFavicon
        }
    }

    private var fallbackFavicon: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 4, style: .continuous)
                .fill(Color.accentColor.opacity(0.18))
            Text(tab.monogram)
                .font(.system(size: 10, weight: .bold))
        }
    }
}
