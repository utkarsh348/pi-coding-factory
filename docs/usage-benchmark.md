# Pi usage benchmark

## Result

We compared full context with scoped handoffs. Pi ran both lanes. Full context added synthetic archived exploration. Scoped handoffs passed only task-specific context.

Each workload used three matched pairs. Each pair kept the request, models, thinking level, repository, and checks fixed. Both lanes passed every acceptance check.

| Workload | Full uncached input, median (range) | Scoped uncached input, median (range) | Median reduction |
|---|---:|---:|---:|
| Plan and review | 7,021 (4,971–7,151) | 4,426 (3,258–5,564) | 37.0% |
| Repair and review | 8,402 (8,232–8,494) | 5,853 (5,406–6,947) | 30.3% |

All 12 runs passed their acceptance checks. The clip’s agent transcripts come from a separate successful factory run.

## Method and limits

The comparison used Pi-reported uncached input. It reports `cacheRead` separately in the pair data. Cache warmth varied between requests.

This small sample shows lower median uncached input for these scoped handoffs. It does not show a universal saving. It does not measure provider price or account quota.

See [the pair-level data](usage-benchmark.csv). Each row records the workload, pair, context lane, models, thinking levels, uncached input, cache reads, total input, output, and acceptance result.
