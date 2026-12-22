The launch kit for workflow-steps: what to do, in which order. For the owner, not for posting.

1. Day 0, before anything public: replace every `OWNER` placeholder, read the posts once against [docs/field-test.md](../docs/field-test.md), and run `RELEASE_CHECK=1 npx tsx test/readme.ts`. The field numbers are already filled in.
2. Day 0: create the GitHub repo, push, run the Action once for real on a test pull request, tag, release ([01-npm-publish-checklist.md](01-npm-publish-checklist.md), [02-github-repo.md](02-github-repo.md)).
3. Day 0, after the push: `npm publish`, verify, then the official MCP registry ([06-mcp-registries.md](06-mcp-registries.md)).
4. Day 1: Temporal forum, Show & Tell, then the Temporal Slack ([03-temporal-community.md](03-temporal-community.md)). Answer every reply that day.
5. Day 2 or 3, a weekday morning US time: Show HN ([04-show-hn.md](04-show-hn.md)). Stay to answer for the first hours.
6. Same day as Show HN, later: the X thread ([05-x-thread.md](05-x-thread.md)).
7. Week 1: other MCP directories and the awesome lists, once a few people outside have used it ([06](06-mcp-registries.md), [07-agent-discoverability.md](07-agent-discoverability.md)).
8. Fix what the first reports show, publish 0.1.1, and say so in the forum thread.
