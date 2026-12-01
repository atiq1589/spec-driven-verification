package com.atiqul.todo.list

import org.springframework.stereotype.Service
import java.time.Clock
import java.time.Instant
import java.util.UUID

@Service
class TodoListService(
    private val repository: TodoListRepository,
    private val clock: Clock = Clock.systemUTC(),
) {

    fun create(name: String): TodoList =
        repository.save(
            TodoList(
                id = UUID.randomUUID(),
                name = name.trim(),
                createdAt = Instant.now(clock),
            ),
        )
}
