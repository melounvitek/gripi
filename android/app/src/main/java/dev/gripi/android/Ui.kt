package dev.gripi.android

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

// Views styled like the mockups in tmp/android-mockups, which follow Gripi's page.

fun Context.dp(value: Int) = (value * resources.displayMetrics.density).toInt()

fun Context.text(value: CharSequence, sizeSp: Float = 14f, color: Int = R.color.text) = TextView(this).apply {
    text = value
    setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp)
    setTextColor(getColor(color))
}

fun Context.rule() = View(this).apply { setBackgroundColor(getColor(R.color.rule)) }

private fun Context.rounded(fill: Int?, stroke: Int?) = GradientDrawable().apply {
    cornerRadius = dp(6).toFloat()
    if (fill != null) setColor(getColor(fill))
    if (stroke != null) setStroke(dp(1), getColor(stroke))
}

// A ripple where the view is touched.
fun View.pressable(rounded: Boolean = false) {
    val mask = if (rounded) context.rounded(R.color.text, null) else ColorDrawable(Color.WHITE)
    foreground = RippleDrawable(ColorStateList.valueOf(0x33ffffff), null, mask)
}

enum class ButtonKind { PRIMARY, PLAIN, DANGER }

fun Context.button(label: String, kind: ButtonKind, onClick: () -> Unit) = text(label, 14f, if (kind == ButtonKind.DANGER) R.color.danger else R.color.text).apply {
    setPadding(dp(16), dp(11), dp(16), dp(11))
    background = if (kind == ButtonKind.PRIMARY) rounded(R.color.accent, null) else rounded(null, R.color.border)
    if (kind == ButtonKind.PRIMARY) {
        setTextColor(getColor(R.color.field))
        // Android's monospace font has no bold, and asking for it falls back to a sans-serif one.
        paint.isFakeBoldText = true
    }
    pressable(rounded = true)
    setOnClickListener { onClick() }
}

// An ↑ or ↓ in the Servers list.
fun Context.arrow(label: String, description: String, enabled: Boolean, onClick: () -> Unit) = text(label, 14f, R.color.muted).apply {
    gravity = Gravity.CENTER
    contentDescription = description
    background = rounded(null, R.color.rule)
    isEnabled = enabled
    alpha = if (enabled) 1f else 0.3f
    pressable(rounded = true)
    setOnClickListener { onClick() }
    layoutParams = LinearLayout.LayoutParams(dp(40), dp(40)).apply { marginStart = dp(4) }
}

fun Context.field(id: Int, value: String, type: Int) = EditText(this).apply {
    this.id = id
    setText(value)
    inputType = type
    isSingleLine = true
    setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
    setTextColor(getColor(R.color.text))
    background = rounded(R.color.field, R.color.border)
    setPadding(dp(12), dp(12), dp(12), dp(12))
}

// A screen over the tabs, with a ← back unless there is nowhere to go back to.
fun Context.screen(title: String, onBack: (() -> Unit)?, content: View) = LinearLayout(this).apply {
    id = R.id.screen
    orientation = LinearLayout.VERTICAL
    setBackgroundColor(getColor(R.color.background))
    // Touches on the screen stay off the page under it.
    isClickable = true
    val header = LinearLayout(context).apply {
        gravity = Gravity.CENTER_VERTICAL
        if (onBack == null) {
            setPadding(dp(20), 0, 0, 0)
        } else {
            addView(text("←", 16f).apply {
                gravity = Gravity.CENTER
                contentDescription = "Back"
                pressable()
                setOnClickListener { onBack() }
            }, LinearLayout.LayoutParams(dp(52), MATCH_PARENT))
        }
        addView(text(title, 15f))
    }
    addView(header, LinearLayout.LayoutParams(MATCH_PARENT, dp(52)))
    addView(rule(), LinearLayout.LayoutParams(MATCH_PARENT, dp(1)))
    addView(ScrollView(context).apply { addView(content) }, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
}
