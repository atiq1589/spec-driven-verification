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

    fun create(name: String): TodoList {
        val now = Instant.now(clock)
        return repository.save(
            TodoList(
                id = UUID.randomUUID(),
                name = name.trim(),
                createdAt = now,
                updatedAt = now,
                checked = false,
            ),
        )
    }

    /**
     * Partial update: only the provided fields change.
     *
     * Unlike [create], the name length is checked after trimming, so a raw value of 102
     * characters that trims to 100 is accepted.
     */
    fun update(id: UUID, name: String? = null, checked: Boolean? = null): TodoList {
        if (name == null && checked == null) {
            throw InvalidTodoListUpdateException("nothing to update: provide name and/or checked")
        }

        val trimmedName = name?.trim()
        if (trimmedName != null && trimmedName.isEmpty()) {
            throw InvalidTodoListUpdateException("name must not be blank")
        }
        if (trimmedName != null && trimmedName.length > 100) {
            throw InvalidTodoListUpdateException("name must be at most 100 characters")
        }

        return repository.update(id) { current ->
            val nextName = trimmedName ?: current.name
            val nextChecked = checked ?: current.checked
            if (nextName == current.name && nextChecked == current.checked) {
                current
            } else {
                current.copy(
                    name = nextName,
                    checked = nextChecked,
                    updatedAt = Instant.now(clock),
                )
            }
        } ?: throw TodoListNotFoundException(id)
    }
}
