package com.atiqul.todo.list

import java.util.UUID

class TodoListNotFoundException(val id: UUID) : RuntimeException("todo list $id not found")
