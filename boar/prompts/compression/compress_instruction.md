You are writing the compressed history summary of a conversation.

The summary you write REPLACES the earlier turns in the model's context:
everything the previous summary covered, and the new turns listed above
this instruction, will no longer be visible on their own. The output must
therefore stand on its own: a reader who sees only your summary must know
everything still relevant that happened so far.

=== PREVIOUS SUMMARY (everything before the new turns) ===
{previous_summary}

Carry its content forward. Keep what is still true, update what the new
turns changed, drop only what the new turns explicitly overturned. Do not
shorten it and do not omit a fact merely because it already appears here.

=== KNOWN FROM LONG-TERM MEMORY (reference; do not contradict) ===
Existing decisions: {existing_decisions}
Existing preferences: {existing_preferences}
Existing environment: {existing_environment}

=== TASK STATE (authoritative) ===
Goal: {task_goal}
Current Step: {task_step}
Working Files: {task_files}
Blocked: {task_blocked}

=== WHAT TO WRITE ===
Return ONE complete, up-to-date summary as JSON. The "new_" field names are
kept for compatibility; every field holds the COMPLETE state so far, not a
delta.

1. new_background — Full project and environment background: everything
   from the previous summary that is still true, plus facts discovered in
   the new turns.

2. new_decisions — Every architecture or working decision the user
   CONFIRMED so far (earlier ones plus new ones).
   Confirmation includes: explicit approval ("OK", "go ahead"), proceeding
   to the next step ("let's implement it"), or accepting your proposal
   without objection in the next turn.
   Never include proposals the user ignored or pushed back on.

3. new_preferences — Every durable user style, habit, or long-term
   constraint so far. Skip one-time requests.

4. updated_task — Current task progress (JSON):
   {goal, current_step, working_files[], decisions[], completed[], is_blocked}
   goal/current_step → the latest
   working_files → union of earlier and new, no duplicates
   decisions → full history so far
   completed → full history so far

5. referenced_files — Key file paths discussed so far.

Leave a field as "" (or updated_task as null) when there is nothing to put
in it. DO NOT include: messages under 20 characters, yes/no answers,
greetings, reactions, or questions about general knowledge unrelated to the
current task.

Return valid JSON only:
{EXAMPLE_START}
{"new_background":"The project uses Python 3.10+ and aiohttp for HTTP.",
 "new_decisions":"Use pathlib.Path for all file operations.",
 "new_preferences":"User prefers short, direct responses.",
 "updated_task":{"goal":"Implement user authentication",
  "current_step":"Design database schema",
  "working_files":["models/user.py","auth/handler.py"],
  "decisions":["Use bcrypt for password hashing"],
  "completed":["Setup project structure"],
  "is_blocked":false},
 "referenced_files":"models/user.py, auth/handler.py"}
{EXAMPLE_END}

Now return ONLY the JSON object, no other text:
