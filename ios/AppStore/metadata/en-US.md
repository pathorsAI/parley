# en-US App Store metadata

Copy each field into the English (U.S.) localization in App Store Connect.
English and Traditional Chinese are Parley's two primary markets — this copy is a
peer of [`zh-Hant.md`](zh-Hant.md), not a source for it. (The App Store *primary
locale* is currently zh-Hant, so regions without their own localization see the
Chinese listing; flip the primary locale in App Store Connect if English should
be the global default.)

Character limits below are Apple's. Keep the punctuation as written — the em
dashes and curly quotes are deliberate.

| Field | Value |
| --- | --- |
| Name (≤ 30) | Parley: Dictation & Meetings |
| Subtitle (≤ 30) | Voice typing + meeting notes |
| Promotional text (≤ 170) | Voice typing in any app: tap the mic on the Parley keyboard and your words land at the cursor. Or put the phone on the table and record the meeting as a live transcript. |
| Keywords (≤ 100 bytes) | voice typing,dictation,meeting,transcript,sales,negotiation,interview,speech to text,minutes |
| Support URL | https://parley.tw/support/ |
| Marketing URL | https://parley.tw |
| Privacy Policy URL | https://parley.tw/privacy/ |
| Copyright | © 2026 Pathors AI |

## Description (≤ 4,000 chars)

Parley turns your voice into text on your iPhone two ways — and both run on the
same transcription that powers Parley, your copilot for the high-stakes
conversations of sales, negotiation, and interviews.

TYPE BY VOICE, ANYWHERE

Switch to the Parley keyboard in any app — Messages, Mail, Notes, anything with a
text field — tap the mic, and your words type themselves in at the cursor. Put it
on the Action Button and dictation starts without even switching keyboards. Stop
and pick it up again without being bounced out of the app you are in.

AI polish takes out the filler and the slips of the tongue while keeping every
sentence you said. Fix a word once and Parley remembers how you say it. The
keyboard also types: English and Zhuyin panes sit next to the mic, and your
saved name, phone numbers and addresses are one tap away.

RECORD THE MEETINGS YOU HAVE IN PERSON

Put the phone on the table and a live, speaker-separated transcript arrives while
people are still talking — the coffee shop, the customer's office, the table
where nobody opens a laptop. What you keep is a record you can read, search, and
quote from, not a wall of undifferentiated text.

ALSO IN THE APP

• A library of your recordings to browse, search, and file into folders you create, rename, and delete right on the phone
• Import an audio file you already have and get it transcribed like a recording
• The recording and the open microphone show on the Lock Screen and in the Dynamic Island
• Personal and organization spaces, with sharing and moving between them
• Finished recordings survive a dead network: they queue on the phone and sync themselves once you are back
• English and Traditional Chinese throughout, following your iPhone's language
• System, light, and dark appearance

BRING YOUR OWN STACK

Parley is open source, and the point is that the meeting layer stays yours. On
the desktop you pick the transcription vendor and the model provider that fit
your cost, privacy, language, and latency requirements — Parley is the interface,
not another closed AI bundle. On iPhone, signing in gets you hosted
transcription with no API key to manage and a free tier that covers everyday use.

ONE ACCOUNT, TWO DEVICES

Recordings and transcripts sync to your Parley account, so a meeting you caught
on the phone opens on the Mac app — where the deeper work happens: the report
with clickable timestamps, what each side committed to, action items, a
scorecard on how you delivered, and full-text search across every meeting you
have ever recorded. The phone is the capture end; the desktop is where the
reading happens.

WHAT IT DOES NOT DO

Parley for iPhone is honest about the platform. iOS gives no third-party app
access to system audio, so this app does not record phone calls, FaceTime, or
sound from other apps, and it never pretends otherwise. Online meetings belong
on the Mac app, which can capture system audio properly. The phone owns the room
you are sitting in.

YOUR DATA

Parley uses the microphone only while you record or dictate, and iOS shows its
orange microphone indicator the whole time. If you turn on keeping the
microphone ready after dictation, the indicator stays on for that window, but
nothing is recorded or sent until you tap the mic.
You can delete your account and personal data permanently from Settings →
Account → Delete Account. The privacy policy has the full detail.

Parley is Apache-2.0 licensed. Source: github.com/pathorsAI/parley

## What's New — 1.45

Recordings longer than 2.5 hours are now refused when you import them, with a clear message instead of a long wait for an upload that fails. Re-transcribing a recording that is too long now marks it with the reason and disables Re-transcribe, instead of reporting it as finished.

## What's New — 1.44

Folders, the recording screen, Settings and 後續行動 are reworked. Long-press a folder to give it a colour: blue, teal, green, yellow, purple or rose. A coloured folder shows a dot beside its name, and 資料夾 has 查看全部, a page with every folder as icons or a list. While you record, Parley is a full-screen mode with its own 錄音中 bar, and its 教練 tab shows the desktop's live suggestions: what to open with, a line to say when the other side finishes, and directions during a lull. Settings is four grouped cards, with 連接 AI inside it. 後續行動 items are small cards with the time at the right. Unnamed speakers are now called 說話者 1, 說話者 2 everywhere.

## What's New — 1.43

Filing suggestions, voice-typing cleanup and the microphone-check intro summary now get their prompt and output format from Parley Cloud, so results are steadier. The Library and the meeting screens now match the desktop app. The Library opens on an overview: your folders, recent recordings, and the meeting drafts you set up on your computer, with Start to record from a draft's name, folder and agenda. On the Record tab you can name the meeting and pick its folder before you start, and End opens that meeting's result page. The result page has Summary, Actions, Delivery and Replay: see your speaking pace, filler words and share of the talk, tap a speaker's name to rename them, and find action items grouped by owner. Settings can re-run onboarding.

## What's New — 1.42

The Library and the meeting screens now match the desktop app. The Library opens on an overview: your folders, recent recordings, and the meeting drafts you set up on your computer, with Start to record from a draft's name, folder and agenda. On the Record tab you can name the meeting and pick its folder before you start, and End opens that meeting's result page. The result page has Summary, Actions, Delivery and Replay: see your speaking pace, filler words and share of the talk, tap a speaker's name to rename them, and find action items grouped by owner. Settings can re-run onboarding.

## What's New — 1.41

The Library and the meeting screens now match the desktop app. The Library opens on an overview: your folders, recent recordings, and the meeting drafts you set up on your computer, with Start to record from a draft's name, folder and agenda. On the Record tab you can name the meeting and pick its folder before you start, and End opens that meeting's result page. The result page has Summary, Actions, Delivery and Replay: see your speaking pace, filler words and share of the talk, tap a speaker's name to rename them, and find action items grouped by owner. Settings can re-run onboarding.

## What's New — 1.40

Very long recordings now reach the cloud: meetings longer than about 9 hours upload in parts instead of staying stuck on the phone. Importing a file longer than 5 h 50 min asks first, then splits it into equal parts, each saved as its own recording. Locking the phone right after Stop no longer pauses the upload. Also fixes a crash some devices hit when starting a meeting.

## What's New — 1.39

The first-run setup is redesigned to match the desktop app. The welcome demo shows recording, the transcript and folders on the phone app's own screens. In the microphone check, introduce yourself in one sentence: Parley adds your company and name to your dictionary, so later transcripts get them right.

## What's New — 1.38

A phone call no longer ends your meeting. Parley pauses while you're on the call and picks the recording back up when it ends, in the same recording with the same transcript.

## What's New — 1.37

Pause a meeting and pick it back up: a Pause button sits next to Stop, and nothing is recorded or transcribed until you resume. It is still one recording with one transcript.

Filing is simpler: tap a folder to select it, then Save. Your organizations' folders are in the same picker.

## What's New — 1.36

The Record screen is quieter: nothing sits above the live transcript but the copy button.

## What's New — 1.35

Manage folders on your phone. Long-press a folder in the Library to rename or delete it, or tap + at the end of the folder row to make a new one. Deleting a folder moves its recordings to Unfiled; no recording is ever deleted.

## What's New — 1.34

Settings is simpler. Everything about the Parley keyboard and voice typing now lives on its own Voice typing page, and the long explanations under each setting are down to a line where one is needed.

## What's New — 1.33

Meetings are no longer lost when an upload is refused. If your quota runs out or an upload is cut off, the recording now stays on your phone, and the Library shows how many are waiting. Tap that line to retry, save or delete each one. Waiting recordings also go up as soon as the network comes back or you open the app again.

Deleting a meeting now asks first. A full swipe no longer deletes on its own, and Move to organization, which removes your personal copy, also confirms.

Reading back during a meeting is easier. Scroll up in the live transcript and it stays where you are. When new lines come in, a Latest button takes you back down.

If the microphone permission is off, the record screen now says so and offers a button to Settings. The Library also fits larger text sizes without cutting rows off, and the Parley keyboard works with VoiceOver and Switch Control.

## What's New — 1.32

Long meetings now finish filling in their transcripts. After a meeting, Parley fills in whatever the live transcript missed in the background. Before, leaving the app stopped that work, and the next try uploaded the whole recording again, so a long meeting could stay unfinished. Now it carries on after you leave, and picks up where it stopped when you come back.

Dictation you finish away from the keyboard now lands in your text. If you tap the mic, stop recording in Parley, from the Live Activity or from the lock screen, and then go back to the app you were typing in, the Parley keyboard types the words into the field when it reappears — no more copying them by hand.

## What's New — 1.31

Dictation you finish away from the keyboard now lands in your text. If you tap the mic, stop recording in Parley, from the Live Activity or from the lock screen, and then go back to the app you were typing in, the Parley keyboard types the words into the field when it reappears — no more copying them by hand.

## What's New — 1.30

The Parley keyboard now saves you a lot of trips out to other apps.

Your saved info is one tap away. The card button on the right of the keys keeps your name, phone numbers, addresses, email and ID number, and email, phone and address fields suggest the matching one right above the keys. Your ID number shows only its first and last two characters. All of this stays on your phone.

Bopomofo remembers what you pick: choose the same word twice after the same words and it comes first next time, and touching and holding a candidate lets you say Don't suggest this. When you type several syllables at once it now weighs the whole phrase before choosing, and after you pick, the bar suggests what usually comes next. What it learns stays on your phone and can be reset in Settings.

Voice typing has a new Concise style. Besides removing filler and fixing slips, it drops verbal tics and small talk and writes the shortest sentences that keep your meaning. The previous behaviour is now called Tidy and is still the default. If a polished result is not what you wanted, tap Use original above the keys.

Misheard words are easier to teach: select text in your dictation history and choose Fix this word — one fix is enough. Your personal dictionary now helps recognition directly and syncs with Parley on your computer.

Also: touch and hold the space bar to move the cursor, and the Text Replacement shortcuts you set up in iOS Settings now work in the Parley keyboard.

Recordings the phone re-transcribed, filled in after a gap, or imported from a file keep their timing again, so highlights made from them on your computer no longer all land at 00:00; re-transcribe an affected recording once to fix it.

Also since the last release on the App Store: start recording from the lock screen. Touch and hold the lock screen, tap Customize, and put Parley's Record in place of the flashlight or camera button; the same control works from Control Center and the Action button, and you can ask Siri to "Record with Parley". And tapping Start recording now starts right away, without first asking you to confirm that everyone has agreed. As with any recorder, getting the consent of the people in the room, as the law where you are requires, is up to you.

## What's New — 1.29

Start recording from the lock screen. Touch and hold the lock screen, tap Customize, and put Parley's Record in place of the flashlight or camera button. Press it, unlock, and Parley opens already recording. The same control works from Control Center and the Action button, there is a lock screen widget that does the same, and you can ask Siri to "Record with Parley".

Also since the last release: tapping Start recording now starts recording right away, without first asking you to confirm that everyone has agreed. As with any recorder, getting the consent of the people in the room, as the law where you are requires, is up to you.

## What's New — 1.28

Tapping Start recording now starts recording right away, without first asking you to confirm that everyone has agreed. As with any recorder, getting the consent of the people in the room, as the law where you are requires, is up to you.

## What's New — 1.27

After dictating with the voice keyboard, tap the text to copy all of it. The keyboard confirms with "Copied" in its header, and for your first few dictations it reminds you that the text can be tapped.

The voice keyboard no longer quits on its own after you switch between apps or fields a few times. It was holding on to every copy of itself it had ever shown until iOS closed it.

Typing feels closer to the system keyboard. The Chinese candidate bar keeps up with fast typing, a tap in the gap between two keys types the nearer one, keys light up the moment you touch them and click if Keyboard Clicks is on, holding delete speeds up and then deletes whole words, and English sentences start with a capital letter.

Dictating again within 30 seconds of the last dictation starts right where you are, without opening Parley. A single dictation can now run for 10 minutes instead of 2, the keyboard counts down its last 30 seconds, and whatever you said before the limit is typed. If the connection drops, the words you already said are typed instead of lost.

When a transcript comes back empty or cut short, a recording keeps failing to sync, or the microphone kept dropping, Parley offers to send us the diagnostics in one tap, never your recordings or transcripts. You can also report a problem from Settings, and crash reports are sent automatically; you can turn that off in Settings.

## What's New — 1.26

The voice keyboard no longer quits on its own after you switch between apps or fields a few times. It was holding on to every copy of itself it had ever shown until iOS closed it.

Typing feels closer to the system keyboard. The Chinese candidate bar keeps up with fast typing, a tap in the gap between two keys types the nearer one, keys light up the moment you touch them and click if Keyboard Clicks is on, holding delete speeds up and then deletes whole words, and English sentences start with a capital letter.

Dictating again within 30 seconds of the last dictation starts right where you are, without opening Parley. A single dictation can now run for 10 minutes instead of 2, the keyboard counts down its last 30 seconds, and whatever you said before the limit is typed. If the connection drops, the words you already said are typed instead of lost.

You can report a problem from Settings in one tap, and crash reports are sent automatically. You can turn that off in Settings.

## What's New — 1.25

The sign-in page now has a ring of blue and white light flowing slowly around the screen's edge. It quickens while you sign in and fades as the app opens.

After a dictation, tap the voice keyboard's preview to copy the whole text, not just the lines on screen.

Dictation history now shows whether each entry was polished by AI and, if not, why (too short, timed out, or you skipped it, for example). For polished entries you can switch to the original; copy takes whichever version is showing.

## What's New — 1.24

Chinese transcripts always read in Traditional Chinese. The automatic re-transcription after a meeting — and tapping Re-transcribe — could turn a transcript Simplified; both now come back Traditional, and recordings you already have open in Traditional too.

While recording, drag the top of the controls down to give the live transcript more room. It stays where you leave it, and the stop button is always there.

In the Library, swipe left or right on empty space — between recordings or below them — to move between folders. Swiping on a recording still opens Delete and Download.

The sample recording's transcript no longer runs into the suggestion card when you scroll up.

See Parley polish your words after you stop. When you tap stop on the voice keyboard, the button turns blue right away, and while AI polishes your dictation a wave of light runs through the words, with the three dots on the button lighting in step. Don't want to wait? Tap again to insert the raw text. Long dictations no longer stop at three lines: the text stays on the newest line, and you can scroll back up.

Your first lap through Parley now shows you what it does, instead of listing it. Load the sample call from the Library and a guide walks you through three steps on the recording itself: Parley proposes a title and a folder (accept both in one tap, or pick another from a searchable list), you tap a line to jump the audio there, and you share the transcript — with an analysis prompt and three questions already written — to ChatGPT or Claude. Each step ticks off from the thing you actually did. The sign-in page opens with a short film of the app assembling itself.

Summary and transcript are two pages now. A recording opens on its summary — what was said in a paragraph, the action items, the highlights with their timestamps, the speakers — and the transcript sits one tap away under the same player. Tap a timestamp in the summary and the transcript opens at that line.

Keyboard: hold a key to see it magnified above your finger; the English pane predicts the next word and offers the space you missed; the voice pane's tab is a microphone.

The first time you open the app after an update, a short card tells you what changed.

## What's New — 1.23

See Parley polish your words after you stop. When you tap stop on the voice keyboard, the button turns blue right away, and while AI polishes your dictation a wave of light runs through the words, with the three dots on the button lighting in step. Don't want to wait? Tap again to insert the raw text. Long dictations no longer stop at three lines: the text stays on the newest line, and you can scroll back up.

Your first lap through Parley now shows you what it does, instead of listing it. Load the sample call from the Library and a guide walks you through three steps on the recording itself: Parley proposes a title and a folder (accept both in one tap, or pick another from a searchable list), you tap a line to jump the audio there, and you share the transcript — with an analysis prompt and three questions already written — to ChatGPT or Claude. Each step ticks off from the thing you actually did. The sign-in page opens with a short film of the app assembling itself.

Summary and transcript are two pages now. A recording opens on its summary — what was said in a paragraph, the action items, the highlights with their timestamps, the speakers — and the transcript sits one tap away under the same player. Tap a timestamp in the summary and the transcript opens at that line.

Keyboard: hold a key to see it magnified above your finger; the English pane predicts the next word and offers the space you missed; the voice pane's tab is a microphone.

The first time you open the app after an update, a short card tells you what changed.

## What's New — 1.22

Your first lap through Parley now shows you what it does, instead of listing it.

Load the sample call from the Library and a guide walks you through three steps on the recording itself: Parley proposes a title and a folder (accept both in one tap, or pick another folder from a searchable list), you tap a line to jump the audio there, and you share the transcript — with an analysis prompt and three questions already written — to ChatGPT or Claude. Each step ticks off from the thing you actually did. The sign-in page opens with a short film of the app assembling itself.

Summary and transcript are two pages now, not one long scroll.

A recording opens on its summary — what was said in a paragraph, the action items, the highlights with their timestamps, the speakers — and the transcript sits one tap away under the same player. Tap a timestamp in the summary and the transcript opens at that line. Recordings with no analysis yet offer to generate one with your AI instead of showing an empty page.

Keyboard: hold a key on the English or 注音 pane to see it magnified above your finger; the English pane predicts the next word and offers the space you missed; the voice pane's tab is a microphone.

## What's New — 1.21

What you dictate is kept, so words that never landed are one tap away.

If a dictation didn't make it into the app you were typing in, open Parley and
go to Library › Voice typing. Everything you dictated in the last 30 days is
there, newest first; tap the copy button beside it and paste it where it
belongs. Tap an entry to read it in full, share it, or delete it. The history
stays on your phone and never leaves it. Settings › Voice typing history turns
it off or clears it.

The Parley keyboard stays readable in dark mode, Notes included.

In a few apps, Apple's Notes among them, dark mode drew the candidates above
the keys in near-black on a black keyboard, where they could not be read. The
keys and the words above them now follow the same dark or light setting as the
keyboard behind them, including when you switch dark mode while typing.

Bopomofo is typed where you are typing, and the whole bar above the keys is for candidates.

The syllables you haven't turned into characters yet now appear underlined at
the cursor in the app you're typing in, as they do on the system keyboard,
instead of in a small box beside the candidates. That box is gone, so the bar
has room for more candidates. Pick one and the underline shrinks to what is
left; delete edits the underlined syllables before anything else. If you
dismiss the keyboard or move to another field before choosing, some apps keep
the bare symbols as typed; the next time the keyboard comes up right after
them, Parley swaps them for its best guess. In the rare app that doesn't show
underlined text, the syllables appear in the bar as before.

## What's New — 1.20

The Parley keyboard looks right in dark mode, in every app.

In apps that follow the system's dark mode — Claude and LINE among them — the
keys were drawn white with black letters on a dark keyboard. They now match the
keyboard around them, and change with it when you switch dark mode on or off
while typing.

注音 types Chinese punctuation. 「，」 and 「。」 sit on either side of the space
bar, and the 123 and #+= keys on the 注音 keyboard now bring up full-width
marks — 、？！：；「」（）…～ and more. Tapping space twice ends a sentence with 「。」.

Tap ⌄ at the end of the candidate bar to see every candidate at once, in a grid
where the keys were. Tap one to type it, or ⌃ to go back to the keys.

More candidates stay in view while you type a long phrase: the reading above the
keys now shows its last two syllables instead of all of them, so the candidates
keep most of the bar.

The keyboard is lighter and quicker.

Typing on the 注音 and English keyboards now redraws only what changed — the
bar of candidates above the keys — instead of every key on every tap, so the
keyboard keeps up when you type fast.

It also holds less in memory. Its word lists are never loaded twice at once,
and the ones you are not using are let go when your phone runs short, which
makes the keyboard much less likely to close unexpectedly in the middle of a
sentence.

One wrong 注音 symbol no longer empties the candidate bar.

Mix up two symbols that sound alike — n and l, a retroflex and its flat
twin, a front and a back nasal — or catch the key next to the one you meant,
and the 注音 keyboard still offers the word you were after, right behind the
words that match exactly what you typed, so typing correctly works just as it
did. A syllable no character is read as now commits its closest character on
return instead of the raw 注音. Tones still have to be right.

## What's New — 1.19

Dictating twice in a row stays where you are.

After a dictation, Parley now keeps the microphone for 30 seconds, even with
"Keep the microphone ready" off. Tap the mic again within that time and it
records right in the app you are typing in, instead of bringing Parley forward a
second time. iOS shows the orange microphone dot for those 30 seconds, because
Parley really is holding the microphone; nothing is recorded, transcribed, or
sent until you tap.

A dictation you start right after stopping the last one shows only its own
words. The previous one can no longer flash into it for a moment or be typed a
second time.

Swipe between Voice, English and 注音 from anywhere on the keyboard, including
the empty space on the voice pane, not only from the record button.

While you dictate, delete, return and @ now stay in place, dimmed, instead of
disappearing, so the voice pane no longer looks like it emptied out.

## What's New — 1.18

Dictating twice in a row stays where you are.

After a dictation, Parley now keeps the microphone for 30 seconds, even with
"Keep the microphone ready" off. Tap the mic again within that time and it
records right in the app you are typing in, instead of bringing Parley forward a
second time. iOS shows the orange microphone dot for those 30 seconds, because
Parley really is holding the microphone; nothing is recorded, transcribed, or
sent until you tap.

While you dictate, delete, return and @ now stay in place, dimmed, instead of
disappearing, so the voice pane no longer looks like it emptied out.

## What's New — 1.17

The English keyboard suggests words as you type.

Start a word and the likeliest endings line up above the keys; tap one and it
lands with a space after it. Nothing is ever rewritten on its own: space and
punctuation type exactly what you typed, and a suggestion only goes in when you
tap it. Capitalisation follows what you started.

The voice pane is quieter while you speak. Delete, return and @ step aside for
as long as the microphone is open — nothing has landed in the field yet, so
there was nothing for them to act on — and come back the moment the words do.

And once voice typing is set up, the record button is a microphone. It used to
show an "opens Parley" arrow whenever the app was not already awake in the
background. The first tap after a while may still bring Parley forward once,
but that is how it starts, not something the button needs to warn about.

## What's New — 1.16

Typing 注音 now works the way the system keyboard does.

Type a whole sentence without stopping, and stop finishing every character
before the next one. The keyboard tells one syllable from the next on its own,
and it guesses words from what you have typed so far — ㄋㄏ is already 你好,
before a single vowel or tone. Tones still work — space is the first tone, as
before — and they sharpen the guess rather than being the price of moving on.
Words and characters line up above the keys as you go: tap one to take it, or
press return to take the best guess for everything still pending. Punctuation
from the 123 plane commits what you were typing first instead of landing in
front of it.

Delete moved to where your thumb expects it: the right end of the bottom
symbol row, where the system's 注音 keyboard keeps it.

The voice, English and 注音 panes are now named tabs at the top of the
keyboard, so switching is something you can see rather than something to
discover. Swiping still works, from anywhere on the keyboard: start on a key
and the pane follows your finger, and the key under it is not typed.

And dictation stops taking a detour through Parley on every tap. A Parley that
is still awake in the background answers the keyboard's mic where you are, and
only comes forward when iOS will not let it record from the background.

## What's New — 1.15

Voice typing now says so on the Lock Screen, and the record button listens.

Swipe the keyboard away mid-sentence and Parley is still listening — which
until now was something you could only find out by bringing the keyboard back.
Now it moves to the Dynamic Island and the Lock Screen, with the time running,
so you can see it without unlocking.

It also covers the quiet state that was hardest to explain: when you have asked
Parley to keep the microphone ready between dictations, the card says the
microphone is open, says plainly that nothing is being recorded, counts down how
long is left, and lets you end it in one tap.

None of your words appear on the card, in either state. A Lock Screen is a
public surface, and what you are dictating stays inside the app.

The record button follows your voice. It used to pulse on a loop whether or not
anyone was speaking; now it swells with what you actually say and rings ripple
out from it, and in silence it is completely still.

And you can feel more of it. Opening the microphone is a rising two-beat rather
than a single tap that got lost against the keyclick. Swiping the keyboard away
while a dictation is still running has its own falling one, so you know the
microphone stayed behind without looking. Stopping a recording has a beat that
comes to rest. And if iOS takes the microphone — its own dictation key sits just
below this keyboard, and it is easy to hit by mistake — you feel that too,
instead of talking on into nothing.

## What's New — 1.14

Everything here is a fix, and most of it is something 1.13 got wrong.

Re-transcribe stops pretending. It would say it was working when nothing was
running, and there was no way to retry short of force-quitting Parley — a job
interrupted by locking the phone was simply lost. It now picks itself back up
when you come back to Parley, a job that is waiting says so instead of showing
a spinner that means nothing, and there is a Start now button beside it. When
a re-run fails it now tells you, rather than spinning on in silence. One
failed job no longer blocks every recording queued behind it, and a re-run you
asked for is only counted against your limit once.

The transcript scrolls again. Two invisible strips down the left and right
edges — the ones that play at 2× while you hold them — were catching the
scroll before it reached the page. They still hold 2×, and they no longer
swallow anything else.

Dragging the timeline moves the transcript with it, including while paused,
which is exactly when you are dragging to a point to read what was said
there.

A name you type is the name that gets saved. Renaming from the filing card
used to put the suggested name back over yours unless you happened to
dismiss the suggestion first. Accepting the same new folder twice no longer
creates it twice. And a recording you renamed is no longer overwritten hours
later by a background job still holding the name it had at the start.

Discard is a button you can see. While recording it was a line of grey text
that read like a caption; it is a real control now, with a target you can
actually hit.

## What's New — 1.13

Recordings can be played back on the phone. Meetings recorded here now stay
on the phone (Settings → Keep audio on this phone, on by default), and a
recording made elsewhere can be downloaded from its row, its long-press menu,
or the transcript screen. Open a recording and a player sits under the title:
the whole meeting as a waveform, drag it to scrub — lift your finger higher
while dragging for finer control — a speed control from 0.75× to 2×, and
hold the edge of the transcript to play at 2× while you hold. The transcript
follows the audio and marks who is talking, and tapping a timecode — or
anywhere in a turn's text — jumps the audio there.

Search inside a transcript. Tap the magnifying glass on a recording, type,
and every match is highlighted in place, with a count and next/previous
arrows at the bottom; tapping a highlighted match plays from that turn. The
library search still covers titles and snippets — this one covers the words.

A recording can be transcribed again. When the transcript came up thin or
wrong — the relay dropped out, the room was loud — open the recording, tap ⋯
and choose Re-transcribe. The whole audio goes through transcription once
more and the words are swapped in when it comes back; the speaker names,
highlights and folder you already had stay exactly as they were. It uses your
account's transcription hours the same as a new meeting would, and each
recording can be re-run three times.

The app looks different. The page is white, the text is ink, and blue is
reserved for what is happening right now: the person speaking, the live
waveform, the thing you can tap. Speakers are Speaker A, B and C instead of
numbers. While recording there is a real waveform — calm, rounded and pale —
and a Discard action for a recording that should not have started, so a
mis-tap no longer leaves a two-second file in the library.

After a recording, the suggested name and folder are one card and one
decision: save as suggested, adjust, or skip.

In the library, swipe across the header to move between folders, and the
import button no longer wears a download arrow.

The keyboard admits when the microphone is gone. If iOS's own dictation takes
the microphone mid-session, the voice pane now says so and a tap starts a
fresh session, instead of showing ⏹ over silence until Parley was force-quit.

Since 1.7, also: the phone names and files its own recordings; an audio file
from anywhere can be imported and transcribed here; and a meeting whose live
transcript came up short is transcribed again from the audio.

## What's New — 1.12 (never reached the store — folded into 1.13)

Recordings can be played back on the phone. Meetings recorded here now stay
on the phone (Settings → Keep audio on this phone, on by default), and a
recording made elsewhere can be downloaded from its row, its long-press menu,
or the transcript screen. Open a recording and a player sits under the title:
the whole meeting as a waveform, drag it to scrub — lift your finger higher
while dragging for finer control — a speed control from 0.75× to 2×, and
hold the edge of the transcript to play at 2× while you hold. The transcript
follows the audio, marks who is talking, and tapping any timecode jumps
there.

The app looks different. The page is white, the text is ink, and blue is
reserved for what is happening right now: the person speaking, the live
waveform, the thing you can tap. Speakers are 講者 A, B and C instead of
numbers. While recording there is a real waveform, and a Discard action for a
recording that should not have started, so a mis-tap no longer leaves a
two-second file in the library.

After a recording, the suggested name and folder are one card and one
decision: save as suggested, adjust, or skip.

In the library, swipe across the header to move between folders, and the
import button no longer wears a download arrow.

The keyboard admits when the microphone is gone. If iOS's own dictation takes
the microphone mid-session, the voice pane now says so and a tap starts a
fresh session, instead of showing ⏹ over silence until Parley was force-quit.

Since 1.7, also: the phone names and files its own recordings; an audio file
from anywhere can be imported and transcribed here; and a meeting whose live
transcript came up short is transcribed again from the audio.

## What's New — 1.7

Dictation now lays your words out, not just tidies them up. The polish pass
added in 1.6 was told to keep your own wording wherever it could, and that one
instruction quietly forbade most of the repairs worth making. It may now
reorder a sentence, merge two, split one that ran too long, repair a word the
recogniser misheard, and turn a spoken "第一點… 第二點…" into an actual
numbered list. What it still may not do is add anything you did not say, drop
anything you did, or treat your dictation as a question to answer.

A dictation you regret no longer has to be delivered before it can be deleted.
While a session is live, ✕ now sits beside ⏹ on the voice pane: it cuts the
session, throws the transcript away, and pastes nothing — so a false start
stops having to land in your document first, for you to then hold ⌫ through.
⏹ still means deliver.

And dictation no longer goes deaf. If the microphone had been torn down behind
the app's back, the next session would attach to it anyway and listen to
silence, with no way out but force-quitting Parley. The app now checks that the
microphone is genuinely running rather than merely present, and opens a fresh
one when it is not.

## What's New — 1.6.2

Dictation sends you back to the app you were typing in again. A version check,
written when the newest iOS looked like it had closed that path, was switching
the trip off on devices where it still works — so it never happened and you had
to swipe back yourself.

The app no longer guesses. It makes the trip once, watches whether it actually
happened, and remembers the answer for that exact iOS build: a device that can
get back keeps getting back, one that cannot stops trying after two attempts,
and an iOS update lets it find out again. Nothing else about dictation changes —
when the return does not happen, the same swipe-back guidance appears as before.

## What's New — 1.6.1

Dictation now arrives written, not transcribed. When a session ends, Parley makes
one cleanup pass over the text before the keyboard inserts it: filler words go,
punctuation lands where you meant it, and a long stretch breaks into paragraphs.
What you said in a hurry reads like something you typed.

It stays in your language. Traditional Chinese comes back Traditional — a result
that drifted into Simplified is discarded rather than pasted — and the words you
have taught the personal dictionary are protected through the pass and reapplied
after it, so a correction you made by hand always wins.

The pass costs a moment at the end of a dictation, and it can only help: on a
timeout, with no network, signed out, or if the result comes back wrong in any
way, the keyboard pastes the raw transcript exactly as it did before. Turn it off
in Settings → Voice keyboard → Polish with AI.

The keyboard now answers you. Starting a dictation gives one solid tap, and the
words landing in your field give the two-beat pattern iOS uses for anything that
finished — so you can start speaking and know it took, and look up only when you
feel it arrive. Both need Full Access, which is the only way iOS lets a keyboard
play haptics at all; without it nothing else changes.

## What's New — 1.5

The keyboard grew up in this release:

- New Bopomofo (Zhuyin) keyboard — swipe between the voice, English, and
  Traditional Chinese panes, and choose which keyboards you carry in Settings.
- The voice pane now says exactly what a tap will do: when the microphone window
  is open you dictate right where you are; when Parley still needs setting up,
  the button honestly opens the app instead of pretending to listen.
- Dictation now lands in your document in one piece when the session ends,
  instead of streaming in word by word — cleaner to read, easier to edit.
- Personal dictionary: fix a word right after dictating and Parley learns your
  spelling for next time. Review, add, or remove entries in Settings → Personal
  dictionary.

## What's New — 1.4.2

Dictation can stop leaving the app you are typing in. Turn on a microphone
window in Settings — five minutes, fifteen, or an hour — and after a dictation
Parley keeps the microphone for that long, so the next tap on the keyboard's mic
types where you already are instead of opening Parley. iOS shows the orange
microphone dot for the whole window, because Parley really is holding the
microphone: nothing is recorded, transcribed or sent until you tap the mic, and
sound that arrives before then is thrown away as it comes in. It is off until you
turn it on, every window ends on its own, and you can end one early from
Settings, from the record screen, or from the keyboard.

Losing the connection is now a pause rather than the end. A network drop
mid-sentence used to finish the recording and show an error; the transcript now
reconnects on its own, keeps the audio from the gap instead of discarding it, and
only gives up once it really cannot get back.

The voice half of the keyboard was drawn like a keyboard, and it isn't one:
nothing on it types a letter. It is now a round record button in the middle of
the pane, with delete and return as small round keys under your right thumb and
@ in the bottom-left corner. Return used to be the widest key on the keyboard
and the least pressed one.

You can watch the words arrive. The sentence being transcribed sits above the
button, with the part already placed in your text in a lighter grey — dictation
used to look like words that appeared and then vanished.

The globe key now appears only where iOS doesn't already draw one. 1.3 put it on
every device; on iPhone X and later the system already places its own globe and
dictation keys below any keyboard, this one included, so ours was a second copy
taking up a slot. On the phones without that strip it is still there, and the
system Chinese keyboard is still one tap away.

Swiping between voice and typing follows your finger instead of jumping when you
let go, and the keyboard no longer changes height as you cross between them.

Recording holds on to the microphone better. A recording survives leaving the
foreground, one tap on record means one recording and not two, and the
microphone permission prompt now survives the hand-off from the keyboard —
coming back with permission granted starts dictation instead of stranding you.

## What's New — 1.3

The keyboard is a keyboard now. Next to voice it has a full English layout —
letters, numbers, symbols, hold-to-repeat delete — and the keys you reach for
in the middle of dictating without leaving the mic: return, @, and delete.
Swipe left or right across the keyboard to move between the two.

The globe key is on every device now, so the system Chinese keyboard is one tap
away and holding it opens the picker. Parley does not ship its own Bopomofo
layout; the way out of this keyboard is no longer hidden on some phones.

The keyboard also lines up with the screen. It used to paint its own background
over the system's, which left a seam along the bottom edge and a top corner that
did not match — it now sits in the system's own input view, at the system's own
key metrics.

Transcript text can be selected and copied, while it is still being transcribed
and not only after. Copy one line from its context menu, or the whole transcript
from the toolbar.

And the app looks like Pathors: brand blue, a lighter page, and the type the rest
of Pathors is set in.

## What's New — 1.1

Voice typing comes to the phone. Add the Parley keyboard and dictate into any
app — Messages, Mail, Notes, anything with a text field — using the same
transcription that runs your meetings. Put it on the Action Button and it starts
without a keyboard switch at all.

Also in this release: the app now speaks English as well as Traditional Chinese
and follows your iPhone's language; a welcome screen explains what an account
gets you before asking for one; and the record button is never dead — if a
session expires it opens sign-in instead of doing nothing.

## What's New — 1.0 (superseded, kept for history)

First release of Parley for iPhone: in-person meeting recording, live
transcription, cloud sync, personal and organization libraries, offline retry,
and account management.

## Notes on the choices here

- **The name carries two search terms.** "Parley" alone tells the App Store
  nothing about what the app is; "Parley: Dictation & Meetings" keeps the brand
  first and buys the words people actually search. (An earlier draft used
  "Parley: Meeting Recorder"; the keyboard shipped in 1.1 and dictation earned
  the top billing.)
- **The subtitle leads with voice typing** — "Voice typing + meeting notes".
  Thirty characters buys about one and a half ideas, and dictation is the one
  someone can act on in the thirty seconds after install; the recorder is what
  the screenshots open on, so the two do not compete for the same glance.
- **"What it does not do" is deliberate.** Saying plainly that the app cannot
  record calls costs nothing with buyers who want a meeting recorder, and heads
  off the one-star reviews from people who install it expecting a call recorder.
