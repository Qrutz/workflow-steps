# Example: a money transfer

A small Temporal workflow and the diagram `workflow-steps` makes from it. The main README uses it.

- [`src/workflows/money-transfer.ts`](src/workflows/money-transfer.ts): the workflow.
- [`src/workflows/settle.ts`](src/workflows/settle.ts): a helper it calls. Its steps are drawn as a group.
- [`src/activities.ts`](src/activities.ts): the activities. The tool does not read this file.
- [`docs/workflows/moneyTransfer.mmd`](docs/workflows/moneyTransfer.mmd): the committed diagram.

The code is for reading. It has no `package.json` and is not meant to be run on a worker.

From this directory:

```sh
npx workflow-steps src/workflows                                  # print the Mermaid
npx workflow-steps src/workflows --out docs/workflows --check     # the committed diagram is up to date
```

[`../money-transfer-pr`](../money-transfer-pr) is the same code after a change: a new branch, a longer review window, one receipt less. To see the diff, from the `examples` directory:

```sh
npx workflow-steps diff --before money-transfer/src --after money-transfer-pr/src
```
