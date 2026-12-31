# Use case: install collab for every tool on a machine

Zach uses Claude Code, Codex, Gemini CLI and opencode and wants `/collab` in all of them.

1. They clone the repo and run `node scripts/install.mjs --dry-run`. It says what it would do and changes nothing.
2. `node scripts/install.mjs` links the skill into Claude Code, Codex, Gemini CLI, and Antigravity (`~/.gemini/config/skills/collab` and `~/.gemini/config/skills.json`, when present under `~/.gemini`), writes the launcher `~/.collab/bin/collab.mjs`, adds the `/collab` command to Gemini CLI and opencode, and puts the between-turns hook into all four tools. It prints what each tool still needs: Codex a one-time `/hooks` trust, others a restart.
3. A tool that isn't on this machine gets nothing, not even a folder.
4. Running it again changes nothing.
5. The hooks name the launcher, and the launcher works: from any folder, a session that hasn't joined prints nothing and exits 0.
6. Zach already has a Gemini command called `collab`. It is left alone, and the installer says so.
7. Settings that can't be parsed (comments, say) are left exactly as they are. The installer says so and how to see what to add by hand.
8. `--no-hooks` installs everything else. `join` adds the hook of the tool that joins.
9. `collab hooks` shows where each tool stands; `collab hooks uninstall` takes the hooks out.
10. `node scripts/install.mjs --uninstall` takes out exactly what was put in. Zach's own hooks, settings and commands are as they were, byte for byte if nobody changed the files meanwhile.
11. The skill tells an agent only commands that exist.
12. A new version is out. Zach pulls the clone and runs the installer again, as the README says under "Update". `collab --version` prints the new version, and their own settings are untouched. On a machine where they installed with `--copy`, the pull alone changes nothing: the installer, with `--copy` again, brings the new files.
