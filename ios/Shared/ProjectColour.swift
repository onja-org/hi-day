import SwiftUI

/// The web app's project colours (`--color-project-*` in globals.css).
enum ProjectColour {
    static func color(named name: String?) -> Color {
        switch name {
        case "blue": return Color(hex: 0x3B82F6)
        case "green": return Color(hex: 0x22C55E)
        case "amber": return Color(hex: 0xF59E0B)
        case "red": return Color(hex: 0xEF4444)
        case "purple": return Color(hex: 0xA855F7)
        case "teal": return Color(hex: 0x14B8A6)
        case "pink": return Color(hex: 0xEC4899)
        default: return Color(hex: 0x6B7280)
        }
    }
}

extension Color {
    init(hex: UInt32) {
        self.init(
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255
        )
    }
}
