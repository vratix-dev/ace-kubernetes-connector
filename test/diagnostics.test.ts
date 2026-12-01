import { describe, it, expect } from 'vitest'
import { KubeConfig } from '@kubernetes/client-node'
import { KubernetesConnectorClient } from '../src/client'
import { diagnosticArgv } from '../src/diagnostics'
import { kubernetesCommandSchema, type DiagnosticQuery } from '../src/protocol'

const target = { operation: 'diagnose' as const, namespace: 'shop', pod: 'valkey-0', container: 'valkey' }
function reader(diagnostics: boolean, mode: 'read' | 'write' = 'read') {
  const kube = new KubeConfig()
  // Nothing listens here: a reader that tried to exec would fail as unavailable, not refuse as invalid.
  kube.loadFromOptions({ clusters: [{ name: 'test', server: 'http://127.0.0.1:9', skipTLSVerify: true }], users: [{ name: 'test' }], contexts: [{ name: 'test', cluster: 'test', user: 'test' }], currentContext: 'test' })
  return new KubernetesConnectorClient(kube, { clusterName: 'test', namespaces: ['shop'] }, mode, { diagnostics })
}

describe('diagnostics', () => {
  it('runs a fixed script and passes arguments as parameters, never as shell text', () => {
    const query: DiagnosticQuery = { ...target, check: 'prometheus_query', argument: 'sum(rate(x[5m])); rm -rf / $(id) `id`' }
    const argv = diagnosticArgv(query)
    expect(argv.slice(0, 2)).toEqual(['sh', '-c'])
    expect(argv[2]).not.toContain('rm -rf')
    expect(argv.at(-1)).toMatch(/^http:\/\/127\.0\.0\.1:9090\/api\/v1\/query\?query=[A-Za-z0-9%._~*()'!-]+$/)
    expect(() => diagnosticArgv({ ...target, check: 'dns_lookup', argument: 'rate; id' })).toThrow()
    // A public name would carry whatever it encodes out through the cluster's resolver.
    expect(() => diagnosticArgv({ ...target, check: 'dns_lookup', argument: 'c2VjcmV0.attacker.example' })).toThrow()
    for (const name of ['rate', 'rate.shop.svc', 'rate.shop.svc.cluster.local']) expect(diagnosticArgv({ ...target, check: 'dns_lookup', argument: name }).at(-1)).toBe(name)
    // A group name that looks like an option could turn a describe into a reset.
    expect(() => diagnosticArgv({ ...target, check: 'kafka_consumer_groups', argument: '--reset-offsets' })).toThrow()
    expect(diagnosticArgv({ ...target, check: 'kafka_consumer_groups', argument: 'orders-validator' }).at(-1)).toBe('orders-validator')
    expect(() => diagnosticArgv({ ...target, check: 'redis_info', argument: 'all' })).toThrow()
    expect(() => diagnosticArgv({ ...target, check: 'redis_ping', argument: 'FLUSHALL' })).toThrow()
  })

  it('is refused by a reader the customer did not enable, and by a writer', async () => {
    const command = kubernetesCommandSchema.parse({ mode: 'read', query: { ...target, check: 'redis_ping' } })
    expect((await reader(false).run(command)).error).toBe('invalid')
    expect((await reader(true, 'write').run(command)).error).toBe('invalid')
    expect((await reader(true).capabilities()).features).toContain('diagnostics')
    expect((await reader(false).capabilities()).features).not.toContain('diagnostics')
  })
})
