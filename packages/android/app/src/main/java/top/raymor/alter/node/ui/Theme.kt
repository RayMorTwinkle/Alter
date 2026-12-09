package top.raymor.alter.node.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp

/** Same tokens as packages/web/src/styles.css (docs/DESIGN.md). Components never use raw colors. */
data class Tokens(
    val paper: Color,
    val surface: Color,
    val fill: Color,
    val fillStrong: Color,
    val ink: Color,
    val ink2: Color,
    val muted: Color,
    val faint: Color,
    val accent: Color,
    val accentSoft: Color,
    val onInk: Color,
    val ok: Color,
)

private val Light = Tokens(
    paper = Color(0xFFF6F5F2), surface = Color(0xFFFFFFFF), fill = Color(0xFFECEBE7), fillStrong = Color(0xFFE2E0DB),
    ink = Color(0xFF151514), ink2 = Color(0xFF3D3C39), muted = Color(0xFF76746F), faint = Color(0xFFA8A59F),
    accent = Color(0xFFC8402D), accentSoft = Color(0xFFF6E3DF), onInk = Color(0xFFF6F5F2), ok = Color(0xFF3B7D4F),
)

private val Dark = Tokens(
    paper = Color(0xFF151514), surface = Color(0xFF1D1D1B), fill = Color(0xFF262624), fillStrong = Color(0xFF31302D),
    ink = Color(0xFFF1EFEA), ink2 = Color(0xFFD2CFC8), muted = Color(0xFF9A978F), faint = Color(0xFF6C6A64),
    accent = Color(0xFFE0644F), accentSoft = Color(0xFF3A2421), onInk = Color(0xFF151514), ok = Color(0xFF6DB383),
)

val LocalTokens = staticCompositionLocalOf { Light }

object Dims {
    val radius = 12.dp
    val radiusS = 8.dp
    val gutter = 16.dp
}

@Composable
fun AlterTheme(content: @Composable () -> Unit) {
    val t = if (isSystemInDarkTheme()) Dark else Light
    val scheme = if (isSystemInDarkTheme()) {
        darkColorScheme(background = t.paper, surface = t.surface, onSurface = t.ink, onBackground = t.ink, primary = t.ink, onPrimary = t.onInk)
    } else {
        lightColorScheme(background = t.paper, surface = t.surface, onSurface = t.ink, onBackground = t.ink, primary = t.ink, onPrimary = t.onInk)
    }
    CompositionLocalProvider(LocalTokens provides t) {
        MaterialTheme(colorScheme = scheme, content = content)
    }
}
