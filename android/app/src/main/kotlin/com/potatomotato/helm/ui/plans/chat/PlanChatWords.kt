package com.potatomotato.helm.ui.plans.chat

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import com.potatomotato.helm.R
import com.potatomotato.helm.data.FactoryRole
import com.potatomotato.helm.data.PlanAnswered
import com.potatomotato.helm.data.PlanChatEntry
import com.potatomotato.helm.data.PlanChatMember
import com.potatomotato.helm.data.PlanChatTarget
import com.potatomotato.helm.data.PlanConversation
import com.potatomotato.helm.data.minutesLeft
import kotlinx.coroutines.delay
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/* The words of a plan's conversation; the desktop's are in renderer/plans/plan-chat-text.ts. */

/** The message box always says who gets the text. */
@Composable
internal fun composerPlaceholder(conversation: PlanConversation): String = when (val target = conversation.target) {
    PlanChatTarget.Question -> stringResource(R.string.plan_chat_ask)
    is PlanChatTarget.Session ->
        conversation.nameOf(target.sessionId)?.let { stringResource(R.string.plan_chat_message_to, it) }
            ?: stringResource(R.string.plan_chat_message_everyone)
    PlanChatTarget.Everyone -> stringResource(R.string.plan_chat_message_everyone)
}

@Composable
internal fun targetLabel(target: PlanChatTarget, name: String?): String = when (target) {
    PlanChatTarget.Everyone -> stringResource(R.string.plan_chat_to_everyone)
    PlanChatTarget.Question -> stringResource(R.string.plan_note_question)
    is PlanChatTarget.Session -> stringResource(R.string.plan_chat_to, name ?: stringResource(R.string.plan_member_unknown))
}

@Composable
internal fun userEntryStatus(entry: PlanChatEntry.User): String = when {
    entry.waiting != null -> stringResource(
        when (entry.waiting) {
            "nobody" -> R.string.plan_chat_waiting_nobody
            "unavailable" -> R.string.plan_chat_waiting_unavailable
            "frozen" -> R.string.plan_chat_waiting_frozen
            "quota" -> R.string.plan_chat_waiting_quota
            "left" -> R.string.plan_chat_waiting_left
            else -> R.string.plan_chat_waiting
        },
    )
    entry.target == PlanChatTarget.Question -> when {
        entry.answered -> stringResource(R.string.plan_chat_answered)
        entry.takenBy != null -> stringResource(R.string.plan_chat_taken_by, entry.takenBy.name)
        else -> stringResource(R.string.plan_chat_not_taken)
    }
    entry.seen == 0 -> stringResource(R.string.plan_chat_not_seen)
    entry.to != null -> stringResource(R.string.plan_chat_seen_by, entry.to.name)
    else -> stringResource(R.string.plan_chat_seen_count, entry.seen, entry.seenOf)
}

@Composable
internal fun sessionEntryLabel(entry: PlanChatEntry.Session): String = when {
    entry.answers == PlanAnswered.Question -> stringResource(R.string.plan_chat_answering, entry.author.name)
    entry.lead -> stringResource(R.string.plan_chat_lead, entry.author.name)
    else -> entry.author.name
}

@Composable
internal fun factsAdded(count: Int): String = pluralStringResource(R.plurals.plan_chat_facts_added, count, count)

/** What a session is to the plan and what it works on: "Lead · Guess, 12 min left". */
@Composable
internal fun memberLine(member: PlanChatMember, now: Long): String {
    val role = when {
        member.lead -> stringResource(R.string.plan_member_lead)
        else -> roleName(member.roleId)
    }
    val doing = when {
        member.frozen -> stringResource(R.string.plan_chat_frozen)
        member.outOfQuota -> stringResource(R.string.plan_chat_out_of_quota)
        member.taken != null -> listOfNotNull(noteKind(member.taken.kind), timeLeft(member.taken.releasesAt, now)).joinToString()
        else -> stringResource(R.string.plan_chat_nothing_taken)
    }
    return listOfNotNull(role, doing).joinToString(" · ")
}

@Composable
private fun roleName(roleId: String?): String? {
    // An id this build does not know says nothing rather than something wrong.
    val role = FactoryRole.entries.firstOrNull { it.wireId == roleId } ?: return null
    return when (role) {
        FactoryRole.FactoryManager, FactoryRole.SequenceManager -> stringResource(R.string.plan_chat_role_manager)
        FactoryRole.Worker -> stringResource(R.string.plan_chat_role_worker)
        FactoryRole.Reviewer -> stringResource(R.string.plan_chat_role_reviewer)
        FactoryRole.Adhoc -> null
    }
}

@Composable
internal fun noteKind(kind: String): String = stringResource(
    when (kind) {
        "fact" -> R.string.plan_note_fact
        "guess" -> R.string.plan_note_guess
        "idea" -> R.string.plan_note_idea
        "question" -> R.string.plan_note_question
        "deadend" -> R.string.plan_note_dead_end
        else -> R.string.plan_note_other
    },
)

/** What is left of a taken note's time; null when no limit is known. */
@Composable
internal fun timeLeft(releasesAt: Long?, now: Long): String? =
    releasesAt?.let { stringResource(R.string.plan_chat_minutes_left, minutesLeft(it, now)) }

/** The clock today, with the date in front on any other day. */
internal fun entryTime(at: Long, now: Long, zone: ZoneId = ZoneId.systemDefault()): String {
    val time = Instant.ofEpochMilli(at).atZone(zone)
    val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
    return (if (time.toLocalDate() == today) clock else dated).format(time)
}

private val clock = DateTimeFormatter.ofPattern("HH:mm")
private val dated = DateTimeFormatter.ofPattern("yyyy/MM/dd HH:mm")

/** The time, moving on by itself while something shows how long ago a thing was. */
@Composable
internal fun rememberNow(): Long {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(30_000)
            now = System.currentTimeMillis()
        }
    }
    return now
}

