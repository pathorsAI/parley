package com.pathors.parley.upload

import android.content.Context
import com.pathors.parley.cloud.CloudJson
import com.pathors.parley.util.deleteQuietly
import java.io.File
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer

/**
 * The recordings hosted transcription has refused for good because they are
 * longer than it takes (2.5 h, `HostedUploadLimit`), so the recording's screen
 * can say why its transcript was never replaced — the queue forgets the request
 * the moment it is refused, and without this the refusal would be silent.
 *
 * Beside [ManualRetryLedger], on the same terms: a small `filesDir` file, read
 * and rewritten whole, cleared with the queues. Blocking file I/O; callers
 * dispatch it off the main thread.
 */
class TranscriptionRefusals(private val file: File) {

    /** An unreadable or absent file reads as no refusals: it only costs the notice. */
    fun read(): Set<String> =
        runCatching {
            CloudJson.decodeFromString(ListSerializer(String.serializer()), file.readText()).toSet()
        }.getOrDefault(emptySet())

    fun isRefusedTooLong(id: String): Boolean = id in read()

    fun markTooLong(id: String) {
        val current = read()
        if (id !in current) write(current + id)
    }

    /** The recording is gone, or got a transcript after all. */
    fun forget(id: String) {
        val current = read()
        if (id in current) write(current - id)
    }

    /** Account deletion only, with the queues. */
    fun clear() {
        file.deleteQuietly()
    }

    /** Via a temp file and a rename, as [ManualRetryLedger] does. */
    private fun write(ids: Set<String>) {
        val directory = file.parentFile
        directory?.mkdirs()
        val temp = File(directory, "${file.name}.tmp")
        runCatching {
            temp.writeText(CloudJson.encodeToString(ListSerializer(String.serializer()), ids.sorted()))
            if (file.exists()) file.deleteQuietly()
            if (!temp.renameTo(file)) {
                temp.copyTo(file, overwrite = true)
                temp.deleteQuietly()
            }
        }.onFailure { temp.deleteQuietly() }
    }

    companion object {
        const val FILE_NAME = "TranscriptionRefusals.json"

        fun default(context: Context): TranscriptionRefusals =
            TranscriptionRefusals(File(context.applicationContext.filesDir, FILE_NAME))
    }
}
