package com.atiqul.todo.list

import org.springframework.stereotype.Repository
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/** In-memory store; replace with a database-backed implementation later. */
@Repository
class TodoListRepository {

    private val lists = ConcurrentHashMap<UUID, TodoList>()

    fun save(list: TodoList): TodoList {
        lists[list.id] = list
        return list
    }

    fun findById(id: UUID): TodoList? = lists[id]

    /**
     * Applies [transform] to the stored list atomically, so concurrent updates cannot lose
     * each other's change. Returns the updated list, or null when no list has [id].
     */
    fun update(id: UUID, transform: (TodoList) -> TodoList): TodoList? =
        lists.computeIfPresent(id) { _, current -> transform(current) }

    fun count(): Int = lists.size
}
