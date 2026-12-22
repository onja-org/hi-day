package io.hiday.app.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.hiday.app.net.Project
import io.hiday.app.net.ProjectTask
import io.hiday.app.timer.TimerModel

/// The desktop's task panel: it covers the screen under the title bar,
/// with the Project's open Tasks, a search, and "No task" first. Picking
/// one starts the Project on it, or switches the running timer to it.
/// `isCurrent`: the Project is the one running or last tracked, so its
/// Task (`selectedTaskId`, null for "No task") is marked.
@Composable
fun TaskPanel(
    project: Project,
    model: TimerModel,
    isCurrent: Boolean,
    selectedTaskId: String?,
    onPick: (ProjectTask?) -> Unit,
    onDismiss: () -> Unit,
) {
    var tasks by remember { mutableStateOf<List<ProjectTask>>(emptyList()) }
    var isLoading by remember { mutableStateOf(true) }
    var search by remember { mutableStateOf("") }

    LaunchedEffect(project.id) {
        tasks = model.tasks(project)
        isLoading = false
    }
    BackHandler(onBack = onDismiss)

    val colours = Hiday.colours
    val query = search.trim()
    val shown = if (query.isEmpty()) tasks else tasks.filter { it.name.contains(query, ignoreCase = true) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(colours.page)
            // Swallows taps, so nothing underneath can be pressed.
            .clickable(interactionSource = null, indication = null) {}
            .padding(start = 14.dp, end = 14.dp, top = 14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Column(Modifier.weight(1f)) {
                Text("Tasks", style = MaterialTheme.typography.titleLarge, fontSize = 20.sp, color = colours.text)
                Text(project.name, color = colours.muted, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            val shape = RoundedCornerShape(10.dp)
            Box(
                modifier = Modifier
                    .size(40.dp)
                    .clip(shape)
                    .background(colours.surface)
                    .border(2.dp, colours.outline, shape)
                    .clickable(onClick = onDismiss)
                    .semantics { contentDescription = "Close" },
                contentAlignment = Alignment.Center,
            ) {
                Icon(Icons.Filled.Close, contentDescription = null, tint = colours.text, modifier = Modifier.size(18.dp))
            }
        }

        SearchField(search, { search = it }, "Search tasks…")

        LazyColumn(
            verticalArrangement = Arrangement.spacedBy(6.dp),
            contentPadding = PaddingValues(bottom = 16.dp),
            modifier = Modifier.fillMaxWidth(),
        ) {
            item { TaskRow("No task", selected = isCurrent && selectedTaskId == null, onClick = { onPick(null) }) }
            when {
                isLoading -> item {
                    Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(color = colours.text)
                    }
                }
                shown.isEmpty() -> item {
                    EmptyText(if (query.isEmpty()) "This project has no open tasks." else "No tasks found.")
                }
            }
            items(shown, key = { it.id }) { task ->
                TaskRow(task.name, selected = isCurrent && task.id == selectedTaskId, onClick = { onPick(task) })
            }
        }
    }
}

@Composable
private fun TaskRow(name: String, selected: Boolean, onClick: () -> Unit) {
    val colours = Hiday.colours
    val shape = RoundedCornerShape(14.dp)
    Text(
        name,
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(if (selected) colours.current else colours.surface)
            .border(3.dp, if (selected) colours.currentOutline else Color.Transparent, shape)
            .clickable(onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 14.dp),
        color = if (selected) colours.currentText else colours.text,
        fontSize = 15.sp,
        fontWeight = FontWeight.Bold,
    )
}
