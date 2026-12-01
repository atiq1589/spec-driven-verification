package com.atiqul.todo.controller

import com.atiqul.todo.list.TodoListRepository
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc
import org.springframework.http.MediaType
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.post
import kotlin.test.assertEquals

@SpringBootTest
@AutoConfigureMockMvc
class TodoListControllerTests {

    @Autowired
    lateinit var mockMvc: MockMvc

    @Autowired
    lateinit var repository: TodoListRepository

    private fun createList(body: String) =
        mockMvc.post("/api/lists") {
            contentType = MediaType.APPLICATION_JSON
            content = body
        }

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
}
