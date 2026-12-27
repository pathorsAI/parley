package com.pathors.parley.meeting

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.pathors.parley.BuildConfig
import com.pathors.parley.MainActivity
import com.pathors.parley.R
import com.pathors.parley.feedback.Log
import com.pathors.parley.parleyContainer
import com.pathors.parley.screenshot.DemoMode
import java.text.DateFormat
import java.util.Date
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

private const val TAG = "MeetingService"

/**
 * Keeps a [MeetingSession] recording while the app is in the background.
 *
 * Android will feed a backgrounded app silence (or kill it) unless a
 * `microphone`-typed foreground service is running, so the service *is* the
 * recording as far as the platform is concerned. It owns no state of its own: the
 * session lives in [activeSession] so a screen can rebind to a recording that
 * started before it existed. The service stops once the session settles, which
 * is as soon as the recording is safe in the upload queue: the upload itself
 * carries on on the application scope, kept from being frozen — and finished if
 * the process dies — by the system job the session schedules
 * (`upload/BackfillJob`), never by this microphone-typed service.
 *
 * Started with [start] once RECORD_AUDIO is granted; stopped with [requestStop].
 *
 * ## The startForeground contract
 *
 * Every path out of [onStartCommand] must have called `startForeground` at
 * least once on this instance before the instance is allowed to stop.
 * `startForegroundService()` promises the platform a notification within a few
 * seconds, and an instance that stops without ever posting one is killed with
 * `ForegroundServiceDidNotStartInTimeException` — a crash in the user's face,
 * not a log line. The paths that only want to stop (the stop action landing on
 * a fresh process, a start that finds nothing to do, the demo action in a
 * release build) therefore go through [ensureForeground] first: the
 * notification flashes up for an instant, which is cheap, and the process
 * survives, which is not.
 *
 * `startForeground` itself can be refused — from the background on Android 12+
 * (`ForegroundServiceStartNotAllowedException`), or without the microphone on
 * Android 14+ (`SecurityException`). A refusal is not allowed to crash the
 * app: see [foregroundRefused] for what happens to a recording caught by one.
 */
class MeetingService : Service() {

    /**
     * True once `startForeground` has been called on this instance. See the
     * class docs — this is the flag the whole contract hangs off. `@Volatile`
     * because [stopRecording] clears it from the application scope's thread
     * once the upload tail has finished.
     */
    @Volatile
    private var inForeground = false

    /**
     * Watches the session this instance started or adopted. Main-immediate so a
     * terminal state is acted on in the same frame the session publishes it.
     */
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var observerJob: Job? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                // The notification action survives the process: this can be the
                // first thing a brand-new instance is asked to do.
                ensureForeground()
                stopRecording()
                return START_NOT_STICKY
            }

            ACTION_DISCARD -> {
                ensureForeground()
                discardRecording()
                return START_NOT_STICKY
            }

            ACTION_PAUSE, ACTION_RESUME -> {
                handlePauseOrResume(pause = intent.action == ACTION_PAUSE)
                return START_NOT_STICKY
            }

            ACTION_KEEP_RECORDING -> {
                handleKeepRecording()
                return START_NOT_STICKY
            }

            ACTION_DEMO_NOTIFICATION -> {
                handleDemoNotification(intent)
                return START_NOT_STICKY
            }
        }
        startOrAdoptSession()
        return START_NOT_STICKY
    }

    /** Pause or resume the active session from a notification action. */
    private fun handlePauseOrResume(pause: Boolean) {
        if (!ensureForeground()) {
            foregroundRefused()
            return
        }
        val session = _activeSession.value
        if (session == null) {
            stopSelfAndForeground()
            return
        }
        // A fresh instance (the action outlived the old one) has to
        // watch the session too, or the notification never flips.
        if (observerJob == null) observe(session)
        if (pause) session.pause() else session.resume()
    }

    /** "Keep recording", from the silence prompt on screen or in the notification. */
    private fun handleKeepRecording() {
        if (!ensureForeground()) {
            foregroundRefused()
            return
        }
        val session = _activeSession.value
        if (session == null) {
            stopSelfAndForeground()
            return
        }
        if (observerJob == null) observe(session)
        session.keepRecording()
    }

    /** The notification and nothing else — see [startDemoNotification]. */
    private fun handleDemoNotification(intent: Intent) {
        if (!BuildConfig.DEBUG || !DemoMode.isActive) {
            ensureForeground()
            stopSelfAndForeground()
            return
        }
        createChannel()
        // Back-date the chronometer so it agrees with the elapsed time the
        // demo session is already showing on screen. A video in which the
        // notification says 00:28 while the app says 2:02 reads as a bug.
        val elapsed = intent.getLongExtra(EXTRA_DEMO_ELAPSED_MS, 0L)
        if (!startForegroundNotification(System.currentTimeMillis() - elapsed)) stopSelfAndForeground()
    }

    /** No action: start a new recording, adopt one in progress, or leave. */
    private fun startOrAdoptSession() {
        val session = _activeSession.value
        when {
            // beginRecording() posts the notification itself, with the
            // recording's own start time — don't ensureForeground() first or the
            // chronometer gets posted twice.
            session == null -> beginRecording()

            session.state.value.isInProgress -> {
                if (ensureForeground()) observe(session) else foregroundRefused()
            }

            // A session that has finished but has not been cleared yet (the
            // outcome still on screen until Done or Back). There is nothing to
            // record and nothing to adopt, so all that is left is to leave.
            else -> {
                ensureForeground()
                stopSelfAndForeground()
            }
        }
    }

    /**
     * Post the ongoing notification if this instance has not already. The
     * guard against stopping without ever having started foreground — see the
     * class docs. False when the platform refused; the paths that were only
     * going to stop anyway carry on regardless.
     */
    private fun ensureForeground(): Boolean {
        if (inForeground) return true
        createChannel()
        return startForegroundNotification(System.currentTimeMillis())
    }

    /**
     * The platform would not let this instance into the foreground, so the
     * microphone is no longer ours. A recording under way is saved through the
     * interrupted path — the same one [onDestroy] takes — rather than left
     * capturing silence; with nothing recording, the service just stops. See
     * [ForegroundRefusal].
     */
    private fun foregroundRefused() {
        val session = _activeSession.value
        if (session == null || ForegroundRefusal.plan(session.state.value) == ForegroundRefusal.Plan.STOP) {
            stopSelfAndForeground()
            return
        }
        val container = applicationContext.parleyContainer
        // The application scope, as in [stopRecording]: the save must outlive
        // this instance.
        container.appScope.launch {
            runCatching {
                session.stopInterrupted(
                    MeetingFailure.MIC_UNAVAILABLE,
                    "the recording service was refused the foreground",
                )
            }
            container.drainPendingBackfills()
            stopSelfAndForeground()
        }
    }

    /**
     * Stop the service when the session reaches a terminal state on its own.
     *
     * A capture that ends without anyone calling [requestStop] — the microphone
     * was taken, the token expired, the encoder died — leaves the session
     * finished or failed and nothing else happens, so without this the
     * microphone foreground service and its "Recording a meeting" notification
     * would sit there until the user killed the app.
     *
     * [MeetingState.Finished] is watched as well as [MeetingState.Failed]
     * because an interrupted recording now *saves* and therefore finishes, where
     * it used to be thrown away and reported as a failure. The ordinary stop
     * path reaches the same state through [stopRecording], which stops the
     * service itself; both are idempotent, so the overlap is harmless.
     */
    private fun observe(session: MeetingSession) {
        observerJob?.cancel()
        observerJob = serviceScope.launch {
            launch { session.silencePrompt.collect { onSilencePrompt(session) } }
            var previous: MeetingState? = null
            session.state.collect { state ->
                onSessionState(session, previous, state)
                previous = state
            }
        }
    }

    /**
     * The silence guard asking, or no longer asking: the notification carries
     * the question and its two answers, so a phone in a pocket can be answered
     * without opening Parley.
     */
    private fun onSilencePrompt(session: MeetingSession) {
        val state = session.state.value
        if (inForeground && state.isInProgress) repostNotification(session, state)
    }

    private fun onSessionState(session: MeetingSession, previous: MeetingState?, state: MeetingState) {
        if (state is MeetingState.Failed || state is MeetingState.Finished) {
            if (endedBySilence(state)) postEndedBySilence()
            stopSelfAndForeground()
        }
        val pauseEdge = state == MeetingState.Paused ||
            (state == MeetingState.Recording && previous == MeetingState.Paused)
        if (pauseEdge && inForeground) repostNotification(session, state)
    }

    private fun endedBySilence(state: MeetingState): Boolean = when (state) {
        is MeetingState.Finished -> state.interruptedBy == MeetingFailure.SILENCE
        is MeetingState.Failed -> state.reason == MeetingFailure.SILENCE
        else -> false
    }

    /**
     * Say that the silence guard ended the meeting, and that it is saved. The
     * person it is for walked away from the phone, so the record screen's line
     * alone would wait until they happen to open Parley; this is there when
     * they next look at the phone. Its own id, because the ongoing
     * notification leaves with the service.
     */
    private fun postEndedBySilence() {
        val notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_recording)
            .setContentTitle(getString(R.string.notification_silence_ended_title))
            .setContentText(getString(R.string.notification_silence_ended_text))
            .setContentIntent(openApp())
            .setAutoCancel(true)
            .setSilent(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .build()
        getSystemService(NotificationManager::class.java)?.notify(ENDED_NOTIFICATION_ID, notification)
    }

    /**
     * `notify`, not `startForeground` again: a microphone-typed
     * `startForeground` from the background is what Android 14 restricts.
     */
    private fun repostNotification(session: MeetingSession, state: MeetingState) {
        val notification = buildNotification(
            paused = state == MeetingState.Paused,
            whenMs = System.currentTimeMillis() - session.elapsedMs.value,
            asking = session.silencePrompt.value,
        )
        getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, notification)
    }

    private fun beginRecording() {
        createChannel()
        val startedAt = System.currentTimeMillis()
        // Refused before a single sample was captured: there is nothing to
        // save, and starting a session now would only record silence.
        if (!startForegroundNotification(startedAt)) {
            stopSelfAndForeground()
            return
        }
        val session = applicationContext.parleyContainer.newMeetingSession(
            context = applicationContext,
            title = defaultTitle(this, startedAt),
        )
        _activeSession.value = session
        // The last meeting's "ended after a long silence" is old news now.
        getSystemService(NotificationManager::class.java)?.cancel(ENDED_NOTIFICATION_ID)
        observe(session)
        session.start()
    }

    private fun stopRecording() {
        val session = _activeSession.value
        if (session == null) {
            stopSelfAndForeground()
            return
        }
        // Deliberately the application scope, not a service scope: `stop()` also
        // finalizes the file and uploads it, and must survive `stopSelf()`.
        applicationContext.parleyContainer.appScope.launch {
            runCatching { session.stop() }
            // Hand whatever is still waiting (an upload that did not make it,
            // a transcript to backfill) to the system job, which outlives this
            // process and runs once there is a network.
            applicationContext.parleyContainer.drainPendingBackfills()
            stopSelfAndForeground()
        }
    }

    /**
     * Throw the recording away at the user's request.
     *
     * The counterpart to [stopRecording], and the only path here that destroys
     * anything. Every failure ending now saves instead, so the promise the
     * confirmation dialog makes — nothing is saved or uploaded — has to be kept
     * by an action that says so, not by a side effect of disposal.
     */
    private fun discardRecording() {
        val session = _activeSession.value
        if (session == null) {
            stopSelfAndForeground()
            return
        }
        // The application scope for the same reason [stopRecording] uses it: the
        // session must finish releasing the microphone and deleting the file
        // even though `stopSelf()` is about to take the service down.
        applicationContext.parleyContainer.appScope.launch {
            runCatching { session.discard() }
            // The name and folder were this meeting's, and it is gone.
            MeetingDraft.clear()
            _activeSession.value = null
            session.dispose()
            stopSelfAndForeground()
        }
    }

    /** Safe to call twice, and safe to call from [clear] on another thread. */
    private fun stopSelfAndForeground() {
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        inForeground = false
        stopSelf()
    }

    override fun onDestroy() {
        super.onDestroy()
        if (instance === this) instance = null
        serviceScope.cancel()

        // A session still recording when the service dies (task swiped away, low
        // memory) has lost its permission to hold the microphone. That is one
        // fact, and it used to be treated as two: the capture was torn down
        // *and* the audio deleted, so swiping the app away threw the meeting out
        // with the microphone. Releasing the input and destroying the recording
        // are unrelated decisions — only the first of them follows from the
        // service going away.
        //
        // Deliberately the application scope, not the (already cancelled)
        // service scope: closing the container and writing the upload manifest
        // has to outlive this instance, exactly as the ordinary stop does.
        val session = _activeSession.value ?: return
        val state = session.state.value
        if (!state.isInProgress) return
        applicationContext.parleyContainer.appScope.launch {
            runCatching {
                session.stopInterrupted(
                    MeetingFailure.MIC_UNAVAILABLE,
                    "the recording service was destroyed",
                )
            }
            applicationContext.parleyContainer.drainPendingBackfills()
        }
    }

    private fun openApp(): PendingIntent = PendingIntent.getActivity(
        this,
        0,
        Intent(this, MainActivity::class.java)
            .setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK),
        PendingIntent.FLAG_IMMUTABLE,
    )

    /**
     * @param asking the silence guard is asking whether the meeting is over:
     *   the notification carries the question, with Keep recording and End
     *   meeting in place of Pause and Stop.
     */
    private fun buildNotification(paused: Boolean, whenMs: Long, asking: Boolean = false): Notification {
        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_recording)
            .setContentIntent(openApp())
            .setOngoing(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
        if (asking && !paused) {
            return builder
                .setContentTitle(getString(R.string.notification_silence_prompt_title))
                .setContentText(getString(R.string.notification_silence_prompt_text))
                .setWhen(whenMs)
                .setShowWhen(true)
                .setUsesChronometer(true)
                .addAction(0, getString(R.string.action_keep_recording), serviceAction(ACTION_KEEP_RECORDING, 4))
                .addAction(0, getString(R.string.action_end_meeting), serviceAction(ACTION_STOP, 1))
                .build()
        }
        if (paused) {
            builder
                .setContentTitle(getString(R.string.notification_title_paused))
                .setContentText(getString(R.string.notification_text_paused))
                .setUsesChronometer(false)
                .setShowWhen(false)
                .addAction(0, getString(R.string.action_resume_recording), serviceAction(ACTION_RESUME, 3))
        } else {
            builder
                .setContentTitle(getString(R.string.notification_title))
                .setContentText(getString(R.string.notification_text))
                // The platform renders the elapsed time for us, so nothing has to
                // wake up once a second just to redraw a clock.
                .setWhen(whenMs)
                .setShowWhen(true)
                .setUsesChronometer(true)
                .addAction(0, getString(R.string.action_pause_recording), serviceAction(ACTION_PAUSE, 2))
        }
        return builder
            .addAction(0, getString(R.string.action_stop), serviceAction(ACTION_STOP, 1))
            .build()
    }

    private fun serviceAction(action: String, requestCode: Int): PendingIntent =
        PendingIntent.getService(
            this,
            requestCode,
            Intent(this, MeetingService::class.java).setAction(action),
            PendingIntent.FLAG_IMMUTABLE,
        )

    /**
     * Post the notification and enter the foreground. False, and logged, when
     * the platform refuses — never a crash; the pattern `ime/DictationService`
     * uses.
     */
    private fun startForegroundNotification(startedAt: Long): Boolean {
        val notification = buildNotification(paused = false, whenMs = startedAt)
        return try {
            ServiceCompat.startForeground(
                this,
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
            )
            inForeground = true
            true
        } catch (e: IllegalStateException) {
            // ForegroundServiceStartNotAllowedException (API 31+) is one of these.
            Log.w(TAG, "foreground start refused", e)
            false
        } catch (e: SecurityException) {
            // A microphone-typed foreground service without RECORD_AUDIO (API 34+).
            Log.w(TAG, "foreground start refused", e)
            false
        }
    }

    private fun createChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.notification_channel_name),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = getString(R.string.notification_channel_description)
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    companion object {
        private const val ACTION_STOP = "com.pathors.parley.action.STOP_MEETING"
        private const val ACTION_DISCARD = "com.pathors.parley.action.DISCARD_MEETING"
        private const val ACTION_PAUSE = "com.pathors.parley.action.PAUSE_MEETING"
        private const val ACTION_RESUME = "com.pathors.parley.action.RESUME_MEETING"
        private const val ACTION_KEEP_RECORDING = "com.pathors.parley.action.KEEP_RECORDING"
        private const val ACTION_DEMO_NOTIFICATION = "com.pathors.parley.action.DEMO_NOTIFICATION"
        private const val EXTRA_DEMO_ELAPSED_MS = "com.pathors.parley.extra.DEMO_ELAPSED_MS"
        private const val CHANNEL_ID = "meeting-recording"
        private const val NOTIFICATION_ID = 1001

        /** "Ended after a long silence" — outlives the service, unlike [NOTIFICATION_ID]. */
        private const val ENDED_NOTIFICATION_ID = 1002

        /**
         * The live instance, so [clear] can stop a service the UI has finished
         * with. `@Volatile` because it is written on the main thread and read
         * from wherever [clear] is called.
         */
        @Volatile
        private var instance: MeetingService? = null

        private val _activeSession = MutableStateFlow<MeetingSession?>(null)

        /**
         * The meeting currently being recorded, or the one that just finished and
         * has not been acknowledged yet. Process-scoped on purpose: a Service is
         * not a place to hold state a screen needs to survive rotation.
         */
        val activeSession: StateFlow<MeetingSession?> = _activeSession.asStateFlow()

        /**
         * Start recording. RECORD_AUDIO must already be granted. False when the
         * platform refused to start the service (logged): nothing is recording.
         */
        fun start(context: Context): Boolean =
            startService(context, Intent(context, MeetingService::class.java))

        /**
         * Show the real ongoing notification without recording anything — debug
         * builds in demo mode only.
         *
         * Google Play's foreground-service declaration requires a video of the
         * ongoing notification, and demo mode otherwise never starts this service
         * at all (`MeetingScreen` swaps in `DemoMeetingSession`), so the shot Play
         * cares about most would be the one shot impossible to capture. This runs
         * the genuine article — same channel, same chronometer, same stop action,
         * same `FOREGROUND_SERVICE_TYPE_MICROPHONE` — with no [MeetingSession]
         * behind it, so demo mode's "no microphone, no network, no residue"
         * promise still holds. Only the transcript on screen is fixture.
         *
         * [elapsedMs] is the time the demo session already claims to have been
         * recording, so the notification's chronometer starts from the same place
         * as the timer on screen instead of from zero.
         *
         * Caller must hold RECORD_AUDIO: from Android 14 the platform refuses a
         * `microphone`-typed foreground service without it. See
         * `android/AppStore/assets/README.md` for the capture procedure.
         */
        fun startDemoNotification(context: Context, elapsedMs: Long = 0L) {
            if (!BuildConfig.DEBUG || !DemoMode.isActive) return
            startService(
                context,
                Intent(context, MeetingService::class.java)
                    .setAction(ACTION_DEMO_NOTIFICATION)
                    .putExtra(EXTRA_DEMO_ELAPSED_MS, elapsedMs),
            )
        }

        /** Stop, save and upload. The session stays in [activeSession] until [clear]. */
        fun requestStop(context: Context): Boolean =
            startService(context, Intent(context, MeetingService::class.java).setAction(ACTION_STOP))

        /** Pause the recording; the microphone is released until [requestResume]. */
        fun requestPause(context: Context): Boolean =
            startService(context, Intent(context, MeetingService::class.java).setAction(ACTION_PAUSE))

        /** Resume a paused recording on the same file. */
        fun requestResume(context: Context): Boolean =
            startService(context, Intent(context, MeetingService::class.java).setAction(ACTION_RESUME))

        /** Answer the silence prompt: the meeting is still on. */
        fun requestKeepRecording(context: Context): Boolean =
            startService(context, Intent(context, MeetingService::class.java).setAction(ACTION_KEEP_RECORDING))

        /**
         * Throw the recording away: no file, no upload, no library entry.
         *
         * Distinct from [clear], which only lets go of a session whose fate is
         * already settled. Discarding is a decision, and after the failure paths
         * learned to preserve audio it is the one decision that deletes.
         */
        fun requestDiscard(context: Context): Boolean =
            startService(context, Intent(context, MeetingService::class.java).setAction(ACTION_DISCARD))

        /**
         * `startForegroundService`, refused without a crash. Android 12+ throws
         * `ForegroundServiceStartNotAllowedException` (an [IllegalStateException])
         * when the app may not start one from where it is, and 14+ a
         * [SecurityException] for a microphone-typed service it may not run.
         * Either is logged and reported as false.
         */
        private fun startService(context: Context, intent: Intent): Boolean = try {
            ContextCompat.startForegroundService(context, intent)
            true
        } catch (e: IllegalStateException) {
            Log.w(TAG, "could not start the meeting service: ${intent.action ?: "start"}", e)
            false
        } catch (e: SecurityException) {
            Log.w(TAG, "could not start the meeting service: ${intent.action ?: "start"}", e)
            false
        }

        /**
         * The UI has read the final state; let the session go — and with it any
         * service instance still standing. A failed capture stops the service
         * through its own state observer, but a start command that raced the
         * clear can leave one behind with nothing to do.
         */
        fun clear() {
            val session = _activeSession.value
            _activeSession.value = null
            session?.dispose()
            instance?.stopSelfAndForeground()
        }

        /** "Meeting 9 Aug 2025, 15:20" in the device's locale and format. */
        fun defaultTitle(context: Context, atMs: Long): String {
            val stamp = DateFormat
                .getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT)
                .format(Date(atMs))
            return context.getString(R.string.meeting_title_format, stamp)
        }
    }
}
