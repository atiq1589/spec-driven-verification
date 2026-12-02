package com.atiqul.todo.controller

import com.atiqul.todo.list.TodoListRepository
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc
import org.springframework.http.MediaType
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.patch
import org.springframework.test.web.servlet.post
import tools.jackson.databind.JsonNode
import tools.jackson.databind.ObjectMapper
import java.time.Instant
import java.util.UUID
import kotlin.test.assertEquals
import kotlin.test.assertFalse

@SpringBootTest
@AutoConfigureMockMvc
class TodoListControllerTests {

    @Autowired
    lateinit var mockMvc: MockMvc

    @Autowired
    lateinit var objectMapper: ObjectMapper

    @Autowired
    lateinit var repository: TodoListRepository

    private fun createList(body: String) =
        mockMvc.post("/api/lists") {
            contentType = MediaType.APPLICATION_JSON
            content = body
        }

    private fun createListAndRead(body: String): JsonNode =
        objectMapper.readTree(
            createList(body)
                .andExpect { status { isCreated() } }
                .andReturn()
                .response
                .contentAsString,
        )

    private fun patchList(id: String, body: String) =
        mockMvc.patch("/api/lists/$id") {
            contentType = MediaType.APPLICATION_JSON
            content = body
        }

    private fun patchListAndRead(id: String, body: String): JsonNode =
        objectMapper.readTree(
            patchList(id, body)
                .andExpect { status { isOk() } }
                .andReturn()
                .response
                .contentAsString,
        )

    private fun JsonNode.text(field: String): String = get(field).asString()

    @Test
    fun `creates a list and returns 201 with its id`() {
        val before = repository.count()

        createList("""{"name": "  Groceries  "}""").andExpect {
            status { isCreated() }
            jsonPath("$.id") { isNotEmpty() }
            jsonPath("$.name") { value("Groceries") }
            jsonPath("$.createdAt") { isNotEmpty() }
        }

        assertEquals(before + 1, repository.count())
    }

    @Test
    fun `creates a list unchecked with an updatedAt`() {
        createList("""{"name": "Groceries"}""").andExpect {
            status { isCreated() }
            jsonPath("$.checked") { value(false) }
            jsonPath("$.updatedAt") { isNotEmpty() }
        }
    }

    @Test
    fun `rejects a blank name`() {
        createList("""{"name": "   "}""").andExpect {
            status { isBadRequest() }
        }
    }

    @Test
    fun `rejects a missing name`() {
        createList("""{}""").andExpect {
            status { isBadRequest() }
        }
    }

    @Test
    fun `rejects a name longer than 100 characters`() {
        createList("""{"name": "${"x".repeat(101)}"}""").andExpect {
            status { isBadRequest() }
        }
    }

    @Test
    fun `renames a list and leaves the other fields alone`() {
        val created = createListAndRead("""{"name": "Groceries"}""")
        val id = created.text("id")

        val updated = patchListAndRead(id, """{"name": "  Errands  "}""")

        assertEquals(id, updated.text("id"))
        assertEquals("Errands", updated.text("name"))
        assertEquals(false, updated.get("checked").asBoolean())
        assertEquals(created.text("createdAt"), updated.text("createdAt"))
        assertFalse(
            Instant.parse(updated.text("updatedAt"))
                .isBefore(Instant.parse(created.text("createdAt"))),
        )
    }

    @Test
    fun `checks a list and then unchecks it`() {
        val id = createListAndRead("""{"name": "Groceries"}""").text("id")

        patchList(id, """{"checked": true}""").andExpect {
            status { isOk() }
            jsonPath("$.checked") { value(true) }
        }

        patchList(id, """{"checked": false}""").andExpect {
            status { isOk() }
            jsonPath("$.checked") { value(false) }
        }
    }

    @Test
    fun `updates name and checked together`() {
        val id = createListAndRead("""{"name": "Groceries"}""").text("id")

        patchList(id, """{"name": "Errands", "checked": true}""").andExpect {
            status { isOk() }
            jsonPath("$.name") { value("Errands") }
            jsonPath("$.checked") { value(true) }
        }
    }

    @Test
    fun `rejects an update with nothing to change`() {
        val id = createListAndRead("""{"name": "Groceries"}""").text("id")

        patchList(id, """{}""").andExpect {
            status { isBadRequest() }
            jsonPath("$.detail") { value("nothing to update: provide name and/or checked") }
        }
    }

    @Test
    fun `rejects a blank name on update`() {
        val id = createListAndRead("""{"name": "Groceries"}""").text("id")

        patchList(id, """{"name": "   "}""").andExpect {
            status { isBadRequest() }
            jsonPath("$.detail") { value("name must not be blank") }
        }
    }

    @Test
    fun `accepts a 102 character name that trims to 100 characters`() {
        val id = createListAndRead("""{"name": "Groceries"}""").text("id")
        val name = " " + "x".repeat(100) + " "

        patchList(id, """{"name": "$name"}""").andExpect {
            status { isOk() }
            jsonPath("$.name") { value("x".repeat(100)) }
        }
    }

    @Test
    fun `rejects a name longer than 100 characters after trimming`() {
        val id = createListAndRead("""{"name": "Groceries"}""").text("id")

        patchList(id, """{"name": "${"x".repeat(101)}"}""").andExpect {
            status { isBadRequest() }
            jsonPath("$.detail") { value("name must be at most 100 characters") }
        }
    }

    @Test
    fun `returns 404 for an unknown id`() {
        val id = UUID.randomUUID().toString()

        patchList(id, """{"checked": true}""").andExpect {
            status { isNotFound() }
            jsonPath("$.detail") { value("todo list $id not found") }
        }
    }

    @Test
    fun `returns 400 for a non-uuid id`() {
        patchList("not-a-uuid", """{"checked": true}""").andExpect {
            status { isBadRequest() }
        }
    }

    @Test
    fun `keeps updatedAt when nothing changes`() {
        val created = createListAndRead("""{"name": "Groceries"}""")
        val id = created.text("id")

        val updated = patchListAndRead(id, """{"checked": false}""")

        assertEquals(created.text("updatedAt"), updated.text("updatedAt"))
    }
}
