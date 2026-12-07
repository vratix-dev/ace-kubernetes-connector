import { createHash, createHmac, randomBytes } from 'node:crypto'
import { redactSensitiveText, SECRET_KEY } from './redact'

const sensitiveKey = new RegExp(`${SECRET_KEY}|secret|credential|connection.?string|dsn|(?:^|[-_.])pass(?:$|[-_.])`, 'i')
// dbPass, but not bypass.
const sensitive = (key: string) => sensitiveKey.test(key) || /[a-z]Pass$/.test(key)
const omitted = new Set(['managedFields', 'kubectl.kubernetes.io/last-applied-configuration'])
// Revisions and restarts, plus the GitOps ownership and rollout revision Ace needs to tell who reconciles an object.
export const retainedAnnotations = ['deployment.kubernetes.io/revision', 'kubectl.kubernetes.io/restartedAt', 'argocd.argoproj.io/tracking-id', 'rollout.argoproj.io/revision']

// Secret volume sources name a Secret; the names explain stale-credential
// incidents without disclosing values. Other fields under them stay sanitized.
const objectName = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/
function secretReference(key: string, item: unknown): boolean {
  if (key === 'secretName') return typeof item === 'string' && item.length <= 253 && objectName.test(item)
  return key === 'secret' && Boolean(item) && typeof item === 'object' && !Array.isArray(item) && typeof (item as { secretName?: unknown }).secretName === 'string'
}

/** Applied to every result before it leaves the cluster. */
/** Configured values hold whatever a chart or overlay is given, credentials included: only their shape is kept. */
function redactLeaves(value: unknown, depth: number): unknown {
  if (depth > 18) return '[depth limited]'
  if (Array.isArray(value)) return value.slice(0, 200).map(item => redactLeaves(item, depth + 1))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 200).map(([key, item]) => [key, redactLeaves(item, depth + 1)]))
  return value === null || value === undefined ? value : '[redacted]'
}

/** Where a value sits: the key that holds it, and the kind of the object (or list) it belongs to. */
interface Place { key?: string; kind?: unknown }

/** Argo CD helm.values / helm.valuesObject, a Flux HelmRelease's spec.values, and a Flux Kustomization's postBuild.substitute. */
const configuredValues = (place: Place, key: string) => place.key === 'helm' && (key === 'values' || key === 'valuesObject') || place.key === 'spec' && place.kind === 'HelmRelease' && key === 'values' || place.key === 'postBuild' && key === 'substitute'

/** A named literal: an env var or Helm parameter's value, or an Argo CD plugin parameter's string, array or map. */
const namedLiteral = (object: Record<string, unknown>, key: string) => typeof object.name === 'string' && /^(value|string|array|map)$/.test(key)

/**
 * A setting's plain scalar: a number with an optional unit, or an on/off word, in a variable named like a setting.
 * Timeouts, retry counts, limits, sizes and flags explain saturation, retry and timeout incidents. The name must read
 * as a setting and carry no credential word anywhere in it, since PINs, passcodes and one-time codes are numbers too.
 * Any other literal is not shown.
 */
export const plainSetting = /^(?:-?\d{1,7}(?:\.\d{1,4})?(?:ms|s|m|h|d|%|[KMGTP]i?|[kKMG][bB])?|true|false|yes|no|on|off|enabled|disabled)$/i
// A variable name's words: split at '_', '-', '.' and camelCase humps, lower-cased. Setting words match a whole word
// or its start, never inside another word (ACCOUNT holds "count").
const nameWords = (name: string) => name.replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
const settingWords = ['timeout', 'ttl', 'retr', 'attempt', 'backoff', 'jitter', 'interval', 'delay', 'period', 'limit', 'max', 'min', 'size', 'capacity', 'queue', 'pool', 'concurren', 'worker', 'thread', 'replica', 'batch', 'qps', 'rps', 'rate', 'burst', 'buffer', 'port', 'enable', 'disable', 'debug', 'level', 'multiplier', 'ratio', 'percent', 'threshold', 'count', 'depth', 'window', 'duration', 'deadline', 'grace', 'gomax', 'gogc', 'procs']
const settingName = (words: string[]) => words.some(word => settingWords.some(prefix => word.startsWith(prefix)))
// Anywhere in the name, inside other words too: a false match only keeps a value hidden ("pin" but not ping or shipping).
const credentialWord = /pass|pw|pin(?!g)|code|otp|token|secret|key|auth|cred|cvv|cvc|ssn|salt|sig|cert|private|jwt|bearer|hmac|seed|nonce|pepper|licen|role|account|acct|iban|card|phone|webhook|dsn/i
/**
 * A dependency's address, told by the value's shape whatever the variable is called: a host with a port
 * (product-catalog:8081, 10.0.3.7:5432), a domain name (db.internal, api.example.com), a URL with nothing after its
 * host and port (http://otel-collector:4317), or a comma-separated list of those. A wrong address or port is among the
 * commonest misconfigurations, and only the value shows it. Nothing that can carry a credential is shown: no user,
 * path, query or fragment, only lower-case letters, and no part shaped like a token (a long label with digits, a run of
 * hex). A bare word with no port or domain is not shown, since it cannot be told apart from a password.
 */
const tokenLike = (label: string) => label.length > 20 && /\d/.test(label) || /^[0-9a-f]{12,}$/.test(label) && /\d/.test(label)
const hostLabels = (host: string) => host.split('.').every(label => /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(label) && !tokenLike(label))
const ipv4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/
// Top-level names of public domains and of private and cluster networks.
const domainEnd = /\.(?:com|net|org|io|dev|app|cloud|ai|co|us|eu|uk|de|fr|nl|jp|in|info|biz|local|internal|svc|lan|corp|home|arpa)$/
const validPort = (port: string | undefined) => port === undefined || Number(port) >= 1 && Number(port) <= 65_535
function hostAndPort(text: string, portRequired: boolean): boolean {
  const match = /^([a-z0-9.-]{1,253})(?::(\d{1,5}))?$/.exec(text)
  if (!match || !hostLabels(match[1]) || !validPort(match[2])) return false
  return match[2] !== undefined || !portRequired && (ipv4.test(match[1]) || match[1] === 'localhost' || domainEnd.test(match[1]))
}
const dependencyAddress = (value: string) => value.length <= 512 && value.split(',').every(item => {
  const url = /^(?:https?|grpcs?|tcp|udp|redis|rediss|amqps?|nats|kafka|ws|wss):\/\/([^/?#@]+)\/?$/.exec(item)
  return url ? hostAndPort(url[1], false) : hostAndPort(item, false)
})
const shownSetting = (name: unknown, value: unknown) => {
  if (typeof name !== 'string' || typeof value !== 'string' || credentialWord.test(name) || sensitive(name)) return false
  // A plain number needs a setting's name: by itself it cannot be told apart from a PIN or a one-time code.
  return settingName(nameWords(name)) && plainSetting.test(value) || dependencyAddress(value)
}

// The reader sends a named literal as a keyed fingerprint, so equal values can be told apart from changed ones
// (across revisions, or a name defined twice) without disclosing either. The key exists only in this process, so
// fingerprints compare within one connector run; its short ID travels with each, and fingerprints with different key
// IDs are not comparable. Every raw value is fingerprinted, one that looks like a fingerprint included, so a cluster
// user cannot copy a fingerprint into a value to make a change look like none.
const fingerprintKey = randomBytes(32)
const fingerprintKeyId = createHash('sha256').update(fingerprintKey).digest('hex').slice(0, 4)
/** The form of a fingerprinted literal. */
export const literalFingerprint = /^\[redacted:[0-9a-f]{4}-[0-9a-f]{8}\]$/
/** One text per value: a string is itself, anything else is JSON with its keys sorted, so key order is not a change. */
const canonical = (value: unknown): string => typeof value === 'string' ? `s${value}` : `j${JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item) ?? ''}`
const fingerprint = (value: unknown) => `[redacted:${fingerprintKeyId}-${createHmac('sha256', fingerprintKey).update(canonical(value)).digest('hex').slice(0, 8)}]`
// Set only for the duration of one synchronous sanitizeKubernetesResult call.
let fingerprinting = false

/** Bytes of a pod log the connector reads, from its end: comfortably more than the text it keeps. */
export const LOG_READ_BYTES = 64_000
/** Pod log bodies keep their newest lines: the failure that matters is usually the last thing a container wrote. */
export const LOG_TEXT_LIMIT = 16_000
const PEM_BEGIN = /-----BEGIN(?: [A-Z0-9]+)? PRIVATE KEY-----/g, PEM_END = /-----END(?: [A-Z0-9]+)? PRIVATE KEY-----/g
/** A private key cut by a bound has only one of its markers, which ordinary redaction needs both of: remove it to the edge. */
function redactCutKeys(text: string): string {
  const begins = [...text.matchAll(PEM_BEGIN)], ends = [...text.matchAll(PEM_END)]
  const lastBegin = begins.at(-1)?.index ?? -1, lastEnd = ends.at(-1)?.index ?? -1
  if (lastBegin > lastEnd) text = `${text.slice(0, lastBegin)}[REDACTED_PRIVATE_KEY]`
  const firstEnd = ends[0], firstBegin = begins[0]?.index ?? Infinity
  if (firstEnd && firstEnd.index < firstBegin) text = `[REDACTED_PRIVATE_KEY]${text.slice(firstEnd.index + firstEnd[0].length)}`
  return text
}
/**
 * The newest complete lines within the bound, redacted, after a line saying how many earlier lines were left out.
 * The lines are chosen first and only they are redacted, so the cost is bounded whatever the body's size. Applying
 * it again changes nothing.
 */
export function sanitizeLogText(text: string): string {
  let omitted = 0
  let window = text
  if (window.length > LOG_TEXT_LIMIT) {
    const start = window.length - LOG_TEXT_LIMIT + 64
    const next = window.indexOf('\n', start - 1)
    // Keep from the first whole line inside the bound; a single longer line keeps its end.
    const whole = next >= 0 && next < window.length - 1
    const from = whole ? next + 1 : start
    omitted = (window.slice(0, from).match(/\n/g)?.length ?? 0) + (whole ? 0 : 1)
    window = `${whole ? '' : '…'}${window.slice(from)}`
  }
  const redacted = redactSensitiveText(redactCutKeys(window), { maxLength: window.length, redactEmail: true })
  return omitted ? `[${omitted} earlier log lines omitted]\n${redacted}` : redacted
}

/** A whole read result: a log body is text, everything else is an object or list. Only the reader fingerprints. */
export function sanitizeKubernetesResult(value: unknown, options: { fingerprints?: boolean } = {}): unknown {
  if (typeof value === 'string') return sanitizeLogText(value)
  fingerprinting = Boolean(options.fingerprints)
  try { return sanitizeKubernetes(value) } finally { fingerprinting = false }
}

/** Sanitizes before a result leaves the cluster. Ace applies its own copy again before persistence. */
export function sanitizeKubernetes(value: unknown, depth = 0, place: Place = {}): unknown {
  if (depth > 18) return '[depth limited]'
  if (typeof value === 'string') return redactSensitiveText(value, { maxLength: 4000, redactEmail: true })
  // A list response's items carry no kind of their own: a SecretList's items are Secrets.
  if (Array.isArray(value)) return value.slice(0, 200).map(item => sanitizeKubernetes(item, depth + 1, place.key === 'items' && typeof place.kind === 'string' && place.kind.endsWith('List') ? { kind: place.kind.slice(0, -4) } : {}))
  if (!value || typeof value !== 'object') return value
  const object = value as Record<string, unknown>, kind = object.kind ?? place.kind
  // A Secret itself. A reference with kind Secret (a Flux valuesFrom, an Argo CD status.resources entry) has no metadata or data and keeps its name.
  if (kind === 'Secret' && ('metadata' in object || 'data' in object || 'stringData' in object)) return { apiVersion: object.apiVersion, kind: 'Secret', metadata: sanitizeKubernetes(object.metadata, depth + 1), type: object.type, ...secretKeys(object, depth) }
  const entries = Object.entries(object).slice(0, 200)
  return Object.fromEntries(entries.filter(([key, item]) => !omitted.has(key) || key === 'managedFields' && Array.isArray(item)).map(([key, item]) => {
    if (key === 'managedFields') return ['lastWrite', lastWrite(item as unknown[])]
    // Environment literal values are not an appropriate credential boundary.
    // A credential-named literal is not fingerprinted: even whether it changed stays in the cluster.
    if (namedLiteral(object, key)) return [key, shownSetting(object.name, item) ? item : fingerprinting && !sensitive(object.name as string) ? fingerprint(item) : '[redacted]']
    if (sensitive(key) && !/^(secretKeyRef|secretRef|imagePullSecrets|continueToken)$/.test(key) && !secretReference(key, item)) return [key, '[redacted]']
    // An inline Kustomize patch (Argo CD or Flux) can set any field, literal env values included.
    if (key === 'patch' && typeof item === 'string') return [key, '[redacted]']
    if (configuredValues(place, key)) return [key, redactLeaves(item, depth + 1)]
    if (key === 'annotations') return [key, Object.fromEntries(Object.entries((item ?? {}) as object).filter(([name]) => retainedAnnotations.includes(name)))]
    return [key, sanitizeKubernetes(item, depth + 1, { key, kind })]
  }))
}

/**
 * A Secret's key names, never its values. A Secret this connector has already reduced carries only its key names;
 * one read as metadata alone carries none, and then its keys are unknown rather than absent.
 */
function secretKeys(object: Record<string, unknown>, depth: number): { keys?: unknown[] } {
  if ('data' in object || 'stringData' in object) return { keys: [...Object.keys((object.data ?? {}) as object), ...Object.keys((object.stringData ?? {}) as object)].slice(0, 100) }
  if (Array.isArray(object.keys)) return { keys: object.keys.filter(item => typeof item === 'string').slice(0, 100).map(item => sanitizeKubernetes(item, depth + 1)) }
  return {}
}

/**
 * The newest write recorded in an object's managedFields: when it was changed, by which field manager, and how.
 * An object updated in place keeps its creationTimestamp, so this is the only sign that it changed after something
 * that read it (a pod started before its Secret or ConfigMap was rewritten, a workload admitted before a new quota).
 * A status write counts only when the object has no other. The fields the write set are left out.
 */
function lastWrite(entries: unknown[]): { time: string, manager?: unknown, operation?: unknown, subresource?: unknown } | null {
  const writes = entries.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && typeof (entry as { time?: unknown }).time === 'string')
  const newestOf = (list: Record<string, unknown>[]) => list.reduce<Record<string, unknown> | null>((latest, entry) => !latest || (entry.time as string) > (latest.time as string) ? entry : latest, null)
  // A controller's status write changes no desired state and follows every rollout, so it would hide the change.
  const newest = newestOf(writes.filter(entry => entry.subresource !== 'status')) ?? newestOf(writes)
  if (!newest) return null
  const text = (value: unknown) => typeof value === 'string' ? redactSensitiveText(value, { maxLength: 128, redactEmail: true }) : undefined
  return { time: newest.time as string, manager: text(newest.manager), operation: text(newest.operation), ...(newest.subresource ? { subresource: text(newest.subresource) } : {}) }
}

/** Report bounds separately from redaction, which does not imply missing resources. */
export function kubernetesPayloadTruncated(value: unknown, depth = 0): boolean {
  if (depth > 18) return true
  if (typeof value === 'string') return value.length > (depth === 0 ? LOG_TEXT_LIMIT - 64 : 4000)
  if (Array.isArray(value)) return value.length > 200 || value.some(item => kubernetesPayloadTruncated(item, depth + 1))
  if (value && typeof value === 'object') return Object.keys(value).length > 200 || Object.entries(value).filter(([key]) => !omitted.has(key)).some(([,item]) => kubernetesPayloadTruncated(item, depth + 1))
  return false
}

