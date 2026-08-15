import Foundation

struct SwitcherLayout: Equatable {
    static let cardWidth = 218.0
    static let cardHeight = 170.0
    static let spacing = 8.0
    static let padding = 16.0

    let rowRanges: [Range<Int>]
    let width: Double
    let height: Double

    static func calculate(
        tabCount: Int,
        availableWidth: Double
    ) -> SwitcherLayout {
        guard tabCount > 0 else {
            return SwitcherLayout(
                rowRanges: [],
                width: padding * 2,
                height: padding * 2
            )
        }

        let maximumColumns = max(
            1,
            Int(
                floor(
                    (availableWidth - padding * 2 + spacing)
                        / (cardWidth + spacing)
                )
            )
        )
        let rowCount = Int(
            ceil(Double(tabCount) / Double(maximumColumns))
        )
        let baseRowCount = tabCount / rowCount
        let remainder = tabCount % rowCount
        var rowRanges: [Range<Int>] = []
        var rowStart = 0

        for rowIndex in 0..<rowCount {
            let itemCount = baseRowCount + (rowIndex < remainder ? 1 : 0)
            rowRanges.append(rowStart..<(rowStart + itemCount))
            rowStart += itemCount
        }

        let columnCount = rowRanges.map(\.count).max() ?? 1
        return SwitcherLayout(
            rowRanges: rowRanges,
            width: min(
                availableWidth,
                Double(columnCount) * cardWidth
                    + Double(columnCount - 1) * spacing
                    + padding * 2
            ),
            height: Double(rowCount) * cardHeight
                + Double(rowCount - 1) * spacing
                + padding * 2
        )
    }
}
