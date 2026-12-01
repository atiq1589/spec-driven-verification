package com.atiqul.todo.controller

import com.atiqul.todo.list.TodoListService
import jakarta.validation.Valid
import jakarta.validation.constraints.NotBlank
import jakarta.validation.constraints.Size
import org.springframework.http.HttpStatus
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import java.time.Instant
import java.util.UUID

data class CreateTodoListRequest(
    @field:NotBlank
    @field:Size(max = 100)
    val name: String,
)

data class TodoListResponse(
    val id: UUID,
    val name: String,
    val createdAt: Instant,
)

@RestController
@RequestMapping("/api/lists")
class TodoListController(private val service: TodoListService) {

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    fun create(@Valid @RequestBody request: CreateTodoListRequest): TodoListResponse {
        val list = service.create(request.name)
        return TodoListResponse(list.id, list.name, list.createdAt)
    }
}
