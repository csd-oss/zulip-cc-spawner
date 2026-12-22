Claude Code 2.1.355, captured 2026-12-22. <name>.txt is capture-pane -p (trailing
blanks and trailing blank rows trimmed), <name>.styled.txt the same screen as
capture-pane -e -p.

Two sources.

1. Sessions against the real API, bypass mode. Paths were replaced by ones of the
   same length; nothing else in these screens was changed, except that hand-* is
   cut to three rows above the dialog.

hand-001..210        80 columns. One unattended Bash prompt through its countdown,
                     1:59 to 0:00.
perm-*               80 columns, one Bash prompt. open; amend-empty (after Tab);
                     amend-typed (text typed there); amend-off (after Tab again);
                     no-cursor (cursor on option 2); narrow40; refused (after it).
question-1           Two questions, the first (single-select) open; 1-digit: after
                     the key 1; 2-pick, 2-pick2: after 1, then 3 on the
                     multi-select; review: after Right; submitted: after Enter.
question-single      One question; narrow40; other: after the key 3.
menu-model, menu-esc The /model menu, and after Escape.
start-2, 3           API-key choice, cursor on No, then Yes. 5, 6: folder trust.
                     7: bypass consent. theme: first run. re-3: the idle prompt.
lab.transcript.jsonl The user and assistant lines of the session of perm-* and
                     question-*, as they stood when it had ended.

2. stub-*: the same binary against a loopback stub of the Messages API that
   supplied the tool call, working directory /tmp/scratch, 80x50 unless said
   otherwise. <name>.transcript.jsonl holds the user and assistant lines on disk
   at that moment. The stub ends its message 300 ms after the tool call, except
   where noted.

stub-held            A Bash prompt under its countdown. The transcript has no
                     tool_use line: it is written when the prompt is settled.
                     held-settled: the transcript after it was refused.
stub-on-disk         The same with the message ended at once: the tool_use line is
                     there while the prompt is open.
stub-twin-first,     Two Bash calls with the same command and description in one
stub-twin-second     message: the first open; the first approved, the second open.
stub-amend-yes/-no   After Tab on option 1 / option 2.
stub-hidden-rows     A 30-line heredoc at 80x24; -60: the same at 80x60.
stub-subagent        A Bash prompt of a subagent.
stub-reader          CLAUDE_AX_SCREEN_READER=1, message ended at once; -typed:
                     after the key 2.
stub-write           A Write call in default permission mode.
stub-question-*      typed: "Wed 1" on the free-text row. typed-on-option: "No, cancel
                     this" typed there, then Up twice, onto Yes. short: at 80x8.
                     multi: a multi-select alone; -picked: after 1 and 3;
                     -submit: after Right. multi-typed: "XL" on the free-text row
                     of a multi-select. review-unanswered: the review with nothing
                     answered. want: a question that reads like a permission
                     prompt's. gutter: a question of several rows. narrow40: three
                     questions at 40 columns, the first; -multi: the second.
                     long: two questions, the message ended at once; -other: after
                     3; -typed: a text of four rows; -2: after Enter; -2-pick,
                     -2-pick2: after 1, 2; -review: after Right; -submitted: after
                     Enter. tall: at 80x30, a typed text taller than the pane.
