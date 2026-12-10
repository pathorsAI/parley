package com.pathors.parley.kit

/**
 * What Settings › What's New draws — iOS `ReleaseNotesBundle`, and the
 * Android reading of `bundle()` in `scripts/rnk/rnk.mjs`: the notes this build
 * has shipped, newest first, each with the steps of the features it points at,
 * and the Feature guide in its order.
 */
data class ReleaseNotesBundle(
    /** The "What's New" tab. */
    val updates: List<Update>,
    /** The "Feature guide" tab. */
    val guide: List<FeatureGuideEntry>,
) {
    /** One note in the list, with the features it links to as "How to". */
    data class Update(
        val note: Announcement,
        /** [Announcement.features] that exist in the bundle, in the order listed. */
        val howTo: List<FeatureGuideEntry>,
    )

    /** The two tabs of Settings › What's New. */
    enum class Tab { UPDATES, GUIDE }

    companion object {
        /** New installs open on the guide for this many days (`GUIDE_DEFAULT_DAYS` in rnk). */
        const val GUIDE_DEFAULT_DAYS = 14

        private const val DAY_MS = 86_400_000L

        /**
         * @param notes every bundled note.
         * @param features every bundled feature.
         * @param appVersion the running build's `versionName`. Notes are those
         *   with `ships.android` set and at most this version; one that cannot
         *   be read lists no notes, as the gate shows none.
         */
        fun make(
            notes: List<Announcement>,
            features: List<FeatureGuideEntry>,
            appVersion: String,
        ): ReleaseNotesBundle {
            val guide = features.sortedWith(
                compareBy<FeatureGuideEntry> { it.sortOrder }
                    .thenBy { it.copy[Announcement.ENGLISH]?.title ?: it.id },
            )
            val byId = features.associateBy { it.id }
            val running = AppVersion.parse(appVersion) ?: return ReleaseNotesBundle(emptyList(), guide)

            val updates = notes
                .mapNotNull { note ->
                    val ships = note.ships.android?.let(AppVersion::parse) ?: return@mapNotNull null
                    if (ships > running) null else note to ships
                }
                .sortedWith(
                    compareByDescending<Pair<Announcement, AppVersion>> { it.second }
                        .thenByDescending { it.first.id },
                )
                .map { (note, _) ->
                    Update(note, note.features.orEmpty().mapNotNull { byId[it] })
                }
            return ReleaseNotesBundle(updates, guide)
        }

        /**
         * Which tab Settings › What's New opens on: the guide for
         * [GUIDE_DEFAULT_DAYS] after a fresh install, the list after that — and
         * when the install date is unknown, as for everyone who updated into
         * this build.
         */
        fun defaultTab(installedAt: Long?, now: Long): Tab {
            if (installedAt == null) return Tab.UPDATES
            return if (now - installedAt < GUIDE_DEFAULT_DAYS * DAY_MS) Tab.GUIDE else Tab.UPDATES
        }
    }
}
