package com.potatomotato.helm.notify

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.os.Build
import com.potatomotato.helm.R
import com.potatomotato.helm.voice.ParkedPress
import com.potatomotato.helm.voice.PttKey

/**
 * The talk key was pressed and Android did not let Helm come forward: one row,
 * however many presses, whose tap opens Helm and starts the call.
 *
 * It names no session, because it can show on a locked phone. With the screen
 * off or locked its full-screen intent opens Helm without a tap, where Android
 * grants that; the lock rule was weighed before the press was parked.
 */
object PttPrompt {
    private const val CHANNEL_ID = "helm_ptt"
    private const val NOTIFICATION_ID = 4

    /** False when the user has turned these notifications off: nothing would be seen. */
    fun show(context: Context, ticket: String): Boolean {
        val manager = context.getSystemService(NotificationManager::class.java)
        val channel = NotificationChannel(
            CHANNEL_ID,
            context.getString(R.string.ptt_channel_name),
            NotificationManager.IMPORTANCE_HIGH,
        )
        channel.description = context.getString(R.string.ptt_channel_description)
        manager.createNotificationChannel(channel)
        val off = manager.getNotificationChannel(CHANNEL_ID)?.importance == NotificationManager.IMPORTANCE_NONE
        if (off || !manager.areNotificationsEnabled()) return false

        val open = PendingIntent.getActivity(
            context,
            NOTIFICATION_ID,
            PttKey.openIntent(context, ticket),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val builder = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification_helm)
            .setContentTitle(context.getString(R.string.ptt_prompt_title))
            .setContentText(context.getString(R.string.ptt_prompt_text))
            .setCategory(Notification.CATEGORY_CALL)
            .setContentIntent(open)
            .setAutoCancel(true)
            .setTimeoutAfter(ParkedPress.TICKET_WINDOW_MS)
        val fullScreen = Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE || manager.canUseFullScreenIntent()
        if (fullScreen) builder.setFullScreenIntent(open, true)
        manager.notify(NOTIFICATION_ID, builder.build())
        return true
    }

    fun dismiss(context: Context) =
        context.getSystemService(NotificationManager::class.java).cancel(NOTIFICATION_ID)
}
