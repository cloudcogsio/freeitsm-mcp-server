/**
 * Dedicated task tools (the Tasks board). Like the other dedicated tools, each
 * is registered only when the key may call the endpoint behind it.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { Query } from "../api.js";
import { call, permitted, type Deps } from "../context.js";
import { render, text } from "../format.js";
import { CREATE, dateOnly, defined, getWithParts, id, includeField, page, READ, state, UPDATE, type Parts } from "./common.js";

const TASK_PARTS: Parts = {
  links: "/tasks/{id}/links",
  history: "/tasks/{id}/history",
  forms: "/tasks/{id}/forms",
  checklists: "/tasks/{id}/checklists",
};

const LINK_KINDS = ["relates", "waits_for", "blocks", "duplicates", "duplicated", "causes", "caused_by", "cloned_from", "cloned_to"] as const;

/** The fields a task is created with; update takes the same, nullable where FreeITSM clears them. */
const taskFields = {
  description: z.string().optional().describe("Details"),
  status: z.string().optional().describe('Board column name, e.g. "In Progress" (task-statuses)'),
  priority: z.string().optional().describe('Priority name, e.g. "High" (task-priorities)'),
  assigned_analyst_id: z.number().int().optional().describe("Assignee analyst id"),
  assigned_team_id: z.number().int().optional().describe("Assigned team id"),
  start_date: dateOnly("Start date").optional(),
  due_date: dateOnly("Due date").optional(),
  estimate_hours: z.number().positive().optional().describe("How long it should take, in hours, e.g. 1.5"),
  ticket_id: z.number().int().optional().describe("Link to a ticket"),
  change_id: z.number().int().optional().describe("Link to a change"),
  contract_id: z.number().int().optional().describe("Link to a contract"),
  tags: z.array(z.string()).optional().describe("Existing tag names (task-tags); on update this replaces the whole set"),
};

export function registerTaskTools(server: McpServer, deps: Deps): void {
  const can = (method: "GET" | "POST" | "PATCH", template: string) => !!permitted(deps, method, template);

  if (can("GET", "/tasks")) {
    server.registerTool(
      "freeitsm_search_tasks",
      {
        title: "Search tasks",
        description: `List or search tasks on the Tasks board, in board order by default. Top-level tasks only, unless parent_task_id lists one task's subtasks.
Use freeitsm_get_task for one task's full detail.

Examples:
  - "open high-priority tasks" -> state="open", priority="High"
  - "overdue tasks" -> overdue=true, state="open", sort="due_date"
  - "tasks for ticket 1583" -> ticket_id=1583`,
        inputSchema: z.strictObject({
          q: z.string().optional().describe("Search title and description"),
          state,
          status: z.string().optional().describe('Board column name, e.g. "In Progress"'),
          priority: z.string().optional().describe('Priority name, e.g. "High"'),
          assigned_analyst_id: z.number().int().optional(),
          assigned_team_id: z.number().int().optional(),
          unassigned: z.boolean().optional().describe("true = only unassigned tasks"),
          ticket_id: z.number().int().optional().describe("Tasks linked to this ticket"),
          change_id: z.number().int().optional().describe("Tasks linked to this change"),
          contract_id: z.number().int().optional().describe("Tasks linked to this contract"),
          parent_task_id: z.number().int().optional().describe("List this task's subtasks"),
          tag: z.string().optional().describe("Only tasks with this exact tag"),
          company_id: z.number().int().optional().describe("One company (must be in the key's scope)"),
          due_before: dateOnly("Due on or before").optional(),
          due_after: dateOnly("Due on or after").optional(),
          overdue: z.boolean().optional().describe("true = open tasks past their due date"),
          sort: z.string().optional().describe("board_position (default), created_at, updated_at, due_date, completed_at, title, id; '-' prefix for descending"),
          ...page,
        }),
        annotations: READ,
      },
      async (args, ctx) => render(await call(deps, "GET", "/tasks", { query: args as Query, signal: ctx.mcpReq.signal }), "Tasks"),
    );
  }

  if (can("GET", "/tasks/{id}")) {
    server.registerTool(
      "freeitsm_get_task",
      {
        title: "Get a task",
        description: `Get one task in full: parent, subtasks, comments, linked ticket/change and related records - optionally with its links to other tasks, history, forms and checklists in the same call.
Parts the key may not read are reported as unavailable rather than failing the whole call.
To answer a checklist step, use freeitsm_api_write with PATCH /tasks/{id}/checklists/steps/{step_id}.`,
        inputSchema: z.strictObject({ id: id("Task"), include: includeField(TASK_PARTS) }),
        annotations: READ,
      },
      async ({ id: taskId, include }, ctx) =>
        getWithParts(deps, {
          key: "task",
          path: `/tasks/${taskId}`,
          label: `Task ${taskId}`,
          parts: TASK_PARTS,
          include,
          id: taskId,
          signal: ctx.mcpReq.signal,
        }),
    );
  }

  if (can("POST", "/tasks")) {
    server.registerTool(
      "freeitsm_create_task",
      {
        title: "Create a task",
        description: `Create a task on the Tasks board, as the UI does. Defaults: To Do, Medium, unassigned, appended to the end of its column.
parent_task_id makes it a subtask. Its company is that of its ticket, change or parent task; otherwise company_id; otherwise the Default company.
Tags must already exist. Look up names/ids with freeitsm_reference_data (task-statuses, task-priorities, task-tags).
Not idempotent: calling twice creates two tasks.`,
        inputSchema: z.strictObject({
          title: z.string().min(1).describe("Task title"),
          ...taskFields,
          parent_task_id: z.number().int().optional().describe("Create as a subtask of this task"),
          company_id: z.number().int().optional().describe("Company to create it in (must be in the key's scope)"),
        }),
        annotations: CREATE,
      },
      async (args, ctx) => render(await call(deps, "POST", "/tasks", { body: defined(args), signal: ctx.mcpReq.signal }), "Created task"),
    );
  }

  if (can("PATCH", "/tasks/{id}")) {
    const nullable = <T extends z.ZodType>(field: T, what: string) => field.nullable().optional().describe(`${what}; null clears`);
    server.registerTool(
      "freeitsm_update_task",
      {
        title: "Update a task",
        description: `Change a task's fields. Send only what should change; null clears a field.
Moving it to a closed status (e.g. "Done") completes it: completed_at is stamped and the task.completed workflow fires; moving it back reopens it.
The company cannot be changed here. To comment, use freeitsm_add_task_comment.`,
        inputSchema: z.strictObject({
          id: id("Task"),
          title: z.string().min(1).optional(),
          description: nullable(z.string(), "Details"),
          status: taskFields.status,
          priority: taskFields.priority,
          assigned_analyst_id: nullable(z.number().int(), "Assignee analyst id"),
          assigned_team_id: nullable(z.number().int(), "Assigned team id"),
          start_date: nullable(dateOnly("Start date"), "Start date, YYYY-MM-DD"),
          due_date: nullable(dateOnly("Due date"), "Due date, YYYY-MM-DD"),
          estimate_hours: nullable(z.number().positive(), "Estimate in hours"),
          ticket_id: nullable(z.number().int(), "Linked ticket id"),
          change_id: nullable(z.number().int(), "Linked change id"),
          contract_id: nullable(z.number().int(), "Linked contract id"),
          tags: taskFields.tags,
        }),
        annotations: UPDATE,
      },
      async ({ id: taskId, ...fields }, ctx) => {
        const body = defined(fields);
        if (!Object.keys(body).length) return text("Nothing to change: give at least one field.");
        return render(await call(deps, "PATCH", `/tasks/${taskId}`, { body, signal: ctx.mcpReq.signal }), `Updated task ${taskId}`);
      },
    );
  }

  if (can("POST", "/tasks/{id}/comments")) {
    server.registerTool(
      "freeitsm_add_task_comment",
      {
        title: "Add a task comment",
        description: "Add a comment to a task, attributed to the key's analyst. Comments cannot be edited or deleted afterwards. Not idempotent.",
        inputSchema: z.strictObject({ id: id("Task"), text: z.string().min(1).describe("The comment") }),
        annotations: CREATE,
      },
      async ({ id: taskId, text: comment }, ctx) =>
        render(await call(deps, "POST", `/tasks/${taskId}/comments`, { body: { text: comment }, signal: ctx.mcpReq.signal }), `Comment added to task ${taskId}`),
    );
  }

  if (can("POST", "/tasks/{id}/links")) {
    server.registerTool(
      "freeitsm_link_tasks",
      {
        title: "Link two tasks",
        description: `Link a task to another task in the same company. kind is read from the first task: id "waits_for" task_id means id cannot start until task_id is done (blocks is the reverse).
Kinds: relates, waits_for / blocks, duplicates / duplicated, causes / caused_by, cloned_from / cloned_to.
A link to itself, a duplicate link or a loop of waits_for is refused. Recorded in both tasks' history.
To remove a link, find its id with freeitsm_get_task include=["links"], then freeitsm_api_write DELETE /tasks/{id}/links/{link_id} (or /tasks/{id}/dependencies/{dependency_id} for a waits_for / blocks link).`,
        inputSchema: z.strictObject({
          id: id("Task"),
          kind: z.enum(LINK_KINDS).describe("How the task in id relates to task_id"),
          task_id: id("The other task"),
        }),
        annotations: CREATE,
      },
      async ({ id: taskId, kind, task_id }, ctx) =>
        render(await call(deps, "POST", `/tasks/${taskId}/links`, { body: { task_id, kind }, signal: ctx.mcpReq.signal }), `Task ${taskId} ${kind} task ${task_id}`),
    );
  }
}
