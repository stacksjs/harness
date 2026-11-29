# Workspace terminal

Choose **System shell** or **Den** in Harness General settings. The choice applies when a new terminal starts. Reconnecting to an open terminal keeps its running shell and scrollback.

To use a particular shell build with **System shell**, set `HARNESS_TERMINAL_SHELL` in the environment that launches the Harness host. This export selects a local Den build.

```sh
export HARNESS_TERMINAL_SHELL="/path/to/local Den build/bin/den"
```

Use an executable name on the host’s PATH or an absolute path. Shell quotes in the example keep the path together during export. The variable itself contains the path without quotes or arguments.

Restart the Harness host after changing this setting. An empty or unavailable executable falls back to the host’s usual shell. Choosing **Den** uses Harness’s Den discovery. Project scripts and provider tool execution continue to use their own launch configuration.

Interactive fish starts with `no-query-term` to avoid waiting on terminal replies during startup. Include `query-term` or `no-query-term` in the host’s `fish_features` environment to choose this explicitly. Include any other fish flags you use in the same environment variable.

Choose **Clear terminal output** from the terminal actions menu or use the eraser in the phone keyboard toolbar. The current pane’s displayed and saved output is cleared on every attached client. Its shell keeps running in the same directory, and other panes keep their output.

Use **Cmd+K** on macOS or **Ctrl+L** on other platforms to ask the focused shell or program to redraw its screen. You can change **Redraw terminal** in Keyboard settings. Outside the terminal, **Cmd+K** opens thread search.
