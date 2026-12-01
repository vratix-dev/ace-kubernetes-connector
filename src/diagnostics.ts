// Read-only checks a reader runs inside a container when the customer turns diagnostics on.
// Kubernetes objects and logs do not show what a client sees when it talks to a server: whether Redis asks for a
// password, how far a Kafka consumer group is behind, whether Postgres accepts connections, what a name resolves to,
// or what the cluster's own Prometheus measured. Each check is a fixed script; the connector passes the model's
// arguments to it as positional parameters, never as shell text, and every argument is validated first.
import type { DiagnosticQuery } from './protocol'

/** Ports the checks use when the query names none. */
const defaultPorts = { redis_ping: 6379, redis_info: 6379, kafka_consumer_groups: 9092, kafka_topics: 9092, postgres_ready: 5432, dns_lookup: 0, prometheus_query: 9090 } as const

export const redisInfoSections = ['server', 'clients', 'memory', 'persistence', 'stats', 'replication', 'keyspace', 'errorstats'] as const
// A Kafka topic or group name; never starting with '-', so the tool cannot read it as an option.
const kafkaName = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,248}$/
// A cluster-local name only (a Service name, or one under .svc or .cluster.local): a lookup of a public name would
// carry whatever the name encodes out through the cluster's resolver.
const hostname = /^(?=.{1,253}$)[a-z0-9]([-a-z0-9]*[a-z0-9])?(?:(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*\.(?:svc|cluster\.local|svc\.cluster\.local))?\.?$/i

// Every tool runs under the container's own `timeout` where it has one, so a check the connector stops waiting for
// does not keep running, and a retried check does not start a second copy beside it.
const bounded = 'T=; if command -v timeout >/dev/null 2>&1; then T="timeout 13"; fi; '
// The Redis-protocol client the image ships: Valkey, Redis or KeyDB.
const redis = (command: string) => `${bounded}for c in valkey-cli redis-cli keydb-cli; do if command -v "$c" >/dev/null 2>&1; then exec $T "$c" -h 127.0.0.1 -p "$1" ${command}; fi; done; echo "No Redis client in this container." >&2; exit 127`
// Kafka's tools sit on the PATH in some images and under the distribution's bin directory in others.
// The tool would otherwise take the broker's JMX port and agent options (and fail on the port) and its heap size. It runs
// inside the broker's container and counts against its memory limit, so its heap is small: an admin client needs little.
const kafka = (tool: string, args: string) => `${bounded}unset JMX_PORT KAFKA_JMX_OPTS KAFKA_OPTS; KAFKA_HEAP_OPTS=-Xmx128m; export KAFKA_HEAP_OPTS; PATH="$PATH:/opt/kafka/bin:/opt/bitnami/kafka/bin:/usr/share/kafka/bin"; for t in ${tool}.sh ${tool}; do if command -v "$t" >/dev/null 2>&1; then ${args}; fi; done; echo "No Kafka tools in this container." >&2; exit 127`

/** The argv for one check. Throws on an argument the check does not accept. */
export function diagnosticArgv(query: DiagnosticQuery): string[] {
  const port = String(query.port ?? defaultPorts[query.check])
  const argument = query.argument
  switch (query.check) {
    case 'redis_ping':
      if (argument !== undefined) throw new Error('redis_ping takes no argument.')
      return ['sh', '-c', redis('PING'), 'ace-diagnostic', port]
    case 'redis_info': {
      const section = argument ?? 'server'
      if (!(redisInfoSections as readonly string[]).includes(section)) throw new Error(`redis_info takes one of: ${redisInfoSections.join(', ')}.`)
      return ['sh', '-c', redis('INFO "$2"'), 'ace-diagnostic', port, section]
    }
    case 'kafka_consumer_groups':
      if (argument !== undefined && !kafkaName.test(argument)) throw new Error('kafka_consumer_groups takes a consumer group name.')
      return ['sh', '-c', kafka('kafka-consumer-groups', 'if [ -n "$2" ]; then exec $T "$t" --bootstrap-server "127.0.0.1:$1" --describe --group "$2"; else exec $T "$t" --bootstrap-server "127.0.0.1:$1" --describe --all-groups; fi'), 'ace-diagnostic', port, argument ?? '']
    case 'kafka_topics':
      if (argument !== undefined && !kafkaName.test(argument)) throw new Error('kafka_topics takes a topic name.')
      return ['sh', '-c', kafka('kafka-topics', 'if [ -n "$2" ]; then exec $T "$t" --bootstrap-server "127.0.0.1:$1" --describe --topic "$2"; else exec $T "$t" --bootstrap-server "127.0.0.1:$1" --describe; fi'), 'ace-diagnostic', port, argument ?? '']
    case 'postgres_ready':
      if (argument !== undefined) throw new Error('postgres_ready takes no argument.')
      return ['sh', '-c', `${bounded}if command -v pg_isready >/dev/null 2>&1; then exec $T pg_isready -h 127.0.0.1 -p "$1"; fi; echo "No pg_isready in this container." >&2; exit 127`, 'ace-diagnostic', port]
    case 'dns_lookup':
      if (!argument || !hostname.test(argument)) throw new Error('dns_lookup takes a cluster-local host name.')
      return ['sh', '-c', `${bounded}cat /etc/resolv.conf; if command -v getent >/dev/null 2>&1 && $T getent hosts "$1"; then exit 0; fi; if command -v nslookup >/dev/null 2>&1; then exec $T nslookup "$1"; fi; echo "No resolver tool in this container." >&2; exit 127`, 'ace-diagnostic', argument]
    case 'prometheus_query': {
      if (!argument) throw new Error('prometheus_query takes a PromQL expression.')
      // Encoded here, so the URL holds only characters that need no quoting.
      const url = `http://127.0.0.1:${port}/api/v1/query?query=${encodeURIComponent(argument)}`
      return ['sh', '-c', 'if command -v wget >/dev/null 2>&1; then exec wget -qO- -T 10 "$1"; fi; if command -v curl >/dev/null 2>&1; then exec curl -sS -m 10 "$1"; fi; echo "No HTTP client in this container." >&2; exit 127', 'ace-diagnostic', url]
    }
  }
}
