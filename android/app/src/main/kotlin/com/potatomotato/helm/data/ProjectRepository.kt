package com.potatomotato.helm.data

import com.potatomotato.helm.wire.WireShape
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray

/** One project Helm tracks, as `project_list` answers it. */
data class HelmProject(
    val id: String,
    val name: String,
    val canonicalPath: String,
    val hiddenFromPicker: Boolean = false,
)

/** Keep all projects in repository state, but offer only visible ones as picker choices. */
fun visibleProjectsForPicker(projects: List<HelmProject>): List<HelmProject> =
    projects.filterNot { it.hiddenFromPicker }

/** The state of the project list. Unkeyed: there is one projects answer per desktop. */
sealed interface ProjectList {
    data object Idle : ProjectList
    data object Loading : ProjectList
    data class Refreshing(val cached: List<HelmProject>) : ProjectList
    data class Ready(val projects: List<HelmProject>) : ProjectList
    data class Failed(val message: String) : ProjectList
}

/** The phone's project list, shared by project scoped screens. */
class ProjectRepository {
    private val _projects = MutableStateFlow<ProjectList>(ProjectList.Idle)
    val projects: StateFlow<ProjectList> = _projects.asStateFlow()

    private var projectCache: List<HelmProject>? = null

    fun projectsRequested() {
        val cached = projectCache
        _projects.value = if (cached != null) ProjectList.Refreshing(cached) else ProjectList.Loading
    }

    /** Hidden projects remain available for data scope; pickers filter them at presentation. */
    fun projectsArrived(result: Any?): Boolean {
        val array = result as? JSONArray ?: run {
            WireShape.undecodable<Unit>("a project_list result", "a JSON array", result)
            return false
        }
        val parsed = (0 until array.length()).mapNotNull { index ->
            val entry = array.optJSONObject(index)
            val id = entry?.opt("id") as? String ?: return@mapNotNull null
            HelmProject(
                id = id,
                name = entry.opt("name") as? String ?: id,
                canonicalPath = entry.opt("canonicalPath") as? String ?: "",
                hiddenFromPicker = entry.optBoolean("hiddenFromPicker", false),
            )
        }
        projectCache = parsed.sortedBy { it.name.lowercase() }
        _projects.value = ProjectList.Ready(projectCache.orEmpty())
        return true
    }

    fun projectsFailed(message: String) {
        _projects.value = ProjectList.Failed(message)
    }

    /** Another desktop is linked: nothing held here is its. */
    fun clear() {
        projectCache = null
        _projects.value = ProjectList.Idle
    }
}
