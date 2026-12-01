# Use case: CI is fast on the way and complete before main

1. Several agents work on one repo, each on a branch of its own. They open PRs into `main`, and stacked PRs into each other's branches.
2. A PR into another feature branch gets CI on Linux only, on node 22 and 24, with the suite split into 3 shards. It starts no Windows jobs, which are the slow ones and count double against a private repo's minutes.
3. A PR into `main` runs the full matrix: Linux and Windows, node 22 and 24, 3 shards each. Zach merges only after that is green, so a Windows-only break is caught there.
4. Pushes to `main` run the full matrix too. To run Windows on another branch, Zach dispatches CI with "full" checked.
5. The shards are split by time, not by name. A private repo's runner has 2 cores, so node runs the test files one at a time, and a shard takes as long as its files together. `scripts/test-shard.mjs` places the files slowest first, each in the shard with the least time so far, using the times last measured on that OS (`scripts/test-times.json`). Every shard comes out within a few seconds of the others.
6. Zach adds a test file. It has no time yet, so it counts as the median file and lands in the lightest shard. Each CI job logs a `Test times on <os> (ms)` line, and after a full run Zach refreshes the times with `gh run view <run id> --log | node scripts/test-shard.mjs --update`. A file the logs miss, as from a cancelled shard, keeps its old time, and a deleted file drops out.
7. When someone adds a shard, the job name, the shard list and the script's argument must agree. Every file `npm test` runs must be in exactly one shard, and the lowest node in the matrix must be the one `engines` names. The tests check all of these.
