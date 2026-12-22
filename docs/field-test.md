# Field test

The tool was run over 19 public repositories that use the Temporal TypeScript SDK: Temporal's own `samples-typescript` (66 sample projects) and 18 open-source applications.
Diagrams were then checked by hand against the source.
This page has the numbers, including the bad ones.

Short version, for version 0.1.0:

- It never crashed. Every run exited 0. The slowest run on a whole repository took about 4 seconds.
- It finds the workflows. On the 9 apps where this was counted exactly, it found 167 of 169 and listed no function that is not a workflow.
- About two in three hand-checked diagrams are fully right. About one in three is wrong somewhere, and a wrong diagram is rarely marked as uncertain.
- It is most reliable on workflows written in a direct style. It is least reliable on error paths and on concurrency built by hand.

## How it was tested

1. Each repository was cloned and only read. Nothing in a clone was installed or run.
2. The tool was run the way a stranger would run it: on the repository root, on the workflows directory, and on the file the Worker loads.
3. A grader read the source of a workflow, then the diagram, and gave one grade:
   - **correct**: every step is there, and order, branches, loops and parallel blocks are right.
   - **honest**: something is missing or simplified, and an `unknown` step, a labelled frame or a message says so at the right place.
   - **wrong**: a step is missing with no sign of it, a step is drawn that does not run there, or the order, a branch or the structure is wrong.
4. Round one graded 155 workflows on the first version. The bugs were fixed. Round two graded the same 155 again, plus 34 workflows nobody had looked at. Round two was done by graders that did not write the fixes and were told not to trust them.
5. After more fixes, round three graded again the workflows that round two called wrong, and a sample of the ones it called correct.

The grading is strict. A diagram with one misplaced edge is wrong.

## Results

### Running and finding workflows

| | Round one | Round two |
|---|---|---|
| Runs that crashed or exited non-zero | 0 | 0 |
| Samples: workflows found, of 162 | 98 | 143 |
| Samples: missed workflows that hold Temporal steps | 9 | 0 |
| 9 apps (set C): workflows found from the repository root | 149 of 168 | 167 of 169 |
| 9 apps (set C): found from the file the Worker loads | 18 | 165 |
| 9 apps (set C): functions listed that are not workflows | 208 | 0 |
| 9 apps (set B): workflows found, best run, of 304 | 263 | about 297 |
| 9 apps (set B): functions listed that are not workflows | about 80 | about 50 |

The samples that are still not listed have no Temporal step in them (14), or do all their work through an AI SDK plugin (5). A message says so.
Most of the false positives left in set B are replay fixtures in one repository.

### Diagrams, graded by hand

The same 155 workflows:

| | Correct | Honest | Wrong | No longer listed |
|---|---|---|---|---|
| Round one | 75 | 2 | 78 | 0 |
| Round two | 102 | 9 | 43 | 1 |

34 workflows that were first looked at in round two: 17 correct, 4 honest, 13 wrong.

Round three, after another fix pass:

- Of the 56 workflows round two called wrong, 14 are now correct, 3 are honest and 39 are still wrong. Many of the 39 lost the defect that round two named and kept, or showed, another one.
- Of 32 workflows round two called correct, 27 are still correct. 4 got worse because of the new fixes. 1 was regraded more strictly with no change in the output.

Round three ran one fix pass before the released code. The last pass added an End node on every path, kept a trailing `if (..) break`, and fixed loop and capped-sleep labels. It has not been graded.

So the honest figure for 0.1.0 is: about two in three diagrams fully right on real code, and the rest wrong in at least one place.

### Per repository

Grades are correct / honest / wrong for the workflows checked in both rounds.

| Repository | Licence | Workflows found / real | Round one | Round two |
|---|---|---|---|---|
| temporalio/samples-typescript (66 projects) | MIT | 143 / 162 | 38 / 2 / 19 | 45 / 6 / 7 |
| hocus-dev/hocus | MIT | 20 / 20 | 1 / 0 / 10 | 4 / 0 / 7 |
| Peerframe/openbot | MIT | 2 / 2 | 1 / 0 / 1 | 1 / 0 / 1 |
| dxta-dev/pipeline | AGPL-3.0 | 5 / 5 | 5 / 0 / 0 | 5 / 0 / 0 |
| hashintel/hash | mixed | 12 / 13 | 3 / 0 / 1 | 3 / 0 / 1 |
| mupt-ai/self-bench | Apache-2.0 | 16 / 17 | 2 / 0 / 7 | 7 / 0 / 2 |
| oll4com/spaceapp | MIT | 8 / 8 | 4 / 0 / 2 | 4 / 2 / 0 |
| kuluruvineeth/openbeam | AGPL-3.0 | 30 / 30 | 2 / 0 / 3 | 4 / 0 / 1 |
| proyecto26/projectx | MIT | 7 / 7 | 0 / 0 / 6 | 2 / 1 / 3 |
| shepherdjerred/monorepo | GPL-3.0 | 193 / 194 | 4 / 0 / 6 | 3 / 0 / 7 |
| KeygraphHQ/shannon | AGPL-3.0 | 2 / 2 | 0 / 0 / 2 | 1 / 0 / 1 |
| linuxfoundation/crowd.dev | Apache-2.0 | 131 / 131 | 1 / 0 / 5 | 6 / 0 / 0 |
| dittofeed/dittofeed | MIT | 12 / 12 | 1 / 0 / 3 | 1 / 0 / 3 |
| unbody-io/unbody | Apache-2.0 | 11 / 11 | 4 / 0 / 2 | 5 / 0 / 1 |
| linuxfoundation/insights | MIT | 4 / 4 | 3 / 0 / 1 | 4 / 0 / 0 |
| ShipSecAI/studio | Apache-2.0 | 6 / 7 | 3 / 0 / 1 | 3 / 0 / 1 |
| elifesciences/enhanced-preprints-import | MIT | 3 / 4 | 2 / 0 / 2 | 2 / 0 / 2 |
| synatrahq/synatra | Apache-2.0 | 3 / 3 | 0 / 0 / 3 | 0 / 0 / 3 |
| TulipFarm/tulipfarm | MIT | 44 / 44 | 1 / 0 / 4 | 2 / 0 / 3 |

One more repository, achref-soua/helio, was used for a first-contact test by a tester who had only the README. All 3 workflows were found. In the most complex one, every step and branch was right, and two things misled the reader: the loop had no visible way back, and a `catch` that rethrows looked handled. Both are fixed in 0.1.0.

## Where it says `unknown`

An `unknown` step is a dashed box with a `?`, a reason and a source location.

- An awaited call into a package the tool cannot read (`opaque-call`). This is most of them. AI SDK plugins and agent frameworks land here: in the samples that use them, most diagrams are a single "? Run" step until an [adapter config](adapters.md) describes the wrapper.
- An activity, signal or handler whose name is computed at run time (`computed-name`).
- A helper chain deeper than the limit (`depth-limit`).

On the whole test tree the released analyser draws about 220 unknown steps in about 870 workflows.
Round two judged 108 unknown steps by hand: 41 in apps and 67 in the samples were fair, 13 were at the right place with the wrong reason, and 21 were noise.

The weak point is the other direction. When the tool gets something wrong, it usually does not know. In round two, 9 of 155 diagrams were graded honest and 43 were graded wrong.

## What is still wrong

From round three, most common first:

1. **A throw after a step, or inside a handler, can be dropped.** Later steps then look unconditional. A guard throw at the top of a flow is left out on purpose. The others should be a "Fail" end and are not always.
2. **Concurrency built by hand is drawn as a sequence.** Spread `.map(async ...)` lists inside one `Promise.all`, hand-written pools, promises pushed to a list under conditions.
3. **Some loop and `try` exits.** A `return` or failure that should pass a `finally`, and a `break` to a label from inside a `switch`.
4. **A `catch` with no step in it is not drawn**, so a retry loop can show no way back.
5. **A code comment can become a misleading label.** `// @step Name` sets a label for certain.
6. **Two waits on the same variable get the same label.**
7. **Very large workflows.** One workflow in the test has 422 nodes and 749 edges, more than Mermaid draws by default. The tool warns on text size and not yet on edge count.
8. **One known detection slip.** On one repository's root run, a workflow that client code starts by reference was left out, and two functions that are not workflows were listed with its body. Running on the file the Worker loads finds all 12 there.

Fixed between round two and the release, and seen fixed in round three: a diagram flooded with empty decisions (one went from 1043 nodes to 61), activities passed in parameter objects, depth-limit noise, steps consumed with `for await`, background work drawn in sequence, a `return` in a helper's `catch`.

## What this means for a user

- For a workflow that calls activities, sleeps, waits, branches, loops, runs children and uses `Promise.all`, the diagram is usually right.
- For a workflow that can fail on purpose in several places, or that starts work side by side by hand, read the error paths and the concurrency in the source.
- The `diff` and `--check` commands compare two outputs of the same analyser. A blind spot is the same on both sides, so a step that the analyser draws will show up as added, removed or moved when it changes.
- If a diagram of your workflow is wrong, the most useful report is the smallest workflow that shows it.

The minimised cases from this test are in `test/fixtures/field/` in the repository, one per fixed bug, and each has a check in `test/run.ts`.
