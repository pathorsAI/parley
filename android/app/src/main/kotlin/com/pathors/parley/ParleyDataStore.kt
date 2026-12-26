package com.pathors.parley

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.core.handlers.ReplaceFileCorruptionHandler
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.preferencesDataStore
import kotlin.properties.ReadOnlyProperty

/**
 * `preferencesDataStore`, with a corrupted file read as empty instead of
 * thrown.
 *
 * Without a corruption handler, a `.preferences_pb` that fails to parse — a
 * write torn by power loss, a bad sector — throws `CorruptionException` on
 * every read, and every launch that reads it crashes the same way: a crash
 * loop only clearing the app's data gets out of. Every store here holds
 * settings and small bookkeeping that the app already knows how to live
 * without (the defaults; signed out, for `parley_auth`), so starting over
 * from empty is always the better failure.
 *
 * Every Preferences DataStore in the app is declared through this, so none
 * of them can be added without it.
 */
fun parleyPreferencesDataStore(name: String): ReadOnlyProperty<Context, DataStore<Preferences>> =
    preferencesDataStore(
        name = name,
        corruptionHandler = ReplaceFileCorruptionHandler { emptyPreferences() },
    )
