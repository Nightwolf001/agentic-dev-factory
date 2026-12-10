# Doc rules

-   Describe current behaviour. What changed and why belongs in the commit and the pull request.
-   One fact lives in one place. Put it in the narrowest layer every reader who needs it will load: the root only when every session needs it.
-   No task keys outside `docs/plans/`. A key says nothing to the next reader; the behaviour does.
-   Every feature doc is named in an `AGENTS.md`; an unnamed doc is never read.
-   Rules are imperative and short. A rule names the paths it is about in backticks, so the improve scan can retire it when they are gone.
-   Keep commands runnable as written; a docs check never runs them.
