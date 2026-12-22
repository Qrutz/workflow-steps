# Install notes

Facts for the README, measured with `scripts/smoke.sh` on macOS (arm64) from the packed tarball. Nothing was published.

## Node and module format

- The package is ESM only. `engines.node` is `>=20`.
- `import` works on every supported Node.
- `require("workflow-steps")` works on Node 20.19 and later, and on Node 22.12 and later, because those versions can `require()` an ES module. No warning is printed.
- On older Node (20.18, 22.11 and earlier) `require` fails with `ERR_REQUIRE_ESM`. Use `await import("workflow-steps")` from CommonJS instead. On Node 20.18, `node --experimental-require-module` also works and prints an ExperimentalWarning.
- The subpaths `workflow-steps/node`, `workflow-steps/summary` and `workflow-steps/ir.schema.json` behave the same way.

There is no CommonJS build. `require` of ESM covers current Node 20 and 22, and a second build would double what can go wrong.

| Node | `import` | `require` | `await import()` from CJS | CLI |
|---|---|---|---|---|
| 20.18.3 | yes | no, `ERR_REQUIRE_ESM` | yes | yes |
| 20.20.2 | yes | yes | yes | yes |
| 22.11.0 | yes | no, `ERR_REQUIRE_ESM` | yes | not run |
| 22.19.0 | yes | yes | yes | yes |

## TypeScript

The analyser uses the TypeScript compiler API (the parser only). `typescript` is a regular dependency with the range `>=5.0.0 <7`.

- TypeScript 7 (`typescript@latest` is 7.1.2 today) does not expose that API. A project that has TypeScript 7 at the top level still works: npm and pnpm install a separate copy (6.0.3) for workflow-steps. Tested with both package managers on Node 20 and 22.
- The output is byte for byte the same with TypeScript 5.0.4, 5.4.5, 5.9.3 and 6.0.3. So the lower bound 5.0 holds.
- The types resolve with `"moduleResolution": "nodenext"` (checked with TypeScript 5.9).

## Package managers

| | Node 20.20.2 | Node 22.19.0 |
|---|---|---|
| npm (10.8.2 / 10.9.3) | all checks pass | all checks pass |
| pnpm 10.34.10 | all checks pass | not run |
| pnpm 11.9.0 | cannot run (pnpm 11 needs Node 22.13+) | all checks pass |

"All checks" is the list in `scripts/smoke.sh`: the bin is executable and keeps its shebang, `workflow-steps src/workflows` prints the expected Mermaid, `--out` then `--check` passes and fails after an edit, `--format html` writes `index.html`, an unknown flag exits 2, ESM import of all subpaths, `require`, `await import()`, `tsc --noEmit` on a consumer, a one-off run from the tarball (`npm exec --package=<tgz> -- workflow-steps ...` and `pnpm --package=<tgz> dlx workflow-steps ...`), the TypeScript 7 project, and the TypeScript 5.0 to 6.0 range.

To force a TypeScript version with pnpm 10 or later, `overrides` goes in `pnpm-workspace.yaml`. The `pnpm` field in `package.json` is ignored by pnpm 11.

## The tarball

About 430 kB packed and 830 kB unpacked, 77 files (measured with `npm pack --dry-run` for 0.1.0). It ships `dist` (JavaScript and `.d.ts`, no source maps, because `src` is not shipped), `schema`, `docs`, `examples`, and the top-level text files. The two README pictures in `docs/assets` are about 290 kB of that. They ship so that the README's image links work inside the package too. `prepack` builds, so `npm pack` and `npm publish` always ship a fresh `dist`.

## The html format

`--format html` loads Mermaid from `cdn.jsdelivr.net` when the page is opened. The page needs network access. Nothing extra is installed.
