package com.potatomotato.helm.data

import com.potatomotato.helm.ui.components.SessionState
import com.potatomotato.helm.wire.WireShape
import org.json.JSONArray
import org.json.JSONObject

data class SessionTodo(
    val id: String,
    val text: String,
    val waiting: Boolean,
)

/**
 * One Helm session as the phone knows it — the subset of the desktop's
 * `SessionSummary` that screen 1 actually draws, and nothing more.
 */
data class HelmSession(
    val id: String,
    val name: String,
    /** Absolute project or working directory. The grouping KEY, not the label. */
    val projectPath: String,
    /**
     * The CLI's wire id (`claudecode`, `codex`, …), as opposed to its label.
     * Carried for the spawn form's FALLBACK: when the `tool_list` catalogue
     * cannot be fetched, the CLIs already running are the only honest source,
     * so the form can only offer a kind of session it can see.
     */
    val cliType: String,
    val cliTypeName: String,
    val activity: SessionState,
    /**
     * Desktop-clock epoch ms of the last activity — display-only (the phone clock
     * and the desktop clock disagree in the wild), and clamped at the reader.
     */
    val lastActiveAtEpochMs: Long? = null,

    /**
     * The plan this session has claimed, as the desktop's internal plan id. The
     * human id and title do NOT travel the session list, so the row can show
     * THAT a plan is claimed, never which one.
     */
    val currentPlanId: String? = null,
    /** Latest compact context reading from session_list, when the desktop knows it. */
    val context: SessionContext? = null,
    /** Fresh, complete subscription windows. API usage and partial snapshots are absent. */
    val quotaUsage: SessionQuotaUsage? = null,
    /** The session's mission TL;DR (desktop caps it at 500 chars); null when unset or blank. */
    val mission: String? = null,
    /** The desktop's session role — `operator` marks the one "Helm" session. Null for every other. */
    val role: String? = null,
    /**
     * Set on a Remote row: the name of the machine the CLI really runs on (the
     * desktop only views it). Null for the desktop's own sessions.
     */
    val machineName: String? = null,
    /** An API-tool session: Helm hosts the agent loop itself (no CLI). */
    val apiTool: Boolean = false,
    /** Helm hosts ComfyUI generation and routes this session through chat. */
    val comfyUiTool: Boolean = false,
    val comfyUiProfiles: List<ComfyUiProfile> = emptyList(),
    val comfyUiImageSizes: List<ComfyUiImageSize> = emptyList(),
    /** Set on a subagent: the session whose Agent call spawned it. Such rows are never listed. */
    val subagentOf: String? = null,
    /** Subagents this session is waiting on right now — drawn as a 🔥 count. */
    val pendingSubagents: Int = 0,
    /** Refuses all input until thawed (docs/session-freeze.md). */
    val frozen: Boolean = false,
    /** Protected from closure. */
    val locked: Boolean = false,
    /** Keep-warm pings run until switched off. */
    val keepWarm: Boolean = false,
    /** A pending direct scheduled task targets this session (desktop's 🕒). */
    val scheduled: Boolean = false,
    /** Desktop-clock epoch ms of the last prompt — the clock the cache windows count from. */
    val lastPromptAtEpochMs: Long? = null,
    /** The CLI type's one prompt-cache timer in minutes; 0 = Off (never stale). */
    val cacheExpireMinutes: Int = 60,
    /** A local model: no prompt cache, so the session never goes stale. */
    val noPromptCache: Boolean = false,
    /** Current git branch when the session's local working directory has one. */
    val gitBranch: String? = null,
    /** Desktop estimate of when the session may finish, including its learned range. */
    val eta: SessionEta? = null,
    /** Open and waiting todos carried by the desktop session row. */
    val todos: List<SessionTodo> = emptyList(),
    /** Software Factory membership; null for a session in no factory (and from an older desktop). */
    val factory: FactoryMembership? = null,
    /** The huddle this worker is in, the same on every worker of it; null without one and from an older desktop. */
    val huddle: HuddleRecord? = null,
    /** The CLI sits on a question or a choice somebody must answer. */
    val awaitsAnswer: Boolean = false,
) {
    /** Why this session needs a look, most urgent first. */
    fun alerts(nowMs: Long): List<SessionAlert> = listOfNotNull(
        SessionAlert.AwaitsAnswer.takeIf { awaitsAnswer },
        SessionAlert.OutOfQuota.takeIf {
            listOfNotNull(quotaUsage?.fiveHour, quotaUsage?.weekly).any { it.usedPercent >= 100f && it.resetsAtEpochMs > nowMs }
        },
        SessionAlert.Frozen.takeIf { frozen },
    )

    /** Lock / frozen / keep-warm / scheduled, as the desktop row shows them — every one that applies. */
    fun statusIcons(nowMs: Long): String = listOfNotNull(
        "🔒".takeIf { locked },
        "❄️".takeIf { frozen },
        "⏰".takeIf { keepWarm },
        "🕒".takeIf { scheduled },
    ).joinToString(" ")

    /**
     * How stale the session's prompt cache is. The desktop clock and the phone
     * clock can disagree, so this is a warning, never a gate — the desktop owns
     * the actual freeze. The operator is never frozen and must always answer,
     * so a cold cache is not worth warning about; nor is one with no prompt cache.
     */
    fun cacheStage(nowMs: Long): CacheStage {
        if (frozen) return CacheStage.Frozen
        if (role == "operator" || noPromptCache || cacheExpireMinutes <= 0) return CacheStage.Fresh
        val age = nowMs - (lastPromptAtEpochMs ?: return CacheStage.Fresh)
        return if (age > cacheExpireMinutes * 60_000L) CacheStage.Expired else CacheStage.Fresh
    }

    /**
     * What the group header shows. The full path is the identity — two projects
     * can share a last segment — but a phone screen has no room for it.
     */
    val projectLabel: String
        get() = lastPathSegment(projectPath)

    /**
     * The list header this row sits under: its project for the desktop's own
     * sessions, its machine for a Remote row — a peer's path means nothing next
     * to this desktop's project folders.
     */
    val groupLabel: String
        get() = machineName?.let { "🖥 $it" } ?: projectLabel
}

enum class CacheStage { Fresh, Expired, Frozen }

enum class SessionAlert { AwaitsAnswer, OutOfQuota, Frozen }

/** Several workers on one plan, as the desktop states it. [sessionIds]: the lead first. */
data class HuddleRecord(val planId: String, val title: String, val sessionIds: List<String>)

private val PLAN_NUMBER = Regex("^P-\\d+(?= )")

/**
 * A worker named by Helm is "P-7 <plan title> (huddle 2)". Next to that title it repeats it, and an ellipsis then
 * cuts off the one part that tells the workers apart; so there it is "P-7 (huddle 2)", as on the desktop. Other names stay.
 */
fun nameBesideTitle(name: String, title: String): String {
    val number = PLAN_NUMBER.find(name)?.value ?: return name
    val full = "$number $title"
    return if (title.isNotEmpty() && name.startsWith(full)) number + name.removePrefix(full) else name
}

/**
 * A session's place in a Software Factory, as the desktop's session_list states it.
 * [parentSessionId] is set only when the spawner is in the same factory, so a
 * member without one is a root of its factory's tree.
 */
data class FactoryMembership(
    val factoryId: String,
    /** Null when the desktop could not name it; the list falls back to the id. */
    val factoryName: String?,
    val role: FactoryRole,
    val parentSessionId: String?,
    /** "partial" or "none" when the role is not fully enforced on this CLI. */
    val roleEnforcement: String?,
    /** A manager with a question to the user open. */
    val surfaced: Boolean,
)

/**
 * The factory roles the desktop badges. Mirrors renderer/factory/factory-roles.ts:
 * absent or unknown role ids are [Adhoc], so a role a newer desktop invents
 * still gets a row instead of being dropped.
 */
enum class FactoryRole(val wireId: String, val tag: String, val opensChat: Boolean) {
    FactoryManager("factory-manager", "FM", opensChat = true),
    SequenceManager("sequence-manager", "SM", opensChat = true),
    Worker("worker", "W", opensChat = false),
    Reviewer("reviewer", "R", opensChat = false),
    Adhoc("adhoc", "ADHOC", opensChat = false),
    ;

    companion object {
        fun of(wireId: String?): FactoryRole = entries.firstOrNull { it.wireId == wireId } ?: Adhoc
    }
}

data class ComfyUiProfile(val id: String, val name: String, val kind: String, val supportsImageSize: Boolean = false, val maxReferenceImages: Int = 1)
data class ComfyUiImageSize(val id: String, val name: String, val width: Int, val height: Int)

data class SessionContext(val tokens: Long, val window: Long?, val level: ContextLevel?)
data class SessionQuotaWindow(val usedPercent: Float, val resetsAtEpochMs: Long)
data class SessionQuotaUsage(
    /** Null on weekly-only plans (some Codex plans have no 5h limit). */
    val fiveHour: SessionQuotaWindow?,
    val weekly: SessionQuotaWindow,
    val measuredAtEpochMs: Long,
    /** Coarse recent readings for the burn rate and graph; see [QuotaBurns]. */
    val history: List<QuotaHistoryPoint> = emptyList(),
)

data class SessionEta(
    val atEpochMs: Long,
    val range: SessionEtaRange? = null,
    /** When the estimate opened (startedAt, else setAt): the row bar's left end. */
    val startedAtEpochMs: Long? = null,
)
data class SessionEtaRange(val loEpochMs: Long, val hiEpochMs: Long, val samples: Int)

/**
 * Where this phone has got to in Helm's session change feed. [epoch] names one
 * run of Helm: a cursor from another run is answered with the whole list.
 */
data class SessionCursor(val epoch: String, val seq: Long)

/**
 * One `session_list` answer. [full] means [sessions] is the whole list and
 * replaces what is held; otherwise [sessions] are only the rows that changed
 * and [removed] the ids that went away.
 */
data class SessionChanges(
    val cursor: SessionCursor?,
    val full: Boolean,
    val sessions: List<HelmSession>,
    val removed: List<String> = emptyList(),
)

/**
 * The `session_list` result, read off the wire.
 *
 * Tolerant by design and in one direction only: a field the desktop stops
 * sending must degrade to a sensible default, never drop the session or throw.
 * A phone that renders nothing because one row grew an unexpected value is worse
 * than a phone that renders that row as idle.
 */
object SessionWire {

    /**
     * Null when the payload is not a session list at all — and never silently:
     * an answer that arrived and could not be understood is indistinguishable
     * from an empty list to every layer above, so it says so.
     */
    fun parseList(result: Any?): List<HelmSession>? {
        val array = result as? JSONArray
            ?: return WireShape.undecodable("a session_list result", "a JSON array", result)
        return visible((0 until array.length()).mapNotNull { parse(array.optJSONObject(it)) })
    }

    /**
     * The `session_list` DELTA reply — `{epoch, seq, full, sessions, removed}` —
     * which is what Helm answers when the call carries `since`.
     *
     * A bare array is still read, as a whole list with no cursor: it is what a
     * call without `since` gets, and reading it costs nothing.
     *
     * A row that is a subagent is reported as REMOVED rather than dropped: in a
     * delta, "not listed" means "unchanged", so a session that became one would
     * otherwise stay on screen.
     */
    fun parseChanges(result: Any?): SessionChanges? {
        if (result is JSONArray) return parseList(result)?.let { SessionChanges(cursor = null, full = true, sessions = it) }
        val reply = result as? JSONObject
            ?: return WireShape.undecodable("a session_list result", "a JSON object or array", result)
        val rows = reply.opt("sessions") as? JSONArray
            ?: return WireShape.undecodable("a session_list result", "a sessions array", result)
        val epoch = reply.opt("epoch") as? String
        val seq = (reply.opt("seq") as? Number)?.toLong()
        val parsed = (0 until rows.length()).mapNotNull { parse(rows.optJSONObject(it)) }
        val gone = reply.opt("removed") as? JSONArray
        return SessionChanges(
            // A reply that cannot say where it got to is still a list; it just
            // cannot be resumed from, so the next fetch asks for everything.
            cursor = if (epoch != null && seq != null) SessionCursor(epoch, seq) else null,
            full = reply.opt("full") != false,
            sessions = visible(parsed),
            removed = (0 until (gone?.length() ?: 0)).mapNotNull { gone?.opt(it) as? String } +
                parsed.filter { it.subagentOf != null }.map { it.id },
        )
    }

    /**
     * Subagents are their parent's business: the parent shows a 🔥 count, the
     * subagent sessions themselves appear in no list or picker. Filtered once,
     * here, so every screen that lists sessions agrees.
     */
    fun visible(sessions: List<HelmSession>): List<HelmSession> = sessions.filter { it.subagentOf == null }

    private fun parse(summary: JSONObject?): HelmSession? {
        val id = summary?.opt("id") as? String ?: return null
        return HelmSession(
            id = id,
            name = summary.opt("name") as? String ?: id,
            projectPath = summary.opt("projectPath") as? String
                ?: summary.opt("workingDir") as? String
                ?: "",
            cliType = summary.opt("cliType") as? String ?: "",
            cliTypeName = summary.opt("cliTypeName") as? String ?: "",
            gitBranch = (summary.opt("gitBranch") as? String)?.takeIf { it.isNotBlank() },
            activity = activityOf(summary.opt("activityLevel")),
            // org.json hands back Integer or Long by magnitude; both are the number.
            lastActiveAtEpochMs = (summary.opt("lastActiveAtEpochMs") as? Number)?.toLong(),
            currentPlanId = summary.opt("currentPlanId") as? String,
            context = parseContext(summary.optJSONObject("context")),
            quotaUsage = parseQuotaUsage(summary.optJSONObject("quotaUsage")),
            mission = ((summary.opt("mission") as? JSONObject)?.opt("text") as? String)
                ?.takeIf { it.isNotBlank() },
            role = (summary.opt("role") as? String)?.takeIf { it.isNotBlank() },
            machineName = ((summary.opt("remote") as? JSONObject)?.opt("machineName") as? String)
                ?.takeIf { it.isNotBlank() },
            apiTool = summary.opt("apiTool") == true,
            comfyUiTool = summary.opt("comfyUiTool") == true,
            comfyUiProfiles = (summary.optJSONArray("comfyUiProfiles")?.let { profiles ->
                (0 until profiles.length()).mapNotNull { index ->
                    val profile = profiles.optJSONObject(index) ?: return@mapNotNull null
                    val profileId = profile.optString("id").takeIf { it.isNotBlank() } ?: return@mapNotNull null
                    val kind = profile.optString("kind").takeIf { it == "image" || it == "video" } ?: return@mapNotNull null
                    val label = profile.optString("name").takeIf { it.isNotBlank() } ?: profileId
                    ComfyUiProfile(
                        profileId, label, kind, profile.opt("supportsImageSize") == true,
                        (profile.opt("maxReferenceImages") as? Number)?.toInt()?.coerceIn(1, 16) ?: 1,
                    )
                }
            } ?: emptyList()),
            comfyUiImageSizes = (summary.optJSONArray("comfyUiImageSizes")?.let { sizes ->
                (0 until sizes.length()).mapNotNull { index ->
                    val size = sizes.optJSONObject(index) ?: return@mapNotNull null
                    val sizeId = size.optString("id").takeIf { it.isNotBlank() } ?: return@mapNotNull null
                    val name = size.optString("name").takeIf { it.isNotBlank() } ?: sizeId
                    val width = (size.opt("width") as? Number)?.toInt()?.takeIf { it > 0 } ?: return@mapNotNull null
                    val height = (size.opt("height") as? Number)?.toInt()?.takeIf { it > 0 } ?: return@mapNotNull null
                    ComfyUiImageSize(sizeId, name, width, height)
                }
            } ?: emptyList()),
            subagentOf = (summary.opt("subagentOf") as? String)?.takeIf { it.isNotBlank() },
            pendingSubagents = ((summary.opt("pendingSubagents") as? Number)?.toInt() ?: 0).coerceAtLeast(0),
            frozen = summary.opt("frozen") == true,
            locked = summary.opt("locked") == true,
            keepWarm = summary.opt("keepWarm") == true,
            scheduled = summary.opt("scheduled") == true,
            lastPromptAtEpochMs = (summary.opt("lastPromptAtEpochMs") as? Number)?.toLong(),
            // 0 is Off, not the default; absent (an older desktop) is the 60 minute default.
            cacheExpireMinutes = (summary.opt("cacheExpireMinutes") as? Number)?.toInt()?.takeIf { it >= 0 } ?: 60,
            noPromptCache = summary.opt("noPromptCache") == true,
            eta = parseEta(summary.optJSONObject("eta")),
            todos = parseTodos(summary.optJSONArray("todos")),
            factory = parseFactory(summary),
            huddle = parseHuddle(summary.optJSONObject("huddle")),
            awaitsAnswer = summary.opt("blockedOn") is String || summary.opt("state") == "waiting",
        )
    }

    private fun parseHuddle(value: JSONObject?): HuddleRecord? {
        fun text(key: String) = (value?.opt(key) as? String)?.takeIf { it.isNotBlank() }
        val planId = text("planId") ?: return null
        val ids = value?.optJSONArray("sessionIds") ?: return null
        return HuddleRecord(
            planId = planId,
            title = text("title") ?: text("plan") ?: planId,
            sessionIds = (0 until ids.length()).mapNotNull { ids.opt(it) as? String },
        )
    }

    private fun parseFactory(summary: JSONObject): FactoryMembership? {
        fun text(key: String) = (summary.opt(key) as? String)?.takeIf { it.isNotBlank() }
        val factoryId = text("factoryId") ?: return null
        return FactoryMembership(
            factoryId = factoryId,
            factoryName = text("factoryName"),
            role = FactoryRole.of(text("factoryRoleId")),
            parentSessionId = text("parentSessionId"),
            roleEnforcement = text("roleEnforcement")?.takeIf { it == "partial" || it == "none" },
            surfaced = summary.opt("surfaced") == true,
        )
    }

    private fun parseTodos(array: JSONArray?): List<SessionTodo> =
        (0 until (array?.length() ?: 0)).mapNotNull { index ->
            val todo = array?.optJSONObject(index) ?: return@mapNotNull null
            val id = (todo.opt("id") as? String)?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
            val text = (todo.opt("text") as? String)?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
            val waiting = todo.opt("waiting") as? Boolean ?: return@mapNotNull null
            SessionTodo(id, text, waiting)
        }

    /**
     * The dot reads ACTIVITY, never pipeline state (invariant 8) — which is why
     * this maps `activityLevel` and deliberately ignores `state`.
     *
     * The desktop's `inactive` is the phone's [SessionState.Waiting]: same
     * meaning (quiet, but recently alive), different word, and the desktop's is
     * the older one. Anything unrecognised — including a level a future Helm
     * invents — falls back to idle rather than crashing the list.
     */
    internal fun activityOf(level: Any?): SessionState = when (level) {
        "active" -> SessionState.Active
        "inactive" -> SessionState.Waiting
        else -> SessionState.Idle
    }

    private fun parseEta(value: JSONObject?): SessionEta? {
        value ?: return null
        val at = (value.opt("at") as? Number)?.toLong()?.takeIf { it > 0 } ?: return null
        val started = ((value.opt("startedAt") ?: value.opt("setAt")) as? Number)?.toLong()?.takeIf { it in 1 until at }
        val rangeValue = value.optJSONObject("range") ?: return SessionEta(at, startedAtEpochMs = started)
        val lo = (rangeValue.opt("lo") as? Number)?.toLong()?.takeIf { it > 0 }
        val hi = (rangeValue.opt("hi") as? Number)?.toLong()?.takeIf { it > 0 }
        val samples = (rangeValue.opt("samples") as? Number)?.toInt()?.takeIf { it > 0 }
        val range = if (lo != null && hi != null && lo <= hi && samples != null) {
            SessionEtaRange(lo, hi, samples)
        } else null
        return SessionEta(at, range, started)
    }

    private fun parseContext(value: JSONObject?): SessionContext? {
        value ?: return null
        val tokens = (value.opt("tokens") as? Number)?.toLong()?.takeIf { it > 0 } ?: return null
        val window = (value.opt("window") as? Number)?.toLong()?.takeIf { it > 0 }
        val level = when (value.opt("level") as? String) {
            "ok" -> ContextLevel.Ok
            "warn" -> ContextLevel.Warn
            "hot" -> ContextLevel.Hot
            else -> null
        }
        return SessionContext(tokens, window, level)
    }

    internal fun parseQuotaUsage(value: JSONObject?): SessionQuotaUsage? {
        value ?: return null
        // Absent (weekly-only plan) is fine; present but malformed rejects the reading.
        val fiveHourJson = value.optJSONObject("fiveHour")
        val fiveHour = fiveHourJson?.let { parseQuotaWindow(it) ?: return null }
        val weekly = parseQuotaWindow(value.optJSONObject("weekly")) ?: return null
        val measuredAtEpochMs = (value.opt("measuredAtEpochMs") as? Number)?.toLong()
            ?.takeIf { it > 0 } ?: return null
        if ((fiveHour != null && fiveHour.resetsAtEpochMs <= measuredAtEpochMs) || weekly.resetsAtEpochMs <= measuredAtEpochMs) return null
        return SessionQuotaUsage(fiveHour, weekly, measuredAtEpochMs, parseQuotaHistory(value.optJSONArray("history")))
    }

    private fun parseQuotaHistory(value: JSONArray?): List<QuotaHistoryPoint> {
        value ?: return emptyList()
        return (0 until value.length()).mapNotNull { i ->
            val point = value.optJSONObject(i) ?: return@mapNotNull null
            val at = (point.opt("at") as? Number)?.toLong() ?: return@mapNotNull null
            val fiveHour = (point.opt("fiveHour") as? Number)?.toFloat()
            val weekly = (point.opt("weekly") as? Number)?.toFloat() ?: return@mapNotNull null
            QuotaHistoryPoint(at, fiveHour, weekly)
        }
    }

    private fun parseQuotaWindow(value: JSONObject?): SessionQuotaWindow? {
        value ?: return null
        val usedPercent = (value.opt("usedPercent") as? Number)?.toFloat()
            ?.takeIf { it.isFinite() && it in 0f..100f } ?: return null
        val resetsAtEpochMs = (value.opt("resetsAtEpochMs") as? Number)?.toLong()
            ?.takeIf { it > 0 } ?: return null
        return SessionQuotaWindow(usedPercent, resetsAtEpochMs)
    }
}

/** "resets in 3h 12m" countdown, matching the desktop card; null once the reset has passed. */
fun formatQuotaResetIn(resetsAtEpochMs: Long, now: Long = System.currentTimeMillis()): String? {
    if (resetsAtEpochMs <= now) return null
    return "resets in ${formatSpan(resetsAtEpochMs - now)}"
}
