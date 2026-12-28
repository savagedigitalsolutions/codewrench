# Command Line

Scripts and agents can look at the running app from a terminal. These commands only read: they
never answer a question, send a message or change a thread. Each run opens its own short session with
the app and ends it afterwards.

## Start

Start CodeWrench first, then run the commands on the same computer, as the same user. `codewrench`
and `t3` are the same program, so `t3 status` works too once `t3` is this version or newer. An older
`t3` reads `status` as a folder to start in.

To start the app in a folder named `status`, `agents`, `worktree`, `session`, `file` or `evidence`,
write it as a path, such as `t3 ./status`.

```bash
codewrench status
```

Each command also accepts:

- `--json` for output a script can read. Errors go to standard error with a failing exit code, so
  standard output stays empty or valid.
- `--base-dir <folder>` when CodeWrench keeps its data somewhere other than the default folder.

## Commands

| To See                                        | Run                                                      |
| --------------------------------------------- | -------------------------------------------------------- |
| Active work and the decisions waiting for you | `codewrench status`                                      |
| Agents that are running or waiting            | `codewrench agents list`                                 |
| Worktrees that open threads use               | `codewrench worktree list`                               |
| The link to a thread                          | `codewrench session open <thread>`                       |
| Changes in a thread's workspace               | `codewrench file diff <thread>`                          |
| Changes in a worktree                         | `codewrench file diff --worktree <path, branch or name>` |
| The Director's latest verification results    | `codewrench evidence list`                               |

Name a thread by its id, the start of its id, or part of its title. If the name fits more than one
thread, the command stops and lists the matches. Archived threads are not searched.

`session open` only prints the link. Add `--browser` to open it too.

`file diff` shows uncommitted changes and, on a branch, the changes against its base. The workspace
has to be inside the folder CodeWrench was started in or be one of its worktrees.

Comments you draft in a review stay in the app where you wrote them until you send them, so the
command line cannot list them.

## When a Command Stops

- **No running CodeWrench server found**: start CodeWrench, or pass its folder with `--base-dir`.
- **Could not open a read-only session**: run the command as the user that started CodeWrench.
- **This command and the running server are different versions**: update and restart CodeWrench.
