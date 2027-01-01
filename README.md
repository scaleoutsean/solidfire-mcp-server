# SolidFire MCP server

A split-horizon MCP server for NetApp SolidFire Element OS:

- The public Cloudflare Worker exposes only bundled Element OS 12.7
  documentation and Postman examples.
  - SolidFire MCP server is tested and developed on version 12.5. Other
    versions should work as well, and recent SolidFire can work with 12.5
    (just point your JSON RPC path at 12.7)
- The npm package runs locally over stdio and additionally exposes
  allowlisted read-only cluster tools and opt-in volume workspaces and backups.
  - Use these from agents or tools that need to know about storage, or
    use these as templates to add additional tools
- The public (HTTP) server cannot connect to a SolidFire system and does not accept
  credentials; it is your easy search tool for SolidFire API documentation for 12.7

## Public documentation tools

- `search_api_methods`
- `get_api_catalog`
- `get_api_method`
- `get_request_example`

The checked-in generated catalog is derived from the Element OS 12.7 Postman
collection. It contains 313 request variants; examples are preserved as source
text because some Postman placeholders are intentionally not strict JSON.

Example that returns API documentation for `GetClusterStructure`:

```raw
Use solidfire-docs to search for GetClusterStructure.
```

### Local PowerShell parameter suggestions

The stdio-only `suggest_powershell_parameter` tool (this is my second iteration based on the [idea](https://x.com/dfinke/status/2136198650787463264) by Doug Finke) accepts exactly a `command` and a `parameter` name, without a leading dash.

For example:

```json
{"command":"Get-SFVolume","parameter":"VolmID"}
```

It returns `{"suggestion":"VolumeID"}` for a unique close match, or
`{"suggestion":null}` when there is no unambiguous close match. It ignores
case, allows transpositions, and accepts at most two edits and at most one edit
per three input characters. Exact names, aliases, and prefixes are not
corrected. Clients should first handle valid names, aliases and abbreviations.

The tool requires `pwsh` and a trusted local installation of `SolidFire.Core`.
It imports that module in a separate PowerShell process and inspects the
installed cmdlet metadata; the matcher does not execute the cmdlet or make
cluster requests.
The server process must see the same SDK version as the client for the
suggestions to reflect the client's installation. Missing commands or SDKs
produce a tool error. API request dictionary keys and Python SDK functions are
not covered.

Send only names, never command lines, values, error records, connection objects,
or pipeline data. The matcher does not forward or log its inputs. Stdio is a
local transport, not a sandbox: clients, SDK module initialization and other
software on the host remain part of the trust boundary. Python and JavaScript
clients can call the same tool; language-specific tooling should extract names
locally before making a request.

There's a simpler example in [Awesome SolidFire](https://github.com/scaleoutsean/awesome-solidfire/tree/master/skills/solidfire-powershell) that was the initial implementation based on the original Doug Finke's post. It uses only HTTP.

While the scope of this is limited, it shows how it could be developed for other cmdlets and languages. Unfortunately, NetApp no longer updates the SolidFire SDKs, its Postman file and the documentation are generally lacking, and SolidFire Demo VM hasn't been released since 12.5, so they have effectively neutralized all SolidFire developers who have no current software subscription.

## Local operational tools

| Tool | SolidFire method | Endpoint |
| --- | --- | --- |
| `get_cluster_structure` | `GetClusterStructure` | MVIP |
| `test_connect_svip` | `TestConnectSvip` | node API (may require cluster admin account) |
| `get_api` | `GetAPI` | MVIP |
| `list_schedules` | `ListSchedules` | MVIP |
| `get_limits` | `GetLimits` | MVIP |
| `get_qos_analysis` | `ListActiveVolumes`, `ListAllNodes`, `GetClusterCapacity` | MVIP |
| `get_qos_policy_analysis` | `ListQoSPolicies`, `ListActiveVolumes` | MVIP |
| `get_volume_qos_analysis` | `ListVolumes`, `ListQoSPolicies`, `ListVolumeStats` | MVIP |
| `get_account_analysis` | `ListActiveVolumes`, `GetClusterStructure`, optionally `GetAccountEfficiency` | MVIP |
| `get_csi_analysis` | `ListActiveVolumes`, `ListAccounts`, `ListVolumeStats` | MVIP |
| `find_volumes` | `ListVolumes` | MVIP |

Sensitive fields in `GetClusterStructure`, including CHAP secrets, are replaced
with `<redacted>` before an MCP response is returned.

The QoS tools are read-only and include virtual volumes. Cluster analysis sums
active-volume QoS commitments and estimates N-1 rated IOPS by subtracting the
largest active storage-node rating from the total. The estimate is unavailable
for fewer than two storage nodes, missing ratings or node roles, pending-active
nodes, or nodes in maintenance. It is not a guarantee of placement, node health,
or performance. It also compares minimum commitments with the current
`GetClusterCapacity.maxIOPS` estimate; that estimate is not a guaranteed
capacity and the ratio does not predict actual performance or IOPS reductions.
The sum of maximums is informational, not a reservation.

Policy analysis highlights identical limits and policies with the same minimum
and maximum and burst values within 10%; these are review heuristics, not
recommendations to merge policies. It also compares custom, policy-assigned
and unknown-assignment active-volume counts and configured min/max/burst IOPS,
including each group's share of the total and the custom share's difference
from its volume share. Zero-denominator percentages are null. A reported policy
ID is not verified against the policy list; unknown assignments remain separate.
Disproportionate shares need workload context, and summed max/burst values do
not represent reservations or simultaneous demand. Custom QoS can be deliberate.
Volume analysis takes a `volumeID` and includes selected workload attributes and
current statistics. Statistics are short samples, not evidence of historical
peaks or sufficient grounds to change QoS. The calls are not an atomic snapshot,
and volume names or attributes do not establish workload priority. Results may
contain volume names and workload metadata; share them only as appropriate.

`get_account_analysis` compares active-volume minimum IOPS, provisioned bytes,
and minimum IOPS per GiB by account ID and name, including custom QoS. Account
names come from the redacted cluster structure and may be unavailable when
calls disagree. Accounts without active volumes are omitted. Set
`includeEfficiency` to `true` to additionally
call `GetAccountEfficiency` for each included account; its timestamp and
missing-volume list describe data quality, and its scope may differ from the
active-volume totals. Missing sizes make the account's capacity and density
unknown. Differences are not proof of waste or a recommendation to change QoS.

`get_csi_analysis` identifies likely Kubernetes volumes only when all three
`pv_name`, `pvc_name` and `pvc_namespace` attributes are non-empty, or [SolidFire CSI](https://github.com/scaleoutsean/solidfire-csi) (recommended CSI) or maybe Trident CSI metadata explicitly identifies the platform as Kubernetes. Attributes are not proof of ownership. Its main `groups` report combines cluster ID, namespace and account; separate rollups are also provided. Other volumes with non-empty attribute maps are counted separately for possible individual inspection; unclassified volumes may include Kubernetes volumes.

The analysis reports provisioned and non-zero bytes, configured min/max/burst IOPS, and summed current actual IOPS samples. Samples may be taken at different times and are not historical or simultaneous; missing sizes or samples make the corresponding total null. Non-zero bytes are not filesystem usage or physical consumption. `k8s_cluster_id` is an optional, user-supplied stable identifier, not a standardized Kubernetes cluster ID. Volumes lacking it share a null cluster group which may represent multiple clusters. Namespace attributes are also optional; conflicting values remain unknown. Deleted volumes are not included. Quota attributes are not summed or interpreted as cluster-wide quotas.  Results include workload and account metadata. 

### Optional SFC history

The local server can optionally query a [SolidFire Collector (SFC)](https://github.com/scaleoutsean/sfc/) database in
InfluxDB 3 Core. It is disabled by default and is not available on the public Worker. Set the following environment variables for the MCP server:

```dotenv
INFLUX_ENABLED=true
INFLUX_HOST=https://influxdb.example.net:8181
INFLUX_DATABASE=sfc
INFLUX_TOKEN=replace-me-with-token-value-not-fs-path
INFLUX_ROOT_CA_CERT=/path/to/influxdb-root-ca.crt
```

`INFLUX_ROOT_CA_CERT` is optional when the certificate chains to a trusted system CA. The host must resolve from the MCP server and match the certificate; an IP address such as `127.0.0.1` will fail verification unless it appears in
the certificate. Use a dedicated query-only token where supported, and supply it securely through the MCP client's environment. Missing required settings or an invalid host prevent startup; certificate, connection and query errors are
reported when a tool is called.

| Tool | Inputs | Result |
| --- | --- | --- |
| `get_volume_performance_history` | `cluster`, `volumeID`, optional `lookbackHours` | Sampled IOPS, latency, throttling and burst credit |
| `get_cluster_capacity_history` | `cluster`, optional `lookbackHours` | Last observed used, maximum used, provisioned and maximum provisioned bytes per bucket, as decimal strings |
| `get_volume_qos_policy_history` | `cluster`, `volumeID`, optional `lookbackHours` | First and last sampled assignments and observed policy ID changes |
| `get_qos_policy_history` | `cluster`, `policyID`, optional `lookbackHours` | Collected policy name and min, max and burst IOPS snapshots |
| `get_volume_history_analysis` | `cluster`, `volumeID`, optional `lookbackHours` | Current volume and snapshots; sampled performance, non-zero-block usage, size and policy changes |
| `get_account_performance_history` | `cluster`, `accountID`, optional `lookbackHours` | Sampled account workload and current active-volume commitments |

Cluster is the exact SFC cluster name. The lookback defaults to 24 hours, except
for `get_volume_history_analysis`, which defaults to 720 hours (30 days). All
are limited to 1–720 hours. Bucket width is selected automatically to keep results bounded. Results include sample counts and time bounds; empty buckets are
omitted. Averages and sampled maxima can miss peaks, and data gaps can mislead capacity extrapolations. Capacity byte counts are strings to preserve precision for values beyond JavaScript's safe integer range. The SFC schema may vary with
collector configuration; missing required tables or columns cause a query error. The policy history tools return up to 1,000 rows and flag truncation. Assignment and policy snapshots are collected independently, potentially at different intervals; changes between samples may be missed. Do not assume a policy snapshot represents the limits in effect at a volume's sample time. Results may contain operational metrics and cluster identifiers; share them only as appropriate.

Volume history also uses `GetClusterInfo`, `ListVolumes`, `ListVolumeStats`,
`ListQoSPolicies` and `ListSnapshots`. The configured SolidFire cluster name
must match the SFC name, but matching names do not prove identity. Current
snapshot count and oldest/newest refer only to snapshots returned now, not
deleted snapshots. Non-zero-block usage is the number of 4 KiB blocks after
garbage collection divided by the provisioned volume size; it is not filesystem
usage or physical consumption. A current value of at least 90% prompts a review
of filesystem usage and discard/trim behavior, not an automatic diagnosis.
Historical fullness uses the last collected values per bucket; size and policy
change histories return up to 1,000 records and flag truncation.

Account performance history also calls `GetClusterInfo`, `GetClusterStructure`
and `ListActiveVolumes`:
the configured SolidFire cluster name must match the requested SFC cluster.
Matching names alone do not prove cluster identity if names are reused.
Current commitments are not historical commitments. Volume performance samples
are attributed to the most recent preceding SFC ownership sample within 15
minutes; unmatched samples are reported separately for the whole cluster.
Ownership changes, reused IDs and missing samples can make attribution
incomplete or incorrect. Bucketed IOPS are sums of per-volume sample averages,
not necessarily simultaneous account averages or peaks. Throttling counts are
counts of volume samples with a nonzero throttle value, not time throttled.

Example to get cluster limits (`GetLimits`):

```raw
Use solidfire-local to get limits.
```

If you use these often, consider shorter names, e.g. `sf-api` and `sf-dc1`, for example.

### Optional volume workspaces (stdio only)

Use a CSI volume reference to identify an existing volume, or call
`find_volumes` with `{"accountID":10,"name":"golden"}`. The read-only tool
returns every active exact match in that SolidFire account, including IDs and
sizes. If more than one matches, use the CSI reference or ask the operator
which ID to use. Neither write tool accepts a name for an existing volume.

Set `SF_VOLUME_WORKSPACES_ENABLED=true` to enable the following tools. They
require certificate-verified cluster TLS.

| Tool | Example arguments | Behavior |
| --- | --- | --- |
| `clone_volume` | `{"volumeID":53,"snapshotID":7,"name":"agent-workspace"}` | Creates a new volume. Omit `snapshotID` to clone the live volume. For a consistent golden image, use a snapshot taken after the update finishes and the filesystem is quiesced. |
| `copy_volume` | `{"volumeID":53,"dstVolumeID":86}` | Overwrites all destination data without changing the destination identity or access settings. The volumes must have identical sizes. An optional source `snapshotID` must also match that size. |
| `volume_job_status` | `{"asyncHandle":42}` | Checks a recent handle returned by this process without consuming the Element result. |

Copy requires an MCP confirmation form with **No** as the default. Stop the
workload and unmount the destination before approving. The server cannot
verify host I/O has stopped, and writes during the copy can be lost. If the
client cannot show the form or no explicit **Yes** is received, nothing is
submitted.

Both operations stay within the source account by default. To permit specific
cross-account transfers, set `SF_VOLUME_ACCOUNT_PAIRS` to a JSON array of
directional `[sourceAccountID, destinationAccountID]` pairs. For example,
`[[10,20]]` permits transfers from 10 to 20, not the reverse. To clone into
account 20, pass `newAccountID: 20`. A cross-account clone also requires
explicit confirmation. Account scoping is not tenant authorization. Enable
these tools only for trusted operators, especially when Kubernetes or Nomad
tenants share a SolidFire account.

Wait for `volume_job_status` to report `succeeded` before using the clone or
remounting the copy destination. The local status tool retains only the most
recent 1,024 handles and loses them on server restart. In that case, use
Element `GetAsyncResult` with `keepResult: true` to check the saved handle.
If submission returns `submission_unknown`, inspect Element before retrying.

### Optional volume backups to S3 (stdio only)

Use `start_backup` for an on-demand whole-volume copy and `backup_status` to
check its Element async handle. `native` is for Element recovery;
`uncompressed` stores raw segments for a portable block copy. This does not
schedule backups, prune old generations, or restore volumes.

Set `SF_BACKUP_CONFIG` to the absolute path of a local JSON file. Keep it and
its adjacent `.state` directory outside the workspace. For example:

```json
{
  "clusterConcurrencyLimit": 16,
  "free_slots_per_node": 1,
  "profiles": {
    "s3": {
      "endpoint": "https://silo.example.net:9000",
      "region": "us-east-1",
      "bucket": "solidfire-backups",
      "format": "native",
      "accessKeyIdEnv": "SF_BACKUP_S3_ACCESS_KEY",
      "secretAccessKeyEnv": "SF_BACKUP_S3_SECRET_KEY"
    }
  }
}
```

Set the named credential variables in the stdio process environment, not in
the JSON file or in chat. Both stdio and Element need access to the S3 endpoint
for the normal checked path. The credentials need list access for the
collision check and write access for the backup. Use an Element hostname
matching its certificate and configure a trusted CA if needed; backup tools
refuse insecure cluster TLS.

For example, ask for **a backup of volume 53 using profile `s3`, suffix
`monday`**. The tool derives the cluster/volume path and accepts an optional
suffix of 1–64 ASCII letters, digits, or hyphens. It does not accept custom
paths in tool arguments. `segments`, `native`, and `uncompressed` are reserved
suffixes. If the selected run is occupied or cannot be verified, the tool
requires an MCP confirmation form. Clients without form support cannot
proceed. Reuse can keep both generations and increase storage consumption.
An S3 check is not a lock against external writers.

Set `clusterConcurrencyLimit` explicitly if Element does not report a cluster
limit. The tool also checks the live per-node and per-volume limits. It leaves
one slot per node by default; set `free_slots_per_node` higher to leave more.
A busy result does not queue or retry. A private journal at
`<SF_BACKUP_CONFIG>.state/jobs.json` retains handles and reservations across
stdio restarts. Share the same config path across local clients that should
share admission accounting. If a start result is unknown, reconcile it in
Element before clearing its reservation or retrying. After an unclean
shutdown, only remove a stale `submit.lock` after confirming the submitting
process is gone and no client is using that journal.

After submission, pass the handle to `backup_status`. It can return the S3
manifest key on success when Element reports it. Element continues the backup
if the client disconnects. In Copilot CLI, `/every 10m Check SolidFire
backup 389 with backup_status and stop polling when it finishes` can track
the job in the current session.

## Local configuration

Copy `env.example` and populate it for the host launching the MCP server. Include the optional SFC-related variables if you plan to query InfluxDB:

```dotenv
SF_HOST=solidfire-mvip.example.net
SF_PORT=443
SF_NODE_HOST=solidfire-node.example.net
SF_NODE_PORT=442
SF_USERNAME=monitor
SF_PASSWORD=replace-me
SF_API_VERSION=12.7
SF_ROOT_CA_CERT=/path/to/root-ca.crt
SF_REQUEST_TIMEOUT_MS=30000
```

Set `SOLIDFIRE_INSECURE_TLS=true` only for controlled development. The server prints a warning to stderr when certificate validation is disabled. The normal default validates TLS and optionally trusts `SF_ROOT_CA_CERT`.

Configure the stdio command with the environment loaded by your MCP client:

```json
{
  "solidfire-local": {
    "type": "stdio",
    "command": "npx",
    "args": ["-y", "@scaleoutsean/solidfire-mcp"],
    "env": {
      "SF_HOST": "solidfire-mvip.example.net",
      "SF_USERNAME": "monitor",
      "SF_PASSWORD": "${input:solidfire-password}",
      "SF_API_VERSION": "12.7",
      "SF_ROOT_CA_CERT": "/path/to/root-ca.crt"
    }
  }
}
```

## How to use

The MCP endpoint is `/mcp`. Do not configure the bare custom-domain root or the MCP client will try a different protocol after receiving its 404 response.

### Public documentation only

Add the hosted, authless MCP server to your MCP client:

```json
{
  "servers": {
    "solidfire-docs": {
      "type": "http",
      "url": "https://solidfire.mcp.scaleoutsean.com/mcp"
    }
  }
}
```

Some clients call the transport `"streamable-http"` instead of `"http"`. The URL remains the same.

This mode provides only:

- API method search
- the 12.7 API catalog
- method details
- request examples

It never connects to a SolidFire cluster and does not accept credentials.

### Public documentation plus local operations

Register both servers. The names must be different because one uses HTTP and the other uses stdio:

```json
{
  "servers": {
    "solidfire-docs": {
      "type": "http",
      "url": "https://solidfire.mcp.scaleoutsean.com/mcp"
    },
    "solidfire-local": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@scaleoutsean/solidfire-mcp"],
      "env": {
        "SF_HOST": "solidfire-mvip.example.net",
        "SF_NODE_HOST": "solidfire-node.example.net",
        "SF_USERNAME": "monitor",
        "SF_PASSWORD": "${input:solidfire-password}",
        "SF_API_VERSION": "12.7",
        "SF_ROOT_CA_CERT": "/path/to/root-ca.crt"
      }
    }
  }
}
```

`solidfire-password` is client input prompt to authenticate against the SolidFire API.
If authentication fails (code 401), add environment variable `SF_PASSWORD` and reload MCP server (see local troubleshooting at the bottom for more).

Use `SF_NODE_HOST` and `SF_NODE_PORT` only when `test_connect_svip` is needed. The local server also includes the documentation tools, so registering the public server is optional for that client.

### Fully local from this checkout

Build the package:

```sh
pnpm install
pnpm run build
```

Point the stdio server at the built file:

```json
{
  "servers": {
    "solidfire-local": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/solidfire-mcp-server/dist/stdio.js"],
      "env": {
        "SF_HOST": "solidfire-mvip.example.net",
        "SF_NODE_HOST": "solidfire-node.example.net",
        "SF_USERNAME": "monitor",
        "SF_PASSWORD": "${input:solidfire-password}",
        "SF_API_VERSION": "12.7"
      }
    }
  }
}
```

For example, after cloning from Github and building, you  `args` path may be `/home/USERNAME/code/solidfire-mcp-server/dist/stdio.js`.

To run a local copy of the public Worker:

```sh
pnpm run dev:worker
```

The `cf` CLI prints its local URL. Add `/mcp` to that URL when configuring the MCP client, for example:

```text
http://127.0.0.1:8787/mcp
```

Register this local HTTP endpoint alongside the local stdio server if testing both deployment modes. The local Worker still exposes documentation tools only.

### Troubleshooting remote connections

- A `404` followed by an SSE fallback normally means `/mcp` is missing from
  the configured URL.
- An unauthenticated browser `GET /mcp` can return 405 or 406 because an MCP
  request requires the protocol `Accept` headers. This does not indicate that
  the endpoint failed.
- The workers.dev diagnostic URL is
  `https://solidfire-mcp.scaleoutsean.workers.dev/mcp`.

### Troubleshooting local connections

- `stdio`: authentication error result in error 401. Use `export SF_PASSWORD='<pass>'`
  (or equivalent on Windows) before starting your application. It is not 
  recommended to hard-code API password in `mcp-config.json`.
- `stdio`: insufficient permissions (e.g. not using administrator when it's required)
  result in the same denied error that SolidFire API normally returns. 
- `stdio`: TLS-related issues can be "solved" b

Example of a working configuration for `stio` which may require fiddling.

![stdio configuration for SolidFire MCP](./solidfire-mcp-stdio-configuration.png)
- (1) Use `stdio` type.
- (2) `node` must be installed.
- (3) `dist/stdio.js` is relative to where I start node (which is from the directory where I built MCP server). Use absolute path if you execute from a different location.
- (4) Notice that I use `prod` (DNS name) because the TLS certificate is issued to that hostname. I also use API version 12.5 (and ignore several unavailable commands from 12.7). Despite that, I still must use insecure TLS in this development environment because I haven't deployed the correct SSL certificate to the node endpoint (:442). If I did that, I could use TLS validation with local CA. I also had to run `export SF_PASSWORD` before starting my environment - as you see, password is not set in MCP configuration.

## Development

```sh
pnpm install
pnpm run build
pnpm test
pnpm run build:worker
```

The generated catalog is checked in, so normal builds do not require the ignored `reference/` directory. To regenerate it locally:

```sh
pnpm run generate:catalog
```

Cloudflare development and deployment use `cloudflare.config.ts` with the `cf` CLI. The Worker is stateless, has no outbound fetch path, and limits MCP POST bodies to 32 KB.

```sh
pnpm run dev:worker
```

## Security

- Credentials are read from process environment only and are never persisted.
- Authorization headers and request bodies are not logged.
- Public mode registers no SolidFire operational tools.
- Optional InfluxDB history uses predefined, parameterized read-only SQL over
  certificate-verified HTTPS; it does not expose arbitrary SQL or writes.
- The general operational allowlist remains read-only. Opt-in backups and
  volume workspaces use separate, fixed sets of Element calls.
- `GetAccounts`-class operations are deliberately excluded because their
  responses can contain CHAP credentials.

## Contributions

- Bug reports and feature requests related to SolidFire MCP are welcome

## License and Copyright

- MIT License
- ScaleoutSean (https://github.com/ScaleoutSean), (c) 2026

