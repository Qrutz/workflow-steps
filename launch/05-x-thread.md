A thread for X, five posts, each under 280 characters. Post 1 carries the picture.

Picture for post 1: `docs/assets/money-transfer.png`. It is tall (983 x 3111), so X crops it in the timeline. Better: a crop of its top half, or the 1280 x 640 social preview image from [02-github-repo.md](02-github-repo.md). Alt text: "Flowchart of a Temporal money transfer workflow: check fraud, wait for a review with a timeout, withdraw, then deposit and settle inside a block that is compensated on failure."

**1/5**

> workflow-steps reads Temporal TypeScript workflow code and draws each workflow as a flowchart of its steps. Nothing is run: no worker, no mocks, no change to your code.
>
> npx workflow-steps src/workflows

**2/5**

> Every branch is drawn, including the ones a test run would not take. A wait with a timeout has two ways out. A try/catch is a frame with its compensation. A helper in another file is drawn as a group of its steps.

**3/5**

> In a pull request, `workflow-steps diff --base main` says what changed in each workflow in words and as a picture, and counts the changes that can break replay of open executions unless they sit behind patched(). There is a GitHub Action for it, and an MCP server.

**4/5**

> What it does not do: say which branch a real run took, see arguments or retry policies, or read other SDKs. Tested on 19 public repos: no crashes, about two in three hand-checked diagrams fully right, the rest wrong somewhere. The numbers are in the repo.

**5/5**

> Unofficial, Apache-2.0. If it draws one of your workflows wrong, the smallest code that shows it is the best bug report. #temporalio
>
> https://github.com/OWNER/workflow-steps
