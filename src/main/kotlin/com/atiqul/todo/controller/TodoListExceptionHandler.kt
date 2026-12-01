package com.atiqul.todo.controller

import com.atiqul.todo.list.InvalidTodoListUpdateException
import com.atiqul.todo.list.TodoListNotFoundException
import org.springframework.http.HttpStatus
import org.springframework.http.ProblemDetail
import org.springframework.web.bind.annotation.ExceptionHandler
import org.springframework.web.bind.annotation.RestControllerAdvice

@RestControllerAdvice
class TodoListExceptionHandler {

    @ExceptionHandler(TodoListNotFoundException::class)
    fun handleNotFound(exception: TodoListNotFoundException): ProblemDetail =
        ProblemDetail.forStatusAndDetail(
            HttpStatus.NOT_FOUND,
            exception.message ?: "todo list ${exception.id} not found",
        )

    @ExceptionHandler(InvalidTodoListUpdateException::class)
    fun handleInvalidUpdate(exception: InvalidTodoListUpdateException): ProblemDetail =
        ProblemDetail.forStatusAndDetail(
            HttpStatus.BAD_REQUEST,
            exception.message ?: "invalid todo list update",
        )
}
