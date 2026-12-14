package top.raymor.alter.node.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

object Type {
    val title = TextStyle(fontSize = 22.sp, fontWeight = FontWeight.SemiBold, lineHeight = 28.sp)
    val section = TextStyle(fontSize = 13.sp, fontWeight = FontWeight.Medium, lineHeight = 18.sp)
    val body = TextStyle(fontSize = 15.sp, lineHeight = 22.sp)
    val strong = TextStyle(fontSize = 15.sp, fontWeight = FontWeight.Medium, lineHeight = 22.sp)
    val small = TextStyle(fontSize = 13.sp, lineHeight = 18.sp)
}

/** Section: title + optional hint + optional trailing action, content in a surface card (DESIGN.md Section). */
@Composable
fun Section(title: String, hint: String? = null, action: (@Composable () -> Unit)? = null, content: @Composable ColumnScope.() -> Unit) {
    val t = LocalTokens.current
    Column(Modifier.fillMaxWidth().padding(top = 24.dp)) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(title, style = Type.section, color = t.muted, modifier = Modifier.weight(1f))
            action?.invoke()
        }
        if (hint != null) Text(hint, style = Type.small, color = t.faint, modifier = Modifier.padding(start = 4.dp, end = 4.dp, top = 2.dp))
        Spacer(Modifier.size(8.dp))
        Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(Dims.radius)).background(t.surface), content = content)
    }
}

/** list-row: [dot] [title / meta] [trail]. Rows inside a Section are separated by a hairline of paper. */
@Composable
fun ListRow(
    title: String,
    meta: String? = null,
    titleSmall: String? = null,
    dot: Color? = null,
    alert: Boolean = false,
    divider: Boolean = false,
    trail: (@Composable RowScope.() -> Unit)? = null,
) {
    val t = LocalTokens.current
    if (divider) Box(Modifier.fillMaxWidth().padding(start = 16.dp).heightIn(min = 1.dp, max = 1.dp).background(t.paper))
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 16.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
        if (dot != null) {
            Box(Modifier.size(8.dp).clip(CircleShape).background(dot))
            Spacer(Modifier.width(12.dp))
        }
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.Bottom) {
                Text(title, style = Type.strong, color = t.ink)
                if (titleSmall != null) Text("  $titleSmall", style = Type.small, color = t.faint)
            }
            if (meta != null) Text(meta, style = Type.small, color = if (alert) t.accent else t.muted)
        }
        if (trail != null) Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically, content = trail)
    }
}

enum class BtnKind { Primary, Plain, Text, Danger }

@Composable
fun Btn(label: String, kind: BtnKind = BtnKind.Plain, enabled: Boolean = true, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val t = LocalTokens.current
    val (bg, fg) = when (kind) {
        BtnKind.Danger -> t.accentSoft to t.accent
        BtnKind.Primary -> t.ink to t.onInk
        BtnKind.Plain -> t.fill to t.ink
        BtnKind.Text -> Color.Transparent to t.ink2
    }
    Box(
        modifier.clip(RoundedCornerShape(Dims.radiusS)).background(if (enabled) bg else t.fill)
            .clickable(enabled = enabled, onClick = onClick)
            .heightIn(min = 36.dp).padding(horizontal = if (kind == BtnKind.Text) 8.dp else 14.dp, vertical = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(label, style = Type.strong.copy(fontSize = 14.sp), color = if (enabled) fg else t.faint)
    }
}

@Composable
fun Field(label: String, value: String, onChange: (String) -> Unit, placeholder: String = "", mono: Boolean = false, keyboard: KeyboardOptions = KeyboardOptions.Default) {
    val t = LocalTokens.current
    Column(Modifier.fillMaxWidth().padding(top = 14.dp)) {
        Text(label, style = Type.small, color = t.muted, modifier = Modifier.padding(start = 2.dp, bottom = 6.dp))
        Box(Modifier.fillMaxWidth().clip(RoundedCornerShape(Dims.radiusS)).background(t.fill).padding(horizontal = 12.dp, vertical = 11.dp)) {
            val style = Type.body.copy(color = t.ink, fontFamily = if (mono) androidx.compose.ui.text.font.FontFamily.Monospace else null)
            if (value.isEmpty()) Text(placeholder, style = style.copy(color = t.faint))
            BasicTextField(value, onChange, singleLine = true, textStyle = style, cursorBrush = SolidColor(t.ink), keyboardOptions = keyboard, modifier = Modifier.fillMaxWidth())
        }
    }
}

@Composable
fun connectionColor(c: top.raymor.alter.node.core.Connection): Color {
    val t = LocalTokens.current
    return when (c) {
        top.raymor.alter.node.core.Connection.Online -> t.ok
        top.raymor.alter.node.core.Connection.Connecting -> t.faint
        top.raymor.alter.node.core.Connection.Offline -> t.accent
    }
}
