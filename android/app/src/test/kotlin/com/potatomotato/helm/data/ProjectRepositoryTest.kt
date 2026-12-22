package com.potatomotato.helm.data

import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ProjectRepositoryTest {
    private val repository = ProjectRepository()

    @Test
    fun `project list is sorted and keeps hidden projects available`() {
        assertTrue(repository.projectsArrived(
            JSONArray("""[{"id":"z","name":"Zed","canonicalPath":"/z"},{"id":"h","name":"Hidden","canonicalPath":"/h","hiddenFromPicker":true},{"id":"a","name":"Alpha","canonicalPath":"/a"}]"""),
        ))

        val projects = (repository.projects.value as ProjectList.Ready).projects
        assertEquals(listOf("a", "h", "z"), projects.map { it.id })
        assertEquals(listOf("a", "z"), visibleProjectsForPicker(projects).map { it.id })
    }

    @Test
    fun `refresh keeps cached projects visible and failure does not evict them`() {
        repository.projectsArrived(JSONArray("""[{"id":"p","name":"Project","canonicalPath":"/p"}]"""))

        repository.projectsRequested()
        assertEquals(listOf("p"), (repository.projects.value as ProjectList.Refreshing).cached.map { it.id })

        repository.projectsFailed("no link")
        assertEquals("no link", (repository.projects.value as ProjectList.Failed).message)
        repository.projectsRequested()
        assertEquals(listOf("p"), (repository.projects.value as ProjectList.Refreshing).cached.map { it.id })
    }

    @Test
    fun `unreadable project answer leaves previous rows standing`() {
        repository.projectsArrived(JSONArray("""[{"id":"p","name":"Project","canonicalPath":"/p"}]"""))

        assertFalse(repository.projectsArrived(org.json.JSONObject("""{"items":[]}""")))

        assertEquals(listOf("p"), (repository.projects.value as ProjectList.Ready).projects.map { it.id })
    }
}
