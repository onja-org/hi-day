package io.hiday.app.support

/// The web app's project colours (`--color-project-*` in globals.css), as ARGB.
object ProjectColour {
    fun argb(name: String?): Long = when (name) {
        "blue" -> 0xFF3B82F6
        "green" -> 0xFF22C55E
        "amber" -> 0xFFF59E0B
        "red" -> 0xFFEF4444
        "purple" -> 0xFFA855F7
        "teal" -> 0xFF14B8A6
        "pink" -> 0xFFEC4899
        else -> 0xFF6B7280
    }
}
