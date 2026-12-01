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

    fun count(): Int = lists.size
}
