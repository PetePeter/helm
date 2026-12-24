package com.potatomotato.helm.data

import com.potatomotato.helm.ui.components.SessionState
import com.potatomotato.helm.wire.WireShape
import org.json.JSONArray
import org.json.JSONObject

/*
 * A plan's conversation and notebook as Helm answers them. The contract is
 * docs/plan-chat.md and src/types/plan-chat.ts; both only ever gain fields, so
 * what this build does not know is skipped, never refused.
 */

/** Somebody who is, or was, on the plan. [colour] is Helm's number, so desktop and phone agree. */
data class PlanPerson(val sessionId: String, val name: String, val colour: Int)

/** Who a message is for. */
sealed interface PlanChatTarget {
    data object Everyone : PlanChatTarget
    data object Question : PlanChatTarget
    data class Session(val sessionId: String) : PlanChatTarget
}

/** What kind of message an answer answers. */
enum class PlanAnswered { Everyone, Question, Session }

/** The open note a session works on. [releasesAt]: when Helm takes it back; null when no limit is known. */
data class PlanTaken(val kind: String, val text: String, val releasesAt: Long?)

/** Whole minutes until [releasesAt], as the desktop counts them: a started minute counts, a passed time is 0. */
fun minutesLeft(releasesAt: Long, now: Long): Int = ((releasesAt - now + 59_999) / 60_000).coerceAtLeast(0).toInt()

data class PlanChatMember(
    val person: PlanPerson,
    val lead: Boolean,
    val roleId: String?,
    val activity: SessionState,
    val lastActiveAt: Long?,
    val frozen: Boolean,
    val outOfQuota: Boolean,
    val taken: PlanTaken?,
)

sealed interface PlanChatEntry {
    val id: String
    val at: Long
    val text: String

    data class User(
        override val id: String,
        override val at: Long,
        override val text: String,
        val target: PlanChatTarget,
        /** The picked session, when [target] is one. */
        val to: PlanPerson?,
        val seen: Int,
        val seenOf: Int,
        val waiting: String?,
        val takenBy: PlanPerson?,
        val answered: Boolean,
    ) : PlanChatEntry

    data class Session(
        override val id: String,
        override val at: Long,
        override val text: String,
        val author: PlanPerson,
        val lead: Boolean,
        val answers: PlanAnswered?,
        val factsAdded: Int,
    ) : PlanChatEntry

    data class Fact(
        override val id: String,
        override val at: Long,
        override val text: String,
        val author: PlanPerson,
    ) : PlanChatEntry

    data class Helm(override val id: String, override val at: Long, override val text: String) : PlanChatEntry
}

/** [huddle]: how many workers its huddle has; 0 without one, and from an older Helm. */
data class PlanChatPlan(val id: String, val title: String, val status: PlanStatus, val open: Boolean, val huddle: Int)

data class PlanChatView(
    val plan: PlanChatPlan,
    /** The lead first. */
    val members: List<PlanChatMember>,
    /** Oldest first. */
    val entries: List<PlanChatEntry>,
    /** There are older entries than the first one. */
    val more: Boolean,
)

data class PlanNote(
    val id: String,
    val kind: String,
    val text: String,
    val detail: String?,
    /** Null: the user wrote it. */
    val author: PlanPerson?,
    val takenBy: PlanPerson?,
    val releasesAt: Long?,
    /** Came back too often: no session can take it for now. */
    val stuck: Boolean,
    val tries: Int,
    /** Where it holds: what was tried, on what. */
    val scope: String?,
    val quote: String?,
    val source: String?,
)

data class PlanNotebook(
    val plan: PlanChatPlan,
    /** In the order they are taken: the user's questions first. */
    val open: List<PlanNote>,
    val facts: List<PlanNote>,
    val deadEnds: List<PlanNote>,
    val other: List<PlanNote>,
) {
    /** The note the next free session gets. */
    val next: PlanNote? get() = open.firstOrNull { it.takenBy == null && !it.stuck }
}

object PlanChatWire {
    const val TEXT_MAX = 4_000

    fun view(result: Any?): PlanChatView? {
        val json = result as? JSONObject ?: return WireShape.undecodable("a plan's conversation", "an object", result)
        val plan = plan(json) ?: return WireShape.undecodable("a plan's conversation", "a plan", result)
        return PlanChatView(
            plan = plan,
            // The title is on the screen above them, in the strip, the badges and the message box alike.
            members = json.objects("members").mapNotNull(::member)
                .map { it.copy(person = it.person.copy(name = nameBesideTitle(it.person.name, plan.title))) },
            entries = json.objects("entries").mapNotNull(::entry),
            more = json.opt("more") == true,
        )
    }

    fun notebook(result: Any?): PlanNotebook? {
        val json = result as? JSONObject ?: return WireShape.undecodable("a plan's notebook", "an object", result)
        val plan = plan(json) ?: return WireShape.undecodable("a plan's notebook", "a plan", result)
        return PlanNotebook(
            plan = plan,
            open = json.objects("open").mapNotNull(::note),
            facts = json.objects("facts").mapNotNull(::note),
            deadEnds = json.objects("deadEnds").mapNotNull(::note),
            other = json.objects("other").mapNotNull(::note),
        )
    }

    fun target(target: PlanChatTarget): Map<String, Any> = when (target) {
        PlanChatTarget.Everyone -> linkedMapOf("kind" to "everyone")
        PlanChatTarget.Question -> linkedMapOf("kind" to "question")
        is PlanChatTarget.Session -> linkedMapOf("kind" to "session", "sessionId" to target.sessionId)
    }

    fun target(json: JSONObject?): PlanChatTarget? = when (json?.opt("kind")) {
        "everyone" -> PlanChatTarget.Everyone
        "question" -> PlanChatTarget.Question
        "session" -> json.string("sessionId")?.let(PlanChatTarget::Session)
        else -> null
    }

    private fun plan(json: JSONObject): PlanChatPlan? {
        val plan = json.optJSONObject("plan") ?: return null
        return PlanChatPlan(
            id = plan.string("id") ?: return null,
            title = plan.string("title").orEmpty(),
            status = PlanStatus.of(plan.string("status")),
            open = plan.opt("open") == true,
            huddle = plan.int("huddle"),
        )
    }

    private fun person(json: JSONObject?): PlanPerson? {
        val id = json?.string("sessionId") ?: return null
        return PlanPerson(id, json.string("name") ?: return null, json.int("colour"))
    }

    private fun member(json: JSONObject): PlanChatMember? {
        val person = person(json) ?: return null
        return PlanChatMember(
            person = person,
            lead = json.opt("lead") == true,
            roleId = json.string("roleId"),
            activity = SessionWire.activityOf(json.opt("activity")),
            lastActiveAt = json.time("lastActiveAt"),
            frozen = json.opt("frozen") == true,
            outOfQuota = json.opt("outOfQuota") == true,
            taken = json.optJSONObject("taken")?.let { taken ->
                PlanTaken(taken.string("kind").orEmpty(), taken.string("text").orEmpty(), taken.time("releasesAt"))
            },
        )
    }

    private fun entry(json: JSONObject): PlanChatEntry? {
        val id = json.string("id") ?: return null
        val at = json.time("at") ?: return null
        val text = json.string("text") ?: return null
        return when (json.opt("from")) {
            "user" -> {
                val to = json.optJSONObject("target")
                val seen = json.optJSONObject("seen")
                PlanChatEntry.User(
                    id, at, text,
                    target = target(to) ?: return null,
                    to = person(to),
                    seen = seen?.int("count") ?: 0,
                    seenOf = seen?.int("of") ?: 0,
                    waiting = json.string("waiting"),
                    takenBy = person(json.optJSONObject("takenBy")),
                    answered = json.opt("answered") == true,
                )
            }
            "session" -> PlanChatEntry.Session(
                id, at, text,
                author = person(json.optJSONObject("author")) ?: return null,
                lead = json.opt("lead") == true,
                answers = when (json.opt("replyToKind")) {
                    "everyone" -> PlanAnswered.Everyone
                    "question" -> PlanAnswered.Question
                    "session" -> PlanAnswered.Session
                    else -> null
                },
                factsAdded = json.int("factsAdded"),
            )
            "fact" -> PlanChatEntry.Fact(id, at, text, person(json.optJSONObject("author")) ?: return null)
            "helm" -> PlanChatEntry.Helm(id, at, text)
            else -> null
        }
    }

    private fun note(json: JSONObject): PlanNote? {
        val taken = json.optJSONObject("taken")
        val evidence = json.optJSONObject("evidence")
        return PlanNote(
            id = json.string("id") ?: return null,
            kind = json.string("kind").orEmpty(),
            text = json.string("text") ?: return null,
            detail = json.string("detail")?.takeIf(String::isNotBlank),
            author = person(json.optJSONObject("author")),
            takenBy = person(taken),
            releasesAt = taken?.time("releasesAt"),
            stuck = json.opt("stuck") == true,
            tries = json.int("tries"),
            scope = json.string("scope")?.takeIf(String::isNotBlank),
            quote = evidence?.string("quote")?.takeIf(String::isNotBlank),
            source = evidence?.string("source")?.takeIf(String::isNotBlank),
        )
    }

    private fun JSONObject.string(key: String): String? = opt(key) as? String
    private fun JSONObject.int(key: String): Int = (opt(key) as? Number)?.toInt() ?: 0
    private fun JSONObject.time(key: String): Long? = (opt(key) as? Number)?.toLong()?.takeIf { it > 0 }
    private fun JSONObject.objects(key: String): List<JSONObject> {
        val array = opt(key) as? JSONArray ?: return emptyList()
        return (0 until array.length()).mapNotNull(array::optJSONObject)
    }
}
