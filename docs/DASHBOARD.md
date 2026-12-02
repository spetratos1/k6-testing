# Load-testing dashboard

Status: design, version 1. Companion to `RESULTS.md` (the per-run result) and `CONFIG.md` (the
scenario format). Tags: **[F]** documented fact, **[R]** recommendation, **[V]** confirm on this
install.

**In short:** we do **not** build a monitoring stack. The cluster already runs kube-prometheus-stack
with its default dashboards, the Grafana Labs Terraform Enterprise dashboards, and the Node Exporter
dashboard. Those already show CPU, memory, queues, and node health better than anything hand-rolled.
The one thing they do not know about is the test — where a stage started, what concurrency it held,
and where the knee was. So the only new object is a thin **Test View** dashboard whose spine is the
`tfcap` stage annotations the harness already posts, and whose panels are the handful that decide the
knee, each carrying the same `breach_above` threshold line the report step uses. Everything else is a
link to a stock dashboard, not a copy of it.

The jump host's role does not change: it makes outbound Grafana API calls only (annotations after the
ladder, infra pull for `summary.json`). The dashboard is viewed in the cluster's own Grafana by whoever
is watching the test; the jump host neither hosts it nor reaches Prometheus, the Kubernetes API, or the
nodes.

## 1. What metrics actually exist here

A dashboard is only as honest as its data source, so this is settled first. Three sources feed it, and
one common assumption about the first is wrong on Kubernetes.

**TFE's own metrics — partly available on Kubernetes.** When `TFE_METRICS_ENABLE=true`, TFE exposes
metrics on port 9090 (HTTP) / 9091 (HTTPS) at `/metrics`, with `?format=prometheus` for Prometheus
exposition [F]. The run-pipeline gauges are the ones worth having: `tfe.run.count` (run containers
running), `tfe.run.limit` (the per-pod cap, equal to `TFE_CAPACITY_CONCURRENCY`), and
`tfe.run.current.count` (active runs, labelled by organization, workspace, and status) [F]; plus the
Sidekiq gauges `sidekiq.sidekiq.queue.latency`, `queue.size`, and `busy` [F]. **But the
`tfe.container.*` resource metrics are not emitted on Kubernetes installations** [F] — this is the one
documented gap, and it is the reason TFE pod CPU and memory come from kube-prometheus-stack below
rather than from TFE. (Older docs said the whole metrics service was unsupported on Kubernetes; the
current 2.0.x reference narrows that to the container metrics only [F]. Whether the endpoint is
enabled and scraped on this install is still [V].)

Two practical conditions attach to the TFE metrics, both [V]:
- In Prometheus exposition the dotted names become underscores — `tfe_run_current_count`,
  `tfe_run_limit`, `sidekiq_sidekiq_queue_latency`. Confirm the exact strings against your scrape.
- TFE aggregates on a 5 s interval and holds values in memory for only 15 s [F]. A 30 s scrape — the
  kube-prometheus-stack default — will miss short-lived run containers. The TFE endpoint needs its own
  ServiceMonitor at a **5 s interval** [R]; the Grafana Labs TFE dashboard is built for exactly that.
  This scrape is cluster-internal (Prometheus → the TFE pod) and does not involve the jump host.

**kube-prometheus-stack — always available.** cAdvisor and kube-state-metrics give container CPU and
memory, CPU throttling, and pod phase counts; node-exporter gives node CPU, memory, disk, and network.
This is where TFE pod resources come from (filling the `tfe.container.*` gap) and, more importantly,
where **agent-pod count** comes from — each run executes in its own ephemeral agent pod, so the number
of agent pods `Running` is the achieved concurrency measured independently of TFE's own counters.

**Node Exporter dashboard — always available.** Node saturation, linked, not rebuilt.

The consequence for the design: the TFE-native row is the best-case top of the dashboard, and the
kube-derived rows are the floor that works even if the TFE endpoint is never enabled. Section 6 makes
that fallback explicit.

## 2. Principle: reuse, don't rebuild

The stock dashboards are better than a hand-made copy and are maintained by other people. The Test View
does not reproduce a single panel that already exists on them. It curates only what they lack — the
test overlay and the knee signals — and links out for the rest:

| Already covered by | Reached how |
|---|---|
| TFE run pipeline + container resources | Grafana Labs **TFE** dashboard (import ID **15630**, HashiCorp-maintained; also **19844**) [V] |
| Pod/container CPU, memory, throttling | kube-prometheus-stack **Compute Resources / Namespace (Pods)** |
| Node CPU, memory, disk, network | **Node Exporter / Nodes** dashboard (import ID **1860**) |
| Postgres / object store / Redis | whatever exporter dashboards the platform team already runs |

These go in the Test View's **dashboard links** (a dropdown in the top bar), each pre-filtered to the
TFE namespace and the test time range, so one click moves from "where is the knee" to "why". The Test
View stays small on purpose; its value is the overlay and the curation, not breadth.

## 3. The annotation spine

Every panel on the Test View carries the stage annotations the report step posts after the ladder
(`RESULTS.md` §1): region annotations tagged `tfcap`, `tfcap:<test_id>`, and `tfcap:stage:<name>`,
with the knee stage additionally tagged `knee`. This is the whole reason the dashboard exists — it
turns an anonymous wall of time series into "this band is stage c25, N=25, and it is the knee".

Two built-in annotation queries (Dashboard settings → Annotations), both using the Grafana data-source
annotation type filtered by tag:

- **All stages** — tags `["tfcap"]`. Shaded regions for every stage of every run in the window.
- **This run** — tags `["tfcap:$test_id"]`, driven by the `test_id` variable (§5), so a single run's
  stages can be isolated when several tests share the 12 h window.

Because these are organization annotations (no `dashboardUID`), the same two queries can be added to
the stock dashboards too — paste the tag filter into the TFE or node dashboard and the stage bands
appear there as well, with no change to those dashboards' saved copies. The knee region is immediately
findable by its `knee` tag.

## 4. Panels

Six rows, collapsed by default except the first two. Each panel states the signal or resource it
decides, and every resource panel draws a threshold line at its `breach_above` value from
`config/infra-queries.json` — the same number the report step uses to name `first_bottleneck`, so the
line a human sees over the band and the machine's verdict in `summary.json` are the same fact.

**Row 1 — Capacity (the headline).** Answers "did the stage hold its concurrency, and where did more
slots stop buying throughput".
- *Achieved concurrency* — agent pods Running, the independent truth:
  `count(kube_pod_status_phase{namespace="$agent_ns",phase="Running",pod=~"$agent_pod"} == 1)`, with
  the stage's target as a threshold line. If TFE metrics are scraped, overlay `sum(tfe_run_current_count)`
  on the same panel — the two should track. [V on the TFE series]
- *Ceiling* — `sum(tfe_run_limit)` (= `TFE_CAPACITY_CONCURRENCY` × replicas) as a flat reference, so
  active-vs-ceiling is one glance. Falls back to a static line from the scenario's `observed_config`
  when TFE metrics are absent.
- *Agent pods Pending* — `count(kube_pod_status_phase{...,phase="Pending",...} == 1)`; `breach_above 0`
  (`agent_pods_pending`). Any sustained pending is the scheduler, not TFE, and invalidates the stage.

**Row 2 — Queue / backpressure.** The S1 signal and its TFE-side cause.
- *Plan/apply queue wait* — from the result, not Prometheus; shown as a stat tile fed by the latest
  `summary.json` (or read by eye off the terminal table). This is the authoritative queue number.
- *Sidekiq queue latency / size / busy* — `max(sidekiq_sidekiq_queue_latency)`,
  `sum(sidekiq_sidekiq_queue_size)`, `sum(sidekiq_sidekiq_busy)` [V]. Rising latency with busy pinned
  is TFE-internal backpressure behind the run queue.

**Row 3 — TFE pod resources** (the `tfe.container.*` gap, filled from kube).
- *CPU cores* — `sum(rate(container_cpu_usage_seconds_total{namespace="$tfe_ns",pod=~"$tfe_pod",container!="",container!="POD"}[2m]))`; threshold `tfe_pod_cpu` `breach_above 6.0`.
- *Working-set memory* — `sum(container_memory_working_set_bytes{namespace="$tfe_ns",pod=~"$tfe_pod",container!="",container!="POD"})`.
- *CPU throttling* — `sum(rate(container_cpu_cfs_throttled_periods_total{...}[2m])) / sum(rate(container_cpu_cfs_periods_total{...}[2m]))`; throttling under load caps throughput before CPU looks full.

**Row 4 — Dependencies** (mirrors `infra-queries.json` one-for-one; PromQL is operator-owned).
- *Postgres* — `pg_conn_ratio` (`breach_above 0.85`) and `pg_cpu_pct` (`0.85`). Usually first to bite.
- *Object storage* — `object_store_p99` (`breach_above 250` ms).
- *Redis* — `redis_mem_pct` (`breach_above 0.90`).

**Row 5 — Nodes.** `node_cpu_pct` (`0.85`) and `node_mem_pct` (`0.90`) as two small panels, then a
link to the Node Exporter dashboard for the detail. Rules out "it was the box, not TFE".

**Row 6 — Run outcomes.** Failure rate and 429/5xx counts over time, from the result or from a TFE log
panel if one is wired. Separates a capacity failure from a workload bug — the same distinction
`test.log`'s `TFEERR` lines preserve.

The reading order matches the result's logic: Row 1 shows the knee, Row 2 shows queueing starting,
Rows 3–5 show what saturated first, Row 6 confirms it was capacity. A reviewer with `summary.json` open
should see the same story on the dashboard, band for band.

## 5. Variables

| Variable | Type | Purpose |
|---|---|---|
| `datasource` | data source | pick the Prometheus the stack scrapes into |
| `tfe_ns` | constant/query | TFE namespace (default `tfe`) |
| `tfe_pod` | query/regex | `terraform-enterprise-.*`, the app pods |
| `agent_ns` | constant/query | namespace agent run pods land in |
| `agent_pod` | query/regex | agent pod name pattern |
| `test_id` | custom/textbox | the run to isolate; drives the "This run" annotation query. Values are the dated `test_id`s from `results/` |
| `interval` | interval | panel rate window; default `2m` to match the report step |

Defaults are set so the dashboard is useful with no selection; `test_id` empty means "show all stage
bands in the window".

## 6. When TFE metrics are not scraped

If `TFE_METRICS_ENABLE` is off, or the 5 s ServiceMonitor is not in place, the TFE-native series
(`tfe_run_current_count`, `tfe_run_limit`, `sidekiq_*`) are simply absent. The dashboard still locates
the knee, because none of its decisions depend on them:
- achieved concurrency comes from the **agent-pod count** (kube-state-metrics), not `tfe_run_count`;
- stage boundaries and the knee come from the **`tfcap` annotations**, not TFE;
- the first bottleneck comes from **kube/node/dependency** panels, the same ones the report step reads.

So the TFE row degrades to a single agent-pod-count panel and the dashboard loses the Sidekiq view and
nothing else. Enabling the endpoint is an upgrade — the cross-check of `tfe_run_current_count` against
the agent-pod count, and the Sidekiq backpressure view — not a prerequisite. Treat it as [R], not
required.

## 7. One source of truth for thresholds

The `breach_above` values live in `config/infra-queries.json`. The dashboard's threshold lines must
show the same numbers, or a human will read the band differently from the machine. Rather than type
them twice, generate the Test View's resource panels from `infra-queries.json` — a small script emits,
per query, a time-series panel with the `expr`, the `unit`, and a threshold step at `breach_above`.
Then one file drives both the report step's verdict and the dashboard's lines, and they cannot drift.
The capacity, queue, and annotation panels are fixed and hand-written; only Rows 3–5 are generated.
(If a generator is more than the test warrants, keep the panels by hand but add a line to
`infra-queries.json`'s `_comment` that its `breach_above` values are mirrored in the dashboard, so an
edit in one prompts the other.)

## 8. What the dashboard touches

Scraping is cluster-internal: Prometheus pulls from cAdvisor, kube-state-metrics, node-exporter, and —
if enabled — the TFE metrics port. None of that crosses the jump host, which continues to make only
outbound authenticated Grafana API calls. The dashboard reads Prometheus through Grafana and shows no
secrets: scenario files hold env-var *names* only, and the annotation and infra calls send
`Authorization: Bearer` from the environment (`RESULTS.md` §1). The Test View is saved in a team folder
in Grafana, not exported to the jump host. Prometheus retention here is ~12 h, so a saved dashboard
viewed later than that shows empty panels for old runs — which is expected, and is why the durable copy
of the infra numbers lives in each run's `summary.json`, not in Grafana.

## 9. Not verified

- That `TFE_METRICS_ENABLE` is on and a 5 s ServiceMonitor scrapes the TFE metrics port on this
  install; and the exact Prometheus names of the TFE and Sidekiq series after dot-to-underscore.
- That the Grafana Labs TFE dashboard (15630 / 19844) imports cleanly against this Prometheus and its
  label set, given `tfe.container.*` is absent on Kubernetes (some of its panels will be empty).
- The agent-pod namespace and name pattern, and that `kube_pod_status_phase` carries a label that
  distinguishes run agent pods from other pods (else the `count` needs a tighter selector).
- That organization annotations filtered by tag render as regions on both the Test View and the stock
  dashboards.
- The cluster's actual PromQL for Postgres connections, object-store latency, and Redis memory (the
  `infra-queries.json` placeholders).

## Sources

- [TFE metrics reference — run and Sidekiq metrics; `tfe.container.*` not emitted on Kubernetes](https://developer.hashicorp.com/terraform/enterprise/deploy/reference/metrics)
- [TFE metrics — ports 9090/9091, `/metrics`, `?format=prometheus`, 5 s aggregation / 15 s in-memory](https://developer.hashicorp.com/terraform/enterprise/flexible-deployments/monitoring/observability/metrics)
- [Grafana Labs — Terraform Enterprise dashboard (ID 15630)](https://grafana.com/grafana/dashboards/15630)
- [Grafana Labs — Node Exporter Full (ID 1860)](https://grafana.com/grafana/dashboards/1860)
- [kube-prometheus-stack (cAdvisor, kube-state-metrics, node-exporter, default dashboards)](https://github.com/prometheus-community/helm-charts/tree/main/charts/kube-prometheus-stack)
- Grafana annotations and data-source query APIs: see `RESULTS.md` §1.
