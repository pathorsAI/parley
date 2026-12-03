package com.pathors.parley.ui

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element

/**
 * The hand-off prompt and the checklist say exactly what iOS says, in both
 * languages.
 *
 * The prompt is pasted into somebody's AI; the same meeting handed off from an
 * iPhone and an Android phone should read the same, word for word, and the
 * checklist is one product's first five minutes on two platforms. So instead of
 * trusting a translation to stay in step, this reads the iOS catalogue
 * (`ios/App/Parley/Localizable.xcstrings`) and compares — with the one
 * mechanical difference, `%@` spelled `%s`.
 */
class HandoffStringsParityTest {

    private companion object {
        const val ANDROID_ZH_VALUES = "values-zh-rTW"
        const val IOS_ZH = "zh-Hant"
    }

    /**
     * Android key → the iOS catalogue key (which is also the English text).
     *
     * The checklist is onboarding v2 (#450) on both phones: v1's "Load sample"
     * and the rows' detail lines are gone from each.
     */
    private val shared = mapOf(
        "handoff_preamble" to "You are my meeting analyst. Below is the full transcript of a meeting. " +
            "Read all of it first, then answer:",
        "handoff_question_summary" to
            "What was this meeting about and what was concluded? Five sentences or fewer.",
        "handoff_question_commitments" to "What did each side commit to? Include owner and timing.",
        "handoff_question_missed" to "What did I fail to ask, or should follow up on next time?",
        "handoff_closing" to "Quote the transcript's own words and give the timestamp when you answer.",
        "handoff_meeting" to "Meeting: %1\$@ (%2\$@)",
        "handoff_context" to "Context: %@",
        "handoff_context_missing" to "not provided",
        "handoff_speakers" to "Speakers: %@",
        "handoff_transcript_header" to "--- Transcript ---",
        "handoff_line" to "%1\$@: %2\$@",
        // iOS #781 reworked its result page (report, filing card, guide bar) and
        // dropped "Share to AI (with analysis prompt)", "Copy with analysis prompt",
        // and some of the summary, filing-card and guide sentences listed here
        // before; Android's port of that page (#785) is paired below.
        "getting_started_title" to "Do one lap, five minutes",
        "getting_started_not_now" to "Not now",
        "getting_started_recorded" to "Record your first meeting",
        "getting_started_filed" to "Put it in a folder",
        "getting_started_replayed" to "Replay: tap a line to jump",
        "getting_started_shared" to "Share it with your AI",
        "getting_started_done" to "Done",
        "getting_started_walk_through" to "Walk through it with the sample recording",
        "getting_started_continue" to "Continue →",
        "getting_started_transcribing" to "Transcribing…",
        // The onboarding wizard (iOS #731, Android #732): the same steps and the
        // same sentences on both phones.
        "onboarding_title_account" to "Choose how to run Parley",
        "onboarding_welcome" to "Welcome to Parley!",
        "intro_caption_overview" to "Four steps, from the meeting to your AI.",
        "intro_caption_record" to "Parley records both sides of the conversation.",
        "intro_caption_transcript" to "It transcribes live and labels who is speaking.",
        "intro_caption_folder" to "Afterwards, one customer, one folder.",
        "intro_caption_mcp" to "Then hand the record to Claude or ChatGPT to analyse.",
        "intro_caption_ready" to "Setup takes a minute.",
        "onboarding_cloud_body" to "Sign in and use Parley's transcription and AI models, free within a " +
            "monthly allowance, no keys needed. Claude on the web or your phone can read your recordings through " +
            "the MCP connector.",
        "onboarding_local_body" to "Use your own API keys or a model on your computer; your data goes only to " +
            "the providers you choose. Local is set up in the desktop app.",
        "onboarding_desktop_only" to "Desktop app only",
        "onboarding_on_cloud" to "You're on Cloud",
        "onboarding_on_cloud_body" to "Parley provides the transcription and AI, with a free monthly " +
            "allowance. Nothing to pay yourself.",
        "onboarding_org_checking" to "Checking your organizations…",
        "onboarding_org_failed" to "Couldn't load your organizations. Retry, or skip for now.",
        "onboarding_org_joined" to "You're in an organization",
        "onboarding_org_joined_body" to "Everyone in the organization can see the recordings shared to it.",
        "onboarding_org_invited" to "“%@” invited you to join",
        "onboarding_org_create" to "Create an organization",
        "onboarding_org_create_note" to "Invite members by email later in the desktop app, under Settings › " +
            "Organizations.",
        "onboarding_org_solo" to "Use the personal edition",
        "onboarding_org_solo_note" to "Create or join one later in the desktop app, under Settings › " +
            "Organizations.",
        "onboarding_org_error" to "That didn't work. Check your connection and try again.",
        "onboarding_org_name_missing" to "Enter a name, or choose the personal edition.",
        "onboarding_perms_body" to "Your voice needs microphone access. Parley records the room through the " +
            "phone's microphone.",
        "onboarding_perms_mic" to "Microphone (your voice)",
        "onboarding_mic_intro" to "Tap “Start test” and read the sentence below to check the microphone picks " +
            "you up.",
        "onboarding_mic_input" to "Microphone (input device)",
        "onboarding_mic_prompt" to "Introduce yourself in a sentence",
        "onboarding_mic_script" to "I'm {role} at {company}, and I use Parley to {purpose}.",
        "onboarding_mic_blank_role" to "name / title",
        "onboarding_mic_blank_purpose" to "what you use it for",
        "onboarding_mic_saving" to "Adding it to your background…",
        "onboarding_mic_saved" to "Added to your background. You can edit it in the next step.",
        "onboarding_mic_empty" to "Didn't catch anything. Try again, or check the microphone.",
        "onboarding_mic_failed" to "Transcription didn't work: %@",
        "onboarding_mic_permission" to "Microphone access is off. Allow it in Settings.",
        "onboarding_mic_sign_in" to "Sign in first.",
        "onboarding_about_you_hint" to "e.g. I'm a designer at Acme and often talk outbound-calling deals with " +
            "Globex.",
        "onboarding_done_title" to "You're all set!",
        "onboarding_done_lead" to "Get to know Parley in five minutes:",
        "onboarding_done_body" to "Start from a sample recording for a quick tour of filing, replay and AI " +
            "analysis.",
        "onboarding_try_sample" to "Try the sample",
        "recording_source_sample" to "SAMPLE",
        "sample_missing" to "The sample recording is no longer in the library.",
        // The account sheet, sign-in and What's New, ported from iOS Settings
        // and #478: the same sentences, not a second translation of them.
        "org_role_owner" to "Owner",
        "org_role_admin" to "Admin",
        "org_role_member" to "Member",
        "action_refresh" to "Refresh",
        "sign_in_didnt_finish" to "Sign-in didn't finish. Please try again.",
        "whats_new_also" to "Also",
        // The recording page: Summary | Transcript (iOS #450). Android's first
        // page is the report now (it runs the study stages; iOS does not), so
        // its label and its sections are no longer iOS's copy.
        "detail_transcript" to "Transcript",
        "detail_action_items" to "Action items",
        "detail_no_transcript" to "This recording has no transcript.",
        "detail_load_failed_title" to "Couldn't load",
        "recording_untitled" to "Untitled recording",
        "summary_empty" to "No summary yet.",
        "summary_generate" to "Generate a summary with AI",
        "summary_done" to "Done",
        "transcript_highlight" to "Highlight: %@",
        "transcript_two_x_zone" to "Playback speed",
        "transcript_two_x_hint" to "Hold for 2×",
        "transcript_search" to "Search transcript",
        // The filing card v2 (iOS #450) and the folder picker's suggested section.
        "filing_write_failed" to "That didn't save. Try again.",
        "filing_save" to "Save",
        "filing_new_folder" to "New folder",
        "filing_title" to "Title",
        "folder_picker_suggested" to "Suggested",
        // The folder picker's sections and its select-then-confirm header (iOS #667).
        "folder_picker_move" to "Move",
        "folder_picker_choose" to "Choose",
        "folder_picker_subtitle" to "Tap a folder to select it.",
        "folder_picker_current" to "Here now",
        "folder_picker_org_root" to "Not in a folder",
        "folder_picker_org_badge" to "Organization",
        "folder_picker_org_copy_note" to "Shares a copy to “%@”. The original stays in Personal.",
        "folder_picker_org_move_note" to "A copy goes to the organization, and the recording leaves your personal library.",
        "library_scope_personal" to "Personal",
        "library_move_to_folder" to "Move to…",
        // Re-transcribe says queued, not running (iOS 1.14).
        "retranscribe_running" to "Re-transcribing… this can take a few minutes.",
        "retranscribe_waiting_last_tried" to "Waiting to re-transcribe. It last tried %@, and tries again " +
            "when you open Parley or bring it back to the front.",
        "retranscribe_waiting_never" to "Waiting to re-transcribe. Nothing is running it yet — it starts " +
            "when you open Parley or bring it back to the front.",
        "retranscribe_start_now" to "Start now",
        "retranscribe_start_now_label" to "Start re-transcribing now",
        "retranscribe_already_running" to "Already re-transcribing this recording.",
        "retranscribe_did_not_finish" to "Re-transcribing didn't finish this time.",
        "retranscribe_budget_spent" to "This recording has been re-transcribed as many times as allowed.",
        // The guided lap's guide bar and done card (iOS #450 GuideBar).
        "guide_file_title" to "1 / 3 · See what Parley did for you",
        "guide_show_me" to "Show me",
        "guide_choose_folder" to "Choose a folder",
        "guide_filed" to "Filed. Every recording will get a suggestion like this.",
        "guide_filed_in" to "Filed in “%@”. Every recording will get a suggestion like this.",
        "guide_renamed_filed_in" to "Renamed and filed in “%@”. Every recording will do this from now on.",
        "guide_replay_title" to "2 / 3 · Replay",
        "guide_replay_body" to "Tap any line and the audio jumps to that moment. Try it.",
        "guide_replay_confirmed" to "That's it. Search finds any word you remember.",
        "guide_share_title" to "3 / 3 · Hand it to your AI",
        "guide_share_body" to "Share it, paste it, and ask:",
        "guide_share_to_ai" to "Share to AI",
        "guide_copy_instead" to "Copy instead",
        "guide_done_named" to "Named and filed",
        "guide_done_replayed" to "Replayed",
        "guide_done_handed" to "Handed to your AI",
        "guide_done_body" to "That's a meeting in Parley: record → named and filed for you → replay → " +
            "hand it to your AI. Next time it all happens on its own.",
        "guide_start_meeting" to "Start your first real meeting",
        "guide_mac_footnote" to "On a Mac, Claude Code can also read your whole recording library directly over MCP.",
        "action_close" to "Close",
        // Connect AI moved off the result page into Settings (#810); the
        // row's name is the one the result page's button had.
        "settings_connect_ai" to "Connect AI",
        // The result page, ported from iOS #781: its menu, header, filing row,
        // brief sections and 後續行動 read the same on both phones.
        "result_tab_more" to "More",
        "result_copied" to "Copied",
        "result_copy_summary" to "Copy Summary",
        "result_copy_actions" to "Copy Actions",
        "result_copy_transcript" to "Copy transcript",
        "result_copy_notes" to "Copy Notes",
        "result_copy_background" to "Copy Background",
        "result_delete_title" to "Delete this recording?",
        "result_delete_body" to "The recording, its transcript and its summary are deleted everywhere. This cannot be undone.",
        "result_rename_speaker" to "Rename speaker",
        "result_rename_speaker_body" to "Every line of this speaker takes the new name.",
        "result_unassigned" to "Unassigned",
        "result_items_count" to "%lld items",
        "result_notes_caption" to "Notes you took in the floating window during the meeting",
        "result_context_caption" to "Prepared before the meeting; the AI reads it with the transcript",
        "result_play_from" to "Play from %@",
        "result_brief_highlights" to "Highlights",
        "result_brief_decisions" to "Decisions",
        "result_brief_open_questions" to "Open questions",
        "result_brief_next_agenda" to "For the next meeting",
        "result_brief_where_landed" to "Where it landed",
        "result_brief_pain_objections" to "Pain & objections",
        "result_brief_unknowns" to "Still unknown",
        "result_brief_next_steps" to "Moving it forward",
        "result_brief_outcome" to "Outcome",
        "result_brief_fell_short" to "Fell short",
        "result_brief_improve" to "Do better",
        "result_brief_key_moments" to "Key moments",
        "result_filing_change" to "Change",
        "result_filing_not_filed" to "Not filed yet",
        "result_filing_file_under" to "File under",
        "result_filing_choose" to "Choose another folder…",
        "result_filing_new_folder" to "New folder “%@”",
    )

    /**
     * The speaker labels, which iOS keeps in ParleyKit's own catalogue
     * (`RecordingMeta.speakerLabel(for:)`) — the same names on both phones, and
     * in the clipboard and the hand-off text that reuse them.
     */
    private val kitShared = mapOf(
        "speaker_label" to "Speaker %lld",
        "speaker_you" to "You",
        "speaker_you_numbered" to "You %lld",
        "speaker_them" to "Them",
        "speaker_remote_numbered" to "Remote %lld",
    )

    private val catalogue: JsonObject by lazy { catalogueAt("../../ios/App/Parley/Localizable.xcstrings") }

    private val kitCatalogue: JsonObject by lazy {
        catalogueAt("../../ios/ParleyKit/Sources/ParleyKit/Resources/Localizable.xcstrings")
    }

    private fun catalogueAt(path: String): JsonObject {
        val file = File(path)
        assertTrue("not found from ${File("").absolutePath}: $file", file.isFile)
        return Json.parseToJsonElement(file.readText()).jsonObject.getValue("strings").jsonObject
    }

    @Test
    fun `english matches the iOS catalogue`() {
        assertEquals(emptyList<Pair<String, String?>>(), mismatches("values", "en", shared, catalogue))
    }

    @Test
    fun `traditional chinese matches the iOS catalogue`() {
        assertEquals(emptyList<Pair<String, String?>>(), mismatches(ANDROID_ZH_VALUES, IOS_ZH, shared, catalogue))
    }

    @Test
    fun `speaker labels match ParleyKit's catalogue in both languages`() {
        assertEquals(emptyList<Pair<String, String?>>(), mismatches("values", "en", kitShared, kitCatalogue))
        assertEquals(
            emptyList<Pair<String, String?>>(),
            mismatches(ANDROID_ZH_VALUES, IOS_ZH, kitShared, kitCatalogue),
        )
    }

    @Test
    fun `region block message matches iOS in both languages`() {
        val region = mapOf(
            "ai_error_region_blocked" to
                "This AI model may be blocked in your country or region. " +
                "We've reported this to the Parley team and are working on a fix.",
        )
        assertEquals(emptyList<Pair<String, String?>>(), mismatches("values", "en", region, catalogue))
        assertEquals(emptyList<Pair<String, String?>>(), mismatches(ANDROID_ZH_VALUES, IOS_ZH, region, catalogue))
    }

    /**
     * The Android keys in [keys] whose text differs from iOS's. English may fall
     * back to the key (a catalogue entry with no `en` is its own English);
     * Traditional Chinese may not.
     */
    private fun mismatches(
        qualifier: String,
        language: String,
        keys: Map<String, String>,
        catalogue: JsonObject,
    ): List<Pair<String, String?>> {
        val android = stringsOf(qualifier)
        return keys.mapNotNull { (key, ios) ->
            val translated = ios(catalogue, ios, language)
                ?: if (language == "en") ios else null
            assertTrue("iOS has no $language for \"$ios\"", translated != null)
            val expected = android(translated!!)
            (key to android[key]).takeIf { android[key] != expected }
        }
    }

    /** The iOS value for [key] in [language], or null when the catalogue has none. */
    private fun ios(catalogue: JsonObject, key: String, language: String): String? =
        (catalogue[key] as? JsonObject)
            ?.get("localizations")?.jsonObject
            ?.get(language)?.jsonObject
            ?.get("stringUnit")?.jsonObject
            ?.get("value")?.jsonPrimitive?.content

    /**
     * iOS placeholders in Android's spelling: `%@` → `%1$s`, `%1$@` → `%1$s`,
     * `%lld` → `%1$d`.
     */
    private fun android(ios: String): String =
        ios.replace("%lld", "%1\$d")
            .replace("%@", "%1\$s")
            .replace(Regex("""%(\d)\$@"""), "%$1\\\$s")

    /** `name` → text as Android will hand it to the app (escapes resolved). */
    private fun stringsOf(qualifier: String): Map<String, String> {
        val file = File("src/main/res/$qualifier/strings.xml")
        val document = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file)
        val nodes = document.getElementsByTagName("string")
        return (0 until nodes.length)
            .map { nodes.item(it) as Element }
            .associate { it.getAttribute("name") to it.textContent.replace("\\'", "'") }
    }
}
