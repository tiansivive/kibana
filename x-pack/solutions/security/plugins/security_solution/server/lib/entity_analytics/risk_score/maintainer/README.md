# Risk score maintainer instrumentation

Each calculation emits structured info logs for its effective settings, process health,
entity-type summaries, stage timings and aggregate totals. `risk_score.calculationRunId`
connects those records to the scored documents. Entity-type records carry the namespace
and entity type in the same metadata object.

The risk-owned `risk_score_maintainer_performance` telemetry event carries stage measurements
and a process-window report. Each measurement has a fixed name, numeric value and unit.
Step measurements carry a `tags` array such as `["store", "write"]`. Stage names, measurement
names, tags and units come from code. Entity identifiers, page bounds,
queries and configured filters stay in their existing diagnostic paths.

Scheduled executions also attach compact stage summaries to `kibana.task.data` in the Task
Manager event log. `calculationRunId` connects them to calculation logs, performance telemetry
and scored documents. The calculation identity is attached at startup, and each completed stage
updates the snapshot available to cancellation events. Finalization records the terminal status.
The risk-score instrumentation owns the payload and its 3,500-byte
budget, with `omittedStages` accounting for trimmed entries. The maintainer framework passes
through the optional Task Manager callback. Synchronous executions use the same scoring logs
and performance telemetry.

## Timing boundaries

Base and resolution scoring retain their current sequential page execution. Each stage
emits a timing record for every completed page and reports page 1 separately from subsequent
pages in its aggregate summary. Steps cover discovery, alias reads, ES|QL requests, row parsing,
modifiers, entity creation and both write paths.
Base scoring reads the entity store inside its ES|QL request, by joining the lookup-mode store
index to each page's scores. That cost belongs to the `esql` step, and base pages have no entity
read step. Resolution scoring joins the store the same way for the targets of a page, which
supplies their criticality and watchlists. It also joins the store for the entity of every alert, to
find the alert's target. Both joins belong to the `esql` step. The resolution `alias` `fetch` step
times each read of the aliases, which is a request of its own, and reports no `esTookMs`. A page can
span several reads, and a read can supply several pages.
Request wall time includes client scheduling, serialization, transport and response decoding.
`esTookMs` is the accumulated duration reported by Elasticsearch for responses that expose it.
The difference includes all of that client-side and transport work.

Timing operations accept tag arrays. Page logs and stage summaries expose `steps` as an array
of tagged totals, and telemetry carries the same tags alongside names such as
`firstPage.steps.ms`. Aggregation sorts and deduplicates tags into a private key, so equivalent
tag sets share one distribution. The tag vocabulary is defined in `page_timing_types.ts`.

Each stage boundary creates and finalizes its collector, sharing it across scoring and
persistence. The maintainer and on-demand recalculation entry points pass their configured
profiling settings and report completed observations on success or failure. HTTP requests and
Agent Builder recalculations use the same configured sampling interval and enablement flag.

Step summaries contain call counts, failures, total duration, maximum duration and p50/p95
estimates. Failed operations contribute elapsed time and preserve their original errors.
Percentiles describe individual step invocations. A fixed 256-bucket histogram uses eight
buckets per doubling of `(milliseconds + 1)`; percentile values use the bucket upper bound,
capped by the observed maximum. Memory stays bounded as page counts grow. Discovery of an
empty terminal page contributes its request time and zero scored pages.

Counters expose partial ES|QL responses, aliases read from the entity store, base scores whose
entity is missing from the store, resolution targets missing from the store, and acknowledged and
failed writes. `targetsMissingFromStore` counts the targets of a resolution page that the join did
not find, and `esqlRows` minus that count is the number it found.
A target missing from the store is still scored from its members. Completed writes remain
observable when a subsequent operation fails. These observations preserve existing scoring and
fallback behavior.

## Base scoring failures

A failed base scoring query fails the page and the base stage, whether or not create-if-missing is
enabled. This includes a failed entity store join. The scores of a failed page are never treated as
scores of entities missing from the store.

## Resolution scoring failures

A resolution scoring query that fails, target join included, fails the page and the resolution
stage. A failed read of the aliases fails the page in the same way. The pages before the failed one
keep their writes. The scoring step writes nothing for the failed page or the pages after it. A
single-entity recalculation rejects with the error.

In a full run, the maintainer marks the run as error and continues with the later stages, unlike
base scoring, which rethrows. Reset-to-zero then skips the resolution scores in that run, so the
targets of the failed page and of every later page keep their previous scores. The base scores are
reset as before.

## Resolution groups from the entity store

Resolution scoring reads its groups from the entity store, in full runs and in single-entity
recalculation.

Each page runs one scoring query over the alerts stamped with the IDs of its targets and aliases.
The scoring query assumes every alert in the window carries the entity ID stamp. The `aliasesRead`
counter totals the aliases paged. Each entity type ends with one read that returns no hits. An
entity type without aliases reports the skip reason `no_alias_groups`.

A single-entity recalculation reads only the aliases whose `resolved_to` is the target, and scores
that group as one page. A target that has aliases but no scoring row gets a zero score when it
already has a resolution score. The zero score takes its modifiers from the target's own document
and from its aliases, both read from the entity store.

The lookup index code stays in the repository and is unused:

- `steps/build_lookup_index.ts` builds the Phase 0 rows.
- `lookup/lookup_index.ts` creates the index and upgrades its mapping.
- `lookup/prune_lookup_index.ts` prunes the index after scoring.
- `calculateResolutionEntityScores` and its query builders in `calculate_esql_risk_scores.ts` score
  from the lookup index.
- `fetchResolutionGroupMemberIds` and `getResolutionCompositeQuery` read the groups from the lookup
  index.
- `getResolutionPageMemberFilter` in `steps/resolution_member_filter.ts` builds the member filter of
  a lookup page. Only `MAX_RESOLUTION_PAGE_MEMBERS` from that file is live.
- The `lookup_index` variant of `groupSource` selects them in `runResolutionScoringStep` and
  `buildZeroResolutionScores`.
- `startPhase0LookupBuildStage` in `telemetry_reporter.ts` reports the Phase 0 stage.
- `buildRiskScorePhase0EntityMaintainerRunSummary` in `entity_maintainer_run_summary.ts` builds the
  Phase 0 run summary.
- `phase0LookupBuild` in `telemetry/traces.ts` names the Phase 0 span.
- `recordPrune` and `stage0Ms` in `run_metrics_tracker.ts`, and the `prune` stage name, carry the
  Phase 0 and prune measurements.
- The `phase0_lookup_build` stage and the `lookupPrunedDocs` field stay in the telemetry event
  schemas in `events.ts`.
- The `lookup_empty` skip reason, the `memberFilterFallbackPages` and `entityFetchFailures`
  counters, the `member` step tag and the log line for a page that reads every alert belong to the
  lookup path.

On a deployment that upgrades, the old lookup index stays and is no longer pruned. Only deleting the
risk engine removes it.

To make the lookup index live again:

- Create the index in the maintainer setup and in the run initialization.
- Run Phase 0 before the entity types.
- Pass the `lookup_index` variant of `groupSource` in the full run and in the recalculation.
- Prune the index after scoring.
- Restore the prune telemetry: the `prune` entry in `frameworkTelemetryStages`,
  `markStage('prune')`, `metricsTracker.recordPrune`, `stageDurationsMs.prune` and `prune` in the
  `reportStage` filter list.
- Restore the lookup index `read` check in the entity calculation route.
- Restore the Phase 0 telemetry, span and run summary calls.

### Limitations

- A single-entity recalculation of a target whose aliases are all gone processes no page and writes
  no zero score. The previous group score stays until the next full run resets it.
- An alias that moves to another group while a run is reading or scoring can be scored under the
  wrong group in that run. Its alerts can count in the old group, in the new group, in both or in
  neither, and the old group can still use the alias's modifiers. The next run scores it correctly.
- A group larger than one read is held in memory in full.
- A page with more than 65,536 members fails the resolution stage. A group that large needs the page
  split, which is not done yet.

## Process health

CPU, event-loop utilization and delay, GC activity, heap, RSS, external memory and array-buffer
measurements describe the shared Kibana process during the calculation window. Other tasks,
requests and plugins contribute to them. Memory peaks are sampled every second and at run
boundaries; short spikes can fall between samples. Array buffers form part of external memory.

The tracker records concurrent calculations at start and measures background load between
non-overlapping calculations. A finalizer disconnects observers and timers on completion or
failure. Cancellation reaches the finalizer through the existing scoring cancellation paths.

## ES|QL profiles

ES|QL profiling is enabled by default and samples page 1, then every 20 pages throughout
each base and resolution stage: 1, 21, 41, 61, 81, 101, and so on. Configure it with:

```yaml
xpack.securitySolution.entityAnalytics.riskEngine.esqlProfiling: true
xpack.securitySolution.entityAnalytics.riskEngine.esqlProfilingInterval: 20
```

The interval accepts positive whole numbers. An interval of 1 profiles every scoring page.
Setting `esqlProfiling` to `false` disables ES|QL profiling while preserving ordinary page
timings, counters, logs and telemetry.

Each sampled profile is emitted immediately with its page number, query wall time,
Elasticsearch time, row counts and the three busiest operator categories. Every completed
page emits its own step timings and counters. Failed pages are finalized by stage reporting.
Only the current page and fixed-size stage aggregates remain in memory, so retained state
stays bounded for long runs. Profile aggregates count the samples in each page group.

## Module layout

`instrumentation/` contains the page collector, duration histogram, ES|QL profile summarizer,
process-health tracker, run metrics, performance event schema, reporting and task-event sizing.
The collector emits observations; reporting converts summaries into logs and telemetry.
Page contracts live in `page_timing_types.ts`, and percentile estimates come from
`duration_histogram.ts`. Public operations appear before their supporting helpers.

## Validation

Run the maintainer Jest suites and the Entity Store maintainer framework suites separately:

```sh
node scripts/jest --runInBand x-pack/solutions/security/plugins/security_solution/server/lib/entity_analytics/risk_score/maintainer
node scripts/jest --runInBand x-pack/platform/plugins/shared/entity_store/server/tasks/entity_maintainers
```

Compare profiling-disabled and enabled full runs using the same dataset and cluster conditions
when evaluating collection overhead. Retain output parity, acknowledged writes, process CPU,
GC, memory and complete-run duration with each comparison.
