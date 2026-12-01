package com.pathors.parley.ui

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.pathors.parley.R
import com.pathors.parley.cloud.CloudClient
import com.pathors.parley.ui.theme.ParleyTextStyles
import kotlinx.coroutines.delay

/**
 * Settings › Connect AI: the whole library to an AI, over Parley Cloud's MCP
 * server — not one meeting, which is the result page's share to AI.
 *
 * The main way is one button: "Add to Claude" opens claude.ai's "add custom
 * connector" form with the name and the server address already filled in, so
 * the user only taps Connect there (the same deep link the Pathors platform's
 * Add to Claude uses). Under it, the server address with a copy button, for
 * any other AI that takes a custom MCP connector. No Claude Code command and
 * no sample questions, no lead line: this is a phone (#810). The port of iOS
 * `ConnectAIView`.
 */
@Composable
internal fun ConnectAiPage(onBack: () -> Unit) {
    val context = LocalContext.current
    SettingsSubPage(title = stringResource(R.string.settings_connect_ai), onBack = onBack) {
        AddToClaudeButton(onClick = { openInBrowser(context, ConnectAi.addToClaudeUri()) })
        // For any other AI that takes a custom MCP connector.
        SettingsGroup(header = stringResource(R.string.connect_ai_mcp_header)) {
            McpAddressRow()
        }
    }
}

/** Claude's clay, white text and the mark: the Pathors platform's Add to Claude button. */
@Composable
private fun AddToClaudeButton(onClick: () -> Unit) {
    Button(
        onClick = onClick,
        modifier = Modifier
            .padding(horizontal = SettingsMetrics.CardInset)
            .fillMaxWidth()
            .height(50.dp),
        shape = RoundedCornerShape(SettingsMetrics.CardRadius),
        colors = ButtonDefaults.buttonColors(containerColor = CLAY, contentColor = Color.White),
    ) {
        Icon(
            painter = painterResource(R.drawable.ic_claude_mark),
            contentDescription = null,
            tint = Color.White,
            modifier = Modifier.size(18.dp),
        )
        Spacer(Modifier.width(8.dp))
        Text(
            text = stringResource(R.string.connect_ai_add_to_claude),
            style = ParleyTextStyles.bodyEmphasized,
        )
    }
}

/**
 * The server address, monospaced on one line (the middle gives way first, so
 * both the host and `/mcp` stay readable), and a copy button that shows a tick
 * for a moment after it copies.
 */
@Composable
private fun McpAddressRow() {
    val context = LocalContext.current
    val address = ConnectAi.MCP_SERVER_URL
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (!copied) return@LaunchedEffect
        delay(COPIED_FOR_MS)
        copied = false
    }
    val clipLabel = stringResource(R.string.connect_ai_mcp_header)

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = SettingsMetrics.RowMinHeight)
            .padding(start = SettingsMetrics.RowPadding, end = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = address,
            style = MaterialTheme.typography.bodyLarge.copy(fontFamily = FontFamily.Monospace),
            maxLines = 1,
            overflow = TextOverflow.MiddleEllipsis,
            modifier = Modifier.weight(1f),
        )
        // IconButton's own target is 48dp.
        IconButton(onClick = {
            TranscriptClipboard.write(context, address, clipLabel)
            copied = true
        }) {
            if (copied) {
                Icon(Icons.Default.Check, contentDescription = stringResource(R.string.result_copied))
            } else {
                Icon(ResultIcons.Copy, contentDescription = stringResource(R.string.action_copy))
            }
        }
    }
}

/** Parley Cloud's MCP endpoint and claude.ai's prefilled add-connector link. */
internal object ConnectAi {
    /** Parley Cloud's MCP endpoint, the cloud API's `/mcp`. */
    const val MCP_SERVER_URL = CloudClient.DEFAULT_BASE_URL + "/mcp"

    /**
     * claude.ai's add-custom-connector modal, prefilled with Parley's name and
     * server address — the address percent-encoded as a query value.
     */
    fun addToClaudeUri(): Uri = Uri.Builder()
        .scheme("https")
        .authority("claude.ai")
        .path("/customize/connectors")
        .appendQueryParameter("modal", "add-custom-connector")
        .appendQueryParameter("connectorName", "Parley")
        .appendQueryParameter("connectorUrl", MCP_SERVER_URL)
        .build()
}

/**
 * A plain VIEW rather than a Custom Tab: the Claude app, when installed, claims
 * claude.ai links, and a Custom Tab would keep the form inside this app's
 * browser session instead.
 */
private fun openInBrowser(context: Context, uri: Uri) {
    val intent = Intent(Intent.ACTION_VIEW, uri)
    // A non-Activity context cannot start an activity in the caller's task.
    if (context !is Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    try {
        context.startActivity(intent)
    } catch (_: ActivityNotFoundException) {
        // No browser at all: nothing to open, and the address is right below to copy.
    }
}

/** Claude's clay, a step darker so white text clears 4.5:1 — iOS's `clay`. */
private val CLAY = Color(0xFFB85535)

/** How long the copy button shows its tick — iOS's 1.5 s. */
private const val COPIED_FOR_MS = 1_500L
