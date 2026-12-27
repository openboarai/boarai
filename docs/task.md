> **English** | [简体中文](task_zh.md)

# Task System (core/task)

Scheduled/periodic tasks: models, state machine, scheduler, executors and the task API.

## Modules

| File | Responsibility |
|------|----------------|
| `models.py` | Task data models |
| `kind.py` | Task kind definitions |
| `status.py` | Task state machine definitions |
| `manager.py` | Task manager (CRUD, lifecycle) |
| `scheduler.py` | Task scheduler |
| `storage.py` | Task persistence |
| `api.py` | Task REST handler (re-exported through the core/api package) |
| `events.py` | Task event helpers |
| `timeutil.py` | Timezone helpers: naive datetime in the target timezone's wall clock |
| `executor/base.py` | Executor ABC |
| `executor/ai_executor.py` | AI task executor (runs through the session run chain) |
| `executor/script_executor.py` | Script task executor |

## Key contracts

- The task event family `task.created/updated/status_changed/progress/completed/failed/cancelled/step_completed/sub_created` is registered in the event catalogue and forwarded to WS clients by the startup orchestration (live UI updates).
- Executors dispatch by task kind: AI tasks reuse the session run chain; script tasks execute independently; new kinds add an executor rather than modifying the scheduler.
- Scheduling time semantics are "target-timezone wall clock": naive datetimes are stored and all conversion is centralized in `timeutil.py`, never scattered.
- Task recovery after process restart is pinned by a dedicated contract test.

## Execution and recovery

- All entry points share one worker per task ID in a server process. An overlapping request joins the existing run. Cancelling one waiting caller does not cancel the worker. Use the cancel or pause operation for that.
- Recurring plans compute the first deadline at creation. An early manual run preserves the next scheduled time. Missed intervals are coalesced. A due occurrence advances to the first future slot. Failure limits count exhausted runs, and renaming a task preserves that count.
- Dependencies must exist and have succeeded. Satisfying a dependency does not override a future deadline. Each level waits for its children, including children added during execution. A failed or cancelled child prevents parent success. AI tasks using the same session are serialized.
- Execution requires a durable running record when storage is configured. Each outcome is saved together with history, counters and the next deadline. Recovery pauses interrupted work without a matching completed result. Review external effects before resuming. A process-local execution guard cannot make external services idempotent.
- Shutdown closes admission before pausing workers. Cancellation and storage errors do not consume retry attempts. Tree responses include children, while disk records contain their IDs only.

## Python script tasks

Open **Tasks → Scripts** to create or upload a UTF-8 `.py` file up to 512 KiB. Review the source, check syntax or run a draft before saving. Select an existing script to edit or delete it. Saves validate syntax and check the revision. Remove task references before deleting a file. Linked tasks use the saved version on their next execution.

- **Check syntax** compiles the source with the service interpreter without running it. Test runs can reveal runtime errors such as missing imports and permission failures.
- **Test run** executes a separate copy in the same source directory for local imports. The default timeout is 60 seconds with no retries. Stop it in the console or return to the editor with the draft intact. Deleting the test task removes its private source and archives.
- **Save and create task** fills in the path and arguments. Configure the schedule, timeout and retries before submitting. If the file changes in the meantime, reopen and review it.
- **Create from chat.** Ask the agent to write and save a script task. `script_task_create` takes a relative `filename` and complete `source`, checks syntax, and creates the task without overwriting a file. To reuse a library file, pass `use_existing=true` and omit `source`. Pass `script_args` as an array such as `["--name", "Boar AI"]` to preserve spaces.
- **Schedule and start.** Use the `create` action of `task_manager` for AI jobs. Both tools accept `schedule`, `timeout_seconds`, and `max_retries`. For Mondays at 08:00 Beijing time, set `schedule` to `{"type":"cron","expression":"0 8 * * 1","timezone":"Asia/Shanghai"}`. Unscheduled tasks wait for a manual start by default. Use `execute_now=true` only on request. It cannot be combined with a one-time schedule.
- **Verify results.** Creating a script task and using `task_manager` to `execute` a saved task use the dangerous approval category by default. A `task_id` confirms persistence. The flag `submitted=true` confirms submission. Call `task_manager` with action `get` and the `task_id` to inspect the next run and the status, exit code and error in `task.last_run`.
- **Permissions** are those of the service account. Test runs perform real operations and scripts inherit environment variables. Only run trusted code and keep secrets out of console output.

### Console, artifacts and failures

Each attempt, including retries, has its own `BOAR_RUN_ID`. The console refreshes every half second and shows the last 64 KiB of stdout and stderr. Download logs and artifacts from the selected attempt. The working directory remains `tasks/output/<task_id>/` (`BOAR_OUTPUT_DIR`) to preserve state across runs. At the end of each attempt the executor copies new files, regular files with changed metadata and files declared with `OUTPUT_FILE: relative/path`. Declare artifacts explicitly to include them on every run. Same-name files are preserved separately under `tasks/runs/<task_id>/<run_id>/`. Failed, interrupted and timed-out runs also attempt to archive partial results.

Logs retain up to 8 MiB of process output. Each attempt archives up to 500 files and 512 MiB in total. Links and non-regular files are excluded. The console reports truncation and storage problems. Each task keeps 50 recent records and the console can load older script archives. Deleting a task moves its archives and trial source to the recycle bin and leaves regular scripts and the working directory in place. Deleted scripts also go to the recycle bin. The default file retention period is 48 hours. Finished standalone jobs without a schedule or dependents follow the existing seven-day cleanup policy. Download anything needed longer and monitor disk space for frequent jobs.

After retries are exhausted, connected WebUI clients receive a notification on any page. Open the failure in Tasks for the exit code, original error, recognized line number and suggested action. Intermediate failures and user cancellations do not trigger final failure notifications. Recurring jobs retain the diagnosis in history after rescheduling.

The script API uses the task API access gate. `/api/task-scripts` accepts GET, POST, PUT and DELETE. Supply the current `revision` for edits and deletions. POST to its `/check` and `/test` endpoints to check or test a draft. Read the console at `GET /api/tasks/{task_id}/runs/{run_id}`, using `latest` for the current attempt. Append `/download` for the log or select an artifact with `?file=`.
