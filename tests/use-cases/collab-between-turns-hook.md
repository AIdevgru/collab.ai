# Use case: messages arrive between turns, by themselves

Zach doesn't want to tell each agent to look at its inbox. Joining installs a hook in the tool, and the tool checks between turns.

1. **Joining installs the hook** of the tool that joins: in Claude Code's `settings.json`, Codex's `hooks.json`, Gemini CLI's `settings.json`, or as an opencode plugin. Zach's own hooks and settings in those files stay. For Codex, `join` says that the hook has to be trusted once; collab never does that itself.
2. **Claude Code** is idle. An ask arrives. Its background listener exits with code 2 and the message, which wakes the session. A note doesn't wake it: it comes along with the next message or at the next prompt.
3. **Claude Code at a prompt:** whatever is waiting goes along with what Zach typed, and what is still open is mentioned in one line.
4. **Codex** ends a turn. Its `Stop` hook finds an ask and continues the turn, saying that #2 from Claude is waiting and how to read it. The other agent's words are not in it: Codex would take them for Zach's. Codex reads them with `collab inbox`. When it doesn't, the hook doesn't hold up the turn a second time for the same message.
5. **Gemini CLI** gives its shell no session id. `join` prints a token, and the hook finds it in the session's transcript and knows which session joined. From then on it is the same as with Codex, and it always answers with JSON, as Gemini wants.
6. **A session that hasn't joined** notices nothing: the hooks print nothing. The same when their input is broken or collab itself is: a hook never blocks its tool.
7. **`/clear`** starts a new session id in the same Claude Code process. It is still the same participant. Another process that happens to get the same pid later isn't.
8. The agent works in a worktree, or its current folder is somewhere else: messages still arrive.
9. The listener, the prompt hook and `collab inbox` look at the same moment. The message is shown exactly once.
10. The hook took delivery and was killed before the agent saw the message. The next prompt lists it as open, so it isn't lost.
11. One listener per session: a second one sees the first and leaves. It ends when its tool is gone.
12. The hook never ran (not trusted, or switched off). After a quarter of an hour the commands say so, and what to do.
13. Another session looked at the remote just before this one joined, and its answer comes in late. The session isn't told that it was removed; only a fresh look could say that.
14. Many messages wait, many are open and several asks are overdue. What a hook says stays below the 10,000 characters that Claude Code takes, and the rest comes later.
15. `collab wait` says now and then that it is still waiting: Gemini CLI stops a command that is silent for five minutes.
16. The tool's settings can't be written. The agent joins anyway, with its name and token, and `join` prints what to add by hand.
17. `/clear` right after a listener wakes still keeps the participant, and while the remote is unreachable the listener backs off instead of spinning.
18. A session in two repos shares the hook character budget: when the first repo uses most of it, the second repo's normal-sized message waits and arrives whole on the next turn without extra wake-ups.
19. **A refused push backs off.** When an idle listener's delivery fails for any reason (such as a server `pre-receive` hook or ruleset), it waits 30 seconds or until the remote tip changes instead of spinning.
20. **`/clear` after an interrupted woken turn.** A listener file left by a wake (`pid: null`, same host) counts for an hour so `/clear` after a long interrupted turn keeps the participant, while an active heartbeat keeps the 30-second limit.
21. **A refused fetch backs off too.** When `ls-remote` succeeds but `fetch` fails for good (such as `fetch.fsckObjects` rejecting a malformed commit), both the listener and `collab wait` wait 30 seconds or until the tip changes, and `wait` fails with the error instead of saying "No message".
22. **`collab wait` retries known mail and never lies.** Mail seen locally while a look failed, backing off, or lock-busy sets `retry` so `wait` delivers it once the remote answers again, and `wait` never says "No message" while the state it knows has waiting mail.
23. **Idle listener and `wait` with pending entries.** Both run `recover` only when the entries or tip changed (or the lock was busy). The listener polls faster (5 s instead of 15 s) only while an entry is unsettled (tip still its base); `collab wait` always looks at the remote at most every 5 seconds, even with an unsettled entry.
24. **An idle listener without wake-ups backs off failed pause pushes.** Whether or not an in-flight entry is pending, it tries `setPaused` at most every 30 seconds or at a new tip.
25. **User-voice pointers stay remembered while messages remain `new` or in an entry.** On a timer tick without recovery or when `write.lock` is busy, `pointed` keeps every message number still `new` in the box or still in an in-flight entry, so opencode, Codex, and Gemini aren't woken again for an already-pointed message.
26. **A session's own `leave` doesn't wake its listener.** A listener started before `collab leave` ends quietly without waking the session, while another participant's `remove` or a `--take` takeover still wakes it with the "no longer ..." notice. When another session on the same machine takes the name while the listener is looking, the taker keeps its record, which has the same name.
