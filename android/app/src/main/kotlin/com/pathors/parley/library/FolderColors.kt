package com.pathors.parley.library

import android.content.Context
import android.content.SharedPreferences
import androidx.core.content.edit
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/**
 * A folder's colour mark — iOS `FolderColor`: a fixed palette the user picks
 * from to tell folders apart at a glance (clients, internal, study…). No colour
 * is the default and draws the folder exactly as before.
 *
 * The palette is Parley's own. Blue is the folder's pressed blue; the others
 * are drawn the same way at the same lightness and saturation: a pale top that
 * fades to white in light mode, a mid tone that fades to a deep shade of the
 * same hue in dark mode — so a coloured folder reads as the pressed folder in
 * another colour, never as a different material. No red and no orange: those
 * are the app's recording, delete and sync-warning colours, and a folder
 * wearing one would look like it had something wrong with it.
 *
 * Each colour is ARGB, light then dark: the front's gradient top to bottom (the
 * folder drawing's own vertical gradient, in this colour), and the small dot
 * beside the folder's name wherever it is listed. [key] is what is stored, the
 * same words iOS stores.
 */
enum class FolderColor(
    val key: String,
    val frontTopLight: Long,
    val frontTopDark: Long,
    val frontBottomLight: Long,
    val frontBottomDark: Long,
    val dotLight: Long,
    val dotDark: Long,
) {
    BLUE("blue", 0xFFD6E6FB, 0xFF26507F, 0xFFFFFFFF, 0xFF162741, 0xFF1469D4, 0xFF4C9AF0),
    TEAL("teal", 0xFFD2ECEE, 0xFF23636B, 0xFFFFFFFF, 0xFF153338, 0xFF1B8E99, 0xFF3BBFCA),
    GREEN("green", 0xFFD8EEDF, 0xFF2A6444, 0xFFFFFFFF, 0xFF173426, 0xFF2E8F57, 0xFF4CBF7F),
    YELLOW("yellow", 0xFFF6EACB, 0xFF6E5A26, 0xFFFFFFFF, 0xFF372D15, 0xFFC49A1E, 0xFFE8BF4A),
    PURPLE("purple", 0xFFE2E1F7, 0xFF3F4078, 0xFFFFFFFF, 0xFF20213F, 0xFF5F5BC9, 0xFF908CF0),
    ROSE("rose", 0xFFF5E0E3, 0xFF6E3442, 0xFFFFFFFF, 0xFF381B23, 0xFFC45A70, 0xFFEC8599),
    ;

    companion object {
        /** The colour stored as [key], or null for a key this build does not know. */
        fun fromKey(key: String?): FolderColor? = entries.firstOrNull { it.key == key }
    }
}

/**
 * Which folder carries which colour, by folder id, kept on this device — iOS
 * `FolderColorStore` — and how the Library's every-folder page lays them out.
 *
 * LOCAL ONLY for now, like the desktop's pin and archive flags: the cloud
 * folder table has no column for a colour yet, so the mark does not follow the
 * folder to another device. A folder that is deleted leaves a stale entry
 * behind, which is harmless — no folder will have that id again. A key this
 * build does not know is ignored.
 *
 * Demo mode promises no residue on the phone, so while [demo] is true nothing
 * is written: the demo's folders wear [demoSeed] (so the library frames show
 * the marks without a tap), and a colour picked in the demo lives in memory
 * only. Readers pick [colors] or [demoColors] by the demo flag.
 */
class FolderColorStore(
    private val colorPreferences: SharedPreferences,
    private val layoutPreferences: SharedPreferences,
    private val demo: () -> Boolean = { false },
    demoSeed: Map<String, FolderColor> = emptyMap(),
) {
    private val _colors = MutableStateFlow(load())

    /** The device's colour marks, by folder id. */
    val colors: StateFlow<Map<String, FolderColor>> = _colors.asStateFlow()

    private val _demoColors = MutableStateFlow(demoSeed)

    /** The demo's colour marks, by folder id: [demoSeed], then whatever the demo picked. */
    val demoColors: StateFlow<Map<String, FolderColor>> = _demoColors.asStateFlow()

    private val _foldersAsList = MutableStateFlow(layoutPreferences.getBoolean(KEY_AS_LIST, false))

    /** The every-folder page shows rows rather than cards. */
    val foldersAsList: StateFlow<Boolean> = _foldersAsList.asStateFlow()

    /** Give [folderId] [color], or take its mark off with null. */
    fun set(folderId: String, color: FolderColor?) {
        if (demo()) {
            _demoColors.update { if (color == null) it - folderId else it + (folderId to color) }
            return
        }
        _colors.update { if (color == null) it - folderId else it + (folderId to color) }
        colorPreferences.edit {
            if (color == null) remove(folderId) else putString(folderId, color.key)
        }
    }

    /** Lay the every-folder page out as rows ([asList]) or as cards. */
    fun setFoldersAsList(asList: Boolean) {
        _foldersAsList.value = asList
        if (demo()) return
        layoutPreferences.edit { putBoolean(KEY_AS_LIST, asList) }
    }

    private fun load(): Map<String, FolderColor> =
        colorPreferences.all.mapNotNull { (id, value) ->
            FolderColor.fromKey(value as? String)?.let { id to it }
        }.toMap()

    companion object {
        /** Folder id → colour key, one entry per coloured folder. */
        private const val COLORS_FILE = "parley_folder_colors"
        private const val LAYOUT_FILE = "parley_library_layout"
        private const val KEY_AS_LIST = "foldersAsList"

        /** The device's store. */
        fun device(
            context: Context,
            demo: () -> Boolean = { false },
            demoSeed: Map<String, FolderColor> = emptyMap(),
        ): FolderColorStore {
            val app = context.applicationContext
            return FolderColorStore(
                colorPreferences = app.getSharedPreferences(COLORS_FILE, Context.MODE_PRIVATE),
                layoutPreferences = app.getSharedPreferences(LAYOUT_FILE, Context.MODE_PRIVATE),
                demo = demo,
                demoSeed = demoSeed,
            )
        }
    }
}
