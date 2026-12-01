package com.atiqul.todo.list

import java.time.Instant
import java.util.UUID

data class TodoList(
    val id: UUID,
    val name: String,
    val createdAt: Instant,
    val updatedAt: Instant,
    val checked: Boolean = false,
)
